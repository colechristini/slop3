import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  sandboxCanonicalEnvironmentId,
  type SandboxAuthority,
  type SandboxCatalogMetadata,
  type SandboxEnsureEvent,
  type SandboxEntry,
  type SandboxSleepThreadSnapshot,
  type SandboxStatusResult,
} from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { RelayConnectionRegistration, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import type { RelayEnvironmentDiscoveryState } from "../relay/discovery.ts";
import { runAtomCommand, type AtomCommand, type AtomCommandResult } from "./runtime.ts";
import {
  extractSandboxNameFromCatalogEntry,
  findMatchingSandboxEnvironmentIds,
  formatSandboxDisplayLabel,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  matchSandboxConnectedEnvironment,
  normalizeSandboxAuthority,
  reconcileSandboxAuthorityStatus,
  resolveSandboxSleepState,
  sameSandboxCatalogMetadata,
  sandboxAuthoritiesEqual,
  type ReconciledSandboxAuthorityStatus,
  type SandboxSleepState,
} from "./sandboxLogic.ts";

export interface DiscoveredSandboxRecord {
  readonly authority: SandboxAuthority;
  readonly sandbox: SandboxEntry;
}

export interface SandboxWakeState {
  readonly status: "idle" | "waking";
  readonly sandboxName: string | null;
  readonly stageLabel: string | null;
}

const IDLE_WAKE_STATE: SandboxWakeState = Object.freeze({
  status: "idle",
  sandboxName: null,
  stageLabel: null,
});

export interface SandboxSleepInfo {
  readonly stateByEnvironmentId: ReadonlyMap<EnvironmentId, SandboxSleepState>;
  readonly threadsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >;
}

export interface SandboxSleepStateSnapshot {
  readonly byEnvironmentId: ReadonlyMap<EnvironmentId, SandboxSleepState>;
  readonly bySandboxName: ReadonlyMap<string, SandboxSleepState>;
  readonly sandboxNameByEnvironmentId: ReadonlyMap<EnvironmentId, string>;
  readonly sleepThreadsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >;
}

export interface SandboxWakeWaiter {
  readonly onEvent?: ((event: SandboxEnsureEvent) => void) | undefined;
  readonly onStage?: ((stage: "ensuring" | "connecting", label: string) => void) | undefined;
}

export interface SingleFlightWakeInput extends SandboxWakeWaiter {
  readonly environmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly signal?: AbortSignal | undefined;
  readonly run: (ctx: {
    readonly signal: AbortSignal;
    readonly onEvent: (event: SandboxEnsureEvent) => void;
    readonly onStage: (stage: "ensuring" | "connecting", label: string) => void;
  }) => Promise<void>;
}

export interface SandboxRuntimeOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly labelPrefix?: string;
  readonly catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  }>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly relayDiscoveryStateAtom?: Atom.Atom<RelayEnvironmentDiscoveryState | null>;
  readonly localEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
  readonly isShellHydrated?: (environmentId: EnvironmentId) => boolean;
  readonly localThreadCount?: (environmentId: EnvironmentId) => number;
  readonly setSandboxMetadata: (
    environmentId: EnvironmentId,
    sandbox: SandboxCatalogMetadata | null,
  ) => Promise<void> | void;
  readonly removeEnvironment: (environmentId: EnvironmentId) => Promise<void> | void;
  readonly onDeletedRetained?: (environmentIds: ReadonlyArray<EnvironmentId>) => void;
}

interface InFlightWakeRecord {
  readonly sandboxName: string;
  readonly controller: AbortController;
  readonly waiters: Set<SandboxWakeWaiter>;
  lastStage: { readonly stage: "ensuring" | "connecting"; readonly label: string } | null;
  promise: Promise<void>;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === "string" ? reason : "Sandbox wake was cancelled.");
  error.name = "AbortError";
  return error;
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  makeAbortError: (signal: AbortSignal) => unknown = createAbortError,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(makeAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(makeAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function waitForBooleanAtom(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<boolean>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  if (registry.get(atom)) return Promise.resolve(true);
  return new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const cleanup = () => {
      globalThis.clearTimeout(timeout);
      unsubscribe?.();
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal!));
    };
    // oxlint-disable-next-line effecttsgo/global-timers -- Promise-based atom waiter runs outside an Effect runtime.
    const timeout = globalThis.setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = registry.subscribe(atom, (value) => {
      if (value) finish(true);
    });
    if (registry.get(atom)) finish(true);
  });
}

