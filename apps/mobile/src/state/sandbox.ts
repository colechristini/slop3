import { type ConnectionCatalogEntry } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { buildProjectCreateCommand } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { matchSandboxModel } from "@t3tools/client-runtime/multiple-models";
import { startSandboxConnectionPruning } from "@t3tools/client-runtime/state/connections";
import {
  createDirectControlPlaneAtoms,
  createSandboxEnvironmentAtoms,
  normalizeSandboxControlPlaneUrl,
} from "@t3tools/client-runtime/state/sandbox";
import {
  findCatalogEnvironmentForSandboxConnection,
  inheritedSandboxServerSettingsPatch,
  isSandboxCatalogEntry,
  matchSandboxConnectedEnvironment,
  normalizeSandboxAuthority,
} from "@t3tools/client-runtime/state/sandbox-logic";
import {
  createSandboxReadyAtom,
  createSandboxRuntime,
  ensureRelayCatalogConnection,
  normalizeWorkspaceRoot,
  projectTitleFromWorkdir,
  raceWithAbort,
  reconnectCatalogEntry,
  waitForBooleanAtom,
} from "@t3tools/client-runtime/state/sandbox-runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS } from "@t3tools/contracts/settings";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  sandboxCanonicalEnvironmentId,
  type SandboxAuthority,
  type SandboxCatalogMetadata,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxControlPlaneSignInState,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEntry,
  SandboxOperationError,
  type SandboxStatusResult,
} from "@t3tools/contracts/sandbox";
import type { ControlPlaneFetch } from "@t3tools/shared/sandbox/controlPlane";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { fetch as expoFetch, type FetchRequestInit } from "expo/fetch";
import { type M, getMessages, msg } from "gt-react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectPairingUrl } from "../connection/onboarding";
import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { waitForProject } from "./entities";
import { mobilePreferencesAtom, sandboxDisplayName, saveMobilePreferences } from "./preferences";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { createSandboxOperations, sandboxOperationAtom } from "./sandbox-operation";
import { controlPlaneSignIns } from "./sandboxControlPlaneSignIn";
import { environmentProjects, projectEnvironment } from "./projects";
import { relayEnvironmentDiscovery } from "./relay";
import { environmentPresentations } from "./presentation";
import { CONTROL_PLANE_SANDBOX_HOST, isControlPlaneSandboxHost } from "./sandbox-host";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_PROJECT_WAIT_TIMEOUT_MS = 15_000;
const CONNECT_ALL_CONCURRENCY = 3;

function savedPreferences() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value : {};
}

/** The control plane's address as saved: what the direct atoms are read again for. */
const controlPlaneUrlAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return normalizeSandboxControlPlaneUrl(
    AsyncResult.isSuccess(preferences) ? preferences.value.sandboxControlPlaneUrl : undefined,
  );
}).pipe(Atom.withLabel("sandbox:control-plane-url"));

const controlPlaneAccountRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:control-plane-account-revision"),
);

/** Whether this device is signed in to the control plane set in Settings, and as whom. */
export const controlPlaneAccountAtom = Atom.make((get) => {
  get(controlPlaneAccountRevisionAtom);
  const url = get(controlPlaneUrlAtom);
  return Effect.promise((): Promise<SandboxControlPlaneSignInState | null> =>
    url === null ? Promise.resolve(null) : controlPlaneSignIns.state(url).catch(() => null),
  );
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-account"));

/** Whether this device is signed in to the control plane set in Settings. */
export const controlPlaneSignedInAtom = Atom.make((get) => {
  const account = get(controlPlaneAccountAtom);
  return AsyncResult.isSuccess(account) && account.value?.signedIn === true;
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-signed-in"));

function controlPlaneAccountChanged(): void {
  appAtomRegistry.update(controlPlaneAccountRevisionAtom, (revision) => revision + 1);
  // What was read without a sign-in, or as another person, is not this one's.
  invalidateDirectSandboxStatus();
}

/**
 * Signs this device in to the control plane set in Settings, at the issuer it names: `onCode`
 * gets the code to check, the issuer's page is opened, and this waits until it is approved.
 */
export async function signInToControlPlane(options: {
  readonly onCode: (code: string, verificationUri: string) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxControlPlaneSignInState> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Sandboxes first.")),
    });
  }
  const pending = await controlPlaneSignIns.start(url);
  options.onCode(pending.userCode, pending.verificationUri);
  await tryOpenExternalUrl(pending.verificationUri, "provider-auth");
  const state = await controlPlaneSignIns.finish(pending, options.signal);
  controlPlaneAccountChanged();
  void syncControlPlaneS3ConnectAccount();
  return state;
}

let s3ConnectAccountEmail: string | null = null;

/** The signed-in S3 Connect account's email: set by the S3 account service, null when signed out. */
export function setS3ConnectAccountEmail(email: string | null): void {
  s3ConnectAccountEmail = email;
}

/**
 * Sets the S3 Connect account in each of the control plane's profiles to the signed-in S3
 * account's email, where it is the person's own to set, so the sandboxes they make appear in
 * their S3 Connect. Only with this device's own sign-in to the control plane; quiet otherwise.
 */
export async function syncControlPlaneS3ConnectAccount(): Promise<void> {
  const email = s3ConnectAccountEmail;
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (email === null || url === null) return;
  try {
    const controlPlane = await controlPlaneSignIns.controlPlane(url);
    if (!controlPlane) return;
    await ControlPlaneSandboxes.syncS3ConnectAccountDirect(controlPlane, email, {
      fetch: controlPlaneFetch,
    });
  } catch (cause) {
    console.warn("Could not set the S3 Connect account on the control plane.", cause);
  }
}

export async function signOutOfControlPlane(): Promise<void> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url !== null) await controlPlaneSignIns.signOut(url);
  controlPlaneAccountChanged();
}

