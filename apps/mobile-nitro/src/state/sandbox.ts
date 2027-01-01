import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  createDirectControlPlaneAtoms,
  createSandboxEnvironmentAtoms,
  normalizeSandboxControlPlaneUrl,
} from "@t3tools/client-runtime/state/sandbox";
import {
  canWakeDisconnectedSandbox,
  CONTROL_PLANE_SANDBOX_HOST,
  extractSandboxNameFromCatalogEntry,
  inheritedSandboxServerSettingsPatch,
  isControlPlaneSandboxHost,
  isSandboxCatalogEntry,
  normalizeSandboxAuthority,
  type SandboxSleepState,
} from "@t3tools/client-runtime/state/sandbox-logic";
import {
  createSandboxReadyAtom,
  createSandboxRuntime,
  ensureRelayCatalogConnection,
  waitForBooleanAtom,
} from "@t3tools/client-runtime/state/sandbox-runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SandboxAuthority,
  type SandboxCatalogMetadata,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxControlPlaneSignInState,
  type SandboxEnsureEvent,
  type SandboxEntry,
  SandboxOperationError,
  type SandboxSleepThreadSnapshot,
} from "@t3tools/contracts/sandbox";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { m } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { relayEnvironmentDiscovery } from "./cloud.ts";
import {
  connectExpectedPairingUrl,
  environmentCatalog,
  environmentPresentations,
  environmentShell,
  isDeletedSandboxEnvironment,
  sandboxNameScriptAtom,
} from "./environments.ts";
import { preferencesAtom, readPreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { controlPlaneSignIns } from "./sandboxControlPlaneSignIn.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "./server.ts";

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_STATUS_WAIT_TIMEOUT_MS = 10_000;

const statusInput = {};

function configuredControlPlaneUrl(): string | null {
  return normalizeSandboxControlPlaneUrl(readPreferences().sandboxControlPlaneUrl);
}

function authorityForHost(hostEnvironmentId: EnvironmentId | null): SandboxAuthority | null {
  const url = configuredControlPlaneUrl();
  if (isControlPlaneSandboxHost(hostEnvironmentId) || url !== null) {
    return url !== null ? normalizeSandboxAuthority({ kind: "control-plane", url }) : null;
  }
  return hostEnvironmentId !== null ? { kind: "host-environment", hostEnvironmentId } : null;
}

const controlPlaneForRequest = async (): Promise<SandboxControlPlane | undefined> => {
  const url = configuredControlPlaneUrl();
  if (url === null) return undefined;
  return (await controlPlaneSignIns.controlPlane(url).catch(() => null)) ?? { url };
};

async function requireDirectControlPlane(): Promise<SandboxControlPlane> {
  const url = configuredControlPlaneUrl();
  if (url === null) {
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Sandboxes first.")),
    });
  }
  const controlPlane = await controlPlaneSignIns.controlPlane(url).catch(() => null);
  if (!controlPlane) {
    throw new SandboxOperationError({
      message: m(msg`Sign in to the control plane at ${{ url }} to manage sandboxes from here.`),
    });
  }
  return controlPlane;
}

const isShellHydrated = (environmentId: EnvironmentId) =>
  !AsyncResult.isInitial(appAtomRegistry.get(environmentShell.stateAtom(environmentId)));

const localThreadCount = (environmentId: EnvironmentId) =>
  Option.match(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot, {
    onNone: () => 0,
    onSome: (snapshot) => snapshot.threads.length + snapshot.archivedThreads.length,
  });

const persistSandboxMetadata = async (
  environmentId: EnvironmentId,
  sandbox: SandboxCatalogMetadata | null,
): Promise<void> => {
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.setSandboxMetadata,
    { environmentId, sandbox },
    { label: "nitro:sandbox:set-metadata", reportFailure: false, reportDefect: false },
  );
};

const removeSandboxEnvironment = async (environmentId: EnvironmentId): Promise<void> => {
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.remove,
    { environmentId, recordRemoval: false },
    { label: "nitro:sandbox:forget-environment", reportFailure: false, reportDefect: false },
  );
};

