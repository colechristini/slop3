import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import {
  SANDBOX_CREATED_BY_TAG_KEY,
  sandboxCanonicalEnvironmentId,
  type SandboxAuthority,
  type SandboxCatalogMetadata,
  type SandboxConnectionInfo,
  type SandboxEntry,
  type SandboxProfileInfo,
  type SandboxProfileProvider,
  type SandboxStatusResult,
  sandboxNameFromLabel,
} from "@t3tools/contracts/sandbox";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { type ServerSettings, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  mergeSandboxProviders,
  validateSandboxProviderName,
} from "@t3tools/shared/sandbox/controlPlane";
import { displaySandboxName, type SandboxNameScript } from "@t3tools/shared/sandbox/sandboxNames";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type {
  EnvironmentConnectionPhase,
  EnvironmentConnectionPresentation,
} from "../connection/presentation.ts";

/**
 * The sandbox "host" when a control plane is set: no environment, but this device asking the
 * control plane itself. No real environment has this id (they are UUIDs).
 */
export const CONTROL_PLANE_SANDBOX_HOST = EnvironmentId.make("sbxctl-control-plane");

export function isControlPlaneSandboxHost(
  environmentId: EnvironmentId | string | null | undefined,
): boolean {
  return environmentId === CONTROL_PLANE_SANDBOX_HOST;
}

/** How the control plane is named where a host's label would be: its address, without https. */
export function controlPlaneHostLabel(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

export function normalizeSandboxAuthority(authority: SandboxAuthority): SandboxAuthority {
  return authority.kind === "control-plane"
    ? { kind: "control-plane", url: authority.url.trim().replace(/\/+$/, "") }
    : authority;
}

export function sandboxAuthoritiesEqual(
  left?: SandboxAuthority | null,
  right?: SandboxAuthority | null,
): boolean {
  if (!left || !right) return left == null && right == null;
  if (left.kind !== right.kind) return false;
  if (left.kind === "control-plane" && right.kind === "control-plane") {
    return left.url.trim().replace(/\/+$/, "") === right.url.trim().replace(/\/+$/, "");
  }
  return (
    left.kind === "host-environment" &&
    right.kind === "host-environment" &&
    left.hostEnvironmentId === right.hostEnvironmentId
  );
}

function sameSleepThreads(
  left?: ReadonlyArray<NonNullable<SandboxCatalogMetadata["sleepThreads"]>[number]>,
  right?: ReadonlyArray<NonNullable<SandboxCatalogMetadata["sleepThreads"]>[number]>,
): boolean {
  const leftLen = left?.length ?? 0;
  const rightLen = right?.length ?? 0;
  if (leftLen !== rightLen) return false;
  for (let index = 0; index < leftLen; index += 1) {
    const a = left![index]!;
    const b = right![index]!;
    if (a.threadId !== b.threadId || a.status !== b.status || a.updatedAt !== b.updatedAt) {
      return false;
    }
  }
  return true;
}

export function sameSandboxCatalogMetadata(
  left?: SandboxCatalogMetadata,
  right?: SandboxCatalogMetadata,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    sandboxAuthoritiesEqual(left.authority, right.authority) &&
    left.sandboxName === right.sandboxName &&
    left.profile === right.profile &&
    left.repo === right.repo &&
    left.workspaceRoot === right.workspaceRoot &&
    left.lifecycle === right.lifecycle &&
    sameSleepThreads(left.sleepThreads, right.sleepThreads)
  );
}

/**
 * Only the authority that owns a sandbox catalog entry may mark it deleted when absent from
 * status. Unscoped legacy entries remain claimable until an authority sees them live.
 */
export function doesAuthorityOwnCatalogEntry(
  entry: ConnectionCatalogEntry,
  authority: SandboxAuthority,
): boolean {
  if (entry.sandbox?.authority === undefined) return false;
  return sandboxAuthoritiesEqual(entry.sandbox.authority, authority);
}

function isCompatibleSandboxBinding(
  entry: ConnectionCatalogEntry,
  input: {
    readonly authority?: SandboxAuthority | null | undefined;
    readonly profile?: string | null | undefined;
  },
): boolean {
  const bound = entry.sandbox;
  if (!bound) return false;
  if (
    input.authority &&
    bound.authority &&
    !sandboxAuthoritiesEqual(bound.authority, input.authority)
  ) {
    return false;
  }
  const incomingProfile = input.profile?.trim();
  const boundProfile = bound.profile?.trim();
  if (incomingProfile && boundProfile && incomingProfile !== boundProfile) {
    return false;
  }
  return true;
}

/** A saved sandbox can be woken before its own connection or session exists. */
export function canWakeDisconnectedSandbox(
  connection: EnvironmentConnectionPresentation | null | undefined,
): boolean {
  return (
    connection?.phase !== "connected" &&
    connection?.phase !== "unsupported" &&
    connection?.phase !== "offline" &&
    !connection?.awaitingApproval
  );
}

const SANDBOX_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_SANDBOX_NAME_LENGTH = 31;

/** What is wrong with a sandbox name a person typed, or null when it is empty or fine. */
export function sandboxNameProblem(name: string): "too-long" | "invalid" | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > MAX_SANDBOX_NAME_LENGTH) return "too-long";
  return SANDBOX_NAME_PATTERN.test(trimmed) ? null : "invalid";
}

/**
 * Normalizes a requested branch into the bare branch name expected by `sbx up --branch`.
 */
export function normalizeSandboxCloneBranch(branch: string | null | undefined): string | null {
  const trimmed = branch?.trim();
  if (!trimmed) {
    return null;
  }
  const stripped = trimmed
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");
  return stripped.length > 0 ? stripped : null;
}

