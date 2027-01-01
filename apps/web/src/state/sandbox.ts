import {
  canWakeDisconnectedSandbox,
  CONTROL_PLANE_SANDBOX_HOST,
  extractSandboxNameFromCatalogEntry,
  findCatalogEnvironmentForSandboxConnection,
  findSandboxEntryForEnvironment,
  formatSandboxDisplayLabel,
  inheritedSandboxServerSettingsPatch,
  isControlPlaneSandboxHost,
  isSandboxCatalogEntry,
  matchSandboxConnectedEnvironment,
  sandboxProfileMemoryKey,
} from "@t3tools/client-runtime/state/sandbox-logic";
import {
  createDirectControlPlaneAtoms,
  createSandboxEnvironmentAtoms,
} from "@t3tools/client-runtime/state/sandbox";
import {
  createSandboxReadyAtom,
  createSandboxRuntime,
  ensureRelayCatalogConnection,
  normalizeWorkspaceRoot,
  projectTitleFromWorkdir,
  raceWithAbort,
  reconnectCatalogEntry,
  waitForBooleanAtom,
  type SandboxSleepStateSnapshot,
} from "@t3tools/client-runtime/state/sandbox-runtime";
import { startSandboxConnectionPruning } from "@t3tools/client-runtime/state/connections";
import { type EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  markedTextEnglish,
  thrownErrorMessage,
  type MarkedText,
} from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type SandboxAuthority,
  type SandboxCatalogMetadata,
  type SandboxConnectionInfo,
  type SandboxControlPlaneSignInState,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxRemoveInput,
  type SandboxStatusInput,
} from "@t3tools/contracts/sandbox";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { getMessages, msg } from "gt-react";

import { repoMatchesSandbox } from "../components/BranchToolbarSandboxSelector.logic";
import { areSandboxProvidersSettled } from "../components/chat/useSandboxDispatch.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { connectPairing, connectSshEnvironment } from "../connection/onboarding";
import { connectionAtomRuntime } from "../connection/runtime";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import {
  getClientSettings,
  subscribeClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../hooks/useSettings";
import { newProjectId, randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShells, waitForProject } from "./entities";
import { readEnvironmentProviders } from "./environments";
import { environmentPresentations } from "./presentation";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { projectEnvironment } from "./projects";
import {
  LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY,
  selectSandboxHostEnvironmentId,
  shouldSleepSandboxAfterSettlingThread,
  type SandboxSleepState,
} from "./sandbox.logic";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell } from "./shell";
import { waitForAtomValue } from "./waitForAtomValue";
import { relayEnvironmentDiscovery } from "./relay";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  S3_CONNECT_ACCOUNT_SETTING,
  syncS3ConnectAccount,
} from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  configuredControlPlaneUrl,
  controlPlaneAccountAtom,
  controlPlaneAccountRevisionAtom,
  controlPlaneForRequest,
  controlPlaneSignedInAtom,
  controlPlaneUrlAtom,
  readS3ConnectAccountEmail,
  requireDirectControlPlane,
} from "./sandboxControlPlane";

export type { SandboxSleepStateSnapshot };

export function shownSandboxName(name: string): string {
  return displaySandboxName(name, getClientSettings().sandboxNameScript);
}

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_PROJECT_WAIT_TIMEOUT_MS = 15_000;
const SANDBOX_PROVIDER_SETTLE_TIMEOUT_MS = 8_000;

export { matchSandboxConnectedEnvironment };

export class SandboxCancelledError extends Schema.TaggedError<SandboxCancelledError>()(
  "SandboxCancelledError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Sandbox setup was cancelled.")];
  }
}

export const isSandboxCancelledError = Schema.is(SandboxCancelledError);

const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};

function readStorageObject(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined") {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function authorityForHost(hostEnvironmentId: EnvironmentId | null): SandboxAuthority | null {
  const controlPlaneUrl = configuredControlPlaneUrl();
  if (isControlPlaneSandboxHost(hostEnvironmentId) || controlPlaneUrl !== null) {
    return controlPlaneUrl !== null ? { kind: "control-plane", url: controlPlaneUrl } : null;
  }
  return hostEnvironmentId !== null ? { kind: "host-environment", hostEnvironmentId } : null;
}

const removingDeletedSandboxIds = new Set<EnvironmentId>();

function hasHydratedShellState(environmentId: EnvironmentId): boolean {
  if (typeof environmentShell.stateAtom !== "function") return true;
  return !AsyncResult.isInitial(appAtomRegistry.get(environmentShell.stateAtom(environmentId)));
}

/**
 * Threads this client holds from an environment, cached or live. A deleted sandbox never
 * connects, so a shell that never loaded holds none.
 */
function localThreadCount(environmentId: EnvironmentId): number {
  return Option.match(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
    {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.threads.length + snapshot.archivedThreads.length,
    },
  );
}

const persistSandboxMetadata = (
  environmentId: EnvironmentId,
  sandbox: SandboxCatalogMetadata | null,
): void => {
  void runAtomCommand(
    appAtomRegistry,
    environmentCatalog.setSandboxMetadata,
    { environmentId, sandbox },
    { label: "sandbox:set-metadata", reportFailure: false, reportDefect: false },
  ).catch(() => undefined);
};

const removeSandboxEnvironment = (environmentId: EnvironmentId): void => {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry || entry.target._tag === "PrimaryConnectionTarget") return;
  if (removingDeletedSandboxIds.has(environmentId)) return;
  removingDeletedSandboxIds.add(environmentId);
  void runAtomCommand(
    appAtomRegistry,
    environmentCatalog.remove,
    { environmentId, recordRemoval: false },
    {
      label: "sandbox:forget-deleted-environment",
      reportFailure: false,
      reportDefect: false,
    },
  ).finally(() => {
    removingDeletedSandboxIds.delete(environmentId);
  });
};

const localEnvironmentIdViewAtom = Atom.make((get): EnvironmentId | null => {
  const raw = get(localEnvironmentIdAtom);
  return typeof raw === "string" ? (raw as EnvironmentId) : null;
}).pipe(Atom.withLabel("sandbox:local-environment-id-view"));

const relayDiscoveryStateViewAtom = Atom.make((get) =>
  relayEnvironmentDiscovery.stateValueAtom ? get(relayEnvironmentDiscovery.stateValueAtom) : null,
).pipe(Atom.withLabel("sandbox:relay-discovery-view"));

const sandboxRuntime = createSandboxRuntime({
  registry: appAtomRegistry,
  labelPrefix: "web-sandbox",
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  relayDiscoveryStateAtom: relayDiscoveryStateViewAtom,
  localEnvironmentIdAtom: localEnvironmentIdViewAtom,
  isShellHydrated: hasHydratedShellState,
  localThreadCount,
  setSandboxMetadata: persistSandboxMetadata,
  removeEnvironment: removeSandboxEnvironment,
  onDeletedRetained: () => {
    pruneSandboxConnectionsNow();
  },
});

function readLocalEnvironmentIdSafe(override?: EnvironmentId | null): EnvironmentId | null {
  if (override !== undefined) return override;
  const raw = appAtomRegistry.get(localEnvironmentIdAtom);
  return typeof raw === "string" ? (raw as EnvironmentId) : null;
}

function readPrimaryEnvironmentIdSafe(): EnvironmentId | null {
  const raw = appAtomRegistry.get(primaryEnvironmentIdAtom);
  return typeof raw === "string" ? (raw as EnvironmentId) : null;
}

const sandboxHostEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const rawLocalEnvId = get(localEnvironmentIdAtom);
  const rawPrimaryEnvId = get(primaryEnvironmentIdAtom);
  const localEnvironmentId =
    typeof rawLocalEnvId === "string" ? (rawLocalEnvId as EnvironmentId) : null;
  const primaryEnvironmentId =
    typeof rawPrimaryEnvId === "string" ? (rawPrimaryEnvId as EnvironmentId) : null;
  const catalogEntries = get(environmentCatalog.catalogValueAtom).entries;
  const presentations = get(environmentPresentations.presentationsAtom);
  const connectionPhases = new Map<EnvironmentId, string>();
  for (const [envId, presentation] of presentations) {
    connectionPhases.set(envId, presentation.connection.phase);
  }
  const host = selectSandboxHostEnvironmentId({
    localEnvironmentId,
    primaryEnvironmentId,
    catalogEntries,
    connectionPhases,
    sandboxEnvironmentIds: get(sandboxRuntime.sandboxEnvironmentIdsAtom),
  });
  if (host !== null) return host;
  return configuredControlPlaneUrl() !== null && get(controlPlaneSignedInAtom)
    ? CONTROL_PLANE_SANDBOX_HOST
    : null;
}).pipe(Atom.withLabel("sandbox:host-environment-id"));

