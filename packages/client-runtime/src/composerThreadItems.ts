import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  repositoryGroupingKeyOf,
  type EnvironmentMachineKind,
  type ScopedThreadRef,
} from "@t3tools/contracts/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { sandboxNameFromLabel } from "@t3tools/contracts/sandbox";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { normalizeRepoIdentifier, repoMatchesSandbox } from "./state/sandboxLogic.ts";
import { scratchProjectDefaultLabel } from "./state/scratchProjectTitle.ts";
import {
  filterWithoutMovedCopies,
  isFoundUnderParent,
  type ThreadOpenLedger,
  type ThreadSearchShell,
} from "./state/threadSearch.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const COMPOSER_THREAD_RESULT_LIMIT = 10;

export type ComposerProjectCandidate = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "title" | "workspaceRoot" | "archivedAt" | "isScratch"
> &
  Partial<Pick<EnvironmentProject, "hasCustomTitle" | "repositoryIdentity">>;

export interface ComposerResolvedThreadProject {
  readonly label: string;
  readonly searchableTitle: string | null;
}

export function createComposerThreadProjectLookup(
  projects: ReadonlyArray<ComposerProjectCandidate>,
  resolve: M = mSource,
) {
  const customTitlesByRepoKey = new Map<string, string | null>();
  for (const project of projects) {
    if (project.isScratch || project.hasCustomTitle !== true || !project.repositoryIdentity) {
      continue;
    }
    const repoKey = repositoryGroupingKeyOf(project.repositoryIdentity);
    if (!repoKey) continue;
    const existing = customTitlesByRepoKey.get(repoKey);
    if (existing === undefined) customTitlesByRepoKey.set(repoKey, project.title);
    else if (existing !== project.title) customTitlesByRepoKey.set(repoKey, null);
  }

  const byProjectKey = new Map<string, ComposerResolvedThreadProject>();
  for (const project of projects) {
    const key = `${project.environmentId}:${project.id}`;
    if (project.isScratch) {
      const defaultScratch = scratchProjectDefaultLabel(project, resolve);
      byProjectKey.set(key, {
        label: defaultScratch ?? project.title,
        searchableTitle: defaultScratch === null ? project.title : null,
      });
      continue;
    }
    const repoKey = project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;
    const groupTitle =
      !project.hasCustomTitle && repoKey ? (customTitlesByRepoKey.get(repoKey) ?? null) : null;
    const label = groupTitle ?? project.title;
    byProjectKey.set(key, { label, searchableTitle: label });
  }

  return {
    forThread: (
      shell: Pick<ComposerThreadCandidate, "environmentId" | "projectId">,
    ): ComposerResolvedThreadProject | undefined =>
      shell.projectId === undefined
        ? undefined
        : byProjectKey.get(`${shell.environmentId}:${shell.projectId}`),
    forRepo: (repo: string | null | undefined): string | undefined => {
      const trimmed = repo?.trim();
      if (!trimmed) return undefined;
      for (const project of projects) {
        if (project.isScratch) continue;
        const projectRepo =
          project.repositoryIdentity?.locator.remoteUrl ??
          project.repositoryIdentity?.displayName ??
          project.repositoryIdentity?.canonicalKey;
        if (repoMatchesSandbox(trimmed, projectRepo)) {
          return byProjectKey.get(`${project.environmentId}:${project.id}`)?.label ?? project.title;
        }
      }
      return normalizeRepoIdentifier(trimmed)?.split("/").filter(Boolean).at(-1) || trimmed;
    },
    forEnvironment: (environmentId: EnvironmentId): string | undefined => {
      let singleLabel: string | undefined;
      for (const project of projects) {
        if (project.environmentId !== environmentId || project.isScratch || project.archivedAt) {
          continue;
        }
        const label =
          byProjectKey.get(`${project.environmentId}:${project.id}`)?.label ?? project.title;
        if (singleLabel === undefined) singleLabel = label;
        else if (singleLabel !== label) return undefined;
      }
      return singleLabel;
    },
  };
}

export function composerThreadMachineLabel(input: {
  readonly threadEnvironmentId: EnvironmentId;
  readonly composerEnvironmentId: EnvironmentId;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly sandboxEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
}): string | undefined {
  if (input.threadEnvironmentId === input.composerEnvironmentId) return undefined;
  if (input.sandboxEnvironmentIds?.has(input.threadEnvironmentId)) return undefined;
  const machine = input.linkedEnvironments.get(input.threadEnvironmentId);
  if (machine !== undefined && sandboxNameFromLabel(machine) !== null) return undefined;
  return machine;
}

export function matchComposerProjectItems(input: {
  projects: ReadonlyArray<ComposerProjectCandidate>;
  environmentId: EnvironmentId;
  query: string;
}) {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const exact: ComposerProjectCandidate[] = [];
  const partial: ComposerProjectCandidate[] = [];
  for (const project of input.projects) {
    if (project.environmentId !== input.environmentId || project.archivedAt || project.isScratch)
      continue;
    const title = foldSearchQuery(project.title);
    // Match the project's own folder; its parent folders are shared with every other project.
    const folder = foldSearchQuery(fileBasename(project.workspaceRoot));
    if (title === query || folder === query) exact.push(project);
    else if (title.includes(query) || folder.includes(query)) partial.push(project);
  }
  return exact
    .concat(partial)
    .slice(0, 5)
    .map((project) => ({
      id: `project:${project.environmentId}:${project.id}`,
      type: "path" as const,
      path: project.workspaceRoot,
      label: project.title,
      description: project.workspaceRoot,
    }));
}