export function normalizeRepoIdentifier(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;

  // SSH SCP-like syntax: git@github.com:owner/repo(.git)
  const scpMatch = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(trimmed);
  if (scpMatch?.[1]) {
    return scpMatch[1]
      .replace(/\.git$/i, "")
      .replace(/^\/+/, "")
      .toLowerCase();
  }

  // URL syntax: https://github.com/owner/repo(.git) or ssh://...
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const path = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
      return path.length > 0 ? path.toLowerCase() : null;
    } catch {
      return trimmed.replace(/\.git$/i, "").toLowerCase();
    }
  }

  return trimmed
    .replace(/\.git$/i, "")
    .replace(/^\/+/, "")
    .toLowerCase();
}

export function repoMatchesSandbox(
  sandboxRepo: string | null | undefined,
  projectRepoUrl: string | null | undefined,
): boolean {
  const left = normalizeRepoIdentifier(sandboxRepo);
  const right = normalizeRepoIdentifier(projectRepoUrl);
  if (!left || !right) return false;
  if (left === right) return true;
  // Also match owner/repo against bare repo name if either side lacks an owner slash
  if (!left.includes("/") || !right.includes("/")) {
    const leftBase = left.split("/").pop();
    const rightBase = right.split("/").pop();
    return Boolean(leftBase && rightBase && leftBase === rightBase);
  }
  return false;
}

export function resolveEffectiveDefaultProfile(
  profiles: ReadonlyArray<SandboxProfileInfo>,
  statusDefaultProfile: string | null,
  preferredDefaultProfile?: string | null | ReadonlyArray<string | null | undefined>,
): string | null {
  const preferredCandidates = Array.isArray(preferredDefaultProfile)
    ? preferredDefaultProfile
    : [preferredDefaultProfile];
  for (const candidate of preferredCandidates) {
    const preferred = candidate?.trim();
    if (preferred && profiles.some((profile) => profile.name === preferred)) {
      return preferred;
    }
  }
  if (statusDefaultProfile && profiles.some((profile) => profile.name === statusDefaultProfile)) {
    return statusDefaultProfile;
  }
  return profiles.find((profile) => profile.isDefault)?.name ?? null;
}

/**
 * Where a device remembers the profile a project's last new sandbox used: its repository, so
 * every checkout of it agrees, else a local name for the project.
 */
export function sandboxProfileMemoryKey(input: {
  readonly repo?: string | null | undefined;
  readonly fallback?: string | null | undefined;
}): string | null {
  return normalizeRepoIdentifier(input.repo) ?? (input.fallback?.trim() || null);
}

export function resolveEffectiveProfile(
  profiles: ReadonlyArray<SandboxProfileInfo>,
  defaultProfile: string | null,
  selectedProfile?: string,
): string | null {
  if (selectedProfile && profiles.some((profile) => profile.name === selectedProfile)) {
    return selectedProfile;
  }
  if (defaultProfile && profiles.some((profile) => profile.name === defaultProfile)) {
    return defaultProfile;
  }
  return profiles.find((profile) => profile.isDefault)?.name ?? profiles[0]?.name ?? null;
}

export interface SandboxOwnerIdentity {
  readonly owner?: string | null | undefined;
  readonly person?: string | null | undefined;
  readonly email?: string | null | undefined;
}

export interface SandboxUsageCounts {
  readonly awake: number;
  readonly asleep: number;
  readonly total: number;
}

export interface SandboxProfileUsageRow extends SandboxUsageCounts {
  readonly profile: string;
}

export interface SandboxOwnerUsageRow extends SandboxUsageCounts {
  readonly owner: string | null;
  readonly isCurrentUser: boolean;
}

export interface SandboxUsageSummary {
  readonly hasKnownOwner: boolean;
  readonly currentOwnerLabel: string | null;
  readonly hasOwnedSandboxes: boolean;
  readonly hasOtherOwners: boolean;
  readonly all: SandboxUsageCounts;
  readonly yours: SandboxUsageCounts;
  readonly others: SandboxUsageCounts;
  readonly byProfile: ReadonlyArray<SandboxProfileUsageRow>;
  readonly byOwner: ReadonlyArray<SandboxOwnerUsageRow>;
}

function normalizedNonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

/** Picks a display label for the current sandbox user from person, owner, or email. */
export function resolveCurrentOwnerLabel(
  identity: SandboxOwnerIdentity | string | null | undefined,
): string | null {
  if (!identity) return null;
  if (typeof identity === "string") {
    const trimmed = identity.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  for (const candidate of [identity.person, identity.owner, identity.email]) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed.length > 0) return trimmed;
  }
  return null;
}

/** Returns whether a sandbox's `owner` field belongs to the provided local or signed-in user. */
export function matchesSandboxOwner(
  sandboxOwner: string | null | undefined,
  identity: SandboxOwnerIdentity | string | null | undefined,
): boolean {
  const normalizedSandboxOwner = normalizedNonEmpty(sandboxOwner);
  if (!normalizedSandboxOwner || !identity) return false;

  if (typeof identity === "string") {
    const normalizedIdentity = normalizedNonEmpty(identity);
    if (!normalizedIdentity) return false;
    if (normalizedSandboxOwner === normalizedIdentity) return true;
    const atIndex = normalizedIdentity.indexOf("@");
    return (
      !normalizedSandboxOwner.includes("@") &&
      atIndex > 0 &&
      normalizedIdentity.slice(0, atIndex) === normalizedSandboxOwner
    );
  }

  const person = normalizedNonEmpty(identity.person);
  const owner = normalizedNonEmpty(identity.owner);
  const email = normalizedNonEmpty(identity.email);

  if (
    normalizedSandboxOwner === person ||
    normalizedSandboxOwner === owner ||
    normalizedSandboxOwner === email
  ) {
    return true;
  }

  if (!person && !normalizedSandboxOwner.includes("@")) {
    for (const emailCandidate of [email, owner]) {
      if (!emailCandidate) continue;
      const atIndex = emailCandidate.indexOf("@");
      if (atIndex > 0 && emailCandidate.slice(0, atIndex) === normalizedSandboxOwner) {
        return true;
      }
    }
  }

  return false;
}

