import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxCatalogMetadata, SandboxEntry } from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import { RelayConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { createSandboxRuntime } from "./sandboxRuntime.ts";

const hostA = EnvironmentId.make("host-a");
const hostB = EnvironmentId.make("host-b");
const sbxA = EnvironmentId.make("sbx-a");
const sbxB = EnvironmentId.make("sbx-b");
const sbxArchived = EnvironmentId.make("sbx-archived");

function makeEntry(
  environmentId: EnvironmentId,
  label: string,
  sandbox?: SandboxCatalogMetadata,
): ConnectionCatalogEntry {
  return {
    target: new RelayConnectionTarget({ environmentId, label }),
    profile: Option.none(),
    enabled: true,
    ...(sandbox ? { sandbox } : {}),
  };
}

function makeSandbox(
  name: string,
  environmentId: EnvironmentId,
  status: SandboxEntry["status"],
): SandboxEntry {
  return {
    name,
    profile: "dev",
    status,
    since: null,
    owner: null,
    repo: null,
    branch: null,
    kind: null,
    sshHost: null,
    hasT3Plugin: false,
    hasSshPlugin: false,
    hasS3Plugin: true,
    environmentId,
    ...(status === "asleep" ? { sleepThreads: [{ threadId: "t-1", status: "paused" }] } : {}),
  };
}

describe("createSandboxRuntime", () => {
  it("reconciles per authority, keeps archived sandboxes with threads, and drops empty deleted ones", async () => {
    const registry = AtomRegistry.make();
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        sbxA,
        makeEntry(sbxA, "alpha", {
          authority: { kind: "host-environment", hostEnvironmentId: hostA },
          sandboxName: "alpha",
          lifecycle: "asleep",
          sleepThreads: [{ threadId: "t-1", status: "paused" }],
        }),
      ],
      [
        sbxB,
        makeEntry(sbxB, "beta", {
          authority: { kind: "host-environment", hostEnvironmentId: hostB },
          sandboxName: "beta",
          lifecycle: "awake",
        }),
      ],
      [
        sbxArchived,
        makeEntry(sbxArchived, "gamma", {
          authority: { kind: "host-environment", hostEnvironmentId: hostB },
          sandboxName: "gamma",
          lifecycle: "awake",
        }),
      ],
    ]);
    const catalogAtom = Atom.make({ entries });
    const presentationsAtom = Atom.make<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>(
      new Map(),
    );
    const setSandboxMetadata = vi.fn();
    const removeEnvironment = vi.fn();
    const onDeletedRetained = vi.fn();

    const runtime = createSandboxRuntime({
      registry,
      catalogValueAtom: catalogAtom,
      presentationsAtom,
      isShellHydrated: () => true,
      localThreadCount: (id) => (id === sbxArchived ? 2 : 0),
      setSandboxMetadata,
      removeEnvironment,
      onDeletedRetained,
    });

    // Host B returns an empty list: sbxB has 0 threads -> removed, sbxArchived has 2 threads -> archived,
    // and sbxA (owned by Host A) is untouched.
    runtime.reconcileStatus(
      { kind: "host-environment", hostEnvironmentId: hostB },
      {
        available: true,
        sbxPath: "/usr/bin/sbx",
        defaultProfile: "dev",
        profiles: [],
        sandboxes: [],
        error: null,
      },
    );

    expect(removeEnvironment).toHaveBeenCalledTimes(1);
    expect(removeEnvironment).toHaveBeenCalledWith(sbxB);
    expect(setSandboxMetadata).toHaveBeenCalledTimes(1);
    expect(setSandboxMetadata).toHaveBeenCalledWith(sbxArchived, {
      authority: { kind: "host-environment", hostEnvironmentId: hostB },
      sandboxName: "gamma",
      lifecycle: "deleted",
    });
    expect(onDeletedRetained).toHaveBeenCalledWith([sbxArchived]);

    // Sleep info reflects persisted asleep metadata even when no live status exists for Host A.
    const sleepInfo = registry.get(runtime.sandboxSleepInfoAtom);
    expect(sleepInfo.stateByEnvironmentId.get(sbxA)).toBe("asleep");
    expect(sleepInfo.threadsByEnvironmentId.get(sbxA)?.get("t-1")?.status).toBe("paused");
    expect(registry.get(runtime.asleepSandboxIdsAtom)).toBe(sbxA);
    expect(runtime.isAsleepSandboxEnvironment(sbxA)).toBe(true);

    // Updating Host A's live status leaves any other authority untouched.
    runtime.reconcileStatus(
      { kind: "host-environment", hostEnvironmentId: hostA },
      {
        available: true,
        sbxPath: "/usr/bin/sbx",
        defaultProfile: "dev",
        profiles: [],
        sandboxes: [makeSandbox("alpha", sbxA, "awake")],
        error: null,
      },
    );
    expect(registry.get(runtime.sandboxNameForEnvironmentAtom(sbxA))).toBe("alpha");
    expect(registry.get(runtime.discoveredSandboxesByIdAtom).get(sbxA)?.sandbox.status).toBe(
      "awake",
    );
    expect(registry.get(runtime.sleepSnapshotAtom).bySandboxName.get("alpha")).toBe("awake");

    // Removing a sandbox with cached threads archives it rather than deleting the entry.
    setSandboxMetadata.mockClear();
    onDeletedRetained.mockClear();
    await runtime.markSandboxRemoved({
      sandboxName: "gamma",
      environmentId: sbxArchived,
      authority: { kind: "host-environment", hostEnvironmentId: hostB },
      hostEnvironmentId: hostB,
    });
    expect(setSandboxMetadata).toHaveBeenCalledWith(sbxArchived, {
      authority: { kind: "host-environment", hostEnvironmentId: hostB },
      sandboxName: "gamma",
      lifecycle: "deleted",
    });
    expect(onDeletedRetained).toHaveBeenCalledWith([sbxArchived]);
  });

  it("deduplicates concurrent wakes and aborts only when all waiters abort", async () => {
    const registry = AtomRegistry.make();
    const runtime = createSandboxRuntime({
      registry,
      catalogValueAtom: Atom.make({ entries: new Map() }),
      presentationsAtom: Atom.make(new Map()),
      setSandboxMetadata: vi.fn(),
      removeEnvironment: vi.fn(),
    });

    let runs = 0;
    let underlyingAborted = false;
    let resolveRun!: () => void;
    const run = ({
      signal,
      onStage,
    }: {
      readonly signal: AbortSignal;
      readonly onStage: (stage: "ensuring" | "connecting", label: string) => void;
    }) => {
      runs += 1;
      onStage("ensuring", "Waking alpha…");
      signal.addEventListener("abort", () => {
        underlyingAborted = true;
      });
      return new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
    };

    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const lateStages: Array<string> = [];

    const first = runtime.runSingleFlightWake({
      environmentId: sbxA,
      sandboxName: "alpha",
      signal: controller1.signal,
      run,
    });
    const second = runtime.runSingleFlightWake({
      environmentId: sbxA,
      sandboxName: "alpha",
      signal: controller2.signal,
      onStage: (_stage, label) => lateStages.push(label),
      run,
    });

    expect(runs).toBe(1);
    expect(lateStages).toEqual(["Waking alpha…"]);
    expect(registry.get(runtime.wakeStateAtom(sbxA))).toEqual({
      status: "waking",
      sandboxName: "alpha",
      stageLabel: "Waking alpha…",
    });

    controller1.abort(new Error("caller 1 left"));
    await expect(first).rejects.toThrow("caller 1 left");
    expect(underlyingAborted).toBe(false);

    resolveRun();
    await second;
    expect(underlyingAborted).toBe(false);
    expect(registry.get(runtime.wakeStateAtom(sbxA)).status).toBe("idle");
  });
});