/**
 * What a sandbox request to a host's server carries to use the control plane set in Settings:
 * this device's sign-in, or (without one) only the address, for the server's own sign-in.
 */
function authorityForHost(hostEnvironmentId: EnvironmentId | null): SandboxAuthority | null {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (isControlPlaneSandboxHost(hostEnvironmentId) || url !== null) {
    return url !== null ? normalizeSandboxAuthority({ kind: "control-plane", url }) : null;
  }
  return hostEnvironmentId !== null ? { kind: "host-environment", hostEnvironmentId } : null;
}

const isShellHydrated = (id: EnvironmentId) =>
  typeof environmentShell.stateAtom !== "function" ||
  !AsyncResult.isInitial(appAtomRegistry.get(environmentShell.stateAtom(id)));

const persistSandboxMetadata = async (
  environmentId: EnvironmentId,
  sandbox: SandboxCatalogMetadata | null,
): Promise<void> => {
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.setSandboxMetadata,
    { environmentId, sandbox },
    { label: "sandbox:set-metadata", reportFailure: false, reportDefect: false },
  );
};

const removeSandboxEnvironment = async (environmentId: EnvironmentId): Promise<void> => {
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.remove,
    { environmentId, recordRemoval: false },
    {
      label: "sandbox:forget-environment",
      reportFailure: false,
      reportDefect: false,
    },
  );
};

const relayDiscoveryStateViewAtom = Atom.make((get) =>
  relayEnvironmentDiscovery.stateValueAtom ? get(relayEnvironmentDiscovery.stateValueAtom) : null,
).pipe(Atom.withLabel("sandbox:relay-discovery-view"));

const sandboxRuntime = createSandboxRuntime({
  registry: appAtomRegistry,
  labelPrefix: "mobile-sandbox",
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  relayDiscoveryStateAtom: relayDiscoveryStateViewAtom,
  isShellHydrated,
  localThreadCount,
  setSandboxMetadata: persistSandboxMetadata,
  removeEnvironment: removeSandboxEnvironment,
  onDeletedRetained: () => {
    pruneSandboxConnectionsNow();
  },
});

export const liveSandboxNamesByEnvironmentIdAtom = sandboxRuntime.sandboxNamesByEnvironmentIdAtom;
export const liveSandboxProfilesByEnvironmentIdAtom =
  sandboxRuntime.sandboxProfilesByEnvironmentIdAtom;
export const liveSandboxSleepStatusByEnvironmentIdAtom =
  sandboxRuntime.sandboxLifecycleStatusByEnvironmentIdAtom;
export const liveSandboxSleepThreadsByEnvironmentIdAtom =
  sandboxRuntime.sandboxSleepThreadsByEnvironmentIdAtom;

function reconcileSandboxStatus(
  status: SandboxStatusResult,
  hostEnvironmentId: EnvironmentId | null,
): void {
  const authority = authorityForHost(hostEnvironmentId);
  if (authority === null) return;
  sandboxRuntime.reconcileStatus(authority, status);
}

async function controlPlaneForRequest(): Promise<SandboxControlPlane | undefined> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) return undefined;
  return (await controlPlaneSignIns.controlPlane(url).catch(() => null)) ?? { url };
}

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: controlPlaneForRequest,
  onStatus: (result, hostEnvironmentId) => reconcileSandboxStatus(result, hostEnvironmentId),
});

// Direct mode: with a control plane set, this device asks it itself (the same requests an S3
// Code server would make), so sandboxes work with no computer online. The sandbox "host" is then
// `CONTROL_PLANE_SANDBOX_HOST`; the functions below take either it or a real environment.

/** expo/fetch: unlike the global fetch in React Native, it streams a response's body. */
const controlPlaneFetch: ControlPlaneFetch = (url, init) =>
  expoFetch(url, init as FetchRequestInit) as unknown as Promise<Response>;

/** The control plane set in Settings, with this device's sign-in: a failure without either. */
async function requireControlPlane(): Promise<SandboxControlPlane> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Sandboxes to manage sandboxes from here.")),
    });
  }
  const controlPlane = await controlPlaneSignIns.controlPlane(url).catch(() => null);
  if (!controlPlane) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg`Sign in to the control plane at ${{ url }} to manage sandboxes from here.`),
    });
  }
  return controlPlane;
}