/** Returns true when `sandbox.owner` matches the current user identity. */
export function isSandboxOwnedByUser(
  sandbox: Pick<SandboxEntry, "owner">,
  identity: SandboxOwnerIdentity | string | null | undefined,
): boolean {
  return matchesSandboxOwner(sandbox.owner, identity);
}

export function rankSandboxesForProject(input: {
  readonly sandboxes: ReadonlyArray<SandboxEntry>;
  readonly projectRepoUrl?: string | null | undefined;
  readonly preferredProfile?: string | null | undefined;
  readonly preferredSandboxName?: string | null | undefined;
  readonly preferredOwner?: SandboxOwnerIdentity | string | null | undefined;
}): ReadonlyArray<SandboxEntry> {
  const { sandboxes, projectRepoUrl, preferredProfile, preferredSandboxName, preferredOwner } =
    input;
  const preferredName = preferredSandboxName?.trim() || null;
  const hasOwnerPreference = resolveCurrentOwnerLabel(preferredOwner) !== null;
  return [...sandboxes].sort((left, right) => {
    if (preferredName) {
      const leftPreferredScore = left.name === preferredName ? 0 : 1;
      const rightPreferredScore = right.name === preferredName ? 0 : 1;
      if (leftPreferredScore !== rightPreferredScore) {
        return leftPreferredScore - rightPreferredScore;
      }
    }

    if (hasOwnerPreference) {
      const leftOwnerScore = isSandboxOwnedByUser(left, preferredOwner) ? 0 : 1;
      const rightOwnerScore = isSandboxOwnedByUser(right, preferredOwner) ? 0 : 1;
      if (leftOwnerScore !== rightOwnerScore) {
        return leftOwnerScore - rightOwnerScore;
      }
    }

    const leftRepoScore = repoMatchesSandbox(left.repo, projectRepoUrl) ? 0 : 1;
    const rightRepoScore = repoMatchesSandbox(right.repo, projectRepoUrl) ? 0 : 1;
    if (leftRepoScore !== rightRepoScore) return leftRepoScore - rightRepoScore;

    if (preferredProfile) {
      const leftProfileScore = left.profile === preferredProfile ? 0 : 1;
      const rightProfileScore = right.profile === preferredProfile ? 0 : 1;
      if (leftProfileScore !== rightProfileScore) return leftProfileScore - rightProfileScore;
    }

    const leftStatusScore = left.status === "awake" ? 0 : 1;
    const rightStatusScore = right.status === "awake" ? 0 : 1;
    if (leftStatusScore !== rightStatusScore) return leftStatusScore - rightStatusScore;

    return left.name.localeCompare(right.name);
  });
}

/** Splits sandboxes into awake and sleeping lists while preserving input order. */
export function partitionSandboxesByStatus<T extends Pick<SandboxEntry, "status">>(
  sandboxes: ReadonlyArray<T>,
): {
  readonly awakeSandboxes: ReadonlyArray<T>;
  readonly sleepingSandboxes: ReadonlyArray<T>;
} {
  const awakeSandboxes: T[] = [];
  const sleepingSandboxes: T[] = [];
  for (const sandbox of sandboxes) {
    if (sandbox.status === "awake") {
      awakeSandboxes.push(sandbox);
    } else {
      sleepingSandboxes.push(sandbox);
    }
  }
  return { awakeSandboxes, sleepingSandboxes };
}

function addSandboxCount(
  counts: { awake: number; asleep: number; total: number },
  status: SandboxEntry["status"],
): void {
  if (status === "awake") counts.awake += 1;
  else counts.asleep += 1;
  counts.total += 1;
}

/** Summarizes fleet counts, current-user ownership split, and profile/owner usage breakdowns. */
export function summarizeSandboxUsage(input: {
  readonly sandboxes: ReadonlyArray<Pick<SandboxEntry, "status" | "owner" | "profile">>;
  readonly currentOwner?: SandboxOwnerIdentity | string | null | undefined;
}): SandboxUsageSummary {
  const currentOwnerLabel = resolveCurrentOwnerLabel(input.currentOwner);
  const hasKnownOwner = currentOwnerLabel !== null;
  const all = { awake: 0, asleep: 0, total: 0 };
  const yours = { awake: 0, asleep: 0, total: 0 };
  const others = { awake: 0, asleep: 0, total: 0 };
  let hasOwnedSandboxes = false;
  const yourSandboxes: Array<Pick<SandboxEntry, "status" | "owner" | "profile">> = [];
  const ownerMap = new Map<
    string,
    { owner: string | null; isCurrentUser: boolean; awake: number; asleep: number; total: number }
  >();

  for (const sandbox of input.sandboxes) {
    addSandboxCount(all, sandbox.status);
    const ownerDisplay = sandbox.owner?.trim() || null;
    if (ownerDisplay !== null) {
      hasOwnedSandboxes = true;
    }
    const ownedByUser = hasKnownOwner && isSandboxOwnedByUser(sandbox, input.currentOwner);
    if (ownedByUser) {
      addSandboxCount(yours, sandbox.status);
      yourSandboxes.push(sandbox);
    } else {
      addSandboxCount(others, sandbox.status);
    }

    const ownerKey = ownedByUser
      ? "__current_user__"
      : ownerDisplay
        ? `owner:${ownerDisplay.toLowerCase()}`
        : "__unowned__";
    let ownerBucket = ownerMap.get(ownerKey);
    if (!ownerBucket) {
      ownerBucket = {
        owner: ownedByUser ? (currentOwnerLabel ?? ownerDisplay) : ownerDisplay,
        isCurrentUser: ownedByUser,
        awake: 0,
        asleep: 0,
        total: 0,
      };
      ownerMap.set(ownerKey, ownerBucket);
    } else if (ownedByUser) {
      ownerBucket.isCurrentUser = true;
    }
    addSandboxCount(ownerBucket, sandbox.status);
  }

  const profileSource = hasKnownOwner && hasOwnedSandboxes ? yourSandboxes : input.sandboxes;
  const profileMap = new Map<
    string,
    { profile: string; awake: number; asleep: number; total: number }
  >();
  for (const sandbox of profileSource) {
    let bucket = profileMap.get(sandbox.profile);
    if (!bucket) {
      bucket = { profile: sandbox.profile, awake: 0, asleep: 0, total: 0 };
      profileMap.set(sandbox.profile, bucket);
    }
    addSandboxCount(bucket, sandbox.status);
  }

  const byProfile = [...profileMap.values()].sort(
    (left, right) =>
      right.awake - left.awake ||
      right.total - left.total ||
      left.profile.localeCompare(right.profile),
  );

  const byOwner = [...ownerMap.values()].sort(
    (left, right) =>
      Number(right.isCurrentUser) - Number(left.isCurrentUser) ||
      right.awake - left.awake ||
      right.total - left.total ||
      (left.owner === null ? 1 : 0) - (right.owner === null ? 1 : 0) ||
      (left.owner ?? "").localeCompare(right.owner ?? ""),
  );

  return {
    hasKnownOwner,
    currentOwnerLabel,
    hasOwnedSandboxes,
    hasOtherOwners: others.total > 0,
    all,
    yours,
    others,
    byProfile,
    byOwner,
  };
}

