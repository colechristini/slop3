import type { EnvironmentId as EnvironmentIdType } from "@t3tools/contracts/baseSchemas";
import type { SandboxCatalogMetadata } from "@t3tools/contracts/sandbox";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentRegistry from "../connection/registry.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { AVAILABLE_CONNECTION_STATE, hostAnswered } from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  PullRequestRoutingPermissions,
  type PullRequestRoutingPermission,
  type StoredPullRequestRoutingPermission,
} from "../connection/pullRequestRoutingPermissions.ts";
import { groupUpdates } from "./groupedUpdates.ts";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  createRuntimeCommand,
  environmentSessionGenerationAtom,
  followStreamInEnvironment,
} from "./runtime.ts";

export interface EnvironmentCatalogState {
  readonly isReady: boolean;
  readonly entries: ReadonlyMap<EnvironmentIdType, ConnectionCatalogEntry>;
}

export function* enabledEnvironmentIds(
  catalog: EnvironmentCatalogState,
): Generator<EnvironmentIdType> {
  for (const [environmentId, entry] of catalog.entries) {
    if (entry.enabled && entry.unsupportedReason === undefined) {
      yield environmentId;
    }
  }
}

/** The user switched this environment off; an environment the catalog lacks is not off. */
export function environmentTurnedOff(
  catalog: EnvironmentCatalogState,
  environmentId: EnvironmentIdType,
): boolean {
  return catalog.entries.get(environmentId)?.enabled === false;
}

const EMPTY_ENVIRONMENT_CATALOG_STATE: EnvironmentCatalogState = Object.freeze({
  isReady: false,
  entries: new Map(),
});

export function createCheckHttpOriginCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return createRuntimeCommand(runtime, {
    label: "environment-catalog:check-http-origin",
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry.run(
            environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.flatMap((supervisor) => supervisor.checkHttpOrigin ?? Effect.void),
            ),
          ),
        ),
        Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }),
      ),
  });
}

export function createEnvironmentCatalogAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const serial = { mode: "serial" as const, key: () => "environment-catalog" };
  const catalogAtom = runtime.atom(
    Stream.unwrap(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.map((registry) =>
          SubscriptionRef.changes(registry.entries).pipe(
            Stream.map((entries) => ({
              isReady: true,
              entries,
            })),
          ),
        ),
      ),
    ),
    { initialValue: EMPTY_ENVIRONMENT_CATALOG_STATE },
  );

  const catalogValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(catalogAtom), () => EMPTY_ENVIRONMENT_CATALOG_STATE),
  ).pipe(Atom.withLabel("environment-catalog-value"));

  const pullRequestRoutingPermissionsAtom = runtime.atom(
    Stream.unwrap(
      PullRequestRoutingPermissions.pipe(Effect.map((permissions) => permissions.changes)),
    ),
    { initialValue: [] as ReadonlyArray<StoredPullRequestRoutingPermission> },
  );
  const pullRequestRoutingPermissionsValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(pullRequestRoutingPermissionsAtom), () => []),
  ).pipe(Atom.withLabel("environment-pull-request-routing-permissions"));
  const setPullRequestRoutingPermission = createRuntimeCommand(runtime, {
    label: "environment-catalog:pull-request-routing-permission",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: Effect.fn(function* (input: {
      readonly environmentId: EnvironmentIdType;
      readonly permission: PullRequestRoutingPermission;
    }) {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
      if (entry === undefined)
        return yield* new EnvironmentRegistry.EnvironmentNotRegisteredError({
          environmentId: input.environmentId,
        });
      const permissions = yield* PullRequestRoutingPermissions;
      yield* permissions.set(entry, input.permission);
    }),
  });

  const networkStatusAtom = runtime.atom(
    Stream.unwrap(
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.map((registry) => SubscriptionRef.changes(registry.networkStatus)),
      ),
    ),
    { initialValue: "unknown" as const },
  );

  const networkStatusValueAtom = Atom.make((get) =>
    AsyncResult.getOrElse(get(networkStatusAtom), () => "unknown" as const),
  ).pipe(Atom.withLabel("environment-network-status-value"));

  const sourceStateAtom = Atom.family((environmentId: EnvironmentIdType) =>
    runtime.atom(
      followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) => SubscriptionRef.changes(supervisor.state)),
          ),
        ),
      ),
      { initialValue: AVAILABLE_CONNECTION_STATE },
    ),
  );
  const stateAtom = Atom.family((environmentId: EnvironmentIdType) =>
    groupUpdates(sourceStateAtom(environmentId)),
  );
  /** Follows the connection itself, which `stateAtom` can show later (see `groupUpdates`). */
  const hostAnsweredAtom = Atom.family((environmentId: EnvironmentIdType) =>
    Atom.make((get) =>
      hostAnswered(
        AsyncResult.getOrElse(
          get(sourceStateAtom(environmentId)),
          () => AVAILABLE_CONNECTION_STATE,
        ),
      ),
    ).pipe(Atom.withLabel(`environment-host-answered:${environmentId}`)),
  );

  const sessionGenerationAtom = (environmentId: EnvironmentIdType) =>
    environmentSessionGenerationAtom(runtime, environmentId);

  const register = createRuntimeCommand(runtime, {
    label: "environment-catalog:register",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (
      input:
        | Parameters<EnvironmentRegistry.EnvironmentRegistry["Service"]["register"]>[0]
        | {
            readonly registration: Parameters<
              EnvironmentRegistry.EnvironmentRegistry["Service"]["register"]
            >[0];
            readonly sandbox?: SandboxCatalogMetadata;
          },
    ) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          "_tag" in input
            ? registry.register(input)
            : registry.register(
                input.registration,
                input.sandbox === undefined ? undefined : { sandbox: input.sandbox },
              ),
        ),
      ),
  });
  const remove = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (
      input:
        | EnvironmentIdType
        | { readonly environmentId: EnvironmentIdType; readonly recordRemoval?: boolean },
    ) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          typeof input === "string"
            ? registry.remove(input)
            : registry.remove(
                input.environmentId,
                input.recordRemoval === undefined
                  ? undefined
                  : { recordRemoval: input.recordRemoval },
              ),
        ),
      ),
  });
  const removeRelayEnvironments = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove-relay-environments",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (_input: void) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.removeRelayEnvironments()),
      ),
  });
  const setEnabled = createRuntimeCommand(runtime, {
    label: "environment-catalog:set-enabled",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly enabled: boolean }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.setEnabled(input.environmentId, input.enabled)),
      ),
  });
  const setPinned = createRuntimeCommand(runtime, {
    label: "environment-catalog:set-pinned",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly pinned: boolean }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.setPinned(input.environmentId, input.pinned)),
      ),
  });
  const setSandboxMetadata = createRuntimeCommand(runtime, {
    label: "environment-catalog:set-sandbox-metadata",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: {
      readonly environmentId: EnvironmentIdType;
      readonly sandbox: SandboxCatalogMetadata | null;
    }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) =>
          registry.setSandboxMetadata(input.environmentId, input.sandbox),
        ),
      ),
  });
  const pruneStaleSandboxConnections = createRuntimeCommand(runtime, {
    label: "environment-catalog:prune-stale-sandbox-connections",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (options: EnvironmentRegistry.PruneSandboxConnectionsOptions) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.pruneStaleSandboxConnections(options)),
      ),
  });
  const removeRoute = createRuntimeCommand(runtime, {
    label: "environment-catalog:remove-route",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: { readonly environmentId: EnvironmentIdType; readonly routeId: string }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.removeRoute(input.environmentId, input.routeId)),
      ),
  });
  const reorderRoutes = createRuntimeCommand(runtime, {
    label: "environment-catalog:reorder-routes",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (input: {
      readonly environmentId: EnvironmentIdType;
      readonly routeIds: ReadonlyArray<string>;
    }) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.reorderRoutes(input.environmentId, input.routeIds)),
      ),
  });
  const retryNow = createRuntimeCommand(runtime, {
    label: "environment-catalog:retry-now",
    scheduler: commandScheduler,
    concurrency: serial,
    execute: (environmentId: EnvironmentIdType) =>
      EnvironmentRegistry.EnvironmentRegistry.pipe(
        Effect.flatMap((registry) => registry.retryNow(environmentId)),
      ),
  });
  const checkHttpOrigin = createCheckHttpOriginCommand(runtime);

  return {
    catalogAtom,
    catalogValueAtom,
    pullRequestRoutingPermissionsValueAtom,
    setPullRequestRoutingPermission,
    networkStatusAtom,
    networkStatusValueAtom,
    stateAtom,
    hostAnsweredAtom,
    sessionGenerationAtom,
    register,
    remove,
    removeRoute,
    reorderRoutes,
    removeRelayEnvironments,
    retryNow,
    checkHttpOrigin,
    setEnabled,
    setPinned,
    setSandboxMetadata,
    pruneStaleSandboxConnections,
  };
}

