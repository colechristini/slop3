import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { describe, expect, it } from "vite-plus/test";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { splitEnvironmentSections } from "./environmentSections";

function connectedEnvironment(
  input: Omit<Partial<ConnectedEnvironmentSummary>, "environmentId"> & {
    readonly environmentId: string;
    readonly isRelayManaged: boolean;
  },
): ConnectedEnvironmentSummary {
  return {
    environmentId: EnvironmentId.make(input.environmentId),
    environmentLabel: input.environmentLabel ?? input.environmentId,
    displayUrl: input.displayUrl ?? `https://${input.environmentId}.example.test/`,
    isRelayManaged: input.isRelayManaged,
    isEnabled: input.isEnabled ?? true,
    isPinned: input.isPinned ?? false,
    connectionState: input.connectionState ?? "connected",
    connectionError: input.connectionError ?? null,
    connectionErrorTraceId: input.connectionErrorTraceId ?? null,
    ...(input.sandboxStatus !== undefined ? { sandboxStatus: input.sandboxStatus } : {}),
    ...(input.sandboxLifecycle !== undefined ? { sandboxLifecycle: input.sandboxLifecycle } : {}),
  };
}

function cloudEnvironment(
  environmentId: string,
  overrides: Partial<RelayClientEnvironmentRecord> = {},
): RelayClientEnvironmentRecord {
  return {
    environmentId: EnvironmentId.make(environmentId),
    label: environmentId,
    endpoint: {
      httpBaseUrl: `https://${environmentId}.cloud.example.test/`,
      wsBaseUrl: `wss://${environmentId}.cloud.example.test/ws`,
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("mobile environment settings sections", () => {
  it("keeps saved relay-managed connections under T3 Connect and separates sandboxes", () => {
    const local = connectedEnvironment({
      environmentId: "environment-local",
      isRelayManaged: false,
    });
    const cloud = connectedEnvironment({
      environmentId: "environment-cloud",
      isRelayManaged: true,
    });
    const sleepingSandbox = connectedEnvironment({
      environmentId: "sandbox-sleep",
      isRelayManaged: true,
      sandboxStatus: "sleeping",
      sandboxLifecycle: "asleep",
    });
    const activeSandbox = connectedEnvironment({
      environmentId: "sandbox-active",
      isRelayManaged: true,
      sandboxStatus: "active",
      sandboxLifecycle: "awake",
    });

    const sections = splitEnvironmentSections({
      connectedEnvironments: [cloud, sleepingSandbox, local, activeSandbox],
      cloudEnvironments: [
        cloudEnvironment("environment-cloud"),
        cloudEnvironment("environment-new"),
        cloudEnvironment("sandbox-new", { linkKind: "sandbox" }),
      ],
    });

    expect(sections.localEnvironments).toEqual([local]);
    expect(sections.connectedCloudEnvironments).toEqual([cloud]);
    expect(sections.sandboxEnvironments).toEqual([activeSandbox, sleepingSandbox]);
    expect(
      sections.availableCloudEnvironments.map((environment) => environment.environmentId),
    ).toEqual([EnvironmentId.make("environment-new")]);
    expect(
      sections.availableSandboxEnvironments.map((environment) => environment.environmentId),
    ).toEqual([EnvironmentId.make("sandbox-new")]);
  });
});
