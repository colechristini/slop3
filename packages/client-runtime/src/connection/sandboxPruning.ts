import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_DELETED_SANDBOX_ARCHIVE_RETENTION_DAYS } from "@t3tools/contracts/sandbox";

import type { StoredConnectionActivity } from "../platform/storageDocument.ts";
import { isSandboxCatalogEntry } from "../state/sandboxLogic.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface StaleSandboxConnectionsInput {
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly activity: ReadonlyMap<EnvironmentId, StoredConnectionActivity>;
  /** Null keeps every connection the age rule would remove; a gone sandbox's still goes. */
  readonly retentionDays: number | null;
  /**
   * Days a deleted sandbox holding local threads stays archived before eviction.
   * Defaults to 90 days when `retentionDays !== null`, or null when `retentionDays === null`.
   */
  readonly deletedArchiveRetentionDays?: number | null;
  readonly now: number;
  /** Connected now, platform-managed, or otherwise kept whatever happens. */
  readonly keep: ReadonlySet<EnvironmentId>;
  /** Trying to connect now: kept unless the sandbox is gone, since it may be waking. */
  readonly connecting?: ReadonlySet<EnvironmentId>;
  /** Saved sandboxes whose label does not say so. */
  readonly sandboxIds?: ReadonlySet<EnvironmentId>;
  /** Whether the sandbox behind a connection is known to be deleted. */
  readonly isGone?: (environmentId: EnvironmentId) => boolean;
  /** Whether the sandbox behind a connection is known to be asleep. */
  readonly isAsleep?: (environmentId: EnvironmentId) => boolean;
  /** Whether this device holds threads from the environment, which a removal would lose. */
  readonly hasLocalThreads?: (environmentId: EnvironmentId) => boolean;
}

export interface StaleSandboxConnections {
  readonly remove: ReadonlyArray<EnvironmentId>;
  /** Sleeping or archived sandboxes parked so they stop retrying without losing cached threads. */
  readonly pause: ReadonlyArray<EnvironmentId>;
  /** Sandbox connections with no recorded activity, to stamp as first seen now. */
  readonly stamp: ReadonlyArray<EnvironmentId>;
}

/**
 * Separates supervisor sleep from catalog/cache removal:
 * - Asleep sandboxes are parked in `pause` regardless of `retentionDays` so cached threads stay readable.
 * - Deleted sandboxes are removed when they have no local threads, or parked until the archive horizon.
 * - Other idle sandboxes expire after `retentionDays` unless they hold local threads (then parked).
 */
export function selectStaleSandboxConnections(
  input: StaleSandboxConnectionsInput,
): StaleSandboxConnections {
  const remove: Array<EnvironmentId> = [];
  const pause: Array<EnvironmentId> = [];
  const stamp: Array<EnvironmentId> = [];
  const cutoff = input.retentionDays === null ? null : input.now - input.retentionDays * DAY_MS;
  const archiveRetentionDays =
    input.deletedArchiveRetentionDays !== undefined
      ? input.deletedArchiveRetentionDays
      : input.retentionDays === null
        ? null
        : DEFAULT_DELETED_SANDBOX_ARCHIVE_RETENTION_DAYS;
  const deletedCutoff =
    archiveRetentionDays === null ? null : input.now - archiveRetentionDays * DAY_MS;
  for (const [environmentId, entry] of input.entries) {
    if (entry.target._tag === "PrimaryConnectionTarget" || entry.pinned === true) continue;
    if (input.keep.has(environmentId)) continue;
    const isSandbox =
      entry.sandbox !== undefined ||
      isSandboxCatalogEntry(entry) ||
      input.sandboxIds?.has(environmentId) === true;
    if (!isSandbox) continue;
    const gone = entry.sandbox?.lifecycle === "deleted" || input.isGone?.(environmentId) === true;
    const asleep =
      !gone && (entry.sandbox?.lifecycle === "asleep" || input.isAsleep?.(environmentId) === true);
    if (!gone && input.connecting?.has(environmentId) === true) continue;
    const activity = input.activity.get(environmentId);
    if (activity === undefined) stamp.push(environmentId);
    const lastUsed =
      activity === undefined
        ? input.now
        : Math.max(activity.addedAt, activity.lastConnectedAt ?? 0);
    const expired = cutoff !== null && lastUsed < cutoff;
    const deletedExpired = deletedCutoff !== null && lastUsed < deletedCutoff;
    const hasThreads = input.hasLocalThreads?.(environmentId) === true;
    if (asleep) {
      pause.push(environmentId);
    } else if (gone) {
      if (hasThreads && !deletedExpired) {
        pause.push(environmentId);
      } else {
        remove.push(environmentId);
      }
    } else if (expired) {
      if (hasThreads) {
        pause.push(environmentId);
      } else {
        remove.push(environmentId);
      }
    }
  }
  return { remove, pause, stamp: stamp.filter((id) => !remove.includes(id)) };
}