export function normalizeWorkspaceRoot(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

export function projectTitleFromWorkdir(workdir: string, sandboxName: string): string {
  const segment = workdir.replace(/\/+$/, "").split("/").filter(Boolean).pop();
  return !segment || segment === "work" ? sandboxName : segment;
}

export async function reconnectCatalogEntry(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly entry: ConnectionCatalogEntry;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly setEnabled: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly enabled: boolean },
    unknown,
    unknown
  >;
  readonly retryNow: AtomCommand<EnvironmentId, unknown, unknown>;
  readonly environmentId: EnvironmentId;
  readonly labelPrefix: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<AtomCommandResult<unknown, unknown> | null> {
  if (!input.entry.enabled) {
    return raceWithAbort(
      runAtomCommand(
        input.registry,
        input.setEnabled,
        { environmentId: input.environmentId, enabled: true },
        { label: `${input.labelPrefix}:enable`, reportFailure: false, reportDefect: true },
      ),
      input.signal,
    );
  }
  const phase = input.registry.get(input.presentationsAtom).get(input.environmentId)
    ?.connection.phase;
  if (phase === "connected") {
    return null;
  }
  return raceWithAbort(
    runAtomCommand(input.registry, input.retryNow, input.environmentId, {
      label: `${input.labelPrefix}:retry`,
      reportFailure: false,
      reportDefect: true,
    }),
    input.signal,
  );
}

export async function ensureRelayCatalogConnection<RegisterPayload>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<{
    readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  }>;
  readonly presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly register: AtomCommand<RegisterPayload, unknown, unknown>;
  readonly setEnabled: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly enabled: boolean },
    unknown,
    unknown
  >;
  readonly retryNow: AtomCommand<EnvironmentId, unknown, unknown>;
  readonly setSandboxMetadata?: (
    environmentId: EnvironmentId,
    sandbox: SandboxCatalogMetadata | null,
  ) => Promise<void> | void;
  readonly environmentId: EnvironmentId;
  readonly targetEnvironmentId?: EnvironmentId | undefined;
  readonly sandboxName: string;
  readonly sandbox?: SandboxCatalogMetadata | undefined;
  readonly labelPrefix: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<AtomCommandResult<unknown, unknown> | null> {
  const existingEntry = input.registry.get(input.catalogValueAtom).entries.get(input.environmentId);
  if (existingEntry) {
    if (input.sandbox !== undefined && input.setSandboxMetadata) {
      await raceWithAbort(
        Promise.resolve(input.setSandboxMetadata(input.environmentId, input.sandbox)),
        input.signal,
      );
    }
    return reconnectCatalogEntry({
      registry: input.registry,
      entry: existingEntry,
      presentationsAtom: input.presentationsAtom,
      setEnabled: input.setEnabled,
      retryNow: input.retryNow,
      environmentId: input.environmentId,
      labelPrefix: input.labelPrefix,
      signal: input.signal,
    });
  }
  const registration = new RelayConnectionRegistration({
    target: new RelayConnectionTarget({
      environmentId: input.targetEnvironmentId ?? input.environmentId,
      label: input.sandboxName,
    }),
  });
  const payload = (
    input.sandbox ? { registration, sandbox: input.sandbox } : registration
  ) as RegisterPayload;
  return raceWithAbort(
    runAtomCommand(input.registry, input.register, payload, {
      label: `${input.labelPrefix}:register-relay`,
      reportFailure: false,
      reportDefect: true,
    }),
    input.signal,
  );
}

export function createSandboxReadyAtom<SessionState, Scope>(input: {
  readonly environmentId: EnvironmentId;
  readonly presentationsAtom?: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>;
  readonly requireConnectedPhase?: boolean;
  readonly shellStatusAtom: Atom.Atom<string>;
  readonly shellStateValueAtom: Atom.Atom<{ readonly snapshot: Option.Option<unknown> }>;
  readonly serverConfigValueAtom: Atom.Atom<unknown>;
  readonly sessionStateAtom: Atom.Atom<SessionState>;
  readonly sessionHasScope: (state: SessionState, scope: Scope) => boolean;
  readonly operateScope: Scope;
  readonly label?: string;
}): Atom.Atom<boolean> {
  return Atom.make((get) => {
    if (input.requireConnectedPhase && input.presentationsAtom) {
      const phase = get(input.presentationsAtom).get(input.environmentId)?.connection.phase;
      if (phase !== "connected") return false;
    }
    return (
      get(input.shellStatusAtom) === "live" &&
      Option.isSome(get(input.shellStateValueAtom).snapshot) &&
      get(input.serverConfigValueAtom) !== null &&
      input.sessionHasScope(get(input.sessionStateAtom), input.operateScope)
    );
  }).pipe(Atom.withLabel(input.label ?? `sandbox:ready:${input.environmentId}`));
}

function sandboxAuthorityKey(authority: SandboxAuthority): string {
  return authority.kind === "control-plane"
    ? `control-plane:${authority.url}`
    : `host:${authority.hostEnvironmentId}`;
}