const directControlPlane = createDirectControlPlaneAtoms({
  registry: appAtomRegistry,
  hostAtoms: sandboxEnvironment,
  urlAtom: controlPlaneUrlAtom,
  signedInAtom: controlPlaneSignedInAtom,
  requireControlPlane,
  fetch: controlPlaneFetch,
  readCurrentOwner: async (url) => {
    const signIn = await controlPlaneSignIns.state(url).catch(() => null);
    return signIn?.person?.trim() || signIn?.email?.trim() || null;
  },
  onStatus: (result) => reconcileSandboxStatus(result, CONTROL_PLANE_SANDBOX_HOST),
  labelPrefix: "sandbox",
});

const invalidateDirectSandboxStatus = directControlPlane.invalidateDirectStatus;

/** The sandboxes and profiles a host lists: the control plane's own in direct mode. */
export const sandboxStatusAtom = directControlPlane.statusAtom;

/** A profile's settings, as the control plane keeps them, through a host or directly. */
export const sandboxProfileSettingsAtom = directControlPlane.profileSettingsAtom;

/** Who may sign in to the control plane, through a host or directly. */
export const sandboxTeamAtom = directControlPlane.teamAtom;

/** What can be done to sandboxes through a host, or the control plane in direct mode. */
export const sandboxHostCommands = directControlPlane.commands;

/**
 * Of these environments, in the order they are tried as hosts, the leading ones whose server
 * failed its sandbox status request. It stops at the first that did not, so later ones are
 * never asked.
 */
export const failedSandboxHostsAtom = Atom.family((orderedEnvironmentIds: string) =>
  Atom.make((get) => {
    const failed: EnvironmentId[] = [];
    for (const environmentId of orderedEnvironmentIds.split("\n").filter(Boolean)) {
      const id = environmentId as EnvironmentId;
      if (get(sandboxEnvironment.status({ environmentId: id, input: {} }))._tag !== "Failure") {
        break;
      }
      failed.push(id);
    }
    return failed;
  }),
);

export function invalidateSandboxStatus(environmentId: EnvironmentId, forceRefresh = false): void {
  directControlPlane.invalidateStatus(environmentId, forceRefresh);
}

class SandboxCancelled extends Schema.TaggedError<SandboxCancelled>()("SandboxCancelled", {}) {}
const isSandboxCancelled = Schema.is(SandboxCancelled);

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new SandboxCancelled({});
}

function abortWithCancel<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return raceWithAbort(promise, signal, () => new SandboxCancelled({}));
}

function commandFailureMessage(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
  m: M,
): string {
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? fallback;
}

/** The last event of a sandbox stream that reached `ready`, or a thrown reason it did not. */
function settleSandboxStream<Event extends { readonly stage: string; readonly message: string }>(
  result: AtomCommandResult<Option.Option<Event>, unknown>,
  input: {
    readonly signal: AbortSignal | undefined;
    readonly ready: Event | null;
    readonly last: Event | null;
    readonly failed: string;
    readonly incomplete: string;
  },
  m: M,
): Event {
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) throw new SandboxCancelled({});
    throw new Error(commandFailureMessage(result, input.failed, m));
  }
  const event = input.ready ?? Option.getOrUndefined(result.value) ?? input.last;
  if (!event) throw new Error(input.incomplete);
  if (event.stage === "error") {
    throw new Error((event as { readonly error?: string }).error ?? event.message);
  }
  if (input.ready === null) throw new Error(input.incomplete);
  return event;
}

