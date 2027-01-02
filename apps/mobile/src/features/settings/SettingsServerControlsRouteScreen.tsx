import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { SECRET_REQUEST_PERSISTENCE_CHOICES } from "@t3tools/client-runtime/secret-request";
import { selectEnvironmentQueryData } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "@react-navigation/native";
import { SettingsRow } from "./components/SettingsRow";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import {
  CUSTOM_WRITING_PLACEHOLDER,
  REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER,
  uniformWritingStyle,
} from "@t3tools/client-runtime/source-control-writing";
import type { TextSettingKey } from "@t3tools/client-runtime/settings-text";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadEnvMode, WorktreeSubmodules } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { SavedSecretRequestSummary } from "@t3tools/contracts/secretRequest";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  codexMcpToolApprovalKey,
  effectiveSecretRequestPersistence,
  type AgentFeedbackMode,
  type ResponseStreamingMode,
  type ServerSettings,
  type ServerSettingsPatch,
  type ProjectScopedServerSettingKey,
} from "@t3tools/contracts/settings";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { AppText as Text } from "../../components/ui/AppText";
import { useState } from "react";
import { Keyboard, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RUNTIME_MODE_CHOICES } from "../threads/thread-settings-options";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { DatabaseStorageNotice } from "./components/DatabaseStorageNotice";
import { NewProjectsDirectorySettings } from "./components/NewProjectsDirectorySettings";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { IssueTrackerList } from "./components/IssueTrackerList";
import { ProjectAccountSection } from "./components/SourceControlAccounts";
import { VersionControlSection } from "./components/VersionControlSection";
import { SettingSwitch } from "./components/SettingSwitch";
import { SourceControlProviderList } from "./components/SourceControlProviderList";
import {
  SourceControlWritingSections,
  type WritingInstructions,
} from "./components/SourceControlWritingSections";
import { InstructionsSheet } from "./InstructionsSheet";
import { SettingsProjectOverridesSection } from "./components/SettingsProjectOverridesSection";
import { ModelSettingRow } from "./ModelSetting";
import { SaveTextsOnLeave, useWorktreeTexts } from "./useWorktreeTexts";
import {
  BRANCH_NAMING_CHOICES,
  BranchNamesSection,
  WorktreeCleanupSection,
  WorktreeLocationRow,
} from "./WorktreeSettings";
import type { SettingsTarget } from "./settings-environment-filter";
import { TextSettingRow, TextSettingSheet } from "./TextSetting";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentSettingSave, useSettingsWriter } from "./useSettingsWriter";
import {
  planEnvironmentPatches,
  type ScopedSettingsTarget,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { MERGE_METHODS } from "../pull-requests/pullRequestActions";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { AutoSettleSettingsRows } from "./ThreadSettingsSections";
import {
  T3_TOOLS_TITLE,
  alwaysAllowedCount,
  projectToolApprovals,
  revokeToolApprovalWrites,
} from "@t3tools/client-runtime/state/shared-settings";

type SettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

const EMPTY_SERVER_CONFIG_ATOM = Atom.make<ServerConfig | null>(null);

const PAGE_TITLES: Record<SettingsPage, string | Msg> = {
  threads: msg({ context: "settings page title" })`Threads`,
  "source-control": msg("Source control & issues"),
  worktrees: msg("Worktrees"),
  maintenance: msg("Maintenance"),
};

const PAGE_PROJECT_KEYS: Record<SettingsPage, readonly ProjectScopedServerSettingKey[]> = {
  threads: [
    "defaultModelSelection",
    "sideChatModelSelection",
    "defaultThreadEnvMode",
    "defaultRuntimeMode",
    "responseStreamingMode",
    "enableAgentBrowserAccess",
    "sidebarAutoSettleOnMerge",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "textGenerationModelSelection",
    "threadTitleInstructions",
  ],
  "source-control": [
    "sourceControlWritingStyle",
    "sourceControlWriterModelSelection",
    "reviewGuideModelSelection",
    "reviewGuideInstructions",
    "pullRequestMergeMethod",
    "removeAgentCreditsOnMerge",
    "defaultAutoPull",
  ],
  worktrees: [
    "worktreeCleanup",
    "newWorktreesStartFromOrigin",
    "worktreeSubmodules",
    "branchNamingMode",
    "branchNamePrefix",
    "branchNameInstructions",
  ],
  maintenance: ["continueThreadsAfterServerUpdate"],
};

const SUBMODULE_CHOICES: ReadonlyArray<{
  readonly mode: WorktreeSubmodules | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or initialize recursively."),
  },
  {
    mode: "recursive",
    label: msg({ context: "initialize submodules recursively" })`Recursive`,
    description: msg("Initialize nested submodules too."),
  },
  {
    mode: "top-level",
    label: msg("Top level only"),
    description: msg("Skip submodules declared inside other submodules."),
  },
  {
    mode: "none",
    label: msg({ context: "do not initialize submodules" })`Skip`,
    description: msg("Leave submodules empty for a setup script."),
  },
];