export function useSandboxHostEnvironmentId(): EnvironmentId | null {
  return useAtomValue(sandboxHostEnvironmentIdAtom);
}

export function readSandboxHostEnvironmentId(
  excludeEnvironmentId?: EnvironmentId | null,
): EnvironmentId | null {
  if (excludeEnvironmentId === undefined || excludeEnvironmentId === null) {
    return appAtomRegistry.get(sandboxHostEnvironmentIdAtom);
  }
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const connectionPhases = new Map<EnvironmentId, string>();
  for (const [envId, presentation] of presentations) {
    connectionPhases.set(envId, presentation.connection.phase);
  }
  const host = selectSandboxHostEnvironmentId({
    localEnvironmentId: readLocalEnvironmentIdSafe(),
    primaryEnvironmentId: readPrimaryEnvironmentIdSafe(),
    catalogEntries,
    connectionPhases,
    sandboxEnvironmentIds: appAtomRegistry.get(sandboxRuntime.sandboxEnvironmentIdsAtom),
    excludeEnvironmentId,
  });
  if (host !== null) return host;
  return configuredControlPlaneUrl() !== null && appAtomRegistry.get(controlPlaneSignedInAtom)
    ? CONTROL_PLANE_SANDBOX_HOST
    : null;
}

/**
 * Sets the S3 Connect account in each of the control plane's profiles to the signed-in S3
 * account's email, where it is the person's own to set, so the sandboxes they make there appear
 * in their S3 Connect. Quiet: without a control plane, a sign-in to it or an S3 account, nothing
 * happens, and a failure is only logged.
 */
export async function syncControlPlaneS3ConnectAccount(): Promise<void> {
  const email = readS3ConnectAccountEmail();
  const environmentId = readLocalEnvironmentIdSafe();
  if (email === null || environmentId === null || configuredControlPlaneUrl() === null) return;
  const quiet = { reportFailure: false, reportDefect: false } as const;
  try {
    await syncS3ConnectAccount(email, {
      profiles: async () => {
        const status = await executeAtomQuery(
          appAtomRegistry,
          sandboxEnvironment.status({ environmentId, input: {} }),
          quiet,
        );
        return status._tag === "Success" ? status.value.profiles.map((one) => one.name) : [];
      },
      settings: async (profile) => {
        const settings = await executeAtomQuery(
          appAtomRegistry,
          sandboxEnvironment.profileSettings({ environmentId, input: { profile } }),
          quiet,
        );
        return settings._tag === "Success" ? settings.value.settings : [];
      },
      set: async (profile, value) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          sandboxEnvironment.setProfileSetting,
          { environmentId, input: { profile, setting: S3_CONNECT_ACCOUNT_SETTING, value } },
          quiet,
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      },
    });
  } catch (cause) {
    console.warn("Could not set the S3 Connect account on the control plane.", cause);
  }
}

export function forgetDeletedSandboxEnvironment(environmentId: EnvironmentId): void {
  void sandboxRuntime.forgetDeletedSandbox(environmentId);
}

export function recordSandboxEnvironmentId(
  environmentId: EnvironmentId,
  sandboxName?: string | null,
  extra?: Partial<Omit<SandboxCatalogMetadata, "sandboxName">>,
): void {
  void sandboxRuntime.recordSandboxMetadata(environmentId, sandboxName, extra);
}

export function readSandboxEnvironmentIds(
  localEnvironmentIdOverride?: EnvironmentId | null,
): ReadonlySet<EnvironmentId> {
  const ids = appAtomRegistry.get(sandboxRuntime.sandboxEnvironmentIdsAtom);
  if (localEnvironmentIdOverride === undefined || localEnvironmentIdOverride === null) {
    return ids;
  }
  if (!ids.has(localEnvironmentIdOverride)) return ids;
  const next = new Set(ids);
  next.delete(localEnvironmentIdOverride);
  return next;
}

export function isSandboxEnvironmentId(
  environmentId: EnvironmentId,
  localEnvironmentIdOverride?: EnvironmentId | null,
): boolean {
  return readSandboxEnvironmentIds(localEnvironmentIdOverride).has(environmentId);
}

const sandboxEnvironmentIdsAtomFamily = Atom.family(
  (localEnvironmentIdOverride: EnvironmentId | null | undefined) =>
    Atom.make((get): ReadonlySet<EnvironmentId> => {
      const ids = get(sandboxRuntime.sandboxEnvironmentIdsAtom);
      if (localEnvironmentIdOverride === undefined || localEnvironmentIdOverride === null) {
        return ids;
      }
      if (!ids.has(localEnvironmentIdOverride)) return ids;
      const next = new Set(ids);
      next.delete(localEnvironmentIdOverride);
      return next;
    }).pipe(Atom.withLabel(`web-sandbox-env-ids:${String(localEnvironmentIdOverride ?? "")}`)),
);

export function useSandboxEnvironmentIds(
  localEnvironmentIdOverride?: EnvironmentId | null,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(sandboxEnvironmentIdsAtomFamily(localEnvironmentIdOverride));
}

export function readCachedSandboxStatus(hostEnvironmentId: EnvironmentId | null) {
  return hostEnvironmentId === null
    ? null
    : selectEnvironmentQueryData(
        appAtomRegistry.get(
          sandboxEnvironment.status({
            environmentId: hostEnvironmentId,
            input: EMPTY_SANDBOX_STATUS_INPUT,
          }),
        ),
      );
}

export function readLastUsedNonSandboxEnvironmentId(): EnvironmentId | null {
  const storage = readStorageObject();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "string" && parsed.length > 0 ? (parsed as EnvironmentId) : null;
  } catch {
    return null;
  }
}

export function recordLastUsedNonSandboxEnvironmentId(environmentId: EnvironmentId): void {
  if (!environmentId) return;
  const localEnvId = readLocalEnvironmentIdSafe();
  if (localEnvId !== null && environmentId === localEnvId) return;
  if (isSandboxEnvironmentId(environmentId, localEnvId)) return;
  const storage = readStorageObject();
  if (!storage) return;
  try {
    storage.setItem(LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY, JSON.stringify(environmentId));
  } catch {
    // Ignore storage quota or security errors in restricted environments.
  }
}

function resolveSandboxDefaultProfileOverride(settings: {
  readonly sandboxDefaultProfile: string;
}): string | null {
  const profile = settings.sandboxDefaultProfile.trim();
  return profile.length > 0 ? profile : null;
}

export function useSandboxDefaultProfileOverride(): string | null {
  const sandboxDefaultProfile = useClientSettings((settings) => settings.sandboxDefaultProfile);
  return resolveSandboxDefaultProfileOverride({ sandboxDefaultProfile });
}

export function readSandboxDefaultProfileOverride(): string | null {
  return resolveSandboxDefaultProfileOverride(getClientSettings());
}

export function invalidateSandboxStatus(environmentId: EnvironmentId, forceRefresh = false): void {
  directControlPlane.invalidateStatus(environmentId, forceRefresh);
}

function handleSandboxRemoved(target: {
  readonly environmentId: EnvironmentId;
  readonly input: SandboxRemoveInput;
}): void {
  const primaryStatusData = target.input.projectCwd
    ? selectEnvironmentQueryData(
        appAtomRegistry.get(
          sandboxEnvironment.status({
            environmentId: target.environmentId,
            input: { projectCwd: target.input.projectCwd },
          }),
        ),
      )
    : null;
  const statusData =
    primaryStatusData ??
    selectEnvironmentQueryData(
      appAtomRegistry.get(
        sandboxEnvironment.status({
          environmentId: target.environmentId,
          input: EMPTY_SANDBOX_STATUS_INPUT,
        }),
      ),
    );
  const removedSandbox = statusData?.sandboxes.find(
    (candidate) => candidate.name === target.input.name,
  );
  void sandboxRuntime.markSandboxRemoved({
    sandboxName: target.input.name,
    environmentId: (removedSandbox?.environmentId as EnvironmentId | undefined) ?? null,
    s3EnvironmentId: removedSandbox?.s3EnvironmentId ?? null,
    sshHost: removedSandbox?.sshHost ?? null,
    profile: removedSandbox?.profile ?? target.input.profile ?? null,
    authority: authorityForHost(target.environmentId),
    hostEnvironmentId: target.environmentId,
  });
  if (appAtomRegistry.get(lastCreatedSandboxNameAtom) === target.input.name) {
    recordCreatedSandboxName(null);
  }
}