function sameSandboxEntrySummary(left: SandboxEntry, right: SandboxEntry): boolean {
  if (
    left.name !== right.name ||
    left.profile !== right.profile ||
    left.status !== right.status ||
    left.repo !== right.repo ||
    left.branch !== right.branch ||
    left.sshHost !== right.sshHost ||
    left.environmentId !== right.environmentId ||
    left.s3EnvironmentId !== right.s3EnvironmentId ||
    left.since !== right.since ||
    left.owner !== right.owner
  ) {
    return false;
  }
  const leftThreads = left.sleepThreads ?? [];
  const rightThreads = right.sleepThreads ?? [];
  if (leftThreads.length !== rightThreads.length) return false;
  for (let i = 0; i < leftThreads.length; i += 1) {
    const a = leftThreads[i]!;
    const b = rightThreads[i]!;
    if (a.threadId !== b.threadId || a.status !== b.status || a.updatedAt !== b.updatedAt) {
      return false;
    }
  }
  return true;
}

function sameSet(left: ReadonlySet<EnvironmentId>, right: ReadonlySet<EnvironmentId>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
}

/**
 * Shared client-side sandbox lifecycle runtime: holds authority-scoped live status, writes
 * durable `entry.sandbox` metadata, deduplicates concurrent wakes, and derives sleep/deleted
 * views without per-app side-table registries.
 */