const WORKSPACE_CHOICES: ReadonlyArray<{
  readonly mode: ThreadEnvMode | null;
  readonly label: string | Msg;
  readonly description: string;
}> = [
  {
    mode: null,
    label: msg({ context: "use the inherited value" })`Inherit`,
    description: msg("Use the repository's t3.json, or the current checkout."),
  },
  {
    mode: "local",
    label: msg("Current checkout"),
    description: msg("Start new threads in the existing workspace."),
  },
  {
    mode: "worktree",
    label: msg("New worktree"),
    description: msg("Give each new thread a separate checkout."),
  },
];

const STREAMING_CHOICES: ReadonlyArray<{
  readonly mode: ResponseStreamingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "turn",
    label: msg("After the turn"),
    description: msg("Show the answer when the agent finishes."),
  },
  {
    mode: "paragraph",
    label: msg("Finished paragraphs"),
    description: msg("Show each paragraph or code block as it completes."),
  },
];

/** Null reuses the method last picked on the device. */
const DEFAULT_MERGE_METHODS = [null, "merge", "squash", "rebase"] as const;

export function SettingsThreadsRouteScreen() {
  return <ServerSettingsDetail page="threads" />;
}

export function SettingsEnvironmentSourceControlRouteScreen() {
  return <ServerSettingsDetail page="source-control" />;
}

export function SettingsWorktreesRouteScreen() {
  return <ServerSettingsDetail page="worktrees" />;
}

export function SettingsEnvironmentMaintenanceRouteScreen() {
  return <ServerSettingsDetail page="maintenance" />;
}