const T3_CREATED_BY_TAG_VALUES = new Set(["t3", "s3", "t3code", "s3code"]);

/** Whether a sandbox was created by T3 / S3 Code (tagged `created-by=t3`). */
export function isSandboxCreatedByT3(sandbox: Pick<SandboxEntry, "tags">): boolean {
  const value = sandbox.tags?.[SANDBOX_CREATED_BY_TAG_KEY]?.trim().toLowerCase();
  return value !== undefined && T3_CREATED_BY_TAG_VALUES.has(value);
}

/** Splits sandboxes into T3-managed ones and all others, keeping input order. */
export function partitionT3Sandboxes<T extends Pick<SandboxEntry, "name" | "tags">>(
  sandboxes: ReadonlyArray<T>,
  hasConnectedChats?: (sandbox: T) => boolean,
): {
  readonly t3Sandboxes: ReadonlyArray<T>;
  readonly otherSandboxes: ReadonlyArray<T>;
} {
  const t3Sandboxes: T[] = [];
  const otherSandboxes: T[] = [];
  for (const sandbox of sandboxes) {
    if (isSandboxCreatedByT3(sandbox) || hasConnectedChats?.(sandbox) === true) {
      t3Sandboxes.push(sandbox);
    } else {
      otherSandboxes.push(sandbox);
    }
  }
  return { t3Sandboxes, otherSandboxes };
}

function catalogEntryProfiles(entry: ConnectionCatalogEntry) {
  return [entry.profile, ...(entry.alternateRoutes?.map((route) => route.profile) ?? [])].flatMap(
    (profile) => (Option.isSome(profile) ? [profile.value] : []),
  );
}

function catalogEntrySshHosts(entry: ConnectionCatalogEntry): ReadonlyArray<string> {
  const hosts: string[] = [];
  for (const profile of catalogEntryProfiles(entry)) {
    if (profile._tag !== "SshConnectionProfile") continue;
    for (const candidate of [profile.target.alias, profile.target.hostname]) {
      const normalized = candidate.trim().replace(/\.nowake$/, "");
      if (normalized.length > 0 && !hosts.includes(normalized)) {
        hosts.push(normalized);
      }
    }
  }
  return hosts;
}

function catalogEntryHasSshHost(entry: ConnectionCatalogEntry, sshHost: string): boolean {
  const normalized = sshHost.trim().replace(/\.nowake$/, "");
  return normalized.length > 0 && catalogEntrySshHosts(entry).includes(normalized);
}

function normalizeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url.trim().replace(/\/+$/, "");
  }
}

function catalogEntryHasHttpOrigin(entry: ConnectionCatalogEntry, httpBaseUrl: string): boolean {
  const targetOrigin = normalizeOrigin(httpBaseUrl);
  return catalogEntryProfiles(entry).some(
    (profile) =>
      profile._tag === "BearerConnectionProfile" &&
      normalizeOrigin(profile.httpBaseUrl) === targetOrigin,
  );
}

/** All catalog labels that identify a sandbox (`<name>`, `sbx <name>`, `sbx-<name>`, SSH host, Tailscale host). */
function sandboxLabelsForEntry(
  sandbox: Pick<SandboxEntry, "name" | "sshHost"> & {
    readonly profile?: string | null | undefined;
  },
): ReadonlySet<string> {
  const labels = new Set<string>([sandbox.name, `sbx ${sandbox.name}`, `sbx-${sandbox.name}`]);
  const sshHost = sandbox.sshHost?.trim().replace(/\.nowake$/, "");
  if (sshHost && sshHost.length > 0) {
    labels.add(sshHost);
  }
  const profile = sandbox.profile?.trim();
  if (profile && profile.length > 0) {
    labels.add(`${profile}-${sandbox.name}`);
  }
  return labels;
}

/** All trimmed non-empty target and profile labels associated with a catalog entry. */
function catalogEntryLabels(entry: ConnectionCatalogEntry): ReadonlyArray<string> {
  const labels = new Set<string>();
  const targetLabel = entry.target.label.trim();
  if (targetLabel.length > 0) {
    labels.add(targetLabel);
  }
  for (const profile of catalogEntryProfiles(entry)) {
    const profileLabel = profile.label.trim();
    if (profileLabel.length > 0) {
      labels.add(profileLabel);
    }
  }
  return [...labels];
}