const hostSandboxAtoms = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: controlPlaneForRequest,
  onStatus: (result, hostEnvironmentId) => {
    const authority = authorityForHost(hostEnvironmentId);
    if (authority !== null) {
      sandboxRuntime.reconcileStatus(authority, result);
    }
  },
  onRemoveSuccess: (target) => {
    handleSandboxRemoved(target);
  },
});

const directControlPlane = createDirectControlPlaneAtoms({
  registry: appAtomRegistry,
  hostAtoms: hostSandboxAtoms,
  urlAtom: controlPlaneUrlAtom,
  signedInAtom: controlPlaneSignedInAtom,
  externalRevisionAtom: controlPlaneAccountRevisionAtom,
  requireControlPlane: requireDirectControlPlane,
  onStatus: (result) => {
    const url = configuredControlPlaneUrl();
    if (url !== null) {
      sandboxRuntime.reconcileStatus({ kind: "control-plane", url }, result);
    }
  },
  onRemoveSuccess: handleSandboxRemoved,
  labelPrefix: "web-sandbox",
});

const directControlPlaneSignInStateAtom = Atom.family((url: string) =>
  Atom.make((get) =>
    AsyncResult.map(
      get(controlPlaneAccountAtom),
      (value): SandboxControlPlaneSignInState =>
        value ?? { url, signedIn: false, email: null, person: null },
    ),
  ).pipe(Atom.withLabel(`web-sandbox:direct-sign-in:${url}`)),
);

export const sandboxEnvironment = {
  status: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxStatusInput;
  }): ReturnType<typeof hostSandboxAtoms.status> =>
    directControlPlane.statusAtom(target.environmentId, target.input) as ReturnType<
      typeof hostSandboxAtoms.status
    >,
  sleep: directControlPlane.commands.sleep,
  remove: directControlPlane.commands.remove,
  runPluginAction: directControlPlane.commands.runPluginAction,
  syncSessions: hostSandboxAtoms.syncSessions,
  searchSessions: hostSandboxAtoms.searchSessions,
  profileSettings: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly profile: string };
  }): ReturnType<typeof hostSandboxAtoms.profileSettings> =>
    directControlPlane.profileSettingsAtom(
      target.environmentId,
      target.input.profile,
    ) as ReturnType<typeof hostSandboxAtoms.profileSettings>,
  setProfileSetting: directControlPlane.commands.setProfileSetting,
  createProfile: directControlPlane.commands.createProfile,
  removeProfile: directControlPlane.commands.removeProfile,
  team: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }): ReturnType<typeof hostSandboxAtoms.team> =>
    directControlPlane.teamAtom(target.environmentId) as ReturnType<typeof hostSandboxAtoms.team>,
  addTeamMember: directControlPlane.commands.addTeamMember,
  removeTeamMember: directControlPlane.commands.removeTeamMember,
  controlPlaneSignInState: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly url: string };
  }): ReturnType<typeof hostSandboxAtoms.controlPlaneSignInState> =>
    isControlPlaneSandboxHost(target.environmentId)
      ? (directControlPlaneSignInStateAtom(target.input.url) as unknown as ReturnType<
          typeof hostSandboxAtoms.controlPlaneSignInState
        >)
      : hostSandboxAtoms.controlPlaneSignInState(target),
  startControlPlaneSignIn: hostSandboxAtoms.startControlPlaneSignIn,
  finishControlPlaneSignIn: hostSandboxAtoms.finishControlPlaneSignIn,
  signOutOfControlPlane: hostSandboxAtoms.signOutOfControlPlane,
  showSession: hostSandboxAtoms.showSession,
};

const sandboxEnsureCommand = hostSandboxAtoms.ensure;

export function useCanEnsureSandbox(hostEnvironmentId: EnvironmentId | null) {
  return useAtomValue(
    isControlPlaneSandboxHost(hostEnvironmentId)
      ? controlPlaneSignedInAtom
      : sandboxEnsureCommand.permissionAtom(hostEnvironmentId),
  );
}

function defaultPreferServerSshBridge(): boolean {
  return typeof window === "undefined" ? true : window.desktopBridge === undefined;
}

export async function streamSandboxEnsure(input: {
  readonly environmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent> {
  if (input.signal?.aborted) {
    throw new SandboxCancelledError({});
  }

  let readyEvent: SandboxEnsureEvent | null = null;
  let lastEvent: SandboxEnsureEvent | null = null;
  if (isControlPlaneSandboxHost(input.environmentId)) {
    const controlPlane = await requireDirectControlPlane();
    const directInput: SandboxEnsureInput = {
      ...(input.rpcInput.mode === "new" ? { nameStyle: getClientSettings().sandboxNameStyle } : {}),
      ...input.rpcInput,
    };
    const finalEvent = await ControlPlaneSandboxes.ensure(controlPlane, directInput, {
      fetch: globalThis.fetch,
      uuid: randomUUID,
      onEvent: (event) => {
        lastEvent = event;
        if (event.stage === "ready" && event.connection) {
          readyEvent = event;
        }
        input.onEvent?.(event);
      },
      ...(input.signal ? { signal: input.signal } : {}),
    }).catch((cause: unknown) => {
      if (input.signal?.aborted) {
        throw new SandboxCancelledError({});
      }
      throw cause;
    });
    const resolved = readyEvent ?? finalEvent ?? lastEvent;
    if (resolved.stage === "error") {
      throw new Error(resolved.error ?? resolved.message);
    }
    if (resolved.stage !== "ready" || !resolved.connection) {
      throw new Error(
        (await getMessages())(msg("Sandbox did not become ready with an S3 Code connection.")),
      );
    }
    if (input.rpcInput.mode === "new" && resolved.sandboxName) {
      recordCreatedSandboxName(resolved.sandboxName);
    }
    if (input.rpcInput.mode === "new" && input.rpcInput.profile) {
      rememberSandboxProfile(
        input.rpcInput.repo,
        input.rpcInput.projectCwd,
        input.rpcInput.profile,
      );
    }
    invalidateSandboxStatus(input.environmentId, true);
    return resolved;
  }

  const controlPlane = await controlPlaneForRequest();
  const rpcInput: SandboxEnsureInput = {
    ...(input.rpcInput.mode === "new" ? { nameStyle: getClientSettings().sandboxNameStyle } : {}),
    ...input.rpcInput,
    ...(!controlPlane && input.rpcInput.preferServerSshBridge === undefined
      ? { preferServerSshBridge: defaultPreferServerSshBridge() }
      : {}),
    ...(controlPlane ? { controlPlane } : {}),
  };

  const result = await runAtomCommand(
    appAtomRegistry,
    sandboxEnsureCommand,
    {
      environmentId: input.environmentId,
      input: rpcInput,
      ...(input.signal ? { signal: input.signal } : {}),
      onEvent: (event) => {
        lastEvent = event;
        if (event.stage === "ready" && event.connection) {
          readyEvent = event;
        }
        input.onEvent?.(event);
      },
    },
    {
      label: sandboxEnsureCommand.label,
      reportFailure: false,
      reportDefect: true,
    },
  );

  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) {
      throw new SandboxCancelledError({});
    }
    const cause = squashAtomCommandFailure(result);
    if (isSandboxCancelledError(cause)) {
      throw cause;
    }
    throw new Error(
      thrownErrorMessage(cause, await getMessages()) ??
        (await getMessages())(msg("Failed to start or connect to sandbox.")),
    );
  }

  const finalEvent = readyEvent ?? Option.getOrUndefined(result.value) ?? lastEvent;
  if (!finalEvent) {
    throw new Error(
      (await getMessages())(msg("Sandbox setup finished without returning connection details.")),
    );
  }
  if (finalEvent.stage === "error") {
    throw new Error(finalEvent.error ?? finalEvent.message);
  }
  if (finalEvent.stage !== "ready" || !finalEvent.connection) {
    throw new Error(
      (await getMessages())(msg("Sandbox did not become ready with an S3 Code connection.")),
    );
  }

  if (input.rpcInput.mode === "new" && finalEvent.sandboxName) {
    recordCreatedSandboxName(finalEvent.sandboxName);
  }
  if (input.rpcInput.mode === "new" && input.rpcInput.profile) {
    rememberSandboxProfile(input.rpcInput.repo, input.rpcInput.projectCwd, input.rpcInput.profile);
  }
  invalidateSandboxStatus(input.environmentId, true);
  return finalEvent;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SandboxCancelledError({});
  }
}

