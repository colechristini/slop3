/**
 * Two-tier cleanup for sandbox links (only links an sbxctl control plane made; manual links are
 * never touched). Idle sandboxes release their Cloudflare tunnel and DNS record after
 * `retentionDays` while keeping the lightweight link row dormant so clients keep cached threads
 * visible without 403s. Dormant links are revoked only after `hardRevokeDays`.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS,
  DEFAULT_SANDBOX_DORMANT_LINK_REVOKE_DAYS,
} from "@t3tools/contracts/sandbox";

import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { unlinkEnvironmentRecord } from "../http/Api.ts";
import * as EnvironmentCredentials from "./EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

// The sweep runs every five minutes beside the other prune jobs. Each release/unlink is a few
// Cloudflare calls done one at a time, so a batch stays well inside its timeout and the Worker's
// six connections; 120 an hour clears an account's backlog within the hour.
export const STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE = 10;
export const STALE_SANDBOX_LINK_SWEEP_SCAN_LIMIT = 100;

export interface StaleSandboxLinkSweepResult {
  readonly mode: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly retentionDays: number;
  readonly hardRevokeDays: number;
  /** Active sandbox tunnels unused for `retentionDays`, before this sweep. */
  readonly staleTunnels: number;
  readonly releasedTunnels: number;
  /** Dormant/active sandbox links unused for `hardRevokeDays`, before this sweep. */
  readonly stale: number;
  readonly unlinked: number;
  /** Used, connected, or linked again between listing and cleanup. */
  readonly kept: number;
  readonly failed: number;
}

export class StaleSandboxLinks extends Context.Service<
  StaleSandboxLinks,
  {
    readonly sweep: Effect.Effect<
      StaleSandboxLinkSweepResult,
      EnvironmentLinks.EnvironmentLinkUsagePersistenceError
    >;
  }
>()("t3code-relay/environments/StaleSandboxLinks") {}

