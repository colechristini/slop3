import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxControlPlane,
  type SandboxCreateProfileInput,
  SandboxOperationError,
  type SandboxProfileSettingsInput,
  type SandboxProfileSettingsResult,
  type SandboxRemoveInput,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxRunPluginActionInput,
  type SandboxSearchSessionsInput,
  type SandboxSetProfileSettingInput,
  type SandboxShowSessionInput,
  type SandboxSleepInput,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamInput,
  type SandboxTeamResult,
} from "@t3tools/contracts/sandbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ControlPlaneFetch } from "@t3tools/shared/sandbox/controlPlane";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request, requestGuarded } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
  type AtomCommand,
} from "./runtime.ts";
import { isControlPlaneSandboxHost } from "./sandboxLogic.ts";

const isSandboxOperationError = Schema.is(SandboxOperationError);

/** A control plane address as a person typed it, or null when it is blank. */
export function normalizeSandboxControlPlaneUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim().replace(/\/+$/, "") ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Sandbox requests to one environment's server, which routes each to an sbxctl control plane when
 * configured or falls back to the host's local `sbx` CLI otherwise. A control plane without a
 * token is signed in to by the server itself.
 */
export function createSandboxEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, ER>,
  options: {
    readonly controlPlane: () => Promise<SandboxControlPlane | undefined>;
    readonly onStatus?: (result: SandboxStatusResult, environmentId: EnvironmentId) => void;
    readonly onRemoveSuccess?: (
      target: {
        readonly environmentId: EnvironmentId;
        readonly input: SandboxRemoveInput;
      },
      registry: AtomRegistry.AtomRegistry,
    ) => void;
  },
) {
  const statusRevisionAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("sandbox:status-revision")),
  );
  // The next status read for these asks the provider instead of the server's cached list.
  const pendingForceRefresh = new Set<EnvironmentId>();

  const invalidateStatus = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    forceRefresh = false,
  ) => {
    if (forceRefresh) pendingForceRefresh.add(environmentId);
    registry.update(statusRevisionAtom(environmentId), (revision) => revision + 1);
  };

  const withControlPlane = <T extends object>(input: T) =>
    Effect.tryPromise({
      try: async (): Promise<T & { readonly controlPlane?: SandboxControlPlane }> => {
        const controlPlane = await options.controlPlane();
        return controlPlane ? { ...input, controlPlane } : input;
      },
      catch: (cause) =>
        new SandboxOperationError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });

  return {
    invalidateStatus,
    withControlPlane,
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:status",
      tag: WS_METHODS.sandboxStatus,
      staleTimeMs: 15_000,
      idleTtlMs: 2 * 60_000,
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
      execute: (input: SandboxStatusInput) =>
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.flatMap((supervisor) => {
            const environmentId = supervisor.target.environmentId;
            const forceRefresh = pendingForceRefresh.delete(environmentId);
            return withControlPlane(forceRefresh ? { ...input, refresh: true } : input).pipe(
              Effect.flatMap((payload) => request(WS_METHODS.sandboxStatus, payload)),
              Effect.tap((result) => Effect.sync(() => options.onStatus?.(result, environmentId))),
            );
          }),
        ),
    }),
    sleep: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:sleep",
      tag: WS_METHODS.sandboxSleep,
      execute: (input: SandboxSleepInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSleep, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:remove",
      tag: WS_METHODS.sandboxRemove,
      execute: (input: SandboxRemoveInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemove, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => {
          options.onRemoveSuccess?.(target, registry);
          invalidateStatus(registry, target.environmentId, true);
        }),
    }),
    runPluginAction: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:run-plugin-action",
      tag: WS_METHODS.sandboxRunPluginAction,
      execute: (input: SandboxRunPluginActionInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRunPluginAction, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    syncSessions: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:sync-sessions",
      tag: WS_METHODS.sandboxSyncSessions,
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId)),
    }),
    searchSessions: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:search-sessions",
      tag: WS_METHODS.sandboxSearchSessions,
      staleTimeMs: 15_000,
      idleTtlMs: 60_000,
      execute: (input: SandboxSearchSessionsInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => request(WS_METHODS.sandboxSearchSessions, payload)),
        ),
    }),
    showSession: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:show-session",
      tag: WS_METHODS.sandboxShowSession,
      staleTimeMs: 60_000,
      idleTtlMs: 2 * 60_000,
      execute: (input: SandboxShowSessionInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => request(WS_METHODS.sandboxShowSession, payload)),
        ),
    }),
    /** A profile's settings as the control plane has them; fails without a control plane. */
    profileSettings: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:profile-settings",
      tag: WS_METHODS.sandboxProfileSettings,
      staleTimeMs: 10_000,
      idleTtlMs: 60_000,
      // Read again after a change (setProfileSetting), as the profiles' status is.
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
      execute: (input: SandboxProfileSettingsInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => request(WS_METHODS.sandboxProfileSettings, payload)),
        ),
    }),
    setProfileSetting: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:set-profile-setting",
      tag: WS_METHODS.sandboxSetProfileSetting,
      execute: (input: SandboxSetProfileSettingInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSetProfileSetting, payload)),
        ),
      // The settings shown, and the profiles (a team change can move where they run), anew.
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    createProfile: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:create-profile",
      tag: WS_METHODS.sandboxCreateProfile,
      execute: (input: SandboxCreateProfileInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxCreateProfile, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    removeProfile: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:remove-profile",
      tag: WS_METHODS.sandboxRemoveProfile,
      execute: (input: SandboxRemoveProfileInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemoveProfile, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    team: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:team",
      tag: WS_METHODS.sandboxTeam,
      staleTimeMs: 15_000,
      idleTtlMs: 60_000,
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
      execute: (input: SandboxTeamInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => request(WS_METHODS.sandboxTeam, payload)),
        ),
    }),
    addTeamMember: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:add-team-member",
      tag: WS_METHODS.sandboxAddTeamMember,
      execute: (input: SandboxAddTeamMemberInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxAddTeamMember, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    removeTeamMember: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:remove-team-member",
      tag: WS_METHODS.sandboxRemoveTeamMember,
      execute: (input: SandboxRemoveTeamMemberInput) =>
        withControlPlane(input).pipe(
          Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemoveTeamMember, payload)),
        ),
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    /** Whether the environment's server is signed in to a control plane, and as whom. */
    controlPlaneSignInState: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "sandbox:control-plane-sign-in",
      tag: WS_METHODS.sandboxControlPlaneSignInState,
      staleTimeMs: 30_000,
      idleTtlMs: 2 * 60_000,
      refreshTrigger: ({ environmentId }) => statusRevisionAtom(environmentId),
    }),
    /** Begins the server's sign-in: the code to show, and where to approve it. */
    startControlPlaneSignIn: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:control-plane-sign-in-start",
      tag: WS_METHODS.sandboxControlPlaneSignInStart,
    }),
    /** Waits for the sign-in begun to be approved. */
    finishControlPlaneSignIn: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:control-plane-sign-in-finish",
      tag: WS_METHODS.sandboxControlPlaneSignInFinish,
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    signOutOfControlPlane: createEnvironmentRpcCommand(runtime, {
      label: "sandbox:control-plane-sign-out",
      tag: WS_METHODS.sandboxControlPlaneSignOut,
      onSuccess: (target, registry) =>
        Effect.sync(() => invalidateStatus(registry, target.environmentId, true)),
    }),
    ensure: createEnvironmentRpcStreamCommand(runtime, {
      label: "sandbox:ensure",
      tag: WS_METHODS.sandboxEnsure,
    }),
  };
}