function abortWithCancel<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return raceWithAbort(promise, signal, () => new SandboxCancelledError({}));
}

export interface ConnectSandboxEnvironmentInput {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly sourceEnvironmentId?: EnvironmentId | null;
  readonly sourceProject?: EnvironmentProject | null;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: "connecting" | "opening_project", message: string) => void;
}

async function linkSandboxProjectToSourceProject(input: {
  readonly sourceProject: EnvironmentProject | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}): Promise<void> {
  const { sourceProject, environmentId, workspaceRoot } = input;
  if (!sourceProject) return;
  const currentSettings = getClientSettings();
  const sourceLogicalKey = deriveLogicalProjectKeyFromSettings(
    sourceProject,
    selectProjectGroupingSettings(currentSettings),
  );
  const remotePhysicalKey = derivePhysicalProjectKeyFromPath(environmentId, workspaceRoot);
  if (
    !sourceLogicalKey ||
    !remotePhysicalKey ||
    sourceLogicalKey === remotePhysicalKey ||
    currentSettings.sidebarProjectGroupLinks[remotePhysicalKey] === sourceLogicalKey
  ) {
    return;
  }
  await updateClientSettings({
    sidebarProjectGroupLinks: {
      ...currentSettings.sidebarProjectGroupLinks,
      [remotePhysicalKey]: sourceLogicalKey,
    },
  });
}

function findReusableEnvironmentForConnection(
  connection: SandboxConnectionInfo,
  sandboxName: string,
): EnvironmentId | null {
  return findCatalogEnvironmentForSandboxConnection({
    connection,
    sandboxName,
    entries: appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
    usable: (environmentId) =>
      appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
      Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null,
  });
}

const lastCreatedSandboxNameAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:last-created-name"),
);

function recordCreatedSandboxName(name: string | null): void {
  const trimmed = name?.trim() ?? "";
  appAtomRegistry.set(lastCreatedSandboxNameAtom, trimmed.length > 0 ? trimmed : null);
}

export function useLastCreatedSandboxName(): string | null {
  return useAtomValue(lastCreatedSandboxNameAtom);
}

const SANDBOX_PROFILE_BY_PROJECT_KEY = "t3code:sandbox-profile-by-project";
const SandboxProfileByProject = Schema.Record(Schema.String, Schema.String);
const NO_SANDBOX_PROFILES: Readonly<Record<string, string>> = {};

function rememberSandboxProfile(
  repo: string | undefined,
  projectCwd: string | undefined,
  profile: string,
): void {
  const key = sandboxProfileMemoryKey({ repo, fallback: projectCwd });
  if (key === null) return;
  writeLocalStorageValue(
    SANDBOX_PROFILE_BY_PROJECT_KEY,
    (current) => (current[key] === profile ? current : { ...current, [key]: profile }),
    NO_SANDBOX_PROFILES,
    SandboxProfileByProject,
  );
}

/** The profile this browser last made a sandbox with for a project, offered first next time. */
export function useLastSandboxProfile(input: {
  readonly repo: string | null | undefined;
  readonly projectCwd: string | null | undefined;
}): string | undefined {
  const [byProject] = useLocalStorage(
    SANDBOX_PROFILE_BY_PROJECT_KEY,
    NO_SANDBOX_PROFILES,
    SandboxProfileByProject,
  );
  const key = sandboxProfileMemoryKey({ repo: input.repo, fallback: input.projectCwd });
  return key === null ? undefined : byProject[key];
}

const armedAutoSleepThreadKeys = new Set<string>();
const sleepingSandboxNames = new Set<string>();
const inFlightSandboxSleeps = new Map<string, Promise<unknown>>();

export function armSandboxAutoSleepForThread(threadRef: ScopedThreadRef): void {
  armedAutoSleepThreadKeys.add(scopedThreadKey(threadRef));
}

export function cancelSandboxAutoSleepForThread(threadRef: ScopedThreadRef): void {
  armedAutoSleepThreadKeys.delete(scopedThreadKey(threadRef));
}

export async function maybeSleepSandboxAfterSettlingThread(
  threadRef: ScopedThreadRef,
): Promise<boolean> {
  const threadKey = scopedThreadKey(threadRef);
  if (!armedAutoSleepThreadKeys.delete(threadKey)) {
    return false;
  }

  const hostEnvironmentId = readSandboxHostEnvironmentId(threadRef.environmentId);
  if (!hostEnvironmentId || hostEnvironmentId === threadRef.environmentId) {
    return false;
  }

  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const entry = catalogEntries.get(threadRef.environmentId);
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const matchedSandbox = statusData
    ? findSandboxEntryForEnvironment({
        environmentId: threadRef.environmentId,
        sandboxes: statusData.sandboxes,
        catalogEntries,
      })
    : null;
  if (
    matchedSandbox === null &&
    !isSandboxEnvironmentId(threadRef.environmentId, hostEnvironmentId)
  ) {
    return false;
  }

  const sandboxName =
    matchedSandbox?.name ??
    (entry
      ? (extractSandboxNameFromCatalogEntry(entry) ?? formatSandboxDisplayLabel(entry.target.label))
      : null);
  if (!sandboxName) {
    return false;
  }

  if (
    appAtomRegistry.get(sandboxRuntime.wakingSandboxNamesAtom).has(sandboxName) ||
    sleepingSandboxNames.has(sandboxName)
  ) {
    return false;
  }

  if (statusData?.available === true && statusData.error === null) {
    if (!matchedSandbox || matchedSandbox.status === "asleep") {
      return false;
    }
  }

  const sandboxThreads = readThreadShells().filter(
    (thread) => thread.environmentId === threadRef.environmentId,
  );
  if (
    !shouldSleepSandboxAfterSettlingThread({
      settledThreadId: threadRef.threadId,
      sandboxThreads,
      now: new Date().toISOString(),
    })
  ) {
    return false;
  }

  sleepingSandboxNames.add(sandboxName);
  const sleepPromise = runAtomCommand(
    appAtomRegistry,
    sandboxEnvironment.sleep,
    {
      environmentId: hostEnvironmentId,
      input: {
        name: sandboxName,
        ...(matchedSandbox?.profile ? { profile: matchedSandbox.profile } : {}),
      },
    },
    {
      label: "sandbox:auto-sleep-on-settle",
      reportFailure: false,
      reportDefect: false,
    },
  );
  inFlightSandboxSleeps.set(sandboxName, sleepPromise);
  try {
    const result = await sleepPromise;
    if (result._tag === "Success") {
      toastManager.add({
        type: "info",
        title: (await getMessages())(
          msg`Put sandbox ${{ sandbox: shownSandboxName(sandboxName) }} to sleep`,
        ),
      });
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: (await getMessages())(
            msg`Could not sleep ${{ sandbox: shownSandboxName(sandboxName) }}`,
          ),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), await getMessages()) ?? undefined,
        }),
      );
    }
    return false;
  } finally {
    if (inFlightSandboxSleeps.get(sandboxName) === sleepPromise) {
      inFlightSandboxSleeps.delete(sandboxName);
    }
    sleepingSandboxNames.delete(sandboxName);
  }
}

export const sandboxSleepStatesAtom = sandboxRuntime.sleepSnapshotAtom;

/**
 * Combines live connection presentations, local waking overrides, and authority-scoped sandbox
 * state into uniform per-environment and per-sandbox sleep states (`awake`, `asleep`, `waking`, `deleted`).
 */
export function useSandboxSleepStates(
  _hostEnvironmentId: EnvironmentId | null,
): SandboxSleepStateSnapshot {
  return useAtomValue(sandboxRuntime.sleepSnapshotAtom);
}

export interface WakeableSandboxTarget {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sleepState: SandboxSleepState | null;
  readonly connectionPhase: EnvironmentConnectionPresentation["phase"] | null;
}

/**
 * Resolves the wakeable sandbox metadata for a sandbox environment, or `null` if the
 * environment is not a sandbox, has no host environment, or its sandbox was deleted.
 */