const make = Effect.gen(function* () {
  const config = yield* RelayConfiguration.RelayConfiguration;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const credentials = yield* EnvironmentCredentials.EnvironmentCredentials;
  const managedEndpointProvider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const transactions = yield* RelayDb.RelayTransactions;
  // unlinkEnvironmentRecord reads these from context; capture them once for the service.
  const unlinkContext =
    yield* Effect.context<Effect.Services<ReturnType<typeof unlinkEnvironmentRecord>>>();

  // The revoke is the user unlink's, made conditional on the link still being unused; the rest
  // is the user unlink itself, which finishes the teardown of a link that is already revoked.
  const unlinkStale = Effect.fn("relay.stale_sandbox_links.unlink")(function* (
    link: EnvironmentLinks.StaleSandboxLink,
    before: string,
  ) {
    yield* Effect.annotateCurrentSpan({ "relay.environment_id": link.environmentId });
    const revoked = yield* transactions.withTransaction(
      Effect.gen(function* () {
        const revoked = yield* links.revokeStaleSandbox({ ...link, before });
        if (revoked !== null) {
          yield* credentials.revokeForEnvironmentPublicKey({
            environmentId: link.environmentId,
            environmentPublicKey: revoked.environmentPublicKey,
          });
        }
        return revoked;
      }),
    );
    if (revoked === null) return false;
    yield* unlinkEnvironmentRecord({
      userId: link.userId,
      environmentId: link.environmentId,
      managedEndpointNamespace: config.managedEndpointNamespace,
    }).pipe(Effect.provideContext(unlinkContext));
    return true;
  });

  const sweep = Effect.gen(function* () {
    const mode = config.sandboxLinkCleanupMode ?? "off";
    const retentionDays =
      config.sandboxLinkRetentionDays ?? DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS;
    const hardRevokeDays = Math.max(
      config.sandboxLinkHardRevokeDays ?? DEFAULT_SANDBOX_DORMANT_LINK_REVOKE_DAYS,
      retentionDays,
    );
    const result = {
      mode,
      retentionDays,
      hardRevokeDays,
      staleTunnels: 0,
      releasedTunnels: 0,
      stale: 0,
      unlinked: 0,
      kept: 0,
      failed: 0,
    };
    if (mode === "off") return result;
    const now = yield* DateTime.now;
    const releaseBefore = DateTime.formatIso(DateTime.subtract(now, { days: retentionDays }));
    const revokeBefore = DateTime.formatIso(DateTime.subtract(now, { days: hardRevokeDays }));
    result.staleTunnels = yield* links.countStaleActiveSandboxTunnels({ before: releaseBefore });
    result.stale = yield* links.countStaleSandbox({ before: revokeBefore });
    if (mode === "dry-run" || (result.staleTunnels === 0 && result.stale === 0)) return result;

    if (result.staleTunnels > 0) {
      let after:
        | {
            readonly lastUsedAt: string;
            readonly userId: string;
            readonly environmentId: string;
          }
        | undefined;
      let scanned = 0;
      while (
        result.releasedTunnels + result.failed < STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE &&
        scanned < STALE_SANDBOX_LINK_SWEEP_SCAN_LIMIT
      ) {
        const pageLimit = Math.min(
          STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE,
          STALE_SANDBOX_LINK_SWEEP_SCAN_LIMIT - scanned,
        );
        const tunnelCandidates = yield* links.listStaleActiveSandboxTunnels({
          before: releaseBefore,
          limit: pageLimit,
          ...(after ? { after } : {}),
        });
        if (tunnelCandidates.length === 0) break;
        scanned += tunnelCandidates.length;
        for (const link of tunnelCandidates) {
          if (result.releasedTunnels + result.failed >= STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE) {
            break;
          }
          const exit = yield* Effect.exit(
            managedEndpointProvider.release({
              userId: link.userId,
              environmentId: link.environmentId,
              expectedStatus: "down",
              expectedInactiveBefore: releaseBefore,
              markReleased: true,
            }),
          );
          if (exit._tag === "Failure") {
            result.failed += 1;
            yield* Effect.logWarning("Could not release an unused sandbox tunnel", {
              "relay.user_id": link.userId,
              "relay.environment_id": link.environmentId,
              cause: exit.cause,
            });
          } else if (exit.value) {
            result.releasedTunnels += 1;
            yield* Effect.logInfo("Released an unused sandbox tunnel", {
              "relay.user_id": link.userId,
              "relay.environment_id": link.environmentId,
              lastUsedAt: link.lastUsedAt,
            });
          } else {
            result.kept += 1;
          }
        }
        const last = tunnelCandidates[tunnelCandidates.length - 1]!;
        after = {
          lastUsedAt: last.lastUsedAt,
          userId: last.userId,
          environmentId: last.environmentId,
        };
        if (tunnelCandidates.length < pageLimit) break;
      }
    }

    if (result.stale > 0) {
      const candidates = yield* links.listStaleSandbox({
        before: revokeBefore,
        limit: STALE_SANDBOX_LINK_SWEEP_BATCH_SIZE,
      });
      for (const link of candidates) {
        const exit = yield* Effect.exit(unlinkStale(link, revokeBefore));
        if (exit._tag === "Failure") {
          result.failed += 1;
          // A failed revoke is listed again next sweep. A failed teardown after it is finished like
          // a failed user unlink's: by the next link of that environment, or the tunnel reaper.
          yield* Effect.logWarning("Could not unlink an unused sandbox link", {
            "relay.user_id": link.userId,
            "relay.environment_id": link.environmentId,
            cause: exit.cause,
          });
        } else if (exit.value) {
          result.unlinked += 1;
          yield* Effect.logInfo("Unlinked an unused sandbox link", {
            "relay.user_id": link.userId,
            "relay.environment_id": link.environmentId,
            lastUsedAt: link.lastUsedAt,
          });
        } else {
          result.kept += 1;
        }
      }
    }
    return result;
  }).pipe(
    Effect.tap((result) =>
      Effect.annotateCurrentSpan(
        Object.fromEntries(
          Object.entries(result).map(([key, value]) => [`relay.stale_sandbox_links.${key}`, value]),
        ),
      ),
    ),
    Effect.withSpan("relay.stale_sandbox_links.sweep"),
  );

  return StaleSandboxLinks.of({ sweep });
});

export const layer = Layer.effect(StaleSandboxLinks, make);