/**
 * Extracts the `sbxctl` sandbox name from a catalog entry when it represents a sandbox
 * (`sbx-<name>` SSH target, `sbx <name>` label, or `sbx-<name>` label). Primary connections
 * and regular remote hosts return `null`.
 */
export function extractSandboxNameFromCatalogEntry(entry: ConnectionCatalogEntry): string | null {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return null;
  }

  const boundName = entry.sandbox?.sandboxName.trim();
  if (boundName && boundName.length > 0) {
    return boundName;
  }

  for (const host of catalogEntrySshHosts(entry)) {
    if (host.startsWith("sbx-") && host.length > 4) {
      return host.slice(4);
    }
  }

  for (const profile of catalogEntryProfiles(entry)) {
    const extracted = sandboxNameFromLabel(profile.label);
    if (extracted !== null) return extracted;
  }

  return sandboxNameFromLabel(entry.target.label);
}

/**
 * Recognizes sandbox catalog entries from explicit `entry.sandbox` metadata or legacy
 * `sbx-` SSH targets / `sbx ` labels. Primary local connections are never treated as sandboxes.
 */
export function isSandboxCatalogEntry(entry: ConnectionCatalogEntry): boolean {
  if (entry.target._tag === "PrimaryConnectionTarget") {
    return false;
  }
  return entry.sandbox !== undefined || extractSandboxNameFromCatalogEntry(entry) !== null;
}

export function isSandboxRelayEnvironment(
  environment: Pick<RelayClientEnvironmentRecord, "label" | "linkKind" | "sandbox">,
): boolean {
  if (environment.linkKind === "manual") return false;
  return (
    environment.linkKind === "sandbox" ||
    environment.sandbox !== undefined ||
    (environment.linkKind === undefined && sandboxNameFromLabel(environment.label) !== null)
  );
}

export type SandboxFleetStatus = "active" | "sleeping";

export function resolveCatalogSandboxFleetStatus(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly phase: EnvironmentConnectionPhase;
  readonly dormant?: boolean | undefined;
}): SandboxFleetStatus | null {
  if (!isSandboxCatalogEntry(input.entry)) return null;
  if (!input.entry.enabled) return "sleeping";
  if (input.phase === "connected") return "active";
  if (
    input.dormant === true ||
    input.entry.sandbox?.lifecycle === "asleep" ||
    input.entry.sandbox?.lifecycle === "deleted"
  ) {
    return "sleeping";
  }
  return input.phase === "connecting" || input.phase === "reconnecting" ? "active" : "sleeping";
}

export function resolveRelaySandboxFleetStatus(input: {
  readonly environment: Pick<
    RelayClientEnvironmentRecord,
    "label" | "linkKind" | "sandbox" | "tunnelReleased"
  >;
  readonly availability: "checking" | "online" | "offline" | "error";
}): SandboxFleetStatus | null {
  if (!isSandboxRelayEnvironment(input.environment)) return null;
  if (input.environment.tunnelReleased === true) return "sleeping";
  return input.availability === "online" ? "active" : "sleeping";
}

export interface PartitionedEnvironmentLists<T> {
  readonly pinned: ReadonlyArray<T>;
  readonly environments: ReadonlyArray<T>;
  readonly sandboxes: ReadonlyArray<T>;
}

export function partitionEnvironmentsForConnectionsList<T>(
  items: ReadonlyArray<T>,
  options: {
    readonly isPinned: (item: T) => boolean;
    readonly isSandbox: (item: T) => boolean;
    readonly isActiveSandbox?: (item: T) => boolean;
  },
): PartitionedEnvironmentLists<T> {
  const pinned: T[] = [];
  const environments: T[] = [];
  const activeSandboxes: T[] = [];
  const sleepingSandboxes: T[] = [];
  for (const item of items) {
    if (options.isPinned(item)) {
      pinned.push(item);
      continue;
    }
    if (!options.isSandbox(item)) {
      environments.push(item);
      continue;
    }
    if (options.isActiveSandbox?.(item) === true) {
      activeSandboxes.push(item);
    } else {
      sleepingSandboxes.push(item);
    }
  }
  return {
    pinned,
    environments,
    sandboxes: options.isActiveSandbox
      ? [...activeSandboxes, ...sleepingSandboxes]
      : sleepingSandboxes,
  };
}

/**
 * The label to show for a connection: a sandbox's name in the person's chosen script, else the
 * label as it is. `sandboxName` names the sandbox when the caller knows it from elsewhere.
 */
export function catalogEntryDisplayLabel(
  entry: ConnectionCatalogEntry,
  script: SandboxNameScript,
  sandboxName?: string | null,
): string {
  if (script === "latin") return entry.target.label;
  const name = sandboxName ?? extractSandboxNameFromCatalogEntry(entry);
  return name === null ? entry.target.label : displaySandboxName(name, script);
}

export function findMatchingSandboxEnvironmentIds(input: {
  readonly sandboxName: string;
  readonly sshHost?: string | null;
  readonly environmentId?: string | null;
  readonly s3EnvironmentId?: string | null;
  readonly profile?: string | null;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly authority?: SandboxAuthority | null | undefined;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): EnvironmentId[] {
  const canonicalId = sandboxCanonicalEnvironmentId({
    environmentId: input.environmentId,
    s3EnvironmentId: input.s3EnvironmentId,
  });
  const expectedSshHost = input.sshHost?.trim() || `sbx-${input.sandboxName}`;
  const expectedLabels = sandboxLabelsForEntry({
    name: input.sandboxName,
    sshHost: input.sshHost ?? null,
    profile: input.profile ?? null,
  });
  const matched: EnvironmentId[] = [];
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === input.hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (canonicalId !== null && environmentId === canonicalId) {
      matched.push(environmentId);
      continue;
    }
    if (entry.sandbox !== undefined && !isCompatibleSandboxBinding(entry, input)) {
      continue;
    }
    if (entry.sandbox?.sandboxName === input.sandboxName) {
      matched.push(environmentId);
      continue;
    }
    const extractedName = extractSandboxNameFromCatalogEntry(entry);
    if (
      extractedName === input.sandboxName ||
      catalogEntryHasSshHost(entry, expectedSshHost) ||
      catalogEntryLabels(entry).some((label) => expectedLabels.has(label))
    ) {
      matched.push(environmentId);
    }
  }
  return matched;
}