export async function streamSandboxEnsure(input: {
  readonly environmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent & { readonly connection: SandboxConnectionInfo }> {
  throwIfAborted(input.signal);
  const rpcInput =
    input.rpcInput.mode === "new"
      ? { nameStyle: savedPreferences().sandboxNameStyle, ...input.rpcInput }
      : input.rpcInput;
  if (isControlPlaneSandboxHost(input.environmentId)) return ensureDirectly({ ...input, rpcInput });
  let ready: SandboxEnsureEvent | null = null;
  let last: SandboxEnsureEvent | null = null;
  const controlPlane = await controlPlaneForRequest();
  const result = await runAtomCommand(
    appAtomRegistry,
    sandboxEnvironment.ensure,
    {
      environmentId: input.environmentId,
      input: {
        ...rpcInput,
        ...(!controlPlane && input.rpcInput.preferServerSshBridge === undefined
          ? { preferServerSshBridge: true }
          : {}),
        ...(controlPlane ? { controlPlane } : {}),
      },
      ...(input.signal ? { signal: input.signal } : {}),
      onEvent: (event) => {
        last = event;
        if (event.stage === "ready" && event.connection) ready = event;
        input.onEvent?.(event);
      },
    },
    { label: sandboxEnvironment.ensure.label, reportFailure: false, reportDefect: true },
  );
  const m = await getMessages();
  const event = settleSandboxStream(
    result,
    {
      signal: input.signal,
      ready,
      last,
      failed: m(msg("Could not start or connect to the sandbox.")),
      incomplete: m(msg("The sandbox did not become ready with a connection.")),
    },
    m,
  );
  invalidateSandboxStatus(input.environmentId, true);
  if (!event.connection)
    throw new Error(m(msg("The sandbox did not become ready with a connection.")));
  return { ...event, connection: event.connection };
}

/** `streamSandboxEnsure` in direct mode: the control plane makes or wakes it, asked from here. */
async function ensureDirectly(input: {
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent & { readonly connection: SandboxConnectionInfo }> {
  const controlPlane = await requireControlPlane();
  try {
    return await abortWithCancel(
      ControlPlaneSandboxes.ensure(controlPlane, input.rpcInput, {
        fetch: controlPlaneFetch,
        onEvent: (event) => input.onEvent?.(event),
        signal: input.signal,
        uuid: uuidv4,
      }),
      input.signal,
    );
  } catch (error) {
    if (input.signal?.aborted) throw new SandboxCancelled({});
    throw error;
  } finally {
    invalidateDirectSandboxStatus();
  }
}

function environmentIsLive(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
    Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null
  );
}

async function connectRelayViaRuntime(input: {
  readonly environmentId: EnvironmentId;
  readonly targetEnvironmentId?: EnvironmentId;
  readonly sandboxName: string;
  readonly sandbox?: SandboxCatalogMetadata;
  readonly labelPrefix: string;
  readonly registerErrorMessage: string;
  readonly retryErrorMessage: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const existingEntry = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(input.environmentId);
  const result = await abortWithCancel(
    ensureRelayCatalogConnection({
      registry: appAtomRegistry,
      catalogValueAtom: environmentCatalog.catalogValueAtom,
      presentationsAtom: environmentPresentations.presentationsAtom,
      register: environmentCatalog.register,
      setEnabled: environmentCatalog.setEnabled,
      retryNow: environmentCatalog.retryNow,
      setSandboxMetadata: persistSandboxMetadata,
      environmentId: input.environmentId,
      targetEnvironmentId: input.targetEnvironmentId,
      sandboxName: input.sandboxName,
      sandbox: input.sandbox,
      labelPrefix: input.labelPrefix,
      signal: input.signal,
    }),
    input.signal,
  );
  if (result && result._tag !== "Success") {
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) {
      throw new SandboxCancelled({});
    }
    throw new Error(
      commandFailureMessage(
        result,
        existingEntry ? input.retryErrorMessage : input.registerErrorMessage,
        await getMessages(),
      ),
    );
  }
}

function collectNonSandboxConnectedConfigs(excludeEnvironmentId: EnvironmentId) {
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const configs: Array<
    NonNullable<Atom.Type<ReturnType<typeof serverEnvironment.configValueAtom>>>
  > = [];
  for (const [envId, entry] of entries) {
    if (envId === excludeEnvironmentId) continue;
    if (isSandboxCatalogEntry(entry)) continue;
    const presentation = appAtomRegistry.get(environmentPresentations.presentationAtom(envId));
    if (presentation?.connection.phase !== "connected") continue;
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
    throw new SandboxCancelled({});
  }
}

async function runWakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const ready = await streamSandboxEnsure({
    environmentId: input.hostEnvironmentId,
    rpcInput: {
      mode: "existing",
      name: input.sandboxName,
      ...(input.sandboxProfile ? { profile: input.sandboxProfile } : {}),
    },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const sandboxName = ready.sandboxName ?? input.sandboxName;
  const m = await getMessages();
  const authority = authorityForHost(input.hostEnvironmentId);
  const wakeMetadata: SandboxCatalogMetadata = {
    ...(authority ? { authority } : {}),
    sandboxName,
    ...(input.sandboxProfile ? { profile: input.sandboxProfile } : {}),
    workspaceRoot: ready.connection.sandboxWorkdir,
    lifecycle: "awake",
  };

  let didRelayWake = false;
  if (ready.connection.kind === "relay") {
    await connectRelayViaRuntime({
      environmentId: input.sandboxEnvironmentId,
      targetEnvironmentId:
        (ready.connection.environmentId as EnvironmentId) ?? input.sandboxEnvironmentId,
      sandboxName,
      sandbox: wakeMetadata,
      labelPrefix: "sandbox:wake",
      registerErrorMessage: m(
        msg`Could not connect to the sandbox through ${{ connect: "S3 Connect" }}.`,
      ),
      retryErrorMessage: m(msg("Could not start or connect to the sandbox.")),
    });
    didRelayWake = true;
  } else if (ready.connection.kind === "pairing") {
    const presentation = environmentPresentations.presentationAtom
      ? appAtomRegistry.get(environmentPresentations.presentationAtom(input.sandboxEnvironmentId))
      : null;
    if (presentation?.connection.phase !== "connected") {
      const paired = await runAtomCommand(
        appAtomRegistry,
        connectPairingUrl,
        {
          pairingUrl: ready.connection.pairingUrl,
          expectedEnvironmentId: input.sandboxEnvironmentId,
        },
        { label: connectPairingUrl.label, reportFailure: false, reportDefect: true },
      );
      if (paired._tag !== "Success") {
        throw new Error(
          commandFailureMessage(paired, m(msg("Could not pair with the sandbox.")), m),
        );
      }
    }
  } else {
    const existingEntry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(input.sandboxEnvironmentId);
    if (!existingEntry) {
      throw new Error(
        m(msg("This sandbox is reachable only over SSH, which needs the desktop app.")),
      );
    }
    const retried = await abortWithCancel(
      reconnectCatalogEntry({
        registry: appAtomRegistry,
        entry: existingEntry,
        presentationsAtom: environmentPresentations.presentationsAtom,
        setEnabled: environmentCatalog.setEnabled,
        retryNow: environmentCatalog.retryNow,
        environmentId: input.sandboxEnvironmentId,
        labelPrefix: "sandbox:wake",
        signal: input.signal,
      }),
      input.signal,
    );
    if (retried && retried._tag !== "Success") {
      if (isAtomCommandInterrupted(retried) || input.signal?.aborted) {
        throw new SandboxCancelled({});
      }
      throw new Error(
        commandFailureMessage(retried, m(msg("Could not start or connect to the sandbox.")), m),
      );
    }
  }

  const readyAtom = createSandboxReadyAtom({
    environmentId: input.sandboxEnvironmentId,
    presentationsAtom: environmentPresentations.presentationsAtom,
    requireConnectedPhase: true,
    shellStatusAtom: environmentShell.statusAtom(input.sandboxEnvironmentId),
    shellStateValueAtom: environmentShell.stateValueAtom(input.sandboxEnvironmentId),
    serverConfigValueAtom: serverEnvironment.configValueAtom(input.sandboxEnvironmentId),
    sessionStateAtom: environmentSession.sessionStateAtom(input.sandboxEnvironmentId),
    sessionHasScope,
    operateScope: AuthOrchestrationOperateScope,
  });
  const [, readyOk] = await Promise.all([
    sandboxRuntime.recordSandboxMetadata(input.sandboxEnvironmentId, sandboxName, wakeMetadata),
    waitForBooleanAtom(appAtomRegistry, readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS, input.signal),
  ]);
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: sandboxDisplayName(sandboxName) }} to finish syncing.`,
      ),
    );
  }

  await syncInheritedSandboxSettings({
    sourceEnvironmentId: input.hostEnvironmentId,
    sandboxEnvironmentId: input.sandboxEnvironmentId,
  });

  if (didRelayWake) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "sandbox:relay-discovery-refresh",
      reportFailure: false,
      reportDefect: false,
    }).catch(() => undefined);
  }
  invalidateSandboxStatus(input.hostEnvironmentId, true);
}

/**
 * Wakes a sleeping sandbox and waits until its connection, shell snapshot, config, and operate
 * session are live again. Concurrent wake requests for the same sandbox share one operation.
 */
export async function wakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
}): Promise<void> {
  await sandboxRuntime.runSingleFlightWake({
    environmentId: input.sandboxEnvironmentId,
    sandboxName: input.sandboxName,
    run: ({ signal }) => runWakeExistingSandboxEnvironment({ ...input, signal }),
  });
}

/** Remembers the profile a project's last new sandbox used, so the next one offers it first. */
export async function rememberSandboxProfile(projectKey: string, profile: string): Promise<void> {
  if (savedPreferences().sandboxProfileByProject?.[projectKey] === profile) return;
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        sandboxProfileByProject: { ...current.sandboxProfileByProject, [projectKey]: profile },
      }),
    },
    { label: "sandbox:remember-profile", reportFailure: false, reportDefect: false },
  );
}

export interface PreparedSandboxWorkspace {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly sandboxName: string;
}

/**
 * Saves and connects the environment a ready sandbox reports, waits for it to sync, and opens
 * its workspace as a project.
 */
async function connectAndPrepareSandboxEnvironment(input: {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly hostEnvironmentId?: EnvironmentId | null;
  readonly profile?: string | null;
  readonly signal?: AbortSignal;
  readonly onStage?: (message: string) => void;
}): Promise<PreparedSandboxWorkspace> {
  const { connection, sandboxName, signal } = input;
  throwIfAborted(signal);
  const m = await getMessages();
  input.onStage?.(m(msg`Connecting to ${{ sandbox: sandboxDisplayName(sandboxName) }}…`));

  const connectAuthority = authorityForHost(input.hostEnvironmentId ?? null);
  const connectProfile = input.profile?.trim() || undefined;
  const connectMetadata: SandboxCatalogMetadata = {
    ...(connectAuthority ? { authority: connectAuthority } : {}),
    sandboxName,
    ...(connectProfile ? { profile: connectProfile } : {}),
    workspaceRoot: connection.sandboxWorkdir,
    lifecycle: "awake",
  };
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  let environmentId = findCatalogEnvironmentForSandboxConnection({
    connection,
    sandboxName,
    entries,
    usable: environmentIsLive,
  });
  let didRelayConnect = false;
  if (environmentId === null) {
    if (connection.kind === "relay") {
      // Made by a control plane and linked to this S3 account: reached through S3 Connect.
      const targetEnvironmentId = connection.environmentId as EnvironmentId;
      await connectRelayViaRuntime({
        environmentId: targetEnvironmentId,
        sandboxName,
        sandbox: connectMetadata,
        labelPrefix: "sandbox:connect-relay",
        registerErrorMessage: m(
          msg`Could not connect to the sandbox through ${{ connect: "S3 Connect" }}.`,
        ),
        retryErrorMessage: m(msg("Could not start or connect to the sandbox.")),
        signal,
      });
      environmentId = targetEnvironmentId;
      didRelayConnect = true;
    } else if (connection.kind === "pairing") {
      const paired = await abortWithCancel(
        runAtomCommand(
          appAtomRegistry,
          connectPairingUrl,
          { pairingUrl: connection.pairingUrl },
          { label: connectPairingUrl.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (paired._tag !== "Success") {
        if (isAtomCommandInterrupted(paired) || signal?.aborted) {
          throw new SandboxCancelled({});
        }
        throw new Error(
          commandFailureMessage(paired, m(msg("Could not pair with the sandbox.")), m),
        );
      }
      environmentId = paired.value;
    } else {
      throw new Error(
        m(msg("This sandbox is reachable only over SSH, which needs the desktop app.")),
      );
    }
  }

  const connectedEnvironmentId = environmentId;
  throwIfAborted(signal);

  const readyAtom = createSandboxReadyAtom({
    environmentId: connectedEnvironmentId,
    shellStatusAtom: environmentShell.statusAtom(connectedEnvironmentId),
    shellStateValueAtom: environmentShell.stateValueAtom(connectedEnvironmentId),
    serverConfigValueAtom: serverEnvironment.configValueAtom(connectedEnvironmentId),
    sessionStateAtom: environmentSession.sessionStateAtom(connectedEnvironmentId),
    sessionHasScope,
    operateScope: AuthOrchestrationOperateScope,
  });
  const [, readyOk] = await Promise.all([
    abortWithCancel(
      sandboxRuntime.recordSandboxMetadata(connectedEnvironmentId, sandboxName, {
        ...(connectAuthority ? { authority: connectAuthority } : {}),
        ...(connectProfile ? { profile: connectProfile } : {}),
        workspaceRoot: connection.sandboxWorkdir,
        lifecycle: "awake",
      }),
      signal,
    ),
    abortWithCancel(
      waitForBooleanAtom(appAtomRegistry, readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS, signal),
      signal,
    ),
  ]);
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: sandboxDisplayName(sandboxName) }} to finish syncing.`,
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

  await syncInheritedSandboxSettings({
    sourceEnvironmentId: input.hostEnvironmentId,
    sandboxEnvironmentId: connectedEnvironmentId,
    signal,
  });

  input.onStage?.(
    m(msg`Opening the workspace in ${{ sandbox: sandboxDisplayName(sandboxName) }}…`),
  );
  const workdir = normalizeWorkspaceRoot(connection.sandboxWorkdir);
  const findProject = () =>
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find(
        (project) =>
          project.environmentId === connectedEnvironmentId &&
          normalizeWorkspaceRoot(project.workspaceRoot) === workdir,
      );
  const existing = findProject();
  if (existing) return { environmentId: connectedEnvironmentId, project: existing, sandboxName };

  const projectId = ProjectId.make(uuidv4());
  const created = await abortWithCancel(
    runAtomCommand(
      appAtomRegistry,
      projectEnvironment.create,
      {
        environmentId: connectedEnvironmentId,
        input: {
          ...buildProjectCreateCommand({
            commandId: CommandId.make(uuidv4()),
            projectId,
            workspaceRoot: connection.sandboxWorkdir,
          }),
          title: projectTitleFromWorkdir(connection.sandboxWorkdir, sandboxName),
          createWorkspaceRootIfMissing: false,
        },
      },
      { label: projectEnvironment.create.label, reportFailure: false, reportDefect: true },
    ),
    signal,
  );
  if (created._tag !== "Success") {
    // Another device can open the same workspace first.
    const raced = findProject();
    if (raced) return { environmentId: connectedEnvironmentId, project: raced, sandboxName };
    throw new Error(
      commandFailureMessage(created, m(msg("Could not open the workspace inside the sandbox.")), m),
    );
  }
  const project = await abortWithCancel(
    waitForProject(
      { environmentId: connectedEnvironmentId, projectId },
      SANDBOX_PROJECT_WAIT_TIMEOUT_MS,
    ),
    signal,
  );
  if (project === null) {
    throw new Error(m(msg("The sandbox workspace has not reached this device yet.")));
  }
  return { environmentId: connectedEnvironmentId, project, sandboxName };
}

/**
 * A sandbox that is already connected and synced, with the project to open in it: its `/work`
 * checkout when there is one. Null means it has to be woken or connected first.
 */
export function findLiveSandboxWorkspace(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId">,
): PreparedSandboxWorkspace | null {
  const environmentId = sandboxConnectedEnvironmentId(sandbox);
  if (environmentId === null || !environmentIsLive(environmentId)) return null;
  const projects = appAtomRegistry
    .get(environmentProjects.projectsAtom)
    .filter((project) => project.environmentId === environmentId && project.archivedAt == null);
  const project =
    projects.find((candidate) => candidate.workspaceRoot.startsWith("/work")) ?? projects[0];
  return project ? { environmentId, project, sandboxName: sandbox.name } : null;
}

export function findSandboxEnvironmentId(input: {
  readonly sandbox: Pick<SandboxEntry, "name" | "sshHost" | "environmentId" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  };
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
}): EnvironmentId | null {
  const canonicalId = sandboxCanonicalEnvironmentId(input.sandbox);
  if (canonicalId !== null) {
    const entry = input.entries.get(canonicalId);
    if (entry && entry.target._tag !== "PrimaryConnectionTarget") {
      return canonicalId;
    }
  }
  return matchSandboxConnectedEnvironment(input.sandbox, input.entries);
}

function sandboxConnectedEnvironmentId(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "environmentId" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  },
): EnvironmentId | null {
  return findSandboxEnvironmentId({
    sandbox,
    entries: appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
  });
}

