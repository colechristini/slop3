import {
  isSandboxRelayEnvironment,
  partitionEnvironmentsForConnectionsList,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

export interface EnvironmentSectionsInput {
  readonly connectedEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly cloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord> | null;
}

export interface EnvironmentSections {
  readonly localEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly connectedCloudEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly availableCloudEnvironments: ReadonlyArray<RelayClientEnvironmentRecord>;
  readonly sandboxEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly availableSandboxEnvironments: ReadonlyArray<RelayClientEnvironmentRecord>;
}

export function relayManagedEnvironmentIds(
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isRelayManaged: boolean;
  }>,
): ReadonlySet<EnvironmentId> {
  return new Set(
    environments
      .filter((environment) => environment.isRelayManaged)
      .map((environment) => environment.environmentId),
  );
}

export function splitEnvironmentSections(input: EnvironmentSectionsInput): EnvironmentSections {
  const savedEnvironmentIds = relayManagedEnvironmentIds(input.connectedEnvironments);
  const partitioned = partitionEnvironmentsForConnectionsList(input.connectedEnvironments, {
    isPinned: () => false,
    isSandbox: (environment) => environment.sandboxStatus != null,
    isActiveSandbox: (environment) => environment.sandboxStatus === "active",
  });
  const unaddedCloud = (input.cloudEnvironments ?? []).filter(
    (environment) => !savedEnvironmentIds.has(environment.environmentId),
  );

  return {
    localEnvironments: partitioned.environments.filter(
      (environment) => !environment.isRelayManaged,
    ),
    connectedCloudEnvironments: partitioned.environments.filter(
      (environment) => environment.isRelayManaged,
    ),
    availableCloudEnvironments: unaddedCloud.filter(
      (environment) => !isSandboxRelayEnvironment(environment),
    ),
    sandboxEnvironments: partitioned.sandboxes,
    availableSandboxEnvironments: unaddedCloud.filter((environment) =>
      isSandboxRelayEnvironment(environment),
    ),
  };
}