function ServerSettingsDetail(props: { readonly page: SettingsPage }) {
  const gt = useGT();
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const settingsPage = useScopedSettingsTargets();
  const {
    selectedTargets,
    scopeConfigPending,
    projectGroups,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    availability,
    write,
  } = settingsPage;
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId}`)
    .join(",");
  const hasConnectedSelection = targets.length > 0;
  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(availability([key]).targets, key);
  const disabledFor = (key: string) => availability([key]).disabled;
  const saveSettings = useSettingsWriter();
  const [textSetting, setTextSetting] = useState<TextSettingKey | null>(null);
  const mergeMethod = availability(["pullRequestMergeMethod"]);
  const mergeMethodValue = mergeMethod.targets[0]?.settings.pullRequestMergeMethod ?? null;
  const mergeMethodMixed = scopedSettingsAreMixed(mergeMethod.targets, ["pullRequestMergeMethod"]);
  const [instructions, setInstructions] = useState<WritingInstructions | null>(null);
  const mergeMethodLabel = (method: ServerSettings["pullRequestMergeMethod"]) =>
    method === null ? gt`Last selected` : m(MERGE_METHODS[method].title);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const rememberedApprovals =
    props.page === "threads" ? projectToolApprovals(targets, projectGroups) : [];
  const revokeApprovals = (entries: Parameters<typeof revokeToolApprovalWrites>[0]) => {
    const writes = revokeToolApprovalWrites(entries);
    void saveSettings(selectedTargets, (current) =>
      planEnvironmentPatches(
        current,
        (id) => writes.find(({ environmentId }) => environmentId === id)?.patch ?? null,
        m,
      ),
    );
  };

  // Older environments always use the T3 home folder.
  const offersLocation =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.worktreesDirectory === true,
    );
  const offersFastCheckout =
    props.page === "worktrees" &&
    !projectSelected &&
    targets.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.fastWorktreeCheckout === true,
    );
  const texts = useWorktreeTexts({
    targetsKey,
    saved: {
      worktreesDirectory: uniform("worktreesDirectory"),
      branchNamePrefix: uniform("branchNamePrefix"),
      branchNameInstructions: uniform("branchNameInstructions"),
    },
    write,
  });

  const projectKeys = PAGE_PROJECT_KEYS[props.page];
  const clearProjectOverrides = () => {
    texts.discard();
    void settingsPage.clear(projectKeys);
  };
  /** A row's text, or the one line that says which environments it leaves out. */
  const subtitleOf = (key: string, subtitle: string) => {
    const { note } = availability([key]);
    return note === undefined ? { subtitle } : { subtitle: note, oneLine: true };
  };

  const sideChat = availability(["sideChatModelSelection"]);
  const sideChatReference = sideChat.targets[0] ?? null;
  const sideChatConfig = useAtomValue(
    sideChatReference
      ? serverEnvironment.configValueAtom(sideChatReference.environment.environmentId)
      : EMPTY_SERVER_CONFIG_ATOM,
  );
  const sideChatMixed = scopedSettingsAreMixed(sideChat.targets, ["sideChatModelSelection"]);
  const sideChatSelection = sideChatReference?.settings.sideChatModelSelection ?? null;
  const sideChatProvider = sideChatSelection
    ? (sideChatConfig?.providers ?? []).find(
        (candidate) => candidate.instanceId === sideChatSelection.instanceId,
      )
    : undefined;
  const sideChatModelValue = sideChatMixed
    ? gt({ context: "values differ across targets" })`Mixed`
    : sideChatSelection === null
      ? gt({ context: "side chat inherits parent thread model" })`Parent thread`
      : (sideChatProvider?.models.find(
          (candidate) =>
            candidate.slug === sideChatSelection.model ||
            candidate.aliases?.includes(sideChatSelection.model),
        )?.name ?? sideChatSelection.model);

  /** One setting with a few choices: its value, and a menu that explains each of them. */
  const choiceRow = <K extends keyof ServerSettings>(
    key: K,
    icon: AppSymbolName | undefined,
    label: string,
    choices: ReadonlyArray<{
      readonly mode: ServerSettings[K];
      readonly label: string | Msg;
      readonly description: string | Msg;
    }>,
  ) => {
    const { targets: shown, disabled, note } = availability([key]);
    const selected = scopedSettingsAreMixed(shown, [key])
      ? undefined
      : choices.find((choice) => choice.mode === shown[0]?.settings[key]);
    const offered = choices.filter((choice) => choice.mode !== null || !projectSelected);
    return (
      <SettingsSelectRow
        icon={icon}
        label={label}
        value={
          selected ? m(selected.label) : gt({ context: "values differ across targets" })`Mixed`
        }
        actions={offered.map((choice) => {
          const change = availability({ [key]: choice.mode } as ServerSettingsPatch);
          return {
            id: String(choice.mode),
            title: m(choice.label),
            // The row already says what holds for every choice.
            subtitle:
              change.note === undefined || change.note === note
                ? m(choice.description)
                : change.note,
            state: choice === selected ? "on" : "off",
            attributes: { disabled: change.disabled },
          };
        })}
        disabled={disabled}
        description={note}
        onSelect={(id) => {
          const choice = offered.find(({ mode }) => String(mode) === id);
          if (choice) void write({ [key]: choice.mode } as ServerSettingsPatch);
        }}
      />
    );
  };

  return (
    <SettingsScreen
      title={m(PAGE_TITLES[props.page])}
      menus={[environmentMenu]}
      {...(texts.changed
        ? {
            confirm: {
              label: gt`Save`,
              onPress: () => {
                Keyboard.dismiss();
                texts.save();
              },
            },
          }
        : {})}
    >
      <SaveTextsOnLeave key={targetsKey} save={texts.save} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection ? (
          <Text className="px-2 text-base text-foreground-muted">
            {scopeConfigPending
              ? gt`Loading…`
              : projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <ManagedPolicyNotice targets={targets} />
            {projectSelected ? (
              <SettingsProjectOverridesSection
                projectLabel={selectedProject?.label ?? gt`Unavailable project`}
                hasOverrides={projectKeys.some((key) => {
                  const { targets: open, disabled } = availability([key]);
                  return !disabled && open.some((target) => target.sources[key] === "project");
                })}
                onClear={clearProjectOverrides}
              />
            ) : null}
            {props.page === "threads" ? (
              <>
                <SettingsSection
                  separated
                  title={gt`New threads`}
                  footer={
                    projectSelected
                      ? undefined
                      : gt`The fallback is used when the model's provider is out of usage.`
                  }
                >
                  <ModelSettingRow
                    icon="brain"
                    setting="defaultModelSelection"
                    label={gt`Model`}
                    page={settingsPage}
                  />
                  {projectSelected ? null : (
                    <ModelSettingRow
                      icon="arrow.triangle.2.circlepath"
                      setting="fallbackModelSelection"
                      label={gt`Fallback model`}
                      page={settingsPage}
                    />
                  )}
                  {choiceRow("defaultThreadEnvMode", "folder", gt`Workspace`, WORKSPACE_CHOICES)}
                  {choiceRow(
                    "defaultRuntimeMode",
                    "exclamationmark.shield",
                    gt`Permissions`,
                    RUNTIME_MODE_CHOICES,
                  )}
                </SettingsSection>
                <SettingsSection
                  title={gt`Side chat model`}
                  footer={sideChat.note ?? gt`Default model for ${{ command: "/side" }}.`}
                >
                  <SettingsRow
                    icon="robot"
                    label={gt`Model`}
                    value={sideChatModelValue}
                    disabled={sideChat.disabled}
                    onPress={() => navigation.navigate("SettingsSideChatModel" as never)}
                  />
                  {sideChatMixed || sideChatSelection !== null ? (
                    <SettingsChoiceRow
                      label={gt`Use parent thread's model`}
                      selected={false}
                      separated
                      disabled={sideChat.disabled}
                      onPress={() => void write({ sideChatModelSelection: null })}
                    />
                  ) : null}
                </SettingsSection>
                <SettingsSection
                  separated
                  title={gt`Agents`}
                  footer={
                    projectSelected
                      ? undefined
                      : gt`Each suggested prompt costs an extra request on your plan.`
                  }
                >
                  {choiceRow(
                    "responseStreamingMode",
                    "text.alignleft",
                    gt({ context: "when an agent's answer appears" })`Streaming`,
                    STREAMING_CHOICES,
                  )}
                  {projectSelected ? null : (
                    <SettingSwitch
                      icon="text.bubble"
                      label={gt`Suggest next prompt`}
                      description={gt`After each turn`}
                      page={settingsPage}
                      setting="promptSuggestionsEnabled"
                    />
                  )}
                  <SettingSwitch
                    icon="globe"
                    label={gt`Agent browser access`}
                    description={gt`Let agents use the browser`}
                    page={settingsPage}
                    setting="enableAgentBrowserAccess"
                  />
                </SettingsSection>
                {!projectSelected ? (
                  <SettingsSection title={gt`Linked environments`}>
                    <SettingSwitch
                      icon="server.rack"
                      label={gt`Agent linked environments`}
                      description={gt`Allow agents to list, link, and work across linked environments. Turn off if you use other tools (such as a board) for agent communication.`}
                      page={settingsPage}
                      setting="enableAgentLinkedEnvironments"
                    />
                  </SettingsSection>
                ) : null}
                {!projectSelected ? (
                  <SecretRequestPersistenceMobileSection
                    targets={availability(["secretRequestPersistence"]).targets}
                    selectedValue={uniform("secretRequestPersistence")}
                    disabled={disabledFor("secretRequestPersistence")}
                    writableEnvironments={writableEnvironments}
                    onSelect={(value) => void write({ secretRequestPersistence: value })}
                  />
                ) : null}
                <AutoSettleSettingsRows page={settingsPage} />
                <SettingsSection separated title={gt`Text generation`}>
                  <ModelSettingRow
                    icon="brain"
                    setting="textGenerationModelSelection"
                    label={gt`Model`}
                    page={settingsPage}
                  />
                  <TextSettingRow
                    icon="textformat"
                    setting="threadTitleInstructions"
                    page={settingsPage}
                    onPress={() => setTextSetting("threadTitleInstructions")}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection title={gt`New projects`}>
                    <TextSettingRow
                      icon="folder"
                      setting="addProjectBaseDirectory"
                      page={settingsPage}
                      onPress={() => setTextSetting("addProjectBaseDirectory")}
                    />
                  </SettingsSection>
                )}
                {!projectSelected &&
                selectedTargets.every(
                  (target) =>
                    target.serverConfig.environment.capabilities.newProjectsDirectory === true,
                ) ? (
                  <NewProjectsDirectorySettings
                    key={targetsKey}
                    value={uniform("newProjectsDirectory")}
                    disabled={disabledFor("newProjectsDirectory")}
                    footer={availability(["newProjectsDirectory"]).note}
                    onChange={write}
                  />
                ) : null}
                {rememberedApprovals.length > 0 ? (
                  <SettingsSection>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: approvalsOpen }}
                      accessibilityLabel={[
                        m(T3_TOOLS_TITLE),
                        m(alwaysAllowedCount(rememberedApprovals.length)),
                      ].join(", ")}
                      className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-60"
                      onPress={() => setApprovalsOpen(!approvalsOpen)}
                    >
                      <SymbolView
                        name="wrench.and.screwdriver"
                        size={22}
                        tintColorClassName="accent-icon"
                      />
                      <Text textRole="body" className="flex-1 text-foreground">
                        {m(T3_TOOLS_TITLE)}
                      </Text>
                      <Text
                        textRole="footnote"
                        className="max-w-[40%] text-right text-foreground-muted"
                      >
                        {m(alwaysAllowedCount(rememberedApprovals.length))}
                      </Text>
                      <SymbolView
                        name={approvalsOpen ? "chevron.down" : "chevron.right"}
                        size={16}
                        tintColorClassName="accent-chevron"
                      />
                    </Pressable>
                    {approvalsOpen ? (
                      <>
                        {rememberedApprovals.map((entry) => {
                          const { approval, environmentId, detail } = entry;
                          const disabled = !writableEnvironments.has(environmentId);
                          return (
                            <View
                              key={JSON.stringify([
                                environmentId,
                                codexMcpToolApprovalKey(approval),
                              ])}
                              className="min-h-16 flex-row items-center gap-2 border-t border-border-subtle ps-4 pe-1"
                            >
                              <View className="min-w-0 flex-1 gap-1 py-3">
                                <Text textRole="body" className="text-foreground">
                                  {approval.tool}
                                </Text>
                                <Text textRole="footnote" className="text-foreground-muted">
                                  {detail}
                                </Text>
                              </View>
                              <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                                className="min-h-[48px] justify-center px-3 active:opacity-60 disabled:opacity-45"
                                disabled={disabled}
                                onPress={() => revokeApprovals([entry])}
                              >
                                <Text className="text-sm font-t3-medium text-primary-text">{gt`Revoke`}</Text>
                              </Pressable>
                            </View>
                          );
                        })}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={gt`Reset all`}
                          className="min-h-[48px] items-center justify-center border-t border-border-subtle px-4 active:opacity-60 disabled:opacity-45"
                          disabled={
                            !rememberedApprovals.every(({ environmentId }) =>
                              writableEnvironments.has(environmentId),
                            )
                          }
                          onPress={() => revokeApprovals(rememberedApprovals)}
                        >
                          <Text
                            textRole="body"
                            className="text-danger-foreground"
                          >{gt`Reset all`}</Text>
                        </Pressable>
                      </>
                    ) : null}
                  </SettingsSection>
                ) : null}
              </>
            ) : null}

            {props.page === "source-control" ? (
              <>
                {projectSelected ? null : (
                  <SourceControlProviderList environments={selectedTargets} />
                )}
                {projectSelected ? null : <IssueTrackerList environments={selectedTargets} />}
                {projectSelected ? <ProjectAccountSection page={settingsPage} /> : null}
                <SourceControlWritingSections
                  disabledFor={disabledFor}
                  page={settingsPage}
                  onEditInstructions={setInstructions}
                />
                <SettingsSection
                  separated
                  title={gt`Merging`}
                  footer={gt`Human co-authors stay. Merge queues and stack merges keep the credits.`}
                >
                  <SettingsSelectRow
                    icon={PullRequestGlyph.merged}
                    label={gt({ context: "how a pull request is merged" })`Method`}
                    value={
                      mergeMethodMixed
                        ? gt({ context: "values differ across targets" })`Mixed`
                        : mergeMethodLabel(mergeMethodValue)
                    }
                    description={mergeMethod.note}
                    actions={
                      mergeMethod.disabled
                        ? []
                        : DEFAULT_MERGE_METHODS.map((method) => ({
                            id: method ?? "last",
                            title: mergeMethodLabel(method),
                            state:
                              !mergeMethodMixed && mergeMethodValue === method
                                ? ("on" as const)
                                : undefined,
                          }))
                    }
                    onSelect={(id) => {
                      const method = DEFAULT_MERGE_METHODS.find(
                        (entry) => (entry ?? "last") === id,
                      );
                      if (method !== undefined)
                        void settingsPage.write({ pullRequestMergeMethod: method });
                    }}
                  />
                  <SettingSwitch
                    page={settingsPage}
                    setting="removeAgentCreditsOnMerge"
                    icon="person.fill.xmark"
                    label={gt`Remove agent credits`}
                    description={gt`When merging pull requests`}
                  />
                </SettingsSection>
                <SettingsSection title={gt`Default branch`}>
                  <SettingSwitch
                    page={settingsPage}
                    setting="defaultAutoPull"
                    icon="arrow.down.circle"
                    label={gt`Automatically pull`}
                    description={gt`Only without local changes`}
                  />
                </SettingsSection>
                {projectSelected ? null : (
                  <SettingsSection title={gt`Clones`}>
                    <SettingSwitch
                      page={settingsPage}
                      setting="ghqCloneLayout"
                      icon="folder"
                      label={gt`Clone into host folders`}
                      description={gt`Like ${{ path: "github.com/owner/repo" }}`}
                    />
                  </SettingsSection>
                )}
                {projectSelected ? null : <VersionControlSection environments={selectedTargets} />}
              </>
            ) : null}

            {props.page === "worktrees" ? (
              <>
                <SettingsSection
                  title={gt`New worktrees`}
                  footer={gt`Uses your local branch if the remote one is missing.`}
                >
                  <SettingSwitch
                    icon="arrow.triangle.branch"
                    label={gt`Start from remote`}
                    description={gt`Use the latest remote commit`}
                    page={settingsPage}
                    setting="newWorktreesStartFromOrigin"
                  />
                </SettingsSection>
                {offersFastCheckout ? (
                  <SettingsSection
                    footer={gt`Speed up new worktrees by caching on macOS or preparing them while you type.`}
                  >
                    <SettingSwitch
                      icon="bolt.circle"
                      label={gt`Fast worktree checkout`}
                      page={settingsPage}
                      setting="fastWorktreeCheckout"
                    />
                  </SettingsSection>
                ) : null}
                <SettingsSection
                  separated
                  footer={
                    offersLocation
                      ? gt`A new location does not move existing worktrees.`
                      : undefined
                  }
                >
                  {choiceRow("worktreeSubmodules", undefined, gt`Submodules`, SUBMODULE_CHOICES)}
                  {offersLocation ? (
                    <WorktreeLocationRow
                      field={texts.field("worktreesDirectory")}
                      page={settingsPage}
                    />
                  ) : null}
                </SettingsSection>
                <BranchNamesSection
                  mode={uniform("branchNamingMode")}
                  texts={texts}
                  page={settingsPage}
                >
                  {choiceRow(
                    "branchNamingMode",
                    undefined,
                    gt({ context: "how branch names are made" })`Naming`,
                    BRANCH_NAMING_CHOICES,
                  )}
                </BranchNamesSection>
                <WorktreeCleanupSection page={settingsPage} />
              </>
            ) : null}

            {props.page === "maintenance" ? (
              <>
                {!projectSelected ? (
                  <DatabaseStorageNotice
                    targets={selectedTargets.filter(
                      (target) =>
                        target.serverConfig.environment.capabilities.databaseStorage === true,
                    )}
                  />
                ) : null}
                {!projectSelected ? (
                  <SettingsSection title={gt`Manage environments`}>
                    {selectedTargets.map((target) => (
                      <SettingsRow
                        key={target.environmentId}
                        icon={
                          ENVIRONMENT_MACHINE_SYMBOLS[
                            resolveEnvironmentMachineKind(target.serverConfig)
                          ]
                        }
                        label={target.displayLabel}
                        value={gt`Server and provider updates`}
                        onPress={() =>
                          navigation.navigate("SettingsEnvironmentDetail", {
                            environmentId: target.environmentId,
                          })
                        }
                      />
                    ))}
                  </SettingsSection>
                ) : null}
                <SettingsSection title={gt`Updates`}>
                  <SettingsSwitchRow
                    icon="arrow.clockwise"
                    label={gt`Check provider updates`}
                    {...subtitleOf(
                      "enableProviderUpdateChecks",
                      gt`Check installed provider CLIs for newer versions and fetch model catalog updates. When off, new models may not appear.`,
                    )}
                    value={uniform("enableProviderUpdateChecks")}
                    disabled={disabledFor("enableProviderUpdateChecks")}
                    onValueChange={(value) => write({ enableProviderUpdateChecks: value })}
                  />
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="arrow.uturn.forward"
                      label={gt`Continue after restart`}
                      {...subtitleOf(
                        "continueThreadsAfterServerUpdate",
                        gt`Resume interrupted threads after an update or restart.`,
                      )}
                      value={uniform("continueThreadsAfterServerUpdate")}
                      disabled={disabledFor("continueThreadsAfterServerUpdate")}
                      onValueChange={(value) => write({ continueThreadsAfterServerUpdate: value })}
                    />
                  </View>
                  <View className="border-t border-border-subtle">
                    <SettingsSwitchRow
                      icon="bolt.circle"
                      label={gt`Keep awake while agents work`}
                      {...subtitleOf(
                        "keepAwakeWhileAgentsWork",
                        gt`Stop the computer from sleeping while agents work. Closing a laptop lid still sleeps it.`,
                      )}
                      value={uniform("keepAwakeWhileAgentsWork")}
                      disabled={disabledFor("keepAwakeWhileAgentsWork")}
                      onValueChange={(value) => write({ keepAwakeWhileAgentsWork: value })}
                    />
                  </View>
                </SettingsSection>
                {!projectSelected ? (
                  <AgentFeedbackSection targets={selectedTargets} writable={writableEnvironments} />
                ) : null}
              </>
            ) : null}
          </>
        )}
      </ScrollView>
      {textSetting === null ? null : (
        <TextSettingSheet
          setting={textSetting}
          page={settingsPage}
          onClose={() => setTextSetting(null)}
        />
      )}
      {instructions === null ? null : (
        <InstructionsSheet
          key={instructions}
          title={
            instructions === "reviewGuideInstructions"
              ? gt`Guide instructions`
              : gt`Writing instructions`
          }
          saved={
            instructions === "reviewGuideInstructions"
              ? uniformMobileSetting(
                  availability([instructions]).targets,
                  "reviewGuideInstructions",
                )
              : uniformWritingStyle(availability([instructions]).targets).customInstructions
          }
          placeholder={m(
            instructions === "reviewGuideInstructions"
              ? REVIEW_GUIDE_INSTRUCTIONS_PLACEHOLDER
              : CUSTOM_WRITING_PLACEHOLDER,
          )}
          onSave={(text) =>
            settingsPage.write(
              instructions === "reviewGuideInstructions"
                ? { reviewGuideInstructions: text }
                : { sourceControlWritingStyle: { mode: "custom", customInstructions: text } },
            )
          }
          onClose={() => setInstructions(null)}
        />
      )}
    </SettingsScreen>
  );
}