export function createSandboxRuntime(options: SandboxRuntimeOptions) {
  const prefix = options.labelPrefix ?? "sandbox-runtime";
  const discoveredSandboxesByIdAtom = Atom.make<
    ReadonlyMap<EnvironmentId, DiscoveredSandboxRecord>
  >(new Map()).pipe(Atom.keepAlive, Atom.withLabel(`${prefix}:discovered`));

  const sandboxesByAuthorityAtom = Atom.make<ReadonlyMap<string, ReadonlyArray<SandboxEntry>>>(
    new Map(),
  ).pipe(Atom.keepAlive, Atom.withLabel(`${prefix}:authority-sandboxes`));

  const wakingStateByIdAtom = Atom.make<ReadonlyMap<EnvironmentId, SandboxWakeState>>(
    new Map(),
  ).pipe(Atom.keepAlive, Atom.withLabel(`${prefix}:waking-state`));

  const inFlightWakes = new Map<EnvironmentId, InFlightWakeRecord>();

  const setWakingState = (environmentId: EnvironmentId, nextState: SandboxWakeState | null) => {
    options.registry.update(wakingStateByIdAtom, (current) => {
      const existing = current.get(environmentId);
      if (nextState === null) {
        if (!existing) return current;
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }
      if (
        existing?.status === nextState.status &&
        existing.sandboxName === nextState.sandboxName &&
        existing.stageLabel === nextState.stageLabel
      ) {
        return current;
      }
      const next = new Map(current);
      next.set(environmentId, nextState);
      return next;
    });
  };

  const wakeStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): SandboxWakeState => get(wakingStateByIdAtom).get(environmentId) ?? IDLE_WAKE_STATE,
    ).pipe(Atom.withLabel(`${prefix}:wake-state:${environmentId}`)),
  );

  const wakingEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const next = new Set<EnvironmentId>();
    for (const [id, state] of get(wakingStateByIdAtom)) {
      if (state.status === "waking") next.add(id);
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null && sameSet(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`${prefix}:waking-ids`));

  const wakingSandboxNamesAtom = Atom.make((get): ReadonlySet<string> => {
    const next = new Set<string>();
    for (const state of get(wakingStateByIdAtom).values()) {
      if (state.status !== "waking" || !state.sandboxName) continue;
      const trimmed = formatSandboxDisplayLabel(state.sandboxName) ?? state.sandboxName.trim();
      if (trimmed) next.add(trimmed);
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    if (previous !== null && previous.size === next.size) {
      let unchanged = true;
      for (const name of next) {
        if (!previous.has(name)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previous;
    }
    return next;
  }).pipe(Atom.withLabel(`${prefix}:waking-names`));

  const sandboxEnvironmentIdsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
    const entries = get(options.catalogValueAtom).entries;
    const discovered = get(discoveredSandboxesByIdAtom);
    const localEnvironmentId = options.localEnvironmentIdAtom
      ? get(options.localEnvironmentIdAtom)
      : null;
    const next = new Set<EnvironmentId>();
    for (const [environmentId, entry] of entries) {
      if (entry.target._tag === "PrimaryConnectionTarget") continue;
      if (isSandboxCatalogEntry(entry) || discovered.has(environmentId)) {
        next.add(environmentId);
      }
    }
    if (localEnvironmentId !== null) {
      next.delete(localEnvironmentId);
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
    return previous !== null && sameSet(previous, next) ? previous : next;
  }).pipe(Atom.withLabel(`${prefix}:environment-ids`));

  const isDeletedSandboxEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): boolean => {
      const entry = get(options.catalogValueAtom).entries.get(environmentId);
      if (!entry || entry.target._tag === "PrimaryConnectionTarget") return false;
      const presentation = get(options.presentationsAtom).get(environmentId);
      if (presentation?.connection.phase === "connected") return false;
      if (get(wakingStateByIdAtom).get(environmentId)?.status === "waking") return false;
      if (entry.sandbox?.lifecycle === "deleted") return true;
      if (!isSandboxCatalogEntry(entry) && !get(discoveredSandboxesByIdAtom).has(environmentId)) {
        return false;
      }
      return isSandboxDeletedErrorMessage(presentation?.connection.error);
    }).pipe(Atom.withLabel(`${prefix}:is-deleted:${environmentId}`)),
  );

  const sandboxNameForEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): string | null => {
      const entry = get(options.catalogValueAtom).entries.get(environmentId);
      if (entry?.target._tag === "PrimaryConnectionTarget") return null;
      const live = get(discoveredSandboxesByIdAtom).get(environmentId)?.sandbox.name;
      if (live) return live;
      return entry ? extractSandboxNameFromCatalogEntry(entry) : null;
    }).pipe(Atom.withLabel(`${prefix}:name:${environmentId}`)),
  );

  const sandboxNamesByEnvironmentIdAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>((get) => {
    const next = new Map<EnvironmentId, string>();
    for (const [id, entry] of get(options.catalogValueAtom).entries) {
      if (entry.sandbox?.sandboxName) next.set(id, entry.sandbox.sandboxName);
    }
    for (const [id, record] of get(discoveredSandboxesByIdAtom)) {
      next.set(id, record.sandbox.name);
    }
    return next;
  }).pipe(Atom.withLabel(`${prefix}:live-names`));

  const sandboxProfilesByEnvironmentIdAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
    (get) => {
      const next = new Map<EnvironmentId, string>();
      for (const [id, entry] of get(options.catalogValueAtom).entries) {
        if (entry.sandbox?.profile) next.set(id, entry.sandbox.profile);
      }
      for (const [id, record] of get(discoveredSandboxesByIdAtom)) {
        if (record.sandbox.profile) next.set(id, record.sandbox.profile);
      }
      return next;
    },
  ).pipe(Atom.withLabel(`${prefix}:live-profiles`));

  const sandboxLifecycleStatusByEnvironmentIdAtom = Atom.make<
    ReadonlyMap<EnvironmentId, SandboxEntry["status"]>
  >((get) => {
    const next = new Map<EnvironmentId, SandboxEntry["status"]>();
    for (const [id, entry] of get(options.catalogValueAtom).entries) {
      if (entry.sandbox?.lifecycle === "awake" || entry.sandbox?.lifecycle === "asleep") {
        next.set(id, entry.sandbox.lifecycle);
      }
    }
    for (const [id, record] of get(discoveredSandboxesByIdAtom)) {
      next.set(id, record.sandbox.status);
    }
    return next;
  }).pipe(Atom.withLabel(`${prefix}:live-sleep-status`));

  const sandboxSleepThreadsByEnvironmentIdAtom = Atom.make<
    ReadonlyMap<EnvironmentId, ReadonlyMap<string, SandboxSleepThreadSnapshot>>
  >((get) => {
    const next = new Map<EnvironmentId, ReadonlyMap<string, SandboxSleepThreadSnapshot>>();
    for (const [id, entry] of get(options.catalogValueAtom).entries) {
      if (
        entry.sandbox?.lifecycle === "asleep" &&
        entry.sandbox.sleepThreads &&
        entry.sandbox.sleepThreads.length > 0
      ) {
        next.set(id, new Map(entry.sandbox.sleepThreads.map((t) => [t.threadId, t])));
      }
    }
    for (const [id, record] of get(discoveredSandboxesByIdAtom)) {
      if (
        record.sandbox.status === "asleep" &&
        record.sandbox.sleepThreads &&
        record.sandbox.sleepThreads.length > 0
      ) {
        next.set(id, new Map(record.sandbox.sleepThreads.map((t) => [t.threadId, t])));
      } else if (record.sandbox.status === "awake") {
        next.delete(id);
      }
    }
    return next;
  }).pipe(Atom.withLabel(`${prefix}:live-sleep-threads`));

  const sleepSnapshotAtom = Atom.make((get): SandboxSleepStateSnapshot => {
    const entries = get(options.catalogValueAtom).entries;
    const discovered = get(discoveredSandboxesByIdAtom);
    const byAuthority = get(sandboxesByAuthorityAtom);
    const presentations = get(options.presentationsAtom);
    const wakingIds = get(wakingEnvironmentIdsAtom);
    const wakingNames = get(wakingSandboxNamesAtom);
    const localEnvironmentId = options.localEnvironmentIdAtom
      ? get(options.localEnvironmentIdAtom)
      : null;

    const sandboxEntryByName = new Map<string, SandboxEntry>();
    const sandboxEntryByEnvironmentId = new Map<EnvironmentId, SandboxEntry>();
    const allSandboxes: Array<SandboxEntry> = [];
    for (const list of byAuthority.values()) {
      for (const sandbox of list) {
        allSandboxes.push(sandbox);
        sandboxEntryByName.set(sandbox.name, sandbox);
        const canonicalId = sandboxCanonicalEnvironmentId(sandbox);
        if (canonicalId !== null) {
          sandboxEntryByEnvironmentId.set(canonicalId, sandbox);
        }
      }
    }
    for (const [envId, record] of discovered) {
      sandboxEntryByEnvironmentId.set(envId, record.sandbox);
      sandboxEntryByName.set(record.sandbox.name, record.sandbox);
    }

    const sandboxNameByEnvironmentId = new Map<EnvironmentId, string>();
    const bestPresentationByName = new Map<
      string,
      {
        readonly environmentId: EnvironmentId;
        readonly presentation: EnvironmentPresentation;
      }
    >();
    const recordPresentation = (name: string, envId: EnvironmentId) => {
      const presentation = presentations.get(envId);
      if (!presentation) return;
      const existing = bestPresentationByName.get(name);
      if (
        !existing ||
        (existing.presentation.connection.phase !== "connected" &&
          presentation.connection.phase === "connected")
      ) {
        bestPresentationByName.set(name, { environmentId: envId, presentation });
      }
    };

    for (const [envId, entry] of entries) {
      if (envId === localEnvironmentId || entry.target._tag === "PrimaryConnectionTarget") continue;
      if (!isSandboxCatalogEntry(entry) && !discovered.has(envId)) continue;
      const name =
        discovered.get(envId)?.sandbox.name ??
        extractSandboxNameFromCatalogEntry(entry) ??
        formatSandboxDisplayLabel(entry.target.label);
      if (!name) continue;
      sandboxNameByEnvironmentId.set(envId, name);
      recordPresentation(name, envId);
    }

    for (const sandbox of allSandboxes) {
      const canonicalId = sandboxCanonicalEnvironmentId(sandbox);
      if (canonicalId !== null && canonicalId !== localEnvironmentId) {
        const entry = entries.get(canonicalId);
        if (entry?.target._tag !== "PrimaryConnectionTarget") {
          sandboxNameByEnvironmentId.set(canonicalId, sandbox.name);
          sandboxEntryByEnvironmentId.set(canonicalId, sandbox);
          recordPresentation(sandbox.name, canonicalId);
        }
      }
      const matchedEnvId = matchSandboxConnectedEnvironment(sandbox, entries);
      if (matchedEnvId !== null && matchedEnvId !== localEnvironmentId) {
        sandboxNameByEnvironmentId.set(matchedEnvId, sandbox.name);
        sandboxEntryByEnvironmentId.set(matchedEnvId, sandbox);
        recordPresentation(sandbox.name, matchedEnvId);
      }
    }

    const resolveSleepStateFor = (
      name: string,
      envId: EnvironmentId | null,
      sandboxStatus: SandboxEntry["status"] | null,
      presentation: EnvironmentPresentation | undefined,
    ) => {
      const bound = envId !== null ? entries.get(envId)?.sandbox : undefined;
      const isWaking = (envId !== null && wakingIds.has(envId)) || wakingNames.has(name);
      if (
        !isWaking &&
        presentation?.connection.phase !== "connected" &&
        sandboxStatus === null &&
        bound?.lifecycle === "deleted"
      ) {
        return "deleted" as const;
      }
      const effectiveStatus =
        sandboxStatus ??
        (bound?.lifecycle === "asleep" || bound?.lifecycle === "awake" ? bound.lifecycle : null);
      return resolveSandboxSleepState({
        sandboxStatus: effectiveStatus,
        connectionPhase: presentation?.connection.phase ?? null,
        connectionError: presentation?.connection.error ?? null,
        isWaking,
        isDeleted:
          !isWaking &&
          presentation?.connection.phase !== "connected" &&
          bound?.lifecycle === "deleted",
      });
    };

    const knownSandboxNames = new Set<string>([
      ...sandboxEntryByName.keys(),
      ...sandboxNameByEnvironmentId.values(),
      ...wakingNames,
    ]);
    const bySandboxName = new Map<string, SandboxSleepState>();
    for (const name of knownSandboxNames) {
      const best = bestPresentationByName.get(name);
      const sandboxStatus =
        (best ? sandboxEntryByEnvironmentId.get(best.environmentId) : undefined)?.status ??
        sandboxEntryByName.get(name)?.status ??
        null;
      const sleepState = resolveSleepStateFor(
        name,
        best?.environmentId ?? null,
        sandboxStatus,
        best?.presentation,
      );
      if (sleepState !== null) {
        bySandboxName.set(name, sleepState);
      }
    }

    const byEnvironmentId = new Map<EnvironmentId, SandboxSleepState>();
    const sleepThreadsByEnvironmentId = new Map<
      EnvironmentId,
      ReadonlyMap<string, SandboxSleepThreadSnapshot>
    >();
    for (const [envId, name] of sandboxNameByEnvironmentId) {
      const presentation = presentations.get(envId);
      const sandbox = sandboxEntryByEnvironmentId.get(envId) ?? sandboxEntryByName.get(name);
      const bound = entries.get(envId)?.sandbox;
      const sleepState = resolveSleepStateFor(name, envId, sandbox?.status ?? null, presentation);
      if (sleepState !== null) {
        byEnvironmentId.set(envId, sleepState);
        const sleepThreads = sandbox?.sleepThreads ?? bound?.sleepThreads;
        if (sleepState === "asleep" && sleepThreads && sleepThreads.length > 0) {
          sleepThreadsByEnvironmentId.set(envId, new Map(sleepThreads.map((t) => [t.threadId, t])));
        }
      }
    }

    return {
      byEnvironmentId,
      bySandboxName,
      sandboxNameByEnvironmentId,
      sleepThreadsByEnvironmentId,
    };
  }).pipe(Atom.withLabel(`${prefix}:sleep-snapshot`));

  const asleepSandboxIdsAtom = Atom.make((get): string => {
    const sleepStates = get(sleepSnapshotAtom).byEnvironmentId;
    const ids: Array<EnvironmentId> = [];
    for (const [environmentId, state] of sleepStates) {
      if (state === "asleep") ids.push(environmentId);
    }
    ids.sort();
    return ids.join("\n");
  }).pipe(Atom.withLabel(`${prefix}:asleep-ids`));

  const isAsleepSandboxEnvironment = (environmentId: EnvironmentId): boolean =>
    options.registry.get(sleepSnapshotAtom).byEnvironmentId.get(environmentId) === "asleep";

  const isDeletedSandboxEnvironment = (environmentId: EnvironmentId): boolean =>
    options.registry.get(isDeletedSandboxEnvironmentAtom(environmentId));

  const sandboxSleepInfoAtom = Atom.make((get): SandboxSleepInfo => {
    const snapshot = get(sleepSnapshotAtom);
    return {
      stateByEnvironmentId: snapshot.byEnvironmentId,
      threadsByEnvironmentId: snapshot.sleepThreadsByEnvironmentId,
    };
  }).pipe(Atom.withLabel(`${prefix}:sleep-info`));

  const resolveAuthorityForEnvironment = (
    environmentId: EnvironmentId,
    fallbackAuthority: SandboxAuthority | null = null,
  ): SandboxAuthority | null => {
    const entry = options.registry.get(options.catalogValueAtom).entries.get(environmentId);
    if (entry?.sandbox?.authority) return entry.sandbox.authority;
    const discovered = options.registry.get(discoveredSandboxesByIdAtom).get(environmentId);
    return discovered?.authority ?? fallbackAuthority;
  };

  const reconcileStatus = (
    rawAuthority: SandboxAuthority,
    status: SandboxStatusResult,
  ): ReconciledSandboxAuthorityStatus => {
    const authority = normalizeSandboxAuthority(rawAuthority);
    const catalogEntries = options.registry.get(options.catalogValueAtom).entries;
    const presentations = options.registry.get(options.presentationsAtom);
    const activeEnvironmentIds = new Set<EnvironmentId>();
    for (const [id, presentation] of presentations) {
      if (
        presentation.connection.phase === "connected" ||
        presentation.connection.phase === "connecting"
      ) {
        activeEnvironmentIds.add(id);
      }
    }
    const relayState = options.relayDiscoveryStateAtom
      ? options.registry.get(options.relayDiscoveryStateAtom)
      : null;
    if (relayState) {
      for (const [id, discovered] of relayState.environments) {
        if (discovered.availability === "online" || discovered.availability === "checking") {
          activeEnvironmentIds.add(id as EnvironmentId);
        }
      }
    }

    const reconciled = reconcileSandboxAuthorityStatus({
      authority,
      status,
      catalogEntries,
      activeEnvironmentIds,
    });

    if (status.available && status.error === null) {
      const authorityKey = sandboxAuthorityKey(authority);
      options.registry.update(sandboxesByAuthorityAtom, (current) => {
        const previous = current.get(authorityKey);
        if (
          previous &&
          previous.length === status.sandboxes.length &&
          previous.every((entry, idx) => sameSandboxEntrySummary(entry, status.sandboxes[idx]!))
        ) {
          return current;
        }
        const next = new Map(current);
        next.set(authorityKey, status.sandboxes);
        return next;
      });
      options.registry.update(discoveredSandboxesByIdAtom, (current) => {
        let next: Map<EnvironmentId, DiscoveredSandboxRecord> | null = null;
        for (const [id, record] of current) {
          if (
            sandboxAuthoritiesEqual(record.authority, authority) &&
            !reconciled.matchedByEnvironmentId.has(id)
          ) {
            next ??= new Map(current);
            next.delete(id);
          }
        }
        for (const [id, sandbox] of reconciled.matchedByEnvironmentId) {
          const existing = current.get(id);
          if (
            existing &&
            sandboxAuthoritiesEqual(existing.authority, authority) &&
            sameSandboxEntrySummary(existing.sandbox, sandbox)
          ) {
            continue;
          }
          // Do not overwrite live state owned by a different authority.
          if (existing && !sandboxAuthoritiesEqual(existing.authority, authority)) {
            const entry = catalogEntries.get(id);
            if (
              entry?.sandbox?.authority &&
              !sandboxAuthoritiesEqual(entry.sandbox.authority, authority)
            ) {
              continue;
            }
          }
          next ??= new Map(current);
          next.set(id, { authority, sandbox });
        }
        return next ?? current;
      });
    }

    for (const update of reconciled.metadataUpdates) {
      const entry = catalogEntries.get(update.environmentId);
      if (entry && !sameSandboxCatalogMetadata(entry.sandbox, update.sandbox)) {
        void Promise.resolve(
          options.setSandboxMetadata(update.environmentId, update.sandbox),
        ).catch(() => undefined);
      }
    }

    const retainedIds: Array<EnvironmentId> = [];
    for (const deletedId of reconciled.deletedEnvironmentIds) {
      const entry = catalogEntries.get(deletedId);
      if (!entry) continue;
      const shellHydrated = options.isShellHydrated?.(deletedId) ?? true;
      const threadCount = options.localThreadCount?.(deletedId) ?? 0;
      if (!entry.enabled || (shellHydrated && threadCount === 0)) {
        void Promise.resolve(options.removeEnvironment(deletedId)).catch(() => undefined);
      } else {
        retainedIds.push(deletedId);
        const deletedMetadata = reconciled.deletedMetadataById.get(deletedId);
        if (deletedMetadata && !sameSandboxCatalogMetadata(entry.sandbox, deletedMetadata)) {
          void Promise.resolve(options.setSandboxMetadata(deletedId, deletedMetadata)).catch(
            () => undefined,
          );
        }
      }
    }
    if (retainedIds.length > 0) {
      options.onDeletedRetained?.(retainedIds);
    }

    return reconciled;
  };

  const runSingleFlightWake = async (input: SingleFlightWakeInput): Promise<void> => {
    if (input.signal?.aborted) {
      throw createAbortError(input.signal);
    }
    const waiter: SandboxWakeWaiter = {
      onEvent: input.onEvent,
      onStage: input.onStage,
    };
    let active = inFlightWakes.get(input.environmentId);
    if (active) {
      active.waiters.add(waiter);
      if (active.lastStage) {
        waiter.onStage?.(active.lastStage.stage, active.lastStage.label);
      }
    } else {
      const controller = new AbortController();
      const waiters = new Set<SandboxWakeWaiter>([waiter]);
      const record: InFlightWakeRecord = {
        sandboxName: input.sandboxName,
        controller,
        waiters,
        lastStage: null,
        promise: Promise.resolve(),
      };
      setWakingState(input.environmentId, {
        status: "waking",
        sandboxName: input.sandboxName,
        stageLabel: null,
      });
      record.promise = input
        .run({
          signal: controller.signal,
          onEvent: (event) => {
            for (const listener of waiters) {
              listener.onEvent?.(event);
            }
          },
          onStage: (stage, label) => {
            record.lastStage = { stage, label };
            setWakingState(input.environmentId, {
              status: "waking",
              sandboxName: input.sandboxName,
              stageLabel: label,
            });
            for (const listener of waiters) {
              listener.onStage?.(stage, label);
            }
          },
        })
        .finally(() => {
          if (inFlightWakes.get(input.environmentId) === record) {
            inFlightWakes.delete(input.environmentId);
            setWakingState(input.environmentId, null);
          }
        });
      active = record;
      inFlightWakes.set(input.environmentId, active);
    }

    try {
      await raceWithAbort(active.promise, input.signal);
    } finally {
      active.waiters.delete(waiter);
      if (active.waiters.size === 0 && input.signal?.aborted) {
        active.controller.abort(input.signal.reason);
      }
    }
  };

  const getInFlightWake = (environmentId: EnvironmentId) => {
    const active = inFlightWakes.get(environmentId);
    return active ? { sandboxName: active.sandboxName, promise: active.promise } : null;
  };

  const forgetDeletedSandbox = async (environmentId: EnvironmentId): Promise<void> => {
    await options.removeEnvironment(environmentId);
  };

  const recordSandboxMetadata = async (
    environmentId: EnvironmentId,
    sandboxName?: string | null,
    extra?: Partial<Omit<SandboxCatalogMetadata, "sandboxName">>,
  ): Promise<void> => {
    const localEnvironmentId = options.localEnvironmentIdAtom
      ? options.registry.get(options.localEnvironmentIdAtom)
      : null;
    if (!environmentId || environmentId === localEnvironmentId) return;
    const entry = options.registry.get(options.catalogValueAtom).entries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") return;
    const existing = entry.sandbox;
    const name =
      sandboxName?.trim() ||
      existing?.sandboxName ||
      extractSandboxNameFromCatalogEntry(entry) ||
      formatSandboxDisplayLabel(entry.target.label);
    if (!name) return;
    const authority = extra?.authority ?? existing?.authority;
    const profile = extra?.profile ?? existing?.profile;
    const repo = extra?.repo ?? existing?.repo;
    const workspaceRoot = extra?.workspaceRoot ?? existing?.workspaceRoot;
    const lifecycle = extra?.lifecycle ?? existing?.lifecycle ?? "awake";
    const sleepThreads =
      lifecycle === "asleep" ? (extra?.sleepThreads ?? existing?.sleepThreads) : undefined;
    await options.setSandboxMetadata(environmentId, {
      ...(authority ? { authority: normalizeSandboxAuthority(authority) } : {}),
      sandboxName: name,
      ...(profile ? { profile } : {}),
      ...(repo ? { repo } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      lifecycle,
      ...(sleepThreads && sleepThreads.length > 0 ? { sleepThreads } : {}),
    });
  };

  const markSandboxRemoved = async (input: {
    readonly sandboxName: string;
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly s3EnvironmentId?: string | null | undefined;
    readonly sshHost?: string | null | undefined;
    readonly profile?: string | null | undefined;
    readonly authority?: SandboxAuthority | null | undefined;
    readonly hostEnvironmentId?: EnvironmentId | null | undefined;
  }): Promise<void> => {
    const entries = options.registry.get(options.catalogValueAtom).entries;
    const matchedIds = findMatchingSandboxEnvironmentIds({
      sandboxName: input.sandboxName,
      sshHost: input.sshHost ?? null,
      environmentId: input.environmentId ?? null,
      s3EnvironmentId: input.s3EnvironmentId ?? null,
      profile: input.profile ?? null,
      authority: input.authority ?? null,
      catalogEntries: entries,
      hostEnvironmentId: input.hostEnvironmentId ?? null,
    });
    const retainedIds: Array<EnvironmentId> = [];
    for (const id of matchedIds) {
      const entry = entries.get(id);
      if (!entry || entry.target._tag === "PrimaryConnectionTarget") continue;
      const shellHydrated = options.isShellHydrated?.(id) ?? true;
      const threadCount = options.localThreadCount?.(id) ?? 0;
      if (!entry.enabled || (shellHydrated && threadCount === 0)) {
        await options.removeEnvironment(id);
      } else {
        retainedIds.push(id);
        const existing = entry.sandbox;
        const resolvedAuthority = existing?.authority ?? input.authority ?? undefined;
        await options.setSandboxMetadata(id, {
          ...(resolvedAuthority ? { authority: normalizeSandboxAuthority(resolvedAuthority) } : {}),
          sandboxName: existing?.sandboxName ?? input.sandboxName,
          ...(existing?.profile ? { profile: existing.profile } : {}),
          ...(existing?.repo ? { repo: existing.repo } : {}),
          ...(existing?.workspaceRoot ? { workspaceRoot: existing.workspaceRoot } : {}),
          lifecycle: "deleted",
        });
      }
    }
    if (retainedIds.length > 0) {
      options.onDeletedRetained?.(retainedIds);
    }
  };

  return {
    discoveredSandboxesByIdAtom,
    sandboxesByAuthorityAtom,
    wakeStateAtom,
    wakingEnvironmentIdsAtom,
    wakingSandboxNamesAtom,
    sandboxEnvironmentIdsAtom,
    sandboxNamesByEnvironmentIdAtom,
    sandboxProfilesByEnvironmentIdAtom,
    sandboxLifecycleStatusByEnvironmentIdAtom,
    sandboxSleepThreadsByEnvironmentIdAtom,
    isDeletedSandboxEnvironmentAtom,
    sandboxNameForEnvironmentAtom,
    sleepSnapshotAtom,
    asleepSandboxIdsAtom,
    sandboxSleepInfoAtom,
    isAsleepSandboxEnvironment,
    isDeletedSandboxEnvironment,
    resolveAuthorityForEnvironment,
    reconcileStatus,
    runSingleFlightWake,
    getInFlightWake,
    forgetDeletedSandbox,
    recordSandboxMetadata,
    markSandboxRemoved,
  };
}