export function resolveWakeableSandboxForEnvironment(
  environmentId: EnvironmentId,
): WakeableSandboxTarget | null {
  const hostEnvironmentId = readSandboxHostEnvironmentId(environmentId);
  if (!hostEnvironmentId || hostEnvironmentId === environmentId) {
    return null;
  }

  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const entry = catalogEntries.get(environmentId);
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  const liveRecord = appAtomRegistry
    .get(sandboxRuntime.discoveredSandboxesByIdAtom)
    .get(environmentId);
  const isSandbox =
    liveRecord !== undefined || isSandboxEnvironmentId(environmentId, hostEnvironmentId);
  if (!isSandbox) {
    return null;
  }

  const sandboxName =
    liveRecord?.sandbox.name ??
    appAtomRegistry
      .get(sandboxRuntime.sleepSnapshotAtom)
      .sandboxNameByEnvironmentId.get(environmentId) ??
    (entry ? extractSandboxNameFromCatalogEntry(entry) : null) ??
    (entry ? formatSandboxDisplayLabel(entry.target.label) : null);
  if (!sandboxName) {
    return null;
  }

  const rawSleepState =
    appAtomRegistry.get(sandboxRuntime.sleepSnapshotAtom).byEnvironmentId.get(environmentId) ??
    null;
  const sleepState = sleepingSandboxNames.has(sandboxName) ? "asleep" : rawSleepState;
  if (sleepState === "deleted" || sandboxRuntime.isDeletedSandboxEnvironment(environmentId)) {
    return null;
  }

  return {
    hostEnvironmentId,
    sandboxEnvironmentId: environmentId,
    sandboxName,
    sandboxProfile: liveRecord?.sandbox.profile ?? entry?.sandbox?.profile ?? null,
    sleepState,
    connectionPhase: presentation?.connection.phase ?? null,
  };
}

/**
 * Resolves wakeable sandbox metadata, awaiting sandbox status when it is not cached yet (or when
 * `refreshStatus` is requested) so relay sandboxes match even before a status query has run.
 */
export async function resolveWakeableSandboxForEnvironmentAsync(
  environmentId: EnvironmentId,
  options?: { readonly refreshStatus?: boolean },
): Promise<WakeableSandboxTarget | null> {
  const syncTarget = resolveWakeableSandboxForEnvironment(environmentId);
  const hostEnvironmentId = readSandboxHostEnvironmentId(environmentId);
  if (
    !hostEnvironmentId ||
    hostEnvironmentId === environmentId ||
    configuredControlPlaneUrl() === null
  ) {
    return syncTarget;
  }
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const hasTrustedName = entry !== undefined && extractSandboxNameFromCatalogEntry(entry) !== null;
  if (options?.refreshStatus === true) {
    invalidateSandboxStatus(hostEnvironmentId, true);
    await executeAtomQuery(
      appAtomRegistry,
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
      { reportFailure: false, reportDefect: false },
    );
    return resolveWakeableSandboxForEnvironment(environmentId);
  }
  if (statusData === null && (syncTarget === null || !hasTrustedName)) {
    await executeAtomQuery(
      appAtomRegistry,
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
      { reportFailure: false, reportDefect: false },
    );
    return resolveWakeableSandboxForEnvironment(environmentId);
  }
  return syncTarget;
}

export const isDeletedSandboxEnvironmentAtom = sandboxRuntime.isDeletedSandboxEnvironmentAtom;

const NOT_DELETED_SANDBOX_ATOM = Atom.make(false).pipe(Atom.withLabel("sandbox:is-deleted:none"));

export function isDeletedSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(isDeletedSandboxEnvironmentAtom(environmentId));
}

export function useIsDeletedSandboxEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NOT_DELETED_SANDBOX_ATOM
      : isDeletedSandboxEnvironmentAtom(environmentId),
  );
}

export function canWakeSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return resolveWakeableSandboxForEnvironment(environmentId) !== null;
}

export function readDisconnectedSandbox(environmentId: EnvironmentId) {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (entry?.target._tag === "PrimaryConnectionTarget") return null;
  const connection = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  )?.connection;
  if (connection?.phase === "connected" || isDeletedSandboxEnvironment(environmentId)) return null;
  const target = resolveWakeableSandboxForEnvironment(environmentId);
  const name = target?.sandboxName ?? (entry ? extractSandboxNameFromCatalogEntry(entry) : null);
  if (!name) return null;
  const hostEnvironmentId = target?.hostEnvironmentId ?? null;
  const canWake =
    hostEnvironmentId !== null &&
    canWakeDisconnectedSandbox(connection) &&
    (isControlPlaneSandboxHost(hostEnvironmentId)
      ? appAtomRegistry.get(controlPlaneSignedInAtom)
      : appAtomRegistry.get(sandboxEnsureCommand.permissionAtom(hostEnvironmentId)));
  return { name, hostEnvironmentId, canWake, isWaking: target?.sleepState === "waking" };
}

export async function wakeDisconnectedSandbox(environmentId: EnvironmentId, sandboxName: string) {
  const sandbox = readDisconnectedSandbox(environmentId);
  if (
    !sandbox?.canWake ||
    sandbox.name !== sandboxName ||
    sandbox.isWaking ||
    !sandbox.hostEnvironmentId
  )
    return;
  const { hostEnvironmentId } = sandbox;
  try {
    await wakeExistingSandboxEnvironment({
      hostEnvironmentId,
      sandboxName,
      sandboxEnvironmentId: environmentId,
      waitForProviders: false,
    });
  } catch (error) {
    if (isSandboxCancelledError(error)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: (await getMessages())(
          msg`Could not wake ${{ sandbox: shownSandboxName(sandboxName) }}`,
        ),
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export interface SandboxEnvironmentWakeState {
  readonly isSandbox: boolean;
  readonly sandboxName: string | null;
  readonly sleepState: SandboxSleepState | null;
  readonly canWake: boolean;
  readonly isWaking: boolean;
  readonly wake: () => Promise<void>;
}

/** Reactively resolves sandbox sleep state and a manual wake handler for any environment row. */
export function useSandboxEnvironmentWake(
  environmentId: EnvironmentId | null,
): SandboxEnvironmentWakeState {
  const hostEnvironmentId = useSandboxHostEnvironmentId();
  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const sleepStates = useSandboxSleepStates(hostEnvironmentId);
  const wakingNames = useAtomValue(sandboxRuntime.wakingSandboxNamesAtom);
  const sandboxIds = useSandboxEnvironmentIds();

  const canEnsure = useCanEnsureSandbox(hostEnvironmentId);
  const connection = useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    environmentId === null ? undefined : presentations.get(environmentId)?.connection,
  );
  const isKnownSandbox = environmentId !== null && sandboxIds.has(environmentId);
  const catalogEntry = environmentId === null ? undefined : catalogEntries.get(environmentId);
  const sandboxName =
    environmentId === null
      ? null
      : (sleepStates.sandboxNameByEnvironmentId.get(environmentId) ??
        (catalogEntry ? extractSandboxNameFromCatalogEntry(catalogEntry) : null) ??
        (isKnownSandbox ? formatSandboxDisplayLabel(catalogEntry?.target.label) : null));
  const sleepState =
    environmentId === null ? null : (sleepStates.byEnvironmentId.get(environmentId) ?? null);
  const isSandbox =
    environmentId !== null &&
    catalogEntry?.target._tag !== "PrimaryConnectionTarget" &&
    hostEnvironmentId !== environmentId &&
    (isKnownSandbox || sandboxName !== null);
  const isWaking =
    sleepState === "waking" || (sandboxName !== null && wakingNames.has(sandboxName));
  const canWake =
    isSandbox &&
    hostEnvironmentId !== null &&
    sandboxName !== null &&
    sleepState !== "deleted" &&
    canEnsure &&
    canWakeDisconnectedSandbox(connection);

  const wake = async () => {
    if (!canWake || isWaking || environmentId === null || sandboxName === null) return;
    await wakeDisconnectedSandbox(environmentId, sandboxName);
  };

  return {
    isSandbox,
    sandboxName,
    sleepState,
    canWake,
    isWaking,
    wake,
  };
}

async function connectRelayViaRuntime(input: {
  readonly environmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandbox?: SandboxCatalogMetadata;
  readonly labelPrefix: string;
  readonly fallbackErrorMessage: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const reconnectResult = await abortWithCancel(
    ensureRelayCatalogConnection({
      registry: appAtomRegistry,
      catalogValueAtom: environmentCatalog.catalogValueAtom,
      presentationsAtom: environmentPresentations.presentationsAtom,
      register: environmentCatalog.register,
      setEnabled: environmentCatalog.setEnabled,
      retryNow: environmentCatalog.retryNow,
      setSandboxMetadata: persistSandboxMetadata,
      environmentId: input.environmentId,
      sandboxName: input.sandboxName,
      sandbox: input.sandbox,
      labelPrefix: input.labelPrefix,
      signal: input.signal,
    }),
    input.signal,
  );
  if (reconnectResult && reconnectResult._tag !== "Success") {
    if (isAtomCommandInterrupted(reconnectResult) || input.signal?.aborted) {
      throw new SandboxCancelledError({});
    }
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(reconnectResult), await getMessages()) ??
        input.fallbackErrorMessage,
    );
  }
}

function collectNonSandboxConnectedConfigs(excludeEnvironmentId: EnvironmentId) {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const configs: Array<
    NonNullable<Atom.Type<ReturnType<typeof serverEnvironment.configValueAtom>>>
  > = [];
  for (const [envId, presentation] of presentations) {
    if (envId === excludeEnvironmentId) continue;
    if (presentation.connection.phase !== "connected") continue;
    if (isSandboxCatalogEntry(presentation.entry)) continue;
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(envId));
    if (config !== null) configs.push(config);
  }
  return configs;
}