export { sandboxOperationAtom };

const sandboxOperations = createSandboxOperations(appAtomRegistry);
export const cancelSandboxOperation = sandboxOperations.cancel;
export const dismissSandboxOperation = sandboxOperations.dismiss;

function failureText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/**
 * Creates a sandbox, or wakes an existing one, then connects it and opens its workspace. Returns
 * null when another operation is running, it was cancelled, or it failed (the failure stays in
 * `sandboxOperationAtom`).
 */
export async function openSandbox(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly model?: { readonly driver: ProviderDriverKind; readonly selection: ModelSelection };
}): Promise<PreparedSandboxWorkspace | null> {
  const creating = input.rpcInput.mode === "new";
  const name = input.rpcInput.name ?? null;
  const m = await getMessages();
  const operation = sandboxOperations.begin({
    kind: creating ? "create" : "open",
    sandboxName: name,
    message: creating
      ? m(msg("Creating sandbox…"))
      : m(msg`Waking ${{ sandbox: name === null ? "" : sandboxDisplayName(name) }}…`),
  });
  if (operation === null) return null;
  try {
    const ready = await streamSandboxEnsure({
      environmentId: input.hostEnvironmentId,
      rpcInput: input.rpcInput,
      signal: operation.signal,
      onEvent: (event) => {
        operation.stage(event.message);
        operation.log(event.logLine);
      },
    });
    const prepared = await connectAndPrepareSandboxEnvironment({
      connection: ready.connection,
      sandboxName: ready.sandboxName ?? name ?? m(msg("sandbox")),
      hostEnvironmentId: input.hostEnvironmentId,
      profile: ready.profile ?? input.rpcInput.profile ?? null,
      signal: operation.signal,
      onStage: operation.stage,
    });
    if (input.model) {
      const { selection, driver } = input.model;
      const ready = Atom.make((get) => {
        const providers =
          get(serverEnvironment.configValueAtom(prepared.environmentId))?.providers ?? [];
        return matchSandboxModel(providers, driver, selection) !== null;
      });
      if (
        !(await abortWithCancel(
          waitForBooleanAtom(
            appAtomRegistry,
            ready,
            SANDBOX_ENV_READY_TIMEOUT_MS,
            operation.signal,
          ),
          operation.signal,
        ))
      ) {
        throw new Error(m(msg`Provider for ${{ model: selection.model }} is unavailable.`));
      }
    }
    operation.finish();
    return prepared;
  } catch (error) {
    operation.finish(
      isSandboxCancelled(error)
        ? undefined
        : failureText(error, m(msg("Could not open the sandbox."))),
    );
    return null;
  }
}