/**
 * Selects sandboxes that can be connected (`hasSshPlugin`, `hasT3Plugin`, or `hasS3Plugin`) and
 * do not yet have a matching connection entry in the client's catalog, preserving input order.
 */
export function selectDisconnectedConnectableSandboxes<
  T extends Pick<
    SandboxEntry,
    | "name"
    | "sshHost"
    | "hasSshPlugin"
    | "hasT3Plugin"
    | "hasS3Plugin"
    | "environmentId"
    | "s3EnvironmentId"
  > & { readonly profile?: string | null | undefined },
>(input: {
  readonly sandboxes: ReadonlyArray<T>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly hostEnvironmentId?: EnvironmentId | null;
}): T[] {
  return input.sandboxes.filter(
    (sandbox) =>
      (sandbox.hasSshPlugin || sandbox.hasT3Plugin || Boolean(sandbox.hasS3Plugin)) &&
      findMatchingSandboxEnvironmentIds({
        sandboxName: sandbox.name,
        sshHost: sandbox.sshHost ?? null,
        environmentId: sandbox.environmentId ?? null,
        s3EnvironmentId: sandbox.s3EnvironmentId ?? null,
        profile: sandbox.profile ?? null,
        catalogEntries: input.catalogEntries,
        hostEnvironmentId: input.hostEnvironmentId ?? null,
      }).length === 0,
  );
}

/** The saved connection that reaches a sandbox: by canonical environment ID, binding, SSH host, then label. */
export function matchSandboxConnectedEnvironment(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "environmentId" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
    readonly authority?: SandboxAuthority | null | undefined;
  },
  entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): EnvironmentId | null {
  const canonicalId = sandboxCanonicalEnvironmentId(sandbox);
  if (canonicalId !== null) {
    const entry = entries.get(canonicalId);
    if (
      entry &&
      entry.target._tag !== "PrimaryConnectionTarget" &&
      entry.enabled &&
      entry.unsupportedReason === undefined
    ) {
      return canonicalId;
    }
  }
  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (entry.sandbox?.sandboxName === sandbox.name && isCompatibleSandboxBinding(entry, sandbox)) {
      return environmentId;
    }
  }
  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    if (entry.sandbox !== undefined && !isCompatibleSandboxBinding(entry, sandbox)) continue;
    if (sandbox.sshHost && catalogEntryHasSshHost(entry, sandbox.sshHost)) {
      return environmentId;
    }
  }
  const expectedLabels = sandboxLabelsForEntry(sandbox);
  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (entry.sandbox !== undefined && !isCompatibleSandboxBinding(entry, sandbox)) continue;
    if (catalogEntryLabels(entry).some((label) => expectedLabels.has(label))) {
      return environmentId;
    }
  }
  return null;
}

/**
 * Finds the `SandboxEntry` corresponding to a saved environment ID, prioritizing canonical
 * `environmentId`/`s3EnvironmentId` links and `entry.sandbox` ahead of legacy SSH/label fallbacks.
 */
export function findSandboxEntryForEnvironment<
  T extends Pick<SandboxEntry, "name" | "sshHost" | "environmentId" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  },
>(input: {
  readonly environmentId: EnvironmentId;
  readonly sandboxes: ReadonlyArray<T>;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly knownSandboxName?: string | null | undefined;
}): T | null {
  for (const candidate of input.sandboxes) {
    if (sandboxCanonicalEnvironmentId(candidate) === input.environmentId) {
      return candidate;
    }
  }
  for (const candidate of input.sandboxes) {
    if (matchSandboxConnectedEnvironment(candidate, input.catalogEntries) === input.environmentId) {
      return candidate;
    }
  }
  const entry = input.catalogEntries.get(input.environmentId);
  if (entry?.target._tag === "PrimaryConnectionTarget") {
    return null;
  }
  const boundName = entry?.sandbox?.sandboxName.trim() || null;
  const knownName = input.knownSandboxName?.trim() || null;
  const extractedName = entry ? extractSandboxNameFromCatalogEntry(entry) : null;
  const entryLabels = entry ? catalogEntryLabels(entry) : [];
  for (const candidate of input.sandboxes) {
    if (
      (boundName !== null && candidate.name === boundName) ||
      (knownName !== null && candidate.name === knownName) ||
      (extractedName !== null && candidate.name === extractedName)
    ) {
      return candidate;
    }
    if (
      entry &&
      catalogEntryHasSshHost(entry, candidate.sshHost?.trim() || `sbx-${candidate.name}`)
    ) {
      return candidate;
    }
    if (entryLabels.length > 0) {
      const candidateLabels = sandboxLabelsForEntry(candidate);
      if (entryLabels.some((label) => candidateLabels.has(label))) {
        return candidate;
      }
    }
  }
  return null;
}

export interface ReconciledSandboxAuthorityStatus {
  readonly metadataUpdates: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly sandbox: SandboxCatalogMetadata;
  }>;
  readonly liveEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly matchedByEnvironmentId: ReadonlyMap<EnvironmentId, SandboxEntry>;
  readonly deletedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly deletedMetadataById: ReadonlyMap<EnvironmentId, SandboxCatalogMetadata>;
}

/**
 * Pure authority-scoped reconciliation between one sandbox status response and the catalog.
 * Only entries owned by `authority` (or unscoped legacy entries) can be marked deleted.
 */