const relayDiscoveryStateViewAtom = Atom.make((get) =>
  get(relayEnvironmentDiscovery.stateValueAtom),
).pipe(Atom.withLabel("nitro:sandbox:relay-discovery-view"));

const sandboxRuntime = createSandboxRuntime({
  registry: appAtomRegistry,
  labelPrefix: "nitro-sandbox",
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationsAtom: environmentPresentations.presentationsAtom,
  relayDiscoveryStateAtom: relayDiscoveryStateViewAtom,
  isShellHydrated,
  localThreadCount,
  setSandboxMetadata: persistSandboxMetadata,
  removeEnvironment: removeSandboxEnvironment,
});

const controlPlaneUrlAtom = Atom.make((get) =>
  normalizeSandboxControlPlaneUrl(get(preferencesAtom).sandboxControlPlaneUrl),
).pipe(Atom.withLabel("nitro:sandbox:control-plane-url"));

const controlPlaneAccountAtom = Atom.make((get) => {
  const url = get(controlPlaneUrlAtom);
  return Effect.promise((): Promise<SandboxControlPlaneSignInState | null> =>
    url === null ? Promise.resolve(null) : controlPlaneSignIns.state(url).catch(() => null),
  );
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:sandbox:control-plane-account"));

const controlPlaneSignedInAtom = Atom.make((get) => {
  const account = get(controlPlaneAccountAtom);
  return AsyncResult.isSuccess(account) && account.value?.signedIn === true;
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:sandbox:control-plane-signed-in"));

const commands = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: controlPlaneForRequest,
  onStatus: (result, hostEnvironmentId) => {
    const authority = authorityForHost(hostEnvironmentId);
    if (authority !== null) {
      sandboxRuntime.reconcileStatus(authority, result);
    }
  },
});

const directControlPlane = createDirectControlPlaneAtoms({
  registry: appAtomRegistry,
  hostAtoms: commands,
  urlAtom: controlPlaneUrlAtom,
  signedInAtom: controlPlaneSignedInAtom,
  requireControlPlane: requireDirectControlPlane,
  onStatus: (result) => {
    const url = configuredControlPlaneUrl();
    if (url !== null) {
      sandboxRuntime.reconcileStatus({ kind: "control-plane", url }, result);
    }
  },
  labelPrefix: "nitro:sandbox",
});

const busyActionAtom = Atom.family((_id: EnvironmentId) =>
  Atom.make<"wake" | "sleep" | null>(null),
);

export const sandboxWakingLabelAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null => {
    const wakeState = get(sandboxRuntime.wakeStateAtom(environmentId));
    if (wakeState.status !== "waking" || !wakeState.sandboxName) return null;
    return displaySandboxName(wakeState.sandboxName, get(sandboxNameScriptAtom));
  }),
);

export type WakeSandboxForSendResult =
  | { readonly status: "already-awake" | "woken" | "not-wakeable" }
  | { readonly status: "failed"; readonly sandboxName: string; readonly message: string };

function environmentReadyAtom(environmentId: EnvironmentId) {
  return createSandboxReadyAtom({
    environmentId,
    presentationsAtom: environmentPresentations.presentationsAtom,
    requireConnectedPhase: true,
    shellStatusAtom: environmentShell.statusAtom(environmentId),
    shellStateValueAtom: environmentShell.stateValueAtom(environmentId),
    serverConfigValueAtom: serverEnvironment.configValueAtom(environmentId),
    sessionStateAtom: environmentSession.sessionStateAtom(environmentId),
    sessionHasScope,
    operateScope: AuthOrchestrationOperateScope,
    label: `nitro:sandbox:ready:${environmentId}`,
  });
}

export function isSandboxEnvironmentReady(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(environmentReadyAtom(environmentId));
}