/** Wakes and connects each sandbox this device has no connection for, a few at a time. */
export async function connectAllSandboxes(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxes: ReadonlyArray<Pick<SandboxEntry, "name" | "profile">>;
}): Promise<void> {
  const total = input.sandboxes.length;
  const m = await getMessages();
  const operation = sandboxOperations.begin({
    kind: "connect-all",
    sandboxName: null,
    message: m(msg`Connecting ${{ count: total }} sandboxes…`),
  });
  if (operation === null) return;
  const queue = [...input.sandboxes];
  let completed = 0;
  let failed = 0;
  const worker = async () => {
    for (let sandbox = queue.shift(); sandbox; sandbox = queue.shift()) {
      if (operation.signal.aborted) return;
      try {
        const ready = await streamSandboxEnsure({
          environmentId: input.hostEnvironmentId,
          rpcInput: { mode: "existing", name: sandbox.name, profile: sandbox.profile },
          signal: operation.signal,
        });
        await connectAndPrepareSandboxEnvironment({
          connection: ready.connection,
          sandboxName: sandbox.name,
          hostEnvironmentId: input.hostEnvironmentId,
          profile: ready.profile ?? sandbox.profile ?? null,
          signal: operation.signal,
        });
        operation.log(m(msg`[${{ sandbox: sandboxDisplayName(sandbox.name) }}] Connected`));
      } catch (error) {
        if (isSandboxCancelled(error)) return;
        failed += 1;
        operation.log(
          m(
            msg`[${{ sandbox: sandboxDisplayName(sandbox.name) }}] Failed: ${{ message: failureText(error, m(msg("unknown error"))) }}`,
          ),
        );
      }
      completed += 1;
      operation.stage(m(msg`${{ completed }} of ${{ total }} connected…`));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONNECT_ALL_CONCURRENCY, total) }, worker));
  invalidateSandboxStatus(input.hostEnvironmentId, true);
  operation.finish(
    failed > 0 && !operation.signal.aborted
      ? m(msg`${{ failed }} of ${{ total }} sandboxes could not be connected.`)
      : undefined,
  );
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

