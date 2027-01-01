import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FleetDetails } from "./EnvironmentsMapDetails";
import {
  buildFleetGraph,
  type FleetEnvironmentInput,
  fleetEnvironmentNodeId,
  fleetStacks,
} from "@t3tools/client-runtime/environments-map";

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
const linkedAt = DateTime.makeUnsafe("2026-11-19T12:00:00.000Z");
const hubLinks: ReadonlyArray<PeerLinkSummary> = Array.from({ length: 10 }, (_, index) => ({
  environmentId: EnvironmentId.make(`vm-${index + 1}`),
  label: `vm-${index + 1}`,
  urls: [],
  access: "approval-required",
  linkedAt,
  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
  status: "reachable",
}));
const hub: FleetEnvironmentInput = {
  environmentId: EnvironmentId.make("hub"),
  label: "hub",
  machine: "server",
  phase: "connected",
  enabled: true,
  routes: [],
  activeRouteId: null,
  refusedRouteIds: [],
  offersLinks: true,
  canWriteAccess: true,
  hasLinkAddress: true,
  outgoing: { state: "loaded", links: hubLinks },
};

describe("EnvironmentsMap", () => {
  it("adds a machine known only through a link as that machine, at its address", async () => {
    const vm = EnvironmentId.make("vm-1");
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: {
            state: "loaded",
            links: [{ ...hubLinks[0]!, urls: ["https://vm.example.ts.net"] }],
          },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const onAddEnvironment = vi.fn();
    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={fleetStacks(graph, new Set())}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "node", id: fleetEnvironmentNodeId(vm) }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={onAddEnvironment}
      />,
    );

    await page.getByRole("button", { name: "Add environment" }).click();

    // The pairing code goes only to an address that still answers as this machine.
    expect(onAddEnvironment).toHaveBeenCalledWith({
      environmentId: vm,
      label: "vm-1",
      host: "https://vm.example.ts.net",
    });
  });

  it("renders sandbox group heading and count in stack details", async () => {
    const graph = buildFleetGraph({
      clientLabel: "This browser",
      environments: [
        {
          ...hub,
          outgoing: { state: "loaded", links: [] },
        },
        {
          environmentId: EnvironmentId.make("sbx-1"),
          label: "sbx-alpha",
          machine: "server",
          phase: "connected",
          enabled: true,
          routes: [],
          activeRouteId: null,
          refusedRouteIds: [],
          offersLinks: false,
          canWriteAccess: false,
          hasLinkAddress: false,
          sandbox: "active",
          outgoing: { state: "loaded", links: [] },
        },
        {
          environmentId: EnvironmentId.make("sbx-2"),
          label: "sbx-beta",
          machine: "server",
          phase: "connected",
          enabled: true,
          routes: [],
          activeRouteId: null,
          refusedRouteIds: [],
          offersLinks: false,
          canWriteAccess: false,
          hasLinkAddress: false,
          sandbox: "active",
          outgoing: { state: "loaded", links: [] },
        },
      ],
      connectMachines: [],
      now: linkedAt,
    });
    const stacks = fleetStacks(graph, new Set());
    const activeStack = stacks.find((stack) => stack.id === "fold:active-sandboxes");
    expect(activeStack).toBeDefined();

    await using _screen = await render(
      <FleetDetails
        graph={graph}
        stacks={stacks}
        environments={[]}
        connectProblem={null}
        selection={{ kind: "stack", id: activeStack!.id }}
        found={null}
        onSelect={() => {}}
        onLinkFrom={() => {}}
        onLinkBack={() => {}}
        onToggleStack={() => {}}
        renderSavedEnvironment={() => null}
        renderConnectMachine={() => null}
        onAddEnvironment={() => {}}
      />,
    );

    await expect.element(page.getByText("Active sandboxes")).toBeVisible();
    await expect.element(page.getByText("2 sandboxes")).toBeVisible();
  });
});