async function syncInheritedSandboxSettings(input: {
  readonly sourceEnvironmentId?: EnvironmentId | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const { sourceEnvironmentId, sandboxEnvironmentId, signal } = input;
  if (sourceEnvironmentId === sandboxEnvironmentId) return;
  const sandboxConfig = appAtomRegistry.get(
    serverEnvironment.configValueAtom(sandboxEnvironmentId),
  );
  const sourceConfig =
    sourceEnvironmentId && !isControlPlaneSandboxHost(sourceEnvironmentId)
      ? appAtomRegistry.get(serverEnvironment.configValueAtom(sourceEnvironmentId))
      : null;
  const patch = inheritedSandboxServerSettingsPatch({
    source: sourceConfig,
    ...(sourceConfig === null
      ? { fallbackSources: collectNonSandboxConnectedConfigs(sandboxEnvironmentId) }
      : {}),
    sandbox: sandboxConfig,
  });
  if (!patch) return;
  if (!appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(sandboxEnvironmentId))) {
    return;
  }
  const result = await abortWithCancel(
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId: sandboxEnvironmentId, input: { patch } },
      { label: "sandbox:sync-settings", reportFailure: false, reportDefect: false },
    ),
    signal,
  );
  if (result._tag === "Failure" && (isAtomCommandInterrupted(result) || signal?.aborted)) {
    throw new SandboxCancelledError({});
  }
}

async function runWakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly onStage?: (stage: "ensuring" | "connecting", label: string) => void;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { hostEnvironmentId, sandboxName, sandboxEnvironmentId, onEvent, onStage, signal } = input;
  throwIfAborted(signal);
  const pendingSleep = inFlightSandboxSleeps.get(sandboxName);
  if (pendingSleep) {
    await abortWithCancel(
      pendingSleep.catch(() => undefined),
      signal,
    );
  }
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const matchedSandbox = statusData
    ? findSandboxEntryForEnvironment({
        environmentId: sandboxEnvironmentId,
        sandboxes: statusData.sandboxes,
        catalogEntries,
        knownSandboxName: sandboxName,
      })
    : null;
  const sandboxProfile =
    input.sandboxProfile ??
    matchedSandbox?.profile ??
    statusData?.sandboxes.find((candidate) => candidate.name === sandboxName)?.profile ??
    null;
  onStage?.(
    "ensuring",
    (await getMessages())(msg`Waking sandbox ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );
  const ensureEvent = await streamSandboxEnsure({
    environmentId: hostEnvironmentId,
    rpcInput: {
      mode: "existing",
      name: sandboxName,
      ...(sandboxProfile ? { profile: sandboxProfile } : {}),
    },
    ...(onEvent ? { onEvent } : {}),
    ...(signal ? { signal } : {}),
  });
  throwIfAborted(signal);

  onStage?.(
    "connecting",
    (await getMessages())(msg`Reconnecting to ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );
  throwIfAborted(signal);

  let didRelayWake = false;
  const authority = authorityForHost(hostEnvironmentId);
  const wakeMetadata: SandboxCatalogMetadata = {
    ...(authority ? { authority } : {}),
    sandboxName,
    ...(sandboxProfile ? { profile: sandboxProfile } : {}),
    ...(matchedSandbox?.repo ? { repo: matchedSandbox.repo } : {}),
    ...(ensureEvent.connection?.sandboxWorkdir
      ? { workspaceRoot: ensureEvent.connection.sandboxWorkdir }
      : {}),
    lifecycle: "awake",
  };
  if (ensureEvent.connection?.kind === "relay") {
    await connectRelayViaRuntime({
      environmentId:
        (ensureEvent.connection.environmentId as EnvironmentId | undefined) ?? sandboxEnvironmentId,
      sandboxName,
      sandbox: wakeMetadata,
      labelPrefix: "sandbox:wake",
      fallbackErrorMessage: (await getMessages())(
        msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
      ),
      signal,
    });
    didRelayWake = true;
  } else {
    const currentPhase = appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(sandboxEnvironmentId)?.connection.phase;
    if (currentPhase !== "connected") {
      if (ensureEvent.connection?.kind === "pairing") {
        const pairResult = await abortWithCancel(
          runAtomCommand(
            appAtomRegistry,
            connectPairing,
            {
              pairingUrl: ensureEvent.connection.pairingUrl,
              expectedEnvironmentId: sandboxEnvironmentId,
            },
            { label: connectPairing.label, reportFailure: false, reportDefect: true },
          ),
          signal,
        );
        if (pairResult._tag !== "Success") {
          if (isAtomCommandInterrupted(pairResult) || signal?.aborted) {
            throw new SandboxCancelledError({});
          }
          throw new Error(
            thrownErrorMessage(squashAtomCommandFailure(pairResult), await getMessages()) ??
              (await getMessages())(
                msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
              ),
          );
        }
      } else {
        const entry = appAtomRegistry
          .get(environmentCatalog.catalogValueAtom)
          .entries.get(sandboxEnvironmentId);
        if (entry) {
          const reconnectResult = await abortWithCancel(
            reconnectCatalogEntry({
              registry: appAtomRegistry,
              entry,
              presentationsAtom: environmentPresentations.presentationsAtom,
              setEnabled: environmentCatalog.setEnabled,
              retryNow: environmentCatalog.retryNow,
              environmentId: sandboxEnvironmentId,
              labelPrefix: "sandbox:wake",
              signal,
            }),
            signal,
          );
          if (reconnectResult && reconnectResult._tag !== "Success") {
            if (isAtomCommandInterrupted(reconnectResult) || signal?.aborted) {
              throw new SandboxCancelledError({});
            }
            throw new Error(
              thrownErrorMessage(squashAtomCommandFailure(reconnectResult), await getMessages()) ??
                (await getMessages())(
                  msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
                ),
            );
          }
        } else if (
          ensureEvent.connection?.kind === "ssh" &&
          typeof window !== "undefined" &&
          window.desktopBridge
        ) {
          const target = await abortWithCancel(
            window.desktopBridge.resolveSshHost(ensureEvent.connection.sshHost),
            signal,
          );
          throwIfAborted(signal);
          const sshResult = await abortWithCancel(
            runAtomCommand(
              appAtomRegistry,
              connectSshEnvironment,
              { target, label: sandboxName, expectedEnvironmentId: sandboxEnvironmentId },
              { label: connectSshEnvironment.label, reportFailure: false, reportDefect: true },
            ),
            signal,
          );
          if (sshResult._tag !== "Success") {
            if (isAtomCommandInterrupted(sshResult) || signal?.aborted) {
              throw new SandboxCancelledError({});
            }
            throw new Error(
              thrownErrorMessage(squashAtomCommandFailure(sshResult), await getMessages()) ??
                (await getMessages())(
                  msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
                ),
            );
          }
        } else {
          throw new Error(
            (await getMessages())(
              msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
            ),
          );
        }
      }
    }
  }

  const readyAtom = createSandboxReadyAtom({
    environmentId: sandboxEnvironmentId,
    presentationsAtom: environmentPresentations.presentationsAtom,
    requireConnectedPhase: true,
    shellStatusAtom: environmentShell.statusAtom(sandboxEnvironmentId),
    shellStateValueAtom: environmentShell.stateValueAtom(sandboxEnvironmentId),
    serverConfigValueAtom: serverEnvironment.configValueAtom(sandboxEnvironmentId),
    sessionStateAtom: environmentSession.sessionStateAtom(sandboxEnvironmentId),
    sessionHasScope,
    operateScope: AuthOrchestrationOperateScope,
    label: `sandbox:wake-ready:${sandboxEnvironmentId}`,
  });

  const becameReady = await abortWithCancel(
    waitForBooleanAtom(appAtomRegistry, readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS, signal),
    signal,
  );
  if (!becameReady) {
    throw new Error(
      (await getMessages())(
        msg`Timed out waiting for ${{ sandbox: shownSandboxName(sandboxName) }} to wake and reconnect.`,
      ),
    );
  }

  recordSandboxEnvironmentId(sandboxEnvironmentId, sandboxName, wakeMetadata);
  await syncInheritedSandboxSettings({
    sourceEnvironmentId: hostEnvironmentId,
    sandboxEnvironmentId,
    signal,
  });
  if (didRelayWake) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "sandbox:wake:relay-discovery-refresh",
      reportFailure: false,
      reportDefect: false,
    }).catch(() => undefined);
  }
  invalidateSandboxStatus(hostEnvironmentId, true);
}