const EMPTY_SANDBOX_IDS: ReadonlySet<EnvironmentId> = new Set();
const EMPTY_SANDBOX_IDS_ATOM = Atom.make(EMPTY_SANDBOX_IDS).pipe(
  Atom.withLabel("sandbox:ids:none"),
);

export const sandboxEnvironmentIdsAtom = sandboxRuntime.sandboxEnvironmentIdsAtom;

export function useSandboxEnvironmentIds(enabled = true): ReadonlySet<EnvironmentId> {
  return useAtomValue(enabled ? sandboxEnvironmentIdsAtom : EMPTY_SANDBOX_IDS_ATOM);
}

/** Drops a deleted sandbox environment from the saved catalog. */
export async function forgetDeletedSandboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  await sandboxRuntime.forgetDeletedSandbox(environmentId);
}

/** Threads this device holds from an environment; a deleted sandbox that never loaded holds none. */
function localThreadCount(environmentId: EnvironmentId): number {
  const shellSnapshot = Option.getOrNull(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
  );
  return shellSnapshot !== null
    ? shellSnapshot.threads.length + shellSnapshot.archivedThreads.length
    : appAtomRegistry.get(environmentThreadShells.environmentThreadIndexAtom(environmentId)).size;
}

/**
 * After a sandbox is removed: drops its saved environment when no chats would be lost with it,
 * and marks deleted ones that still hold chats so their cached chats remain readable and removable.
 */