export type ComposerThreadCandidate = ThreadSearchShell &
  Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      "delegatedFrom" | "handoff" | "movedFrom" | "parentMoved" | "settledOverride"
    >
  >;

export interface ComposerThreadItem {
  readonly id: string;
  readonly type: "thread";
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly description: string;
  /** Found only by allowing for a typo in the query. */
  readonly matchedByTypo: boolean;
}

export function formatComposerThreadDescription(
  input: {
    readonly isOwnSideChat: boolean;
    readonly project?: string | undefined;
    readonly machine?: string | undefined;
  },
  resolve: M = mSource,
): string {
  if (input.isOwnSideChat) return resolve(msg("Side chat"));
  if (input.project !== undefined) {
    return input.machine === undefined ? input.project : `${input.project} · ${input.machine}`;
  }
  return input.machine === undefined
    ? resolve(msg({ context: "noun, search result type" })`Thread`)
    : resolve(msg`Thread on ${{ machine: input.machine }}`);
}

/**
 * Threads to reference from the composer, matched and ranked like the command
 * palette, without subagent threads or other threads' side chats. Threads show
 * their project rather than an ephemeral sandbox name; non-sandbox linked
 * machines still append their machine name.
 */
export function matchComposerThreadItems(
  input: {
    shells: ReadonlyArray<ComposerThreadCandidate>;
    projects?: ReadonlyArray<ComposerProjectCandidate> | undefined;
    environmentId: EnvironmentId;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    sandboxEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    excludeThreadId: ThreadId | null;
    query: string;
    /** Recency is measured against this time. */
    now: number;
    /** This client's own opens, which rank like the palette's. */
    threadOpens: ThreadOpenLedger;
  },
  resolve: M = mSource,
): ComposerThreadItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const projectLookup = createComposerThreadProjectLookup(input.projects ?? [], resolve);
  // Closing an unused side chat deletes it, so only one with a message is offered.
  const isOwnSideChat = (shell: ComposerThreadCandidate) =>
    shell.lineage.sideChat === true &&
    shell.environmentId === input.environmentId &&
    shell.lineage.parentThreadId === input.excludeThreadId &&
    shell.latestUserMessageAt !== null;
  const candidates = filterWithoutMovedCopies(
    input.shells,
    (shell) =>
      (shell.environmentId === input.environmentId ||
        input.linkedEnvironments.has(shell.environmentId)) &&
      !(shell.environmentId === input.environmentId && shell.id === input.excludeThreadId) &&
      shell.archivedAt === null &&
      !isFoundUnderParent(shell) &&
      (isListedThreadLineage(shell.lineage) || isOwnSideChat(shell)),
  );
  const score = (shell: ComposerThreadCandidate, options: { readonly typos: boolean }) => {
    const project = projectLookup.forThread(shell);
    const match = scoreThreadSearch(
      query,
      input.threadOpens.subject(shell, project?.searchableTitle ?? null),
      input.now,
      {
        ...options,
        picks: false,
      },
    );
    return match?.contextOnly ? null : match;
  };
  return rankSearchItems(candidates, score)
    .slice(0, COMPOSER_THREAD_RESULT_LIMIT)
    .map(({ item: shell }) => {
      const project = projectLookup.forThread(shell)?.label;
      const machine = composerThreadMachineLabel({
        threadEnvironmentId: shell.environmentId,
        composerEnvironmentId: input.environmentId,
        linkedEnvironments: input.linkedEnvironments,
        sandboxEnvironmentIds: input.sandboxEnvironmentIds,
      });
      return {
        id: `thread:${shell.environmentId}:${shell.id}`,
        type: "thread",
        thread: { environmentId: shell.environmentId, threadId: shell.id },
        label: shell.title,
        description: formatComposerThreadDescription(
          { isOwnSideChat: isOwnSideChat(shell), project, machine },
          resolve,
        ),
        matchedByTypo: score(shell, { typos: false }) === null,
      };
    });
}

export interface ComposerEnvironmentCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
}

export interface ComposerEnvironmentItem {
  readonly id: string;
  readonly type: "environment";
  readonly environmentId: EnvironmentId;
  readonly machine: EnvironmentMachineKind;
  readonly label: string;
  readonly description: string;
}

/**
 * The machines the `@` picker offers, so the agent can link or work there: the client's paired
 * machines and those the composer's environment links to. The composer's own environment is
 * left out. Like threads, they need a query: bare `@` stays a file picker.
 */
export function matchComposerEnvironmentItems(
  input: {
    environments: ReadonlyArray<ComposerEnvironmentCandidate>;
    /** The machines the composer's environment links to, by name. */
    linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
    environmentId: EnvironmentId;
    query: string;
  },
  resolve: M = mSource,
): ComposerEnvironmentItem[] {
  const query = foldSearchQuery(input.query);
  if (query.length === 0) return [];
  const paired = new Set(input.environments.map((environment) => environment.environmentId));
  const linkedOnly = Array.from(input.linkedEnvironments, ([environmentId, label]) => ({
    environmentId,
    label,
    machine: "server" as const,
  })).filter((environment) => !paired.has(environment.environmentId));
  return [...input.environments, ...linkedOnly]
    .filter(
      (environment) =>
        environment.environmentId !== input.environmentId &&
        foldSearchQuery(environment.label).includes(query),
    )
    .map((environment) => ({
      id: `environment:${environment.environmentId}`,
      type: "environment",
      environmentId: environment.environmentId,
      machine: environment.machine,
      label: environment.label,
      description: resolve(msg({ context: "noun, search result type" })`Machine`),
    }));
}
