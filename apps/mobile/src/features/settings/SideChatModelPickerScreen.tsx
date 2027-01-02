import { useNavigation } from "@react-navigation/native";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT } from "gt-react-native";
import { useMemo } from "react";

import { AppText as Text } from "../../components/ui/AppText";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { useEnvironmentServerConfig } from "../../state/entities";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";

export function SideChatModelPickerRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { availability, projectSelected, write } = useScopedSettingsTargets();
  const { targets } = availability(["sideChatModelSelection"]);
  const reference = targets[0] ?? null;
  const config = useEnvironmentServerConfig(reference?.environment.environmentId ?? null);
  const isMixed = scopedSettingsAreMixed(targets, ["sideChatModelSelection"]);
  const selectedModel = isMixed ? null : (reference?.settings.sideChatModelSelection ?? null);
  const projectId = reference?.projectId ?? null;
  const models = useMemo(
    () => buildModelOptions(config, selectedModel, undefined, projectId),
    [config, selectedModel, projectId],
  );
  const providerGroups = useMemo(() => groupByProvider(models), [models]);

  if (reference === null) {
    return (
      <SettingsScreen title={gt`Side chat model`}>
        <Text className="p-5 text-base text-foreground-muted">
          {projectSelected ? (
            <T>Select a project with a checkout on a connected environment.</T>
          ) : (
            <T>Use the filter above to select a connected environment.</T>
          )}
        </Text>
      </SettingsScreen>
    );
  }

  const saveModelSelection = (next: ModelSelection) => {
    void write({ sideChatModelSelection: next }, targets);
  };

  return (
    <ThreadSettingsPickerScreen
      environmentId={reference.environment.environmentId}
      projectId={projectId}
      cwd={null}
      providerGroups={providerGroups}
      selectedModel={selectedModel}
      onSelectModel={(option) => saveModelSelection(option.selection)}
      onUpdateOptionSelections={(options) => {
        if (selectedModel) {
          saveModelSelection(
            createModelSelection(selectedModel.instanceId, selectedModel.model, options),
          );
        }
      }}
      onClose={() => navigation.goBack()}
    />
  );
}