type SandboxHostTarget<Input> = {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
};

type GuardedCommand<Input, A, E = unknown> = AtomCommand<SandboxHostTarget<Input>, A, E> & {
  readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
};

export interface DirectControlPlaneAtomsOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly hostAtoms: {
    readonly invalidateStatus: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      forceRefresh?: boolean,
    ) => void;
    readonly status: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: SandboxStatusInput;
    }) => Atom.Atom<AsyncResult.AsyncResult<SandboxStatusResult, unknown>>;
    readonly profileSettings: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: SandboxProfileSettingsInput;
    }) => Atom.Atom<AsyncResult.AsyncResult<SandboxProfileSettingsResult, unknown>>;
    readonly team: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: SandboxTeamInput;
    }) => Atom.Atom<AsyncResult.AsyncResult<SandboxTeamResult, unknown>>;
    readonly sleep: GuardedCommand<SandboxSleepInput, SandboxActionResult>;
    readonly remove: GuardedCommand<SandboxRemoveInput, SandboxActionResult>;
    readonly runPluginAction: GuardedCommand<SandboxRunPluginActionInput, SandboxActionResult>;
    readonly setProfileSetting: GuardedCommand<SandboxSetProfileSettingInput, SandboxActionResult>;
    readonly createProfile: GuardedCommand<SandboxCreateProfileInput, SandboxActionResult>;
    readonly removeProfile: GuardedCommand<SandboxRemoveProfileInput, SandboxActionResult>;
    readonly addTeamMember: GuardedCommand<SandboxAddTeamMemberInput, SandboxActionResult>;
    readonly removeTeamMember: GuardedCommand<SandboxRemoveTeamMemberInput, SandboxActionResult>;
  };
  readonly urlAtom: Atom.Atom<string | null>;
  readonly signedInAtom: Atom.Atom<boolean>;
  readonly externalRevisionAtom?: Atom.Atom<number>;
  readonly requireControlPlane: () => Promise<SandboxControlPlane>;
  readonly fetch?: ControlPlaneFetch;
  readonly readCurrentOwner?: (url: string) => Promise<string | null>;
  readonly onStatus?: (result: SandboxStatusResult) => void;
  readonly onRemoveSuccess?: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: SandboxRemoveInput;
  }) => void;
  readonly labelPrefix?: string;
}