/** Waits for saved connections to try connecting once, so one still in use counts as connected. */
const SANDBOX_PRUNE_FIRST_DELAY = Duration.seconds(30);
const SANDBOX_PRUNE_INTERVAL = Duration.hours(1);

/**
 * Clears out deleted sandboxes' connections at once, then also removes old ones shortly after
 * start, hourly, and whenever `subscribe` reports a change. Returns a stop function.
 */
export function startSandboxConnectionPruning<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly command: AtomCommand<
    EnvironmentRegistry.PruneSandboxConnectionsOptions,
    ReadonlyArray<EnvironmentIdType>,
    E
  >;
  readonly options: () => EnvironmentRegistry.PruneSandboxConnectionsOptions;
  readonly subscribe?: (onChange: () => void) => () => void;
}): () => void {
  let started = false;
  const run = (options: () => EnvironmentRegistry.PruneSandboxConnectionsOptions) =>
    Effect.suspend(() => input.command.run(input.registry, options())).pipe(
      Effect.ignoreCause({ log: true }),
    );
  const prune = run(input.options);
  const fibers = new Set<Fiber.Fiber<unknown>>();
  const fork = (effect: Effect.Effect<unknown>) => {
    const fiber = Effect.runFork(effect);
    fibers.add(fiber);
    fiber.addObserver(() => fibers.delete(fiber));
  };
  // The age rule waits: a sandbox still in use has not reconnected yet at start.
  fork(run(() => ({ ...input.options(), retentionDays: null })));
  fork(
    Effect.sleep(SANDBOX_PRUNE_FIRST_DELAY).pipe(
      Effect.andThen(
        Effect.sync(() => {
          started = true;
        }),
      ),
      Effect.andThen(prune.pipe(Effect.repeat(Schedule.spaced(SANDBOX_PRUNE_INTERVAL)))),
    ),
  );
  const unsubscribe = input.subscribe?.(() => {
    fork(started ? prune : run(() => ({ ...input.options(), retentionDays: null })));
  });
  return () => {
    unsubscribe?.();
    for (const fiber of fibers) Effect.runFork(Fiber.interrupt(fiber));
    fibers.clear();
  };
}