export function reconcileSandboxAuthorityStatus(input: {
  readonly authority: SandboxAuthority;
  readonly status: SandboxStatusResult;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly activeEnvironmentIds?: ReadonlySet<EnvironmentId>;
}): ReconciledSandboxAuthorityStatus {
  const empty: ReconciledSandboxAuthorityStatus = {
    metadataUpdates: [],
    liveEnvironmentIds: new Set(),
    matchedByEnvironmentId: new Map(),
    deletedEnvironmentIds: [],
    deletedMetadataById: new Map(),
  };
  if (!input.status.available || input.status.error !== null) {
    return empty;
  }
  const authority = normalizeSandboxAuthority(input.authority);
  const hostEnvironmentId =
    authority.kind === "host-environment" ? authority.hostEnvironmentId : null;
  const matchedByEnvironmentId = new Map<EnvironmentId, SandboxEntry>();
  const liveEnvironmentIds = new Set<EnvironmentId>();

  const recordMatch = (environmentId: EnvironmentId, sandbox: SandboxEntry) => {
    if (environmentId === hostEnvironmentId) return;
    const entry = input.catalogEntries.get(environmentId);
    if (entry?.target._tag === "PrimaryConnectionTarget") return;
    liveEnvironmentIds.add(environmentId);
    if (!matchedByEnvironmentId.has(environmentId)) {
      matchedByEnvironmentId.set(environmentId, sandbox);
    }
  };

  for (const sandbox of input.status.sandboxes) {
    const canonicalId = sandboxCanonicalEnvironmentId(sandbox);
    if (canonicalId !== null) {
      recordMatch(canonicalId, sandbox);
    }
    const matchedIds = findMatchingSandboxEnvironmentIds({
      sandboxName: sandbox.name,
      sshHost: sandbox.sshHost ?? null,
      environmentId: sandbox.environmentId ?? null,
      s3EnvironmentId: sandbox.s3EnvironmentId ?? null,
      profile: sandbox.profile,
      authority,
      catalogEntries: input.catalogEntries,
      hostEnvironmentId,
    });
    for (const id of matchedIds) {
      recordMatch(id, sandbox);
    }
  }

  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (matchedByEnvironmentId.has(environmentId)) continue;
    const matched = findSandboxEntryForEnvironment({
      environmentId,
      sandboxes: input.status.sandboxes,
      catalogEntries: input.catalogEntries,
    });
    if (matched !== null) {
      recordMatch(environmentId, matched);
    }
  }

  const metadataUpdates: Array<{
    readonly environmentId: EnvironmentId;
    readonly sandbox: SandboxCatalogMetadata;
  }> = [];
  for (const [environmentId, sandbox] of matchedByEnvironmentId) {
    const entry = input.catalogEntries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") continue;
    const existing = entry.sandbox;
    // Do not let a different authority overwrite metadata already owned by another authority.
    if (
      existing?.authority !== undefined &&
      !sandboxAuthoritiesEqual(existing.authority, authority)
    ) {
      continue;
    }
    const next: SandboxCatalogMetadata = {
      authority,
      sandboxName: sandbox.name,
      ...(sandbox.profile
        ? { profile: sandbox.profile }
        : existing?.profile
          ? { profile: existing.profile }
          : {}),
      ...(sandbox.repo ? { repo: sandbox.repo } : existing?.repo ? { repo: existing.repo } : {}),
      ...(existing?.workspaceRoot ? { workspaceRoot: existing.workspaceRoot } : {}),
      lifecycle: sandbox.status,
      ...(sandbox.status === "asleep" && sandbox.sleepThreads && sandbox.sleepThreads.length > 0
        ? { sleepThreads: sandbox.sleepThreads }
        : {}),
    };
    if (!sameSandboxCatalogMetadata(existing, next)) {
      metadataUpdates.push({ environmentId, sandbox: next });
    }
  }

  const deletedEnvironmentIds: Array<EnvironmentId> = [];
  const deletedMetadataById = new Map<EnvironmentId, SandboxCatalogMetadata>();
  for (const [environmentId, entry] of input.catalogEntries) {
    if (environmentId === hostEnvironmentId) continue;
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (liveEnvironmentIds.has(environmentId)) continue;
    if (input.activeEnvironmentIds?.has(environmentId)) continue;
    if (!isSandboxCatalogEntry(entry)) continue;
    if (!doesAuthorityOwnCatalogEntry(entry, authority)) continue;
    const sandboxName =
      entry.sandbox?.sandboxName ??
      extractSandboxNameFromCatalogEntry(entry) ??
      formatSandboxDisplayLabel(entry.target.label) ??
      environmentId;
    const existing = entry.sandbox;
    const deletedMetadata: SandboxCatalogMetadata = {
      authority: existing?.authority ?? authority,
      sandboxName,
      ...(existing?.profile ? { profile: existing.profile } : {}),
      ...(existing?.repo ? { repo: existing.repo } : {}),
      ...(existing?.workspaceRoot ? { workspaceRoot: existing.workspaceRoot } : {}),
      lifecycle: "deleted",
    };
    deletedEnvironmentIds.push(environmentId);
    deletedMetadataById.set(environmentId, deletedMetadata);
  }

  return {
    metadataUpdates,
    liveEnvironmentIds,
    matchedByEnvironmentId,
    deletedEnvironmentIds,
    deletedMetadataById,
  };
}

/**
 * The saved connection a sandbox's connection details point at, when it is on and usable:
 * a relay sandbox by its environment, and pairing/SSH sandboxes by origin, SSH host, or label.
 */