/**
 * Wakes an existing sleeping sandbox via `sbx ensure` and reconnects its registered client
 * environment until the orchestration session is operable again. Concurrent callers for the
 * same sandbox environment share the in-flight wake.
 */
export async function wakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly waitForProviders?: boolean | undefined;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly onStage?: (stage: "ensuring" | "connecting", label: string) => void;
  readonly signal?: AbortSignal;
}): Promise<void> {
  throwIfAborted(input.signal);
  try {
    await sandboxRuntime.runSingleFlightWake({
      environmentId: input.sandboxEnvironmentId,
      sandboxName: input.sandboxName,
      signal: input.signal,
      onEvent: input.onEvent,
      onStage: input.onStage,
      run: ({ signal, onEvent, onStage }) =>
        runWakeExistingSandboxEnvironment({
          hostEnvironmentId: input.hostEnvironmentId,
          sandboxName: input.sandboxName,
          sandboxProfile: input.sandboxProfile,
          sandboxEnvironmentId: input.sandboxEnvironmentId,
          signal,
          onEvent,
          onStage,
        }),
    });
  } catch (error) {
    if (input.signal?.aborted) {
      throw new SandboxCancelledError({});
    }
    throw error;
  }
  if (input.waitForProviders !== false) {
    await waitForSandboxProvidersSettled(input.sandboxEnvironmentId, input.signal).catch(
      (error) => {
        if (isSandboxCancelledError(error) || input.signal?.aborted) {
          throw error;
        }
        return [];
      },
    );
  }
}

export async function waitForSandboxProvidersSettled(
  environmentId: EnvironmentId,
  signal?: AbortSignal,
  preferred?: {
    readonly preferredSelection?: ModelSelection;
    readonly preferredDriver?: ProviderDriverKind;
  },
): Promise<ReadonlyArray<ServerProvider>> {
  const providersAtom = Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.providers ?? [],
  ).pipe(Atom.withLabel(`sandbox:providers-settled:${environmentId}`));

  await abortWithCancel(
    waitForAtomValue({
      registry: appAtomRegistry,
      atom: providersAtom,
      predicate: (providers) => areSandboxProvidersSettled(providers, preferred),
      timeoutMs: SANDBOX_PROVIDER_SETTLE_TIMEOUT_MS,
    }),
    signal,
  );
  return readEnvironmentProviders(environmentId) ?? [];
}

export interface PreparedSandboxWorkspace {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly sandboxName: string;
  readonly sandboxWorkdir: string;
}

export async function tryReuseConnectedSandboxWorkspace(input: {
  readonly sandboxName: string;
  readonly s3EnvironmentId?: EnvironmentId | null;
  readonly sshHost?: string | null;
  readonly sourceEnvironmentId?: EnvironmentId | null;
  readonly sourceProject?: EnvironmentProject | null;
  readonly repoUrl?: string | undefined;
  readonly signal?: AbortSignal;
}): Promise<PreparedSandboxWorkspace | null> {
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const statusData = input.sourceEnvironmentId
    ? selectEnvironmentQueryData(
        appAtomRegistry.get(
          sandboxEnvironment.status({
            environmentId: input.sourceEnvironmentId,
            input: EMPTY_SANDBOX_STATUS_INPUT,
          }),
        ),
      )
    : null;
  const cachedSandbox =
    statusData?.sandboxes.find((candidate) => candidate.name === input.sandboxName) ?? null;
  const sshHost =
    input.sshHost === undefined
      ? (cachedSandbox?.sshHost ?? `sbx-${input.sandboxName}`)
      : input.sshHost;
  const s3EnvironmentId = input.s3EnvironmentId ?? cachedSandbox?.s3EnvironmentId ?? null;
  let environmentId = matchSandboxConnectedEnvironment(
    {
      name: input.sandboxName,
      sshHost,
      environmentId: cachedSandbox?.environmentId ?? null,
      s3EnvironmentId,
      profile: cachedSandbox?.profile ?? null,
    },
    catalogEntries,
  );
  if (environmentId === null) return null;

  const isLive =
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
    Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null;
  if (!isLive) return null;

  recordSandboxEnvironmentId(environmentId, input.sandboxName);

  const liveProjects = readProjects().filter(
    (project) =>
      project.environmentId === environmentId && project.archivedAt == null && !project.isScratch,
  );
  if (liveProjects.length === 0) return null;

  const groupingSettings = selectProjectGroupingSettings(getClientSettings());
  const sourceLogicalKey = input.sourceProject
    ? deriveLogicalProjectKeyFromSettings(input.sourceProject, groupingSettings)
    : null;
  const targetRepoUrl =
    input.repoUrl ??
    input.sourceProject?.repositoryIdentity?.origin?.remoteUrl ??
    input.sourceProject?.repositoryIdentity?.locator.remoteUrl ??
    input.sourceProject?.repositoryIdentity?.webUrl;

  const matchedProject =
    (sourceLogicalKey
      ? liveProjects.find(
          (candidate) =>
            deriveLogicalProjectKeyFromSettings(candidate, groupingSettings) === sourceLogicalKey,
        )
      : undefined) ??
    (targetRepoUrl
      ? liveProjects.find((candidate) => {
          const candidateRepo =
            candidate.repositoryIdentity?.origin?.remoteUrl ??
            candidate.repositoryIdentity?.locator.remoteUrl ??
            candidate.repositoryIdentity?.webUrl;
          return repoMatchesSandbox(candidateRepo, targetRepoUrl);
        })
      : undefined) ??
    liveProjects.find((candidate) => candidate.workspaceRoot.startsWith("/work")) ??
    liveProjects[0];

  if (!matchedProject) return null;

  await Promise.all([
    abortWithCancel(
      linkSandboxProjectToSourceProject({
        sourceProject: input.sourceProject,
        environmentId,
        workspaceRoot: matchedProject.workspaceRoot,
      }),
      input.signal,
    ),
    syncInheritedSandboxSettings({
      sourceEnvironmentId: input.sourceEnvironmentId,
      sandboxEnvironmentId: environmentId,
      signal: input.signal,
    }),
  ]);

  return {
    environmentId,
    project: matchedProject,
    sandboxName: input.sandboxName,
    sandboxWorkdir: matchedProject.workspaceRoot,
  };
}