export async function forgetRemovedSandbox(
  sandbox: Pick<SandboxEntry, "name" | "sshHost"> & {
    readonly environmentId?: SandboxEntry["environmentId"];
    readonly s3EnvironmentId?: SandboxEntry["s3EnvironmentId"];
  },
): Promise<void> {
  await sandboxRuntime.markSandboxRemoved({
    sandboxName: sandbox.name,
    environmentId: (sandbox.environmentId as EnvironmentId | undefined) ?? null,
    s3EnvironmentId: sandbox.s3EnvironmentId ?? null,
    sshHost: sandbox.sshHost,
  });
}

function sandboxConnectionRetentionDays() {
  const saved = savedPreferences().sandboxConnectionRetentionDays;
  return saved === undefined ? DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS : saved;
}

function sandboxConnectionPruneOptions() {
  const preferences = savedPreferences();
  return {
    retentionDays: sandboxConnectionRetentionDays(),
    isGone: sandboxRuntime.isDeletedSandboxEnvironment,
    isAsleep: sandboxRuntime.isAsleepSandboxEnvironment,
    hasLocalThreads: (environmentId: EnvironmentId) => localThreadCount(environmentId) > 0,
    ...(preferences.sandboxHostEnvironmentId === undefined
      ? {}
      : { keep: new Set([preferences.sandboxHostEnvironmentId as EnvironmentId]) }),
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

/** Removes this device's sandbox connections older than the preference, for the app's life. */
export function startOldSandboxConnectionPruning(): () => void {
  let retentionDays = sandboxConnectionRetentionDays();
  let asleepIds = appAtomRegistry.get(sandboxRuntime.asleepSandboxIdsAtom);
  return startSandboxConnectionPruning({
    registry: appAtomRegistry,
    command: environmentCatalog.pruneStaleSandboxConnections,
    options: sandboxConnectionPruneOptions,
    subscribe: (onChange) => {
      const stopPreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
        const next = sandboxConnectionRetentionDays();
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
        stopPreferences();
        stopAsleep();
      };
    },
  });
}