const toSandboxOperationError = (cause: unknown) =>
  isSandboxOperationError(cause)
    ? cause
    : new SandboxOperationError({
        message: cause instanceof Error ? cause.message : String(cause),
      });

/**
 * Wraps `createSandboxEnvironmentAtoms` with direct HTTPS control-plane equivalents routed under
 * `CONTROL_PLANE_SANDBOX_HOST` so web, mobile, and nitro share one dispatch layer.
 */
export function createDirectControlPlaneAtoms(options: DirectControlPlaneAtomsOptions) {
  const prefix = options.labelPrefix ?? "sandbox";
  const controlPlaneFetch: ControlPlaneFetch = options.fetch ?? globalThis.fetch;

  const viaControlPlane = <A>(
    run: (controlPlane: SandboxControlPlane, signal: AbortSignal) => Promise<A>,
  ) =>
    Effect.tryPromise({
      try: async (signal) => run(await options.requireControlPlane(), signal),
      catch: toSandboxOperationError,
    });

  const directStatusRevisionAtom = Atom.make(0).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${prefix}:direct-status-revision`),
  );

  const invalidateDirectStatus = (): void => {
    options.registry.update(directStatusRevisionAtom, (revision) => revision + 1);
  };

  const invalidateStatus = (environmentId: EnvironmentId, forceRefresh = false): void => {
    if (isControlPlaneSandboxHost(environmentId)) {
      invalidateDirectStatus();
      return;
    }
    options.hostAtoms.invalidateStatus(options.registry, environmentId, forceRefresh);
  };

  const directStatusAtom = Atom.make((get) => {
    get(directStatusRevisionAtom);
    get(options.urlAtom);
    if (options.externalRevisionAtom) {
      get(options.externalRevisionAtom);
    }
    return viaControlPlane(async (controlPlane) => {
      if (!options.readCurrentOwner) {
        return ControlPlaneSandboxes.status(controlPlane, { fetch: controlPlaneFetch });
      }
      const [statusResult, currentOwner] = await Promise.all([
        ControlPlaneSandboxes.status(controlPlane, { fetch: controlPlaneFetch }),
        options.readCurrentOwner(controlPlane.url).catch(() => null),
      ]);
      return currentOwner ? { ...statusResult, currentOwner } : statusResult;
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          options.onStatus?.(result);
        }),
      ),
    );
  }).pipe(Atom.setIdleTTL(2 * 60_000), Atom.withLabel(`${prefix}:direct-status`));

  const directProfileSettingsAtom = Atom.family((profile: string) =>
    Atom.make((get) => {
      get(directStatusRevisionAtom);
      get(options.urlAtom);
      if (options.externalRevisionAtom) {
        get(options.externalRevisionAtom);
      }
      return viaControlPlane((controlPlane) =>
        ControlPlaneSandboxes.profileSettings(controlPlane, profile, { fetch: controlPlaneFetch }),
      );
    }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`${prefix}:direct-profile-settings`)),
  );

  const directTeamAtom = Atom.make((get) => {
    get(directStatusRevisionAtom);
    get(options.urlAtom);
    if (options.externalRevisionAtom) {
      get(options.externalRevisionAtom);
    }
    return viaControlPlane((controlPlane) =>
      ControlPlaneSandboxes.team(controlPlane, { fetch: controlPlaneFetch }),
    );
  }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`${prefix}:direct-team`));

  function routeCommand<Input, A, E>(
    hostCommand: GuardedCommand<Input, A, E>,
    direct: (controlPlane: SandboxControlPlane, input: Input, signal: AbortSignal) => Promise<A>,
    onDirectSuccess?: (target: SandboxHostTarget<Input>) => void,
  ): GuardedCommand<Input, A, E | SandboxOperationError> {
    return {
      label: hostCommand.label,
      run: (registry, target) =>
        isControlPlaneSandboxHost(target.environmentId)
          ? viaControlPlane((controlPlane, signal) =>
              direct(controlPlane, target.input, signal),
            ).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  onDirectSuccess?.(target);
                  invalidateDirectStatus();
                }),
              ),
            )
          : hostCommand.run(registry, target),
      permissionAtom: (environmentId) =>
        isControlPlaneSandboxHost(environmentId)
          ? options.signedInAtom
          : hostCommand.permissionAtom(environmentId),
    };
  }

  return {
    directStatusRevisionAtom,
    directStatusAtom,
    invalidateDirectStatus,
    invalidateStatus,
    statusAtom: (
      hostEnvironmentId: EnvironmentId,
      input: SandboxStatusInput = {},
    ): Atom.Atom<AsyncResult.AsyncResult<SandboxStatusResult, unknown>> =>
      isControlPlaneSandboxHost(hostEnvironmentId)
        ? directStatusAtom
        : options.hostAtoms.status({ environmentId: hostEnvironmentId, input }),
    profileSettingsAtom: (
      hostEnvironmentId: EnvironmentId,
      profile: string,
    ): Atom.Atom<AsyncResult.AsyncResult<SandboxProfileSettingsResult, unknown>> =>
      isControlPlaneSandboxHost(hostEnvironmentId)
        ? directProfileSettingsAtom(profile)
        : options.hostAtoms.profileSettings({
            environmentId: hostEnvironmentId,
            input: { profile },
          }),
    teamAtom: (
      hostEnvironmentId: EnvironmentId,
    ): Atom.Atom<AsyncResult.AsyncResult<SandboxTeamResult, unknown>> =>
      isControlPlaneSandboxHost(hostEnvironmentId)
        ? directTeamAtom
        : options.hostAtoms.team({ environmentId: hostEnvironmentId, input: {} }),
    commands: {
      sleep: routeCommand(options.hostAtoms.sleep, (controlPlane, input, signal) =>
        ControlPlaneSandboxes.sleep(controlPlane, input.name, {
          ...(input.profile ? { profile: input.profile } : {}),
          fetch: controlPlaneFetch,
          signal,
        }),
      ),
      remove: routeCommand(
        options.hostAtoms.remove,
        (controlPlane, input, signal) =>
          ControlPlaneSandboxes.remove(controlPlane, input.name, input.force ?? true, {
            ...(input.profile ? { profile: input.profile } : {}),
            fetch: controlPlaneFetch,
            signal,
          }),
        options.onRemoveSuccess,
      ),
      runPluginAction: routeCommand(
        options.hostAtoms.runPluginAction,
        (controlPlane, input, signal) =>
          ControlPlaneSandboxes.runPluginAction(
            controlPlane,
            {
              name: input.name,
              command: input.command,
              ...(input.profile ? { profile: input.profile } : {}),
              ...(input.tree ? { tree: input.tree } : {}),
            },
            { fetch: controlPlaneFetch, signal },
          ),
      ),
      setProfileSetting: routeCommand(options.hostAtoms.setProfileSetting, (controlPlane, input) =>
        ControlPlaneSandboxes.setProfileSetting(controlPlane, input, {
          fetch: controlPlaneFetch,
        }),
      ),
      createProfile: routeCommand(options.hostAtoms.createProfile, (controlPlane, input) =>
        ControlPlaneSandboxes.createProfile(controlPlane, input, { fetch: controlPlaneFetch }),
      ),
      removeProfile: routeCommand(options.hostAtoms.removeProfile, (controlPlane, input) =>
        ControlPlaneSandboxes.removeProfile(controlPlane, input.name, {
          fetch: controlPlaneFetch,
        }),
      ),
      addTeamMember: routeCommand(options.hostAtoms.addTeamMember, (controlPlane, input) =>
        ControlPlaneSandboxes.addTeamMember(controlPlane, input, { fetch: controlPlaneFetch }),
      ),
      removeTeamMember: routeCommand(options.hostAtoms.removeTeamMember, (controlPlane, input) =>
        ControlPlaneSandboxes.removeTeamMember(controlPlane, input.email, {
          fetch: controlPlaneFetch,
        }),
      ),
    },
  };
}