function SecretRequestPersistenceMobileSection(props: {
  readonly targets: ScopedSettings["targets"];
  readonly selectedValue: ServerSettings["secretRequestPersistence"] | null;
  readonly disabled: boolean;
  readonly writableEnvironments: ReadonlySet<EnvironmentId>;
  readonly onSelect: (value: ServerSettings["secretRequestPersistence"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const overridden = props.targets.some(
    (target) => target.environment.serverConfig.secretRequestPersistenceOverride !== undefined,
  );
  const singleTarget = props.targets.length === 1 ? (props.targets[0] ?? null) : null;
  const effectiveValue =
    singleTarget !== null
      ? effectiveSecretRequestPersistence({
          settings: singleTarget.settings,
          override: singleTarget.environment.serverConfig.secretRequestPersistenceOverride,
        })
      : props.selectedValue;
  const canListSaved =
    singleTarget !== null &&
    singleTarget.environment.serverConfig.secretRequestCachedReuse === true;

  return (
    <>
      <SettingsSection
        title={gt`Secure entry`}
        footer={
          overridden ? gt`Set by T3CODE_SECRET_REQUEST_PERSISTENCE on this server.` : undefined
        }
        trailing={
          !overridden && props.selectedValue === null ? (
            <MixedValuesLabel projectSelected={false} />
          ) : null
        }
      >
        {SECRET_REQUEST_PERSISTENCE_CHOICES.map((choice, index) => (
          <SettingsChoiceRow
            key={choice.value}
            label={m(choice.title)}
            description={m(choice.description)}
            selected={effectiveValue === choice.value}
            separated={index > 0}
            disabled={props.disabled || overridden}
            onPress={() => props.onSelect(choice.value)}
          />
        ))}
      </SettingsSection>
      {canListSaved && singleTarget !== null ? (
        <SavedSecretRequestsMobileSection
          environmentId={singleTarget.environment.environmentId}
          reuseEnabled={effectiveValue === "reuse"}
          canWrite={props.writableEnvironments.has(singleTarget.environment.environmentId)}
        />
      ) : null}
    </>
  );
}

const NO_SAVED_MOBILE_SECRETS: ReadonlyArray<SavedSecretRequestSummary> = [];

function SavedSecretRequestsMobileSection(props: {
  readonly environmentId: EnvironmentId;
  readonly reuseEnabled: boolean;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const queryAtom = serverEnvironment.savedSecretRequests({
    environmentId: props.environmentId,
    input: {},
  });
  const savedResult = useAtomValue(queryAtom);
  const refreshSaved = useAtomRefresh(queryAtom);
  const deleteSaved = useAtomCommand(serverEnvironment.deleteSavedSecretRequest, {
    label: "delete saved secret request",
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const savedSecrets = selectEnvironmentQueryData(savedResult)?.secrets ?? NO_SAVED_MOBILE_SECRETS;

  if (!props.reuseEnabled && savedSecrets.length === 0) return null;

  const removeOne = async (id: string) => {
    if (busyKey !== null) return;
    setBusyKey(id);
    const result = await deleteSaved({ environmentId: props.environmentId, input: { id } });
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  const clearAll = async () => {
    if (busyKey !== null) return;
    setBusyKey("__all__");
    const result = await deleteSaved({ environmentId: props.environmentId, input: { all: true } });
    setBusyKey(null);
    if (result._tag === "Success") refreshSaved();
  };

  return (
    <SettingsSection
      title={gt`Saved secrets`}
      trailing={
        savedSecrets.length > 1 && props.canWrite ? (
          <Button
            label={gt`Clear all`}
            tone="text"
            disabled={busyKey !== null}
            onPress={() => void clearAll()}
          />
        ) : null
      }
    >
      {savedSecrets.length === 0 ? (
        <View className="px-4 py-3">
          <Text className="font-sans text-sm text-foreground-muted">
            <T>No saved secrets yet.</T>
          </Text>
        </View>
      ) : (
        savedSecrets.map((entry, index) => (
          <View
            key={entry.id}
            className={`flex-row items-center justify-between gap-3 px-4 py-3 ${
              index > 0 ? "border-t border-border-subtle" : ""
            }`}
          >
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                {entry.label}
              </Text>
              {entry.fieldNames && entry.fieldNames.length > 0 ? (
                <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
                  {entry.fieldNames.join(", ")}
                </Text>
              ) : null}
            </View>
            {props.canWrite ? (
              <Button
                label={gt`Remove`}
                tone="text"
                disabled={busyKey !== null}
                onPress={() => void removeOne(entry.id)}
              />
            ) : null}
          </View>
        ))
      )}
    </SettingsSection>
  );
}

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly label: string;
  readonly description: string;
}> = [
  { mode: "off", label: msg("Off"), description: msg("Agents send no feedback to the S3 team.") },
  {
    mode: "on-request",
    label: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    label: msg("Automatic"),
    description: msg("Agents also report S3 Code problems they hit on their own."),
  },
];

/** One choice list per connected machine that offers it, since each machine's own setting decides. */
function AgentFeedbackSection({
  targets,
  writable,
}: {
  readonly targets: readonly SettingsTarget[];
  readonly writable: ReadonlySet<EnvironmentId>;
}) {
  const gt = useGT();
  const m = useMessages();
  const supported = targets.filter(
    (environment) => environment.serverConfig.environment.capabilities.agentFeedback === true,
  );
  const saveSetting = useEnvironmentSettingSave();
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      {supported.map((environment) => {
        const policy = environment.serverConfig.managedPolicy;
        const managed = isManagedSettingPath(policy, "agentFeedback");
        const mode = environment.serverConfig.settings.agentFeedback.mode;
        return (
          <SettingsSection
            key={environment.environmentId}
            title={
              targets.length === 1
                ? gt`Agent feedback`
                : gt`Agent feedback · ${{ label: environment.displayLabel }}`
            }
            {...(managed
              ? { footer: gt`Managed by ${{ organization: policy?.organization }}.` }
              : {})}
          >
            {AGENT_FEEDBACK_CHOICES.map((choice, index) => (
              <SettingsChoiceRow
                key={choice.mode}
                label={m(choice.label)}
                description={m(choice.description)}
                selected={mode === choice.mode}
                separated={index > 0}
                disabled={managed || !writable.has(environment.environmentId)}
                onPress={() =>
                  void saveSetting(environment, { agentFeedback: { mode: choice.mode } })
                }
              />
            ))}
          </SettingsSection>
        );
      })}
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Reports go to the S3 team. A report you ask for is shown to you first in a card, with an
          outline of recent turns. Turn on Include the conversation there to add the messages of the
          turns the report is about.
        </T>
      </Text>
    </View>
  );
}

function MixedValuesLabel(props: { readonly projectSelected: boolean }) {
  const gt = useGT();
  return (
    <Text
      accessibilityLabel={
        props.projectSelected
          ? gt`Selected project checkouts use different values`
          : gt`Selected environments use different values`
      }
      className="px-2 text-sm text-foreground-muted android:px-4"
    >
      <T>Mixed</T>
    </Text>
  );
}

/** Locked settings are refused when saved; say so before the user tries. */
function ManagedPolicyNotice(props: {
  readonly targets: readonly ScopedSettingsTarget<SettingsTarget>[];
}) {
  const organizations = [
    ...new Set(
      props.targets.flatMap((target) => {
        const policy = target.environment.serverConfig.managedPolicy;
        return policy !== undefined && policy.lockedSettings.length > 0
          ? [policy.organization]
          : [];
      }),
    ),
  ];
  if (organizations.length === 0) return null;
  return (
    <Text className="px-2 text-sm text-foreground-muted android:px-4">
      <T>
        Some settings are managed by <Var>{organizations.join(", ")}</Var> and cannot be changed
        here.
      </T>
    </Text>
  );
}