export function findCatalogEnvironmentForSandboxConnection(input: {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly usable: (environmentId: EnvironmentId) => boolean;
}): EnvironmentId | null {
  const { connection, entries, usable } = input;
  if (connection.kind === "relay") {
    const environmentId = connection.environmentId as EnvironmentId;
    return entries.get(environmentId)?.enabled && usable(environmentId) ? environmentId : null;
  }

  for (const [environmentId, entry] of entries) {
    if (!entry.enabled || entry.unsupportedReason !== undefined) continue;
    const matched =
      connection.kind === "pairing"
        ? catalogEntryHasHttpOrigin(entry, connection.httpBaseUrl) ||
          (connection.sshHost ? catalogEntryHasSshHost(entry, connection.sshHost) : false)
        : catalogEntryHasSshHost(entry, connection.sshHost);
    if (matched && usable(environmentId)) return environmentId;
  }

  const labelFallback = matchSandboxConnectedEnvironment(
    { name: input.sandboxName, sshHost: connection.sshHost ?? null },
    entries,
  );
  return labelFallback !== null && usable(labelFallback) ? labelFallback : null;
}

export function formatSandboxDisplayLabel(label: string | null | undefined): string | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/^sbx(?:\s+|-)/i, "").trim();
  return stripped.length > 0 ? stripped : trimmed;
}

export type SandboxSleepState = "awake" | "asleep" | "waking" | "deleted";

const SANDBOX_ASLEEP_ERROR_PATTERNS = [
  /\bis asleep\b/i,
  /\bno-wake\b/i,
  /\bsandbox\b.*\basleep\b/i,
  /\bsbx up\b/i,
] as const;

const SANDBOX_DELETED_ERROR_PATTERNS = [
  /\bno sandbox named\b/i,
  /\bsandbox\b.*\b(not found|does not exist|deleted|removed)\b/i,
  /\bcould not resolve hostname sbx-/i,
] as const;

/**
 * Recognizes connection errors emitted by `sbxctl` (`SBX_SSH_NO_WAKE=1` or asleep sandboxes)
 * so the UI can treat an unreachable sandbox as asleep immediately, before `sbx status` refreshes.
 */
export function isSandboxAsleepErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_ASLEEP_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Recognizes connection errors emitted when a sandbox has been deleted (`sbx rm`) so the UI can
 * mark it deleted immediately before cached `sbx status` refreshes.
 */
export function isSandboxDeletedErrorMessage(error: string | null | undefined): boolean {
  if (!error) return false;
  return SANDBOX_DELETED_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

/**
 * Resolves the UI sleep state for an existing sandbox from local waking overrides, live
 * connection state, cached `sbx status` output, and no-wake SSH error hints.
 */
export function resolveSandboxSleepState(input: {
  readonly sandboxStatus?: SandboxEntry["status"] | "waking" | null | undefined;
  readonly connectionPhase?: EnvironmentConnectionPresentation["phase"] | null | undefined;
  readonly connectionError?: string | null | undefined;
  readonly isWaking?: boolean | undefined;
  readonly isDeleted?: boolean | undefined;
}): SandboxSleepState | null {
  if (input.isWaking) {
    return "waking";
  }
  if (input.connectionPhase === "connected") {
    return "awake";
  }
  if (isSandboxDeletedErrorMessage(input.connectionError)) {
    return "deleted";
  }
  if (input.sandboxStatus === "asleep") {
    return "asleep";
  }
  if (input.sandboxStatus === "waking") {
    return "waking";
  }
  if (isSandboxAsleepErrorMessage(input.connectionError)) {
    return "asleep";
  }
  if (input.sandboxStatus === "awake") {
    return "awake";
  }
  if (input.isDeleted && input.connectionPhase !== "connecting") {
    return "deleted";
  }
  return null;
}

/** Collects deduplicated selectable compute providers from `status.providers` and profiles. */
export function collectSandboxProviders(
  status: Pick<SandboxStatusResult, "providers" | "profiles"> | null | undefined,
): ReadonlyArray<SandboxProfileProvider> {
  if (!status) return [];
  const groups: Array<ReadonlyArray<SandboxProfileProvider>> = [];
  if (status.providers && status.providers.length > 0) {
    groups.push(status.providers);
  }
  for (const profile of status.profiles) {
    if (profile.providers && profile.providers.length > 0) {
      groups.push(profile.providers);
      continue;
    }
    const bare = validateSandboxProviderName(profile.provider);
    if (bare) {
      groups.push([{ name: bare, description: bare }]);
    }
  }
  return mergeSandboxProviders(...groups);
}

export interface SandboxInheritedSettingsTarget {
  readonly settings?: Pick<ServerSettings, "enableAgentLinkedEnvironments"> | null | undefined;
  readonly managedPolicy?: ManagedPolicySummary | null | undefined;
}

/**
 * Resolves the settings patch a sandbox inherits when opened or woken from a host environment.
 * Only non-default preferences (`enableAgentLinkedEnvironments: false`) are pushed so an
 * explicit per-sandbox disable is not overwritten back to the default on reconnect.
 */
export function inheritedSandboxServerSettingsPatch(input: {
  readonly source: SandboxInheritedSettingsTarget | null | undefined;
  readonly fallbackSources?: ReadonlyArray<SandboxInheritedSettingsTarget | null | undefined>;
  readonly sandbox: SandboxInheritedSettingsTarget | null | undefined;
}): ServerSettingsPatch | null {
  if (!input.sandbox?.settings) return null;
  if (input.sandbox.managedPolicy?.limits?.linkedEnvironments === false) return null;
  if (input.sandbox.settings.enableAgentLinkedEnvironments === false) return null;
  const sourceDisabled =
    input.source?.settings !== null && input.source?.settings !== undefined
      ? input.source.settings.enableAgentLinkedEnvironments === false
      : (input.fallbackSources?.some(
          (candidate) => candidate?.settings?.enableAgentLinkedEnvironments === false,
        ) ?? false);
  return sourceDisabled ? { enableAgentLinkedEnvironments: false } : null;
}