async function waitForSandboxEnvironmentReady(
  environmentId: EnvironmentId,
  sandboxName: string,
): Promise<void> {
  const readyOk = await waitForBooleanAtom(
    appAtomRegistry,
    environmentReadyAtom(environmentId),
    SANDBOX_ENV_READY_TIMEOUT_MS,
  );
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: displaySandboxName(sandboxName, appAtomRegistry.get(sandboxNameScriptAtom)) }} to finish syncing.`,
      ),
    );
  }
}

function wakeFailureMessage(error: unknown): string {
  return errorDisplayMessage(error, m) ?? m(msg("Could not start or connect to the sandbox."));
}

export interface NitroSandboxSleepInfo {
  readonly stateByEnvironmentId: ReadonlyMap<EnvironmentId, SandboxSleepState>;
  readonly threadsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >;
}

export const sandboxSleepInfoByEnvironmentIdAtom: Atom.Atom<NitroSandboxSleepInfo> =
  sandboxRuntime.sandboxSleepInfoAtom;

export function isAsleepSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return sandboxRuntime.isAsleepSandboxEnvironment(environmentId);
}

export const asleepSandboxIdsAtom = sandboxRuntime.asleepSandboxIdsAtom;

function syntheticSandboxEntryFromMetadata(sandbox: SandboxCatalogMetadata): SandboxEntry | null {
  if (sandbox.lifecycle === "deleted") return null;
  return {
    name: sandbox.sandboxName,
    profile: sandbox.profile ?? "",
    status: sandbox.lifecycle,
    since: null,
    owner: null,
    repo: sandbox.repo ?? null,
    branch: null,
    kind: null,
    sshHost: null,
    hasT3Plugin: false,
    hasSshPlugin: false,
    hasS3Plugin: true,
    ...(sandbox.sleepThreads ? { sleepThreads: sandbox.sleepThreads } : {}),
  };
}

export const disconnectedSandboxAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const target = get(environmentPresentations.presentationAtom(environmentId));
    if (
      target?.entry.target._tag === "PrimaryConnectionTarget" ||
      target?.connection.phase === "connected" ||
      get(sandboxRuntime.isDeletedSandboxEnvironmentAtom(environmentId))
    ) {
      return null;
    }
    const wakeState = get(sandboxRuntime.wakeStateAtom(environmentId));
    const waking = wakeState.status === "waking";
    const busy = waking || get(busyActionAtom(environmentId)) !== null;
    const liveRecord = get(sandboxRuntime.discoveredSandboxesByIdAtom).get(environmentId);
    if (liveRecord) {
      const hostId =
        liveRecord.authority.kind === "control-plane"
          ? CONTROL_PLANE_SANDBOX_HOST
          : liveRecord.authority.hostEnvironmentId;
      const canSleep =
        liveRecord.sandbox.status === "awake" &&
        (isControlPlaneSandboxHost(hostId) || get(commands.sleep.permissionAtom(hostId)));
      return {
        hostId,
        sandbox: liveRecord.sandbox,
        busy,
        waking,
        canWake: canWakeDisconnectedSandbox(target?.connection),
        canSleep,
      };
    }

    const savedName = target ? extractSandboxNameFromCatalogEntry(target.entry) : null;
    const bound = target?.entry.sandbox;
    const preferredAuthority = bound?.authority;
    const controlPlaneUrl = normalizeSandboxControlPlaneUrl(
      get(preferencesAtom).sandboxControlPlaneUrl,
    );
    const directControlPlaneActive = controlPlaneUrl !== null && get(controlPlaneSignedInAtom);
    if (directControlPlaneActive && bound !== undefined) {
      const status = selectEnvironmentQueryData(
        get(directControlPlane.statusAtom(CONTROL_PLANE_SANDBOX_HOST)),
      );
      const matched =
        status?.available && status.error === null
          ? status.sandboxes.find(
              (box) =>
                (box.environmentId ?? box.s3EnvironmentId) === environmentId ||
                box.name === bound.sandboxName,
            )
          : undefined;
      const fallback = syntheticSandboxEntryFromMetadata(bound);
      const sandbox = matched ?? fallback;
      if (sandbox) {
        return {
          hostId: CONTROL_PLANE_SANDBOX_HOST,
          sandbox,
          busy,
          waking,
          canWake: canWakeDisconnectedSandbox(target?.connection),
          canSleep: sandbox.status === "awake",
        };
      }
    }

    for (const [hostId, host] of get(environmentPresentations.presentationsAtom)) {
      if (
        hostId === environmentId ||
        host.connection.phase !== "connected" ||
        isSandboxCatalogEntry(host.entry) ||
        !get(commands.ensure.permissionAtom(hostId))
      ) {
        continue;
      }
      if (
        preferredAuthority?.kind === "host-environment" &&
        preferredAuthority.hostEnvironmentId !== hostId
      ) {
        continue;
      }
      const status = selectEnvironmentQueryData(
        get(commands.status({ environmentId: hostId, input: statusInput })),
      );
      if (!status?.available || status.error !== null) continue;
      const sandbox =
        status.sandboxes.find(
          (box) => (box.environmentId ?? box.s3EnvironmentId) === environmentId,
        ) ??
        (savedName
          ? status.sandboxes.find(
              (box) => !(box.environmentId ?? box.s3EnvironmentId) && box.name === savedName,
            )
          : undefined);
      if (!sandbox) continue;
      return {
        hostId,
        sandbox,
        busy,
        waking,
        canWake: canWakeDisconnectedSandbox(target?.connection),
        canSleep: sandbox.status === "awake" && get(commands.sleep.permissionAtom(hostId)),
      };
    }

    // Dormant catalog entry whose owning host is currently offline cannot wake yet unless direct
    // control plane is configured and signed in; check direct control plane fallback if available.
    if (bound && directControlPlaneActive) {
      const fallback = syntheticSandboxEntryFromMetadata(bound);
      if (fallback) {
        return {
          hostId: CONTROL_PLANE_SANDBOX_HOST,
          sandbox: fallback,
          busy,
          waking,
          canWake: canWakeDisconnectedSandbox(target?.connection),
          canSleep: false,
        };
      }
    }
    return null;
  }),
);

type DisconnectedSandboxTarget = NonNullable<Atom.Type<ReturnType<typeof disconnectedSandboxAtom>>>;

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
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sandboxEnvironmentId: EnvironmentId;
}): Promise<void> {
  const { sourceEnvironmentId, sandboxEnvironmentId } = input;
  if (sourceEnvironmentId === sandboxEnvironmentId) return;
  const sourceConfig = isControlPlaneSandboxHost(sourceEnvironmentId)
    ? null
    : appAtomRegistry.get(serverEnvironment.configValueAtom(sourceEnvironmentId));
  const patch = inheritedSandboxServerSettingsPatch({
    source: sourceConfig,
    ...(sourceConfig === null
      ? { fallbackSources: collectNonSandboxConnectedConfigs(sandboxEnvironmentId) }
      : {}),
    sandbox: appAtomRegistry.get(serverEnvironment.configValueAtom(sandboxEnvironmentId)),
  });
  if (!patch) return;
  if (!appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(sandboxEnvironmentId))) {
    return;
  }
  await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId: sandboxEnvironmentId, input: { patch } },
    { label: "nitro:sandbox:sync-settings", reportFailure: false, reportDefect: false },
  );
}

async function wakeSandboxTarget(
  environmentId: EnvironmentId,
  target: DisconnectedSandboxTarget,
): Promise<void> {
  const {
    hostId,
    sandbox: { name, profile },
  } = target;
  await sandboxRuntime.runSingleFlightWake({
    environmentId,
    sandboxName: name,
    run: async ({ signal }) => {
      appAtomRegistry.set(busyActionAtom(environmentId), "wake");
      try {
        let readyEvent:
          | (SandboxEnsureEvent & { readonly connection?: SandboxConnectionInfo })
          | null = null;
        let lastEvent: SandboxEnsureEvent | null = null;
        if (isControlPlaneSandboxHost(hostId)) {
          const controlPlane = await requireDirectControlPlane();
          readyEvent = await ControlPlaneSandboxes.ensure(
            controlPlane,
            { mode: "existing", name, ...(profile ? { profile } : {}) },
            {
              fetch: globalThis.fetch,
              signal,
              uuid: randomUUID,
              onEvent: (event) => {
                lastEvent = event;
                if (event.stage === "ready" && event.connection) readyEvent = event;
              },
            },
          );
          directControlPlane.invalidateDirectStatus();
        } else {
          const result = await runAtomCommand(appAtomRegistry, commands.ensure, {
            environmentId: hostId,
            input: { mode: "existing", name, profile, preferServerSshBridge: true },
            signal,
            onEvent: (event) => {
              lastEvent = event;
              if (event.stage === "ready" && event.connection) readyEvent = event;
            },
          });
          if (result._tag !== "Success") throw squashAtomCommandFailure(result);
          readyEvent = readyEvent ?? Option.getOrNull(result.value) ?? lastEvent;
          commands.invalidateStatus(appAtomRegistry, hostId, true);
        }
        const event = readyEvent ?? lastEvent;
        if (event?.stage !== "ready" || !event.connection) {
          throw new Error(
            event?.error || event?.message || m(msg("Could not start or connect to the sandbox.")),
          );
        }
        const authority = authorityForHost(hostId);
        const wakeMetadata: SandboxCatalogMetadata = {
          ...(authority ? { authority } : {}),
          sandboxName: event.sandboxName ?? name,
          ...(profile ? { profile } : {}),
          workspaceRoot: event.connection.sandboxWorkdir,
          lifecycle: "awake",
        };
        const catalogEntry = appAtomRegistry
          .get(environmentCatalog.catalogValueAtom)
          .entries.get(environmentId);
        if (event.connection.kind === "pairing") {
          const paired = await runAtomCommand(appAtomRegistry, connectExpectedPairingUrl, {
            pairingUrl: event.connection.pairingUrl,
            expectedEnvironmentId: environmentId,
          });
          if (paired._tag !== "Success") throw squashAtomCommandFailure(paired);
        } else if (catalogEntry || event.connection.kind === "relay") {
          if (
            catalogEntry &&
            event.connection.kind === "relay" &&
            event.connection.environmentId !== environmentId
          ) {
            throw new Error(m(msg("Could not start or connect to the sandbox.")));
          }
          if (catalogEntry) {
            await persistSandboxMetadata(environmentId, wakeMetadata);
          }
          const connected = await ensureRelayCatalogConnection({
            registry: appAtomRegistry,
            catalogValueAtom: environmentCatalog.catalogValueAtom,
            presentationsAtom: environmentPresentations.presentationsAtom,
            register: environmentCatalog.register,
            setEnabled: environmentCatalog.setEnabled,
            retryNow: environmentCatalog.retryNow,
            setSandboxMetadata: persistSandboxMetadata,
            environmentId,
            targetEnvironmentId:
              event.connection.kind === "relay"
                ? (event.connection.environmentId as EnvironmentId)
                : environmentId,
            sandboxName: event.sandboxName ?? name,
            sandbox: wakeMetadata,
            labelPrefix: "nitro:sandbox:wake",
            signal,
          });
          if (connected && connected._tag !== "Success") throw squashAtomCommandFailure(connected);
        }
        await waitForSandboxEnvironmentReady(environmentId, event.sandboxName ?? name);
        await persistSandboxMetadata(environmentId, wakeMetadata);
        await syncInheritedSandboxSettings({
          sourceEnvironmentId: hostId,
          sandboxEnvironmentId: environmentId,
        });
      } finally {
        appAtomRegistry.set(busyActionAtom(environmentId), null);
      }
    },
  });
}

export async function runSandboxAction(
  environmentId: EnvironmentId,
  action: "wake" | "sleep",
  expected: DisconnectedSandboxTarget,
) {
  const target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  if (
    !target ||
    target.busy ||
    target.hostId !== expected.hostId ||
    target.sandbox.name !== expected.sandbox.name ||
    target.sandbox.profile !== expected.sandbox.profile ||
    !(action === "wake" ? target.canWake : target.canSleep)
  ) {
    return;
  }
  if (action === "wake") {
    await wakeSandboxTarget(environmentId, target);
    return;
  }
  const {
    hostId,
    sandbox: { name, profile },
  } = target;
  appAtomRegistry.set(busyActionAtom(environmentId), "sleep");
  try {
    const result = await runAtomCommand(appAtomRegistry, directControlPlane.commands.sleep, {
      environmentId: hostId,
      input: { name, profile },
    });
    if (result._tag !== "Success") throw squashAtomCommandFailure(result);
  } finally {
    appAtomRegistry.set(busyActionAtom(environmentId), null);
  }
}

async function refreshPendingHostSandboxStatuses(environmentId: EnvironmentId): Promise<void> {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const queries: Array<Promise<unknown>> = [];
  if (configuredControlPlaneUrl() !== null && appAtomRegistry.get(controlPlaneSignedInAtom)) {
    const directAtom = directControlPlane.statusAtom(CONTROL_PLANE_SANDBOX_HOST);
    const current = appAtomRegistry.get(directAtom);
    if (AsyncResult.isInitial(current) || current.waiting) {
      queries.push(
        executeAtomQuery(appAtomRegistry, directAtom, {
          reportFailure: false,
          reportDefect: false,
        }),
      );
    }
  }
  for (const [hostId, host] of presentations) {
    if (
      hostId === environmentId ||
      host.connection.phase !== "connected" ||
      isSandboxCatalogEntry(host.entry) ||
      !appAtomRegistry.get(commands.ensure.permissionAtom(hostId))
    ) {
      continue;
    }
    const statusAtom = commands.status({ environmentId: hostId, input: statusInput });
    const current = appAtomRegistry.get(statusAtom);
    if (AsyncResult.isInitial(current) || current.waiting) {
      queries.push(
        executeAtomQuery(appAtomRegistry, statusAtom, {
          reportFailure: false,
          reportDefect: false,
        }),
      );
    }
  }
  if (queries.length === 0) return;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(queries),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, SANDBOX_STATUS_WAIT_TIMEOUT_MS);
    }),
  ]);
  if (timeoutId !== undefined) clearTimeout(timeoutId);
}

export async function wakeSandboxForSend(
  environmentId: EnvironmentId,
): Promise<WakeSandboxForSendResult> {
  const existing = sandboxRuntime.getInFlightWake(environmentId);
  if (existing) {
    try {
      await existing.promise;
      return { status: "woken" };
    } catch (error) {
      return {
        status: "failed",
        sandboxName: existing.sandboxName,
        message: wakeFailureMessage(error),
      };
    }
  }
  if (isSandboxEnvironmentReady(environmentId)) return { status: "already-awake" };
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (
    !presentation ||
    presentation.entry.target._tag === "PrimaryConnectionTarget" ||
    isDeletedSandboxEnvironment(environmentId) ||
    !canWakeDisconnectedSandbox(presentation.connection)
  ) {
    return { status: "not-wakeable" };
  }

  let target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  if (!target) {
    await refreshPendingHostSandboxStatuses(environmentId);
    const joined = sandboxRuntime.getInFlightWake(environmentId);
    if (joined) {
      try {
        await joined.promise;
        return { status: "woken" };
      } catch (error) {
        return {
          status: "failed",
          sandboxName: joined.sandboxName,
          message: wakeFailureMessage(error),
        };
      }
    }
    if (isSandboxEnvironmentReady(environmentId)) return { status: "already-awake" };
    target = appAtomRegistry.get(disconnectedSandboxAtom(environmentId));
  }
  if (!target || !target.canWake) return { status: "not-wakeable" };

  try {
    await wakeSandboxTarget(environmentId, target);
    return { status: "woken" };
  } catch (error) {
    return {
      status: "failed",
      sandboxName: target.sandbox.name,
      message: wakeFailureMessage(error),
    };
  }
}