export async function connectAndPrepareSandboxEnvironment(
  input: ConnectSandboxEnvironmentInput,
): Promise<PreparedSandboxWorkspace> {
  const { connection, sandboxName, signal, onStage } = input;
  throwIfAborted(signal);

  onStage?.(
    "connecting",
    (await getMessages())(msg`Connecting to ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );

  let environmentId = findReusableEnvironmentForConnection(connection, sandboxName);
  let didRelayConnect = false;
  const connectAuthority = authorityForHost(input.sourceEnvironmentId ?? null);
  const connectMetadata: SandboxCatalogMetadata = {
    ...(connectAuthority ? { authority: connectAuthority } : {}),
    sandboxName,
    workspaceRoot: connection.sandboxWorkdir,
    lifecycle: "awake",
  };
  if (environmentId === null) {
    if (connection.kind === "relay") {
      // Made by a control plane and linked to this S3 account: reached through S3 Connect.
      const targetEnvironmentId = connection.environmentId as EnvironmentId;
      await connectRelayViaRuntime({
        environmentId: targetEnvironmentId,
        sandboxName,
        sandbox: connectMetadata,
        labelPrefix: "sandbox:connect-relay",
        fallbackErrorMessage: (await getMessages())(
          msg("Could not connect to the sandbox through S3 Connect."),
        ),
        signal,
      });
      environmentId = targetEnvironmentId;
      didRelayConnect = true;
    } else if (connection.kind === "pairing") {
      const pairResult = await abortWithCancel(
        runAtomCommand(
          appAtomRegistry,
          connectPairing,
          { pairingUrl: connection.pairingUrl },
          { label: connectPairing.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (pairResult._tag !== "Success") {
        if (isAtomCommandInterrupted(pairResult) || signal?.aborted) {
          throw new SandboxCancelledError({});
        }
        throw new Error(
          thrownErrorMessage(squashAtomCommandFailure(pairResult), await getMessages()) ??
            (await getMessages())(msg("Could not pair with sandbox S3 server.")),
        );
      }
      environmentId = pairResult.value;
    } else {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (!bridge) {
        throw new Error(
          (await getMessages())(
            msg("Direct SSH sandbox connections require the S3 desktop app or host SSH bridge."),
          ),
        );
      }
      const target = await abortWithCancel(bridge.resolveSshHost(connection.sshHost), signal);
      throwIfAborted(signal);
      const sshResult = await abortWithCancel(
        runAtomCommand(
          appAtomRegistry,
          connectSshEnvironment,
          { target, label: sandboxName },
          { label: connectSshEnvironment.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (sshResult._tag !== "Success") {
        if (isAtomCommandInterrupted(sshResult) || signal?.aborted) {
          throw new SandboxCancelledError({});
        }
        throw new Error(
          thrownErrorMessage(squashAtomCommandFailure(sshResult), await getMessages()) ??
            (await getMessages())(msg("Could not connect to sandbox over SSH.")),
        );
      }
      environmentId = sshResult.value;
    }
  }

  recordSandboxEnvironmentId(environmentId, sandboxName, connectMetadata);
  throwIfAborted(signal);

  const readyAtom = createSandboxReadyAtom({
    environmentId,
    shellStatusAtom: environmentShell.statusAtom(environmentId),
    shellStateValueAtom: environmentShell.stateValueAtom(environmentId),
    serverConfigValueAtom: serverEnvironment.configValueAtom(environmentId),
    sessionStateAtom: environmentSession.sessionStateAtom(environmentId),
    sessionHasScope,
    operateScope: AuthOrchestrationOperateScope,
    label: `sandbox:env-ready:${environmentId}`,
  });

  const becameReady = await abortWithCancel(
    waitForBooleanAtom(appAtomRegistry, readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS, signal),
    signal,
  );
  if (!becameReady) {
    throw new Error(
      (await getMessages())(
        msg`Timed out waiting for ${{ sandbox: shownSandboxName(sandboxName) }} to finish syncing with S3 Code.`,
      ),
    );
  }
  if (didRelayConnect) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "sandbox:relay-discovery-refresh",
      reportFailure: false,
      reportDefect: false,
    }).catch(() => undefined);
  }

  throwIfAborted(signal);
  await syncInheritedSandboxSettings({
    sourceEnvironmentId: input.sourceEnvironmentId,
    sandboxEnvironmentId: environmentId,
    signal,
  });

  throwIfAborted(signal);
  onStage?.(
    "opening_project",
    (await getMessages())(msg`Opening workspace in ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );

  const normalizedWorkdir = normalizeWorkspaceRoot(connection.sandboxWorkdir);
  const existingProject = readProjects().find(
    (project) =>
      project.environmentId === environmentId &&
      normalizeWorkspaceRoot(project.workspaceRoot) === normalizedWorkdir,
  );
  if (existingProject) {
    await abortWithCancel(
      linkSandboxProjectToSourceProject({
        sourceProject: input.sourceProject,
        environmentId,
        workspaceRoot: existingProject.workspaceRoot,
      }),
      signal,
    );
    if (input.sourceEnvironmentId) {
      invalidateSandboxStatus(input.sourceEnvironmentId, false);
    }
    return {
      environmentId,
      project: existingProject,
      sandboxName,
      sandboxWorkdir: connection.sandboxWorkdir,
    };
  }

  const projectId = newProjectId();
  const title = projectTitleFromWorkdir(
    connection.sandboxWorkdir,
    input.sourceProject?.title ?? sandboxName,
  );
  const [, createResult] = await Promise.all([
    abortWithCancel(
      linkSandboxProjectToSourceProject({
        sourceProject: input.sourceProject,
        environmentId,
        workspaceRoot: connection.sandboxWorkdir,
      }),
      signal,
    ),
    abortWithCancel(
      runAtomCommand(
        appAtomRegistry,
        projectEnvironment.create,
        {
          environmentId,
          input: {
            projectId,
            title,
            workspaceRoot: connection.sandboxWorkdir,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: null,
          },
        },
        {
          label: projectEnvironment.create.label,
          reportFailure: false,
          reportDefect: true,
        },
      ),
      signal,
    ),
  ]);

  if (createResult._tag !== "Success") {
    const raceWinner = readProjects().find(
      (project) =>
        project.environmentId === environmentId &&
        normalizeWorkspaceRoot(project.workspaceRoot) === normalizedWorkdir,
    );
    if (raceWinner) {
      if (input.sourceEnvironmentId) {
        invalidateSandboxStatus(input.sourceEnvironmentId, false);
      }
      return {
        environmentId,
        project: raceWinner,
        sandboxName,
        sandboxWorkdir: connection.sandboxWorkdir,
      };
    }
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(createResult), await getMessages()) ??
        (await getMessages())(msg("Could not open workspace inside sandbox.")),
    );
  }

  const project = await abortWithCancel(
    waitForProject(scopeProjectRef(environmentId, projectId), SANDBOX_PROJECT_WAIT_TIMEOUT_MS),
    signal,
  );

  if (input.sourceEnvironmentId) {
    invalidateSandboxStatus(input.sourceEnvironmentId, false);
  }

  return {
    environmentId,
    project,
    sandboxName,
    sandboxWorkdir: connection.sandboxWorkdir,
  };
}

function sandboxConnectionPruneOptions() {
  const hostEnvironmentId = appAtomRegistry.get(sandboxHostEnvironmentIdAtom);
  return {
    retentionDays: getClientSettings().sandboxConnectionRetentionDays,
    isGone: sandboxRuntime.isDeletedSandboxEnvironment,
    isAsleep: sandboxRuntime.isAsleepSandboxEnvironment,
    hasLocalThreads: (environmentId: EnvironmentId) => localThreadCount(environmentId) > 0,
    ...(hostEnvironmentId === null || isControlPlaneSandboxHost(hostEnvironmentId)
      ? {}
      : { keep: new Set([hostEnvironmentId]) }),
  };
}

/** Removes deleted and old sandbox connections now, pausing deleted ones that hold threads. */
function pruneSandboxConnectionsNow(): void {
  void runAtomCommand(
    appAtomRegistry,
    environmentCatalog.pruneStaleSandboxConnections,
    sandboxConnectionPruneOptions(),
    { reportFailure: false, reportDefect: false },
  );
}

/** Removes this device's sandbox connections older than the setting, for the page's life. */
export function startOldSandboxConnectionPruning(): () => void {
  let retentionDays = getClientSettings().sandboxConnectionRetentionDays;
  let asleepIds = appAtomRegistry.get(sandboxRuntime.asleepSandboxIdsAtom);
  return startSandboxConnectionPruning({
    registry: appAtomRegistry,
    command: environmentCatalog.pruneStaleSandboxConnections,
    options: sandboxConnectionPruneOptions,
    subscribe: (onChange) => {
      const stopSettings = subscribeClientSettings(() => {
        const next = getClientSettings().sandboxConnectionRetentionDays;
        if (next === retentionDays) return;
        retentionDays = next;
        onChange();
      });
      const stopAsleep = appAtomRegistry.subscribe(sandboxRuntime.asleepSandboxIdsAtom, (next) => {
        if (next === asleepIds) return;
        asleepIds = next;
        onChange();
      });
      return () => {
        stopSettings();
        stopAsleep();
      };
    },
  });
}
