import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type SandboxEntry, type SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  BearerConnectionProfile,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
} from "../connection/catalog.ts";
import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
} from "../connection/model.ts";
import {
  collectSandboxProviders,
  doesAuthorityOwnCatalogEntry,
  extractSandboxNameFromCatalogEntry,
  findCatalogEnvironmentForSandboxConnection,
  findMatchingSandboxEnvironmentIds,
  findSandboxEntryForEnvironment,
  formatSandboxDisplayLabel,
  inheritedSandboxServerSettingsPatch,
  isSandboxCatalogEntry,
  isSandboxCreatedByT3,
  isSandboxOwnedByUser,
  isSandboxRelayEnvironment,
  matchSandboxConnectedEnvironment,
  matchesSandboxOwner,
  partitionEnvironmentsForConnectionsList,
  partitionSandboxesByStatus,
  partitionT3Sandboxes,
  rankSandboxesForProject,
  reconcileSandboxAuthorityStatus,
  resolveCatalogSandboxFleetStatus,
  resolveCurrentOwnerLabel,
  resolveEffectiveDefaultProfile,
  resolveRelaySandboxFleetStatus,
  sandboxNameProblem,
  summarizeSandboxUsage,
} from "./sandboxLogic.ts";
import { mergeSandboxMarks, partitionVisibleSandboxPlugins } from "./sandboxMarks.ts";

const relayEnv = EnvironmentId.make("env-relay");
const pairedEnv = EnvironmentId.make("env-paired");
const sshEnv = EnvironmentId.make("env-ssh");

function relayEntry(label: string, enabled = true): ConnectionCatalogEntry {
  return {
    target: new RelayConnectionTarget({ environmentId: relayEnv, label }),
    profile: Option.none(),
    enabled,
  };
}

function pairedEntry(label: string, httpBaseUrl: string): ConnectionCatalogEntry {
  return {
    target: new BearerConnectionTarget({
      environmentId: pairedEnv,
      label,
      connectionId: "conn-paired",
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: "conn-paired",
        environmentId: pairedEnv,
        label,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
      }),
    ),
    enabled: true,
  };
}

function sshEntry(label: string, sshHost: string): ConnectionCatalogEntry {
  return {
    target: new SshConnectionTarget({
      environmentId: sshEnv,
      label,
      connectionId: "conn-ssh",
    }),
    profile: Option.some(
      new SshConnectionProfile({
        connectionId: "conn-ssh",
        environmentId: sshEnv,
        label,
        target: { alias: sshHost, hostname: sshHost, username: null, port: null },
      }),
    ),
    enabled: true,
  };
}

const always = () => true;

describe("sandboxNameProblem", () => {
  it("accepts a blank name, since one is made up", () => {
    expect(sandboxNameProblem("  ")).toBeNull();
  });

  it("accepts lowercase letters, digits and inner hyphens", () => {
    expect(sandboxNameProblem("api-fix-2")).toBeNull();
  });

  it("rejects capitals, spaces and a hyphen at either end", () => {
    expect(sandboxNameProblem("Api")).toBe("invalid");
    expect(sandboxNameProblem("api fix")).toBe("invalid");
    expect(sandboxNameProblem("-api")).toBe("invalid");
    expect(sandboxNameProblem("api-")).toBe("invalid");
  });

  it("rejects a name longer than 31 characters before looking at its characters", () => {
    expect(sandboxNameProblem("A".repeat(32))).toBe("too-long");
  });
});

describe("findCatalogEnvironmentForSandboxConnection", () => {
  it("finds a control-plane sandbox by the environment it reports", () => {
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: { kind: "relay", environmentId: relayEnv, sandboxWorkdir: "/work" },
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("something else")]]),
        usable: always,
      }),
    ).toBe(relayEnv);
  });

  it("does not reuse a relay sandbox that is switched off or not usable", () => {
    const connection = { kind: "relay", environmentId: relayEnv, sandboxWorkdir: "/work" } as const;
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection,
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("api-fix", false)]]),
        usable: always,
      }),
    ).toBeNull();
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection,
        sandboxName: "api-fix",
        entries: new Map([[relayEnv, relayEntry("api-fix")]]),
        usable: () => false,
      }),
    ).toBeNull();
  });

  it("matches pairing connections by HTTP origin, SSH host, or label fallback", () => {
    const byOrigin = pairedEntry("custom", "https://api-fix.ts.net/");
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: {
          kind: "pairing",
          pairingUrl: "https://api-fix.ts.net/pair#token=abc",
          httpBaseUrl: "https://api-fix.ts.net/",
          sandboxWorkdir: "/work",
          sshHost: null,
        },
        sandboxName: "api-fix",
        entries: new Map([[pairedEnv, byOrigin]]),
        usable: always,
      }),
    ).toBe(pairedEnv);

    const bySsh = sshEntry("sbx api-fix", "sbx-api-fix");
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: {
          kind: "pairing",
          pairingUrl: "http://127.0.0.1:4123/pair#token=abc",
          httpBaseUrl: "http://127.0.0.1:4123/",
          sandboxWorkdir: "/work",
          sshHost: "sbx-api-fix",
        },
        sandboxName: "api-fix",
        entries: new Map([[sshEnv, bySsh]]),
        usable: always,
      }),
    ).toBe(sshEnv);

    const byLabel = pairedEntry("sbx api-fix", "https://other.ts.net/");
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: {
          kind: "pairing",
          pairingUrl: "https://fresh.ts.net/pair#token=abc",
          httpBaseUrl: "https://fresh.ts.net/",
          sandboxWorkdir: "/work",
          sshHost: null,
        },
        sandboxName: "api-fix",
        entries: new Map([[pairedEnv, byLabel]]),
        usable: always,
      }),
    ).toBe(pairedEnv);
  });

  it("matches ssh connections by SSH host", () => {
    expect(
      findCatalogEnvironmentForSandboxConnection({
        connection: { kind: "ssh", sshHost: "sbx-api-fix", sandboxWorkdir: "/work" },
        sandboxName: "api-fix",
        entries: new Map([[sshEnv, sshEntry("custom", "sbx-api-fix")]]),
        usable: always,
      }),
    ).toBe(sshEnv);
  });
});

describe("matchSandboxConnectedEnvironment", () => {
  it("matches a relay sandbox registered under the sandbox's name", () => {
    expect(
      matchSandboxConnectedEnvironment(
        { name: "api-fix", sshHost: null },
        new Map([[relayEnv, relayEntry("api-fix")]]),
      ),
    ).toBe(relayEnv);
  });

  it("matches nothing for a sandbox this device never connected", () => {
    expect(
      matchSandboxConnectedEnvironment(
        { name: "other", sshHost: "sbx-other" },
        new Map([[relayEnv, relayEntry("api-fix")]]),
      ),
    ).toBeNull();
  });
});

describe("findSandboxEntryForEnvironment and collectMatchedSandboxEnvironmentIds", () => {
  const hostEnv = EnvironmentId.make("env-host");
  const primaryEnv = EnvironmentId.make("env-primary");
  const disabledRelayEnv = EnvironmentId.make("env-disabled-relay");
  const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
    [
      primaryEnv,
      {
        target: new PrimaryConnectionTarget({
          environmentId: primaryEnv,
          label: "primary",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        }),
        profile: Option.none(),
        enabled: true,
      },
    ],
    [relayEnv, relayEntry("container-hostname-123")],
    [
      disabledRelayEnv,
      {
        target: new RelayConnectionTarget({
          environmentId: disabledRelayEnv,
          label: "Renamed Sandbox",
        }),
        profile: Option.none(),
        enabled: false,
      },
    ],
    [
      hostEnv,
      {
        target: new RelayConnectionTarget({ environmentId: hostEnv, label: "host" }),
        profile: Option.none(),
        enabled: true,
      },
    ],
  ]);

  it("matches a relay sandbox by s3EnvironmentId even when its label differs or entry is disabled", () => {
    const sandboxes = [
      { name: "api-fix", sshHost: null, s3EnvironmentId: relayEnv },
      { name: "sleepy-box", sshHost: null, s3EnvironmentId: disabledRelayEnv },
    ];
    expect(
      findSandboxEntryForEnvironment({
        environmentId: relayEnv,
        sandboxes,
        catalogEntries: entries,
      }),
    ).toEqual(sandboxes[0]);
    expect(
      findSandboxEntryForEnvironment({
        environmentId: disabledRelayEnv,
        sandboxes,
        catalogEntries: entries,
      }),
    ).toEqual(sandboxes[1]);
  });

  it("falls back to knownSandboxName when s3EnvironmentId is absent", () => {
    const sandboxes = [{ name: "api-fix", sshHost: null, s3EnvironmentId: null }];
    expect(
      findSandboxEntryForEnvironment({
        environmentId: relayEnv,
        sandboxes,
        catalogEntries: entries,
        knownSandboxName: "api-fix",
      }),
    ).toEqual(sandboxes[0]);
    expect(
      findSandboxEntryForEnvironment({
        environmentId: primaryEnv,
        sandboxes,
        catalogEntries: entries,
        knownSandboxName: "api-fix",
      }),
    ).toBeNull();
  });
});

function profileInfo(name: string, isDefault = false): SandboxProfileInfo {
  return {
    name,
    provider: "modal",
    sandboxCount: 0,
    plugins: [],
    isDefault,
    source: null,
    shared: false,
    hasT3Plugin: false,
    hasSshPlugin: false,
    hasTailscalePlugin: false,
  };
}

describe("resolveEffectiveDefaultProfile", () => {
  const profiles = [profileInfo("alpha"), profileInfo("beta", true), profileInfo("gamma")];

  it("prefers a matching client override over statusDefaultProfile and isDefault", () => {
    expect(resolveEffectiveDefaultProfile(profiles, "beta", "gamma")).toBe("gamma");
    expect(resolveEffectiveDefaultProfile(profiles, "beta", "  alpha  ")).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "beta", ["alpha", "gamma"])).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "beta", [null, "gamma"])).toBe("gamma");
    expect(resolveEffectiveDefaultProfile(profiles, "beta", ["removed", "gamma"])).toBe("gamma");
  });

  it("falls back to statusDefaultProfile when override is missing, blank, or stale", () => {
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", null)).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", "   ")).toBe("alpha");
    expect(resolveEffectiveDefaultProfile(profiles, "alpha", "removed")).toBe("alpha");
  });

  it("falls back to profile.isDefault when statusDefaultProfile is null or absent", () => {
    expect(resolveEffectiveDefaultProfile(profiles, null, null)).toBe("beta");
    expect(resolveEffectiveDefaultProfile(profiles, "removed", "also-removed")).toBe("beta");
  });

  it("returns null when profiles list is empty or none match and none are marked isDefault", () => {
    expect(resolveEffectiveDefaultProfile([], "alpha", "gamma")).toBeNull();
    expect(resolveEffectiveDefaultProfile([profileInfo("alpha")], null, null)).toBeNull();
  });
});

describe("isSandboxCreatedByT3 and partitionT3Sandboxes", () => {
  it("recognizes T3-created sandboxes by created-by tag and falls back to connected chats", () => {
    expect(isSandboxCreatedByT3({ tags: { "created-by": "t3" } })).toBe(true);
    expect(isSandboxCreatedByT3({ tags: { "created-by": " S3Code " } })).toBe(true);
    expect(isSandboxCreatedByT3({ tags: { "created-by": "cli" } })).toBe(false);
    expect(isSandboxCreatedByT3({})).toBe(false);

    const sandboxes = [
      { name: "t3-box", tags: { "created-by": "t3" } },
      { name: "chat-box" },
      { name: "teammate-box", tags: { owner: "alex" } },
    ];
    const partitioned = partitionT3Sandboxes(sandboxes, (sandbox) => sandbox.name === "chat-box");
    expect(partitioned.t3Sandboxes.map((sandbox) => sandbox.name)).toEqual(["t3-box", "chat-box"]);
    expect(partitioned.otherSandboxes.map((sandbox) => sandbox.name)).toEqual(["teammate-box"]);
  });
});

function sandboxEntry(overrides: Partial<SandboxEntry> & Pick<SandboxEntry, "name">): SandboxEntry {
  return {
    profile: "dev",
    status: "awake",
    since: null,
    owner: null,
    repo: null,
    branch: null,
    kind: null,
    sshHost: null,
    hasT3Plugin: true,
    hasSshPlugin: false,
    ...overrides,
  };
}

describe("owner matching, local-user-first ranking, status partitioning, and usage summary", () => {
  it("matches sandbox owners case-insensitively and falls back to email local part when person is absent", () => {
    expect(resolveCurrentOwnerLabel("  cole  ")).toBe("cole");
    expect(resolveCurrentOwnerLabel({ person: "ada", owner: "cole", email: "a@b.c" })).toBe("ada");
    expect(resolveCurrentOwnerLabel({ person: null, owner: " ", email: "ada@example.com" })).toBe(
      "ada@example.com",
    );
    expect(resolveCurrentOwnerLabel({ person: null, owner: null, email: null })).toBeNull();

    expect(matchesSandboxOwner("Cole", "cole")).toBe(true);
    expect(matchesSandboxOwner("ada", { person: "ada", email: "ada.lovelace@example.com" })).toBe(
      true,
    );
    expect(matchesSandboxOwner("ada", { person: null, email: "ada@example.com" })).toBe(true);
    expect(
      matchesSandboxOwner("ada.lovelace", { person: "ada", email: "ada.lovelace@example.com" }),
    ).toBe(false);
    expect(matchesSandboxOwner("ada", "ada@example.com")).toBe(true);
    expect(matchesSandboxOwner(null, "cole")).toBe(false);
    expect(isSandboxOwnedByUser(sandboxEntry({ name: "a", owner: "cole" }), "cole")).toBe(true);
    expect(isSandboxOwnedByUser(sandboxEntry({ name: "a", owner: null }), "cole")).toBe(false);
  });

  it("ranks the local user's sandboxes first while still keeping preferredSandboxName pinned", () => {
    const sandboxes = [
      sandboxEntry({
        name: "teammate-repo-match",
        owner: "alex",
        repo: "acme/app",
        status: "awake",
      }),
      sandboxEntry({ name: "mine-asleep", owner: "cole", status: "asleep" }),
      sandboxEntry({ name: "mine-awake", owner: "cole", status: "awake" }),
      sandboxEntry({ name: "preferred-box", owner: "alex", status: "asleep" }),
    ];

    expect(
      rankSandboxesForProject({
        sandboxes,
        projectRepoUrl: "https://github.com/acme/app.git",
        preferredOwner: "cole",
        preferredSandboxName: "preferred-box",
      }).map((entry) => entry.name),
    ).toEqual(["preferred-box", "mine-awake", "mine-asleep", "teammate-repo-match"]);
  });

  it("partitions sandboxes by awake vs sleeping while preserving input order", () => {
    const partitioned = partitionSandboxesByStatus([
      sandboxEntry({ name: "awake-b", status: "awake" }),
      sandboxEntry({ name: "sleep-a", status: "asleep" }),
      sandboxEntry({ name: "awake-a", status: "awake" }),
      sandboxEntry({ name: "sleep-b", status: "asleep" }),
    ]);
    expect(partitioned.awakeSandboxes.map((entry) => entry.name)).toEqual(["awake-b", "awake-a"]);
    expect(partitioned.sleepingSandboxes.map((entry) => entry.name)).toEqual([
      "sleep-a",
      "sleep-b",
    ]);
  });

  it("summarizes fleet counts, your-vs-others split, and sorted profile/owner usage", () => {
    const teamSummary = summarizeSandboxUsage({
      currentOwner: { person: "cole", email: "cole@example.com" },
      sandboxes: [
        sandboxEntry({ name: "c1", owner: "cole", profile: "dev", status: "awake" }),
        sandboxEntry({ name: "c2", owner: "Cole", profile: "gpu", status: "asleep" }),
        sandboxEntry({ name: "c3", owner: "cole", profile: "gpu", status: "asleep" }),
        sandboxEntry({ name: "a1", owner: "alex", profile: "dev", status: "awake" }),
        sandboxEntry({ name: "a2", owner: "alex", profile: "dev", status: "awake" }),
        sandboxEntry({ name: "u1", owner: null, profile: "dev", status: "asleep" }),
      ],
    });
    expect(teamSummary.hasKnownOwner).toBe(true);
    expect(teamSummary.currentOwnerLabel).toBe("cole");
    expect(teamSummary.hasOwnedSandboxes).toBe(true);
    expect(teamSummary.hasOtherOwners).toBe(true);
    expect(teamSummary.all).toEqual({ awake: 3, asleep: 3, total: 6 });
    expect(teamSummary.yours).toEqual({ awake: 1, asleep: 2, total: 3 });
    expect(teamSummary.others).toEqual({ awake: 2, asleep: 1, total: 3 });
    expect(teamSummary.byProfile).toEqual([
      { profile: "dev", awake: 1, asleep: 0, total: 1 },
      { profile: "gpu", awake: 0, asleep: 2, total: 2 },
    ]);
    expect(teamSummary.byOwner).toEqual([
      { owner: "cole", isCurrentUser: true, awake: 1, asleep: 2, total: 3 },
      { owner: "alex", isCurrentUser: false, awake: 2, asleep: 0, total: 2 },
      { owner: null, isCurrentUser: false, awake: 0, asleep: 1, total: 1 },
    ]);

    const soloSummary = summarizeSandboxUsage({
      currentOwner: "cole",
      sandboxes: [
        sandboxEntry({ name: "c1", owner: "cole", profile: "dev", status: "awake" }),
        sandboxEntry({ name: "c2", owner: "cole", profile: "gpu", status: "asleep" }),
      ],
    });
    expect(soloSummary.hasOtherOwners).toBe(false);
    expect(soloSummary.yours).toEqual({ awake: 1, asleep: 1, total: 2 });

    const zeroYoursSummary = summarizeSandboxUsage({
      currentOwner: "cole",
      sandboxes: [sandboxEntry({ name: "a1", owner: "alex", profile: "dev", status: "awake" })],
    });
    expect(zeroYoursSummary.yours).toEqual({ awake: 0, asleep: 0, total: 0 });
    expect(zeroYoursSummary.byProfile).toEqual([]);

    const unknownOwnerSummary = summarizeSandboxUsage({
      currentOwner: null,
      sandboxes: [
        sandboxEntry({ name: "s1", owner: null, profile: "dev", status: "awake" }),
        sandboxEntry({ name: "s2", owner: null, profile: "gpu", status: "asleep" }),
      ],
    });
    expect(unknownOwnerSummary.hasKnownOwner).toBe(false);
    expect(unknownOwnerSummary.hasOwnedSandboxes).toBe(false);
    expect(unknownOwnerSummary.byProfile).toEqual([
      { profile: "dev", awake: 1, asleep: 0, total: 1 },
      { profile: "gpu", awake: 0, asleep: 1, total: 1 },
    ]);
  });
});

describe("sbx naming scheme matching", () => {
  it("matches sbx-<name>, <profile>-<name>, and sandboxes whose name begins with sbx-", () => {
    const hyphenPaired = pairedEntry("sbx-api-fix", "http://127.0.0.1:4123/");
    expect(isSandboxCatalogEntry(hyphenPaired)).toBe(true);
    expect(extractSandboxNameFromCatalogEntry(hyphenPaired)).toBe("api-fix");
    expect(
      matchSandboxConnectedEnvironment(
        { name: "api-fix", sshHost: null },
        new Map([[pairedEnv, hyphenPaired]]),
      ),
    ).toBe(pairedEnv);

    const tailscaleEntry = relayEntry("s3dev-api-fix");
    expect(
      matchSandboxConnectedEnvironment(
        { name: "api-fix", sshHost: null, profile: "s3dev" },
        new Map([[relayEnv, tailscaleEntry]]),
      ),
    ).toBe(relayEnv);

    const prefixedBare = pairedEntry("sbx-infra-a1b2", "http://127.0.0.1:4124/");
    const prefixedSshLabel = pairedEntry("sbx-sbx-infra-a1b2", "http://127.0.0.1:4125/");
    const prefixedSsh = sshEntry("sbx-sbx-infra-a1b2", "sbx-sbx-infra-a1b2");
    expect(extractSandboxNameFromCatalogEntry(prefixedSsh)).toBe("sbx-infra-a1b2");
    expect(extractSandboxNameFromCatalogEntry(prefixedSshLabel)).toBe("sbx-infra-a1b2");
    expect(
      matchSandboxConnectedEnvironment(
        { name: "sbx-infra-a1b2", sshHost: null },
        new Map([[pairedEnv, prefixedBare]]),
      ),
    ).toBe(pairedEnv);
    expect(
      findMatchingSandboxEnvironmentIds({
        sandboxName: "sbx-infra-a1b2",
        catalogEntries: new Map([[pairedEnv, prefixedBare]]),
      }),
    ).toEqual([pairedEnv]);
    expect(
      findSandboxEntryForEnvironment({
        environmentId: pairedEnv,
        sandboxes: [{ name: "sbx-infra-a1b2", sshHost: null, s3EnvironmentId: null }],
        catalogEntries: new Map([[pairedEnv, prefixedBare]]),
      })?.name,
    ).toBe("sbx-infra-a1b2");
    expect(formatSandboxDisplayLabel("sbx-sbx-infra-a1b2")).toBe("sbx-infra-a1b2");
  });
});

describe("collectSandboxProviders", () => {
  it("merges top-level providers, profile provider lists, and valid bare slugs", () => {
    expect(collectSandboxProviders(null)).toEqual([]);
    expect(
      collectSandboxProviders({
        providers: [
          { name: "modal", description: "modal" },
          { name: "exe.dev", description: "exe.dev VMs" },
        ],
        profiles: [
          {
            name: "multi",
            provider: "modal",
            providers: [
              { name: "modal", description: "Modal Cloud" },
              { name: "nitro", description: "Nitro VMs" },
            ],
            sandboxCount: 0,
            plugins: [],
            isDefault: true,
            source: null,
            shared: false,
            hasT3Plugin: false,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
          {
            name: "local",
            provider: "docker_local",
            sandboxCount: 0,
            plugins: [],
            isDefault: false,
            source: null,
            shared: false,
            hasT3Plugin: false,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
          {
            name: "display-only",
            provider: "Modal + Nitro",
            sandboxCount: 0,
            plugins: [],
            isDefault: false,
            source: null,
            shared: false,
            hasT3Plugin: false,
            hasSshPlugin: false,
            hasTailscalePlugin: false,
          },
        ],
      }),
    ).toEqual([
      { name: "modal", description: "Modal Cloud" },
      { name: "exe.dev", description: "exe.dev VMs" },
      { name: "nitro", description: "Nitro VMs" },
      { name: "docker_local", description: "docker_local" },
    ]);
  });
});

describe("sandbox marks", () => {
  it("keeps the bundled S3 Code mark when a control plane serves the AWS S3 logo for s3", () => {
    const merged = mergeSandboxMarks(
      new Map([
        [
          "s3",
          {
            name: "S3",
            asset: "logos/aws-s3.svg",
            src: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            fields: ["s3.auto_pair"],
          },
        ],
      ]),
    );

    const s3 = merged.get("s3");
    expect(s3?.name).toBe("S3 Code");
    expect(s3?.asset).toBe("marks/s3.png");
    expect(s3?.src).toMatch(/^data:image\/png;base64,/);
    expect(s3?.fields).toEqual(["s3.auto_pair"]);
  });

  it("caps visible agent and tool plugins together and collects the rest in overflow", () => {
    expect(
      partitionVisibleSandboxPlugins(
        ["codex", "claude", "opencode", "antigravity"],
        ["s3", "t3", "docker", "git", "github"],
        5,
      ),
    ).toEqual({
      visibleAgents: ["codex", "claude", "opencode"],
      visibleTools: ["s3", "t3"],
      overflow: ["antigravity", "docker", "git", "github"],
    });

    expect(partitionVisibleSandboxPlugins(["codex"], ["s3", "docker"], 5)).toEqual({
      visibleAgents: ["codex"],
      visibleTools: ["s3", "docker"],
      overflow: [],
    });
  });
});

describe("inheritedSandboxServerSettingsPatch", () => {
  const on = { settings: { enableAgentLinkedEnvironments: true } };
  const off = { settings: { enableAgentLinkedEnvironments: false } };

  it("propagates disabled agent linked environments to sandboxes with the default enabled", () => {
    expect(inheritedSandboxServerSettingsPatch({ source: off, sandbox: on })).toEqual({
      enableAgentLinkedEnvironments: false,
    });
  });

  it("skips when already disabled, managed off, or enabled on source", () => {
    expect(inheritedSandboxServerSettingsPatch({ source: off, sandbox: off })).toBeNull();
    expect(
      inheritedSandboxServerSettingsPatch({
        source: off,
        sandbox: {
          ...on,
          managedPolicy: {
            organization: "Acme",
            lockedSettings: [],
            limits: { linkedEnvironments: false },
          },
        },
      }),
    ).toBeNull();
    expect(inheritedSandboxServerSettingsPatch({ source: on, sandbox: off })).toBeNull();
    expect(inheritedSandboxServerSettingsPatch({ source: on, sandbox: on })).toBeNull();
  });

  it("falls back to connected non-sandbox sources when the direct host has no server config", () => {
    expect(
      inheritedSandboxServerSettingsPatch({
        source: null,
        fallbackSources: [on, off],
        sandbox: on,
      }),
    ).toEqual({ enableAgentLinkedEnvironments: false });
    expect(
      inheritedSandboxServerSettingsPatch({
        source: null,
        fallbackSources: [on],
        sandbox: on,
      }),
    ).toBeNull();
  });
});

describe("reconcileSandboxAuthorityStatus", () => {
  const laptopA = EnvironmentId.make("host-laptop-a");
  const desktopB = EnvironmentId.make("host-desktop-b");
  const laptopASbx = EnvironmentId.make("env-laptop-a-sbx");
  const desktopBSbx = EnvironmentId.make("env-desktop-b-sbx");
  const cpSbx = EnvironmentId.make("env-cp-sbx");
  const legacySbx = EnvironmentId.make("env-legacy-sbx");

  it("scopes deletion strictly to the reporting authority and matches canonical environmentId", () => {
    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        laptopASbx,
        {
          ...relayEntry("peaceful-falcon"),
          target: new RelayConnectionTarget({
            environmentId: laptopASbx,
            label: "peaceful-falcon",
          }),
          sandbox: {
            authority: { kind: "host-environment", hostEnvironmentId: laptopA },
            sandboxName: "peaceful-falcon",
            profile: "dev",
            lifecycle: "asleep",
          },
        },
      ],
      [
        desktopBSbx,
        {
          ...relayEntry("busy-badger"),
          target: new RelayConnectionTarget({
            environmentId: desktopBSbx,
            label: "busy-badger",
          }),
          sandbox: {
            authority: { kind: "host-environment", hostEnvironmentId: desktopB },
            sandboxName: "busy-badger",
            profile: "dev",
            lifecycle: "awake",
          },
        },
      ],
      [
        cpSbx,
        {
          ...relayEntry("cloud-otter"),
          target: new RelayConnectionTarget({
            environmentId: cpSbx,
            label: "cloud-otter",
          }),
          sandbox: {
            authority: { kind: "control-plane", url: "https://sbx.example.com/" },
            sandboxName: "cloud-otter",
            lifecycle: "asleep",
          },
        },
      ],
      [
        legacySbx,
        {
          ...relayEntry("sbx-legacy-box"),
          target: new RelayConnectionTarget({
            environmentId: legacySbx,
            label: "sbx-legacy-box",
          }),
        },
      ],
    ]);

    expect(
      doesAuthorityOwnCatalogEntry(entries.get(laptopASbx)!, {
        kind: "host-environment",
        hostEnvironmentId: desktopB,
      }),
    ).toBe(false);
    expect(
      doesAuthorityOwnCatalogEntry(entries.get(cpSbx)!, {
        kind: "control-plane",
        url: "https://sbx.example.com",
      }),
    ).toBe(true);

    const reconciled = reconcileSandboxAuthorityStatus({
      authority: { kind: "host-environment", hostEnvironmentId: desktopB },
      catalogEntries: entries,
      status: {
        available: true,
        sbxPath: "/usr/bin/sbx",
        defaultProfile: "dev",
        profiles: [],
        sandboxes: [
          {
            name: "legacy-box",
            profile: "dev",
            status: "asleep",
            since: null,
            owner: null,
            repo: "acme/app",
            branch: "main",
            kind: null,
            sshHost: null,
            hasT3Plugin: false,
            hasSshPlugin: false,
            hasS3Plugin: true,
            environmentId: legacySbx,
            sleepThreads: [{ threadId: "t-1", status: "paused" }],
          },
        ],
        error: null,
      },
    });

    // Desktop B marks only its own missing sandbox deleted, never Laptop A's or control plane's.
    expect(reconciled.deletedEnvironmentIds).toEqual([desktopBSbx]);
    expect(reconciled.deletedMetadataById.get(desktopBSbx)?.lifecycle).toBe("deleted");
    // Unscoped legacy sandbox seen live on Desktop B is stamped with Desktop B's authority.
    expect(reconciled.metadataUpdates).toEqual([
      {
        environmentId: legacySbx,
        sandbox: {
          authority: { kind: "host-environment", hostEnvironmentId: desktopB },
          sandboxName: "legacy-box",
          profile: "dev",
          repo: "acme/app",
          lifecycle: "asleep",
          sleepThreads: [{ threadId: "t-1", status: "paused" }],
        },
      },
    ]);
  });

  it("never lets a host delete unscoped entries and isolates same-name bindings by authority and profile", () => {
    const laptopA = EnvironmentId.make("env-laptop-a");
    const desktopB = EnvironmentId.make("env-desktop-b");
    const unscopedId = EnvironmentId.make("env-unscoped");
    const devAId = EnvironmentId.make("env-dev-a");
    const prodAId = EnvironmentId.make("env-prod-a");

    const entries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        unscopedId,
        {
          ...relayEntry("legacy-unscoped"),
          target: new RelayConnectionTarget({
            environmentId: unscopedId,
            label: "legacy-unscoped",
          }),
          sandbox: {
            sandboxName: "legacy-unscoped",
            lifecycle: "asleep",
          },
        },
      ],
      [
        devAId,
        {
          ...relayEntry("dev"),
          target: new RelayConnectionTarget({
            environmentId: devAId,
            label: "dev",
          }),
          sandbox: {
            authority: { kind: "host-environment", hostEnvironmentId: laptopA },
            sandboxName: "dev",
            profile: "alpha",
            lifecycle: "awake",
          },
        },
      ],
      [
        prodAId,
        {
          ...relayEntry("dev"),
          target: new RelayConnectionTarget({
            environmentId: prodAId,
            label: "dev",
          }),
          sandbox: {
            authority: { kind: "host-environment", hostEnvironmentId: laptopA },
            sandboxName: "dev",
            profile: "beta",
            lifecycle: "awake",
          },
        },
      ],
    ]);

    expect(
      doesAuthorityOwnCatalogEntry(entries.get(unscopedId)!, {
        kind: "host-environment",
        hostEnvironmentId: desktopB,
      }),
    ).toBe(false);

    const reconciled = reconcileSandboxAuthorityStatus({
      authority: { kind: "host-environment", hostEnvironmentId: desktopB },
      catalogEntries: entries,
      status: {
        available: true,
        sbxPath: "/usr/bin/sbx",
        defaultProfile: "alpha",
        profiles: [],
        sandboxes: [],
        error: null,
      },
    });
    expect(reconciled.deletedEnvironmentIds).toEqual([]);

    expect(
      findMatchingSandboxEnvironmentIds({
        sandboxName: "dev",
        profile: "alpha",
        authority: { kind: "host-environment", hostEnvironmentId: desktopB },
        catalogEntries: entries,
      }),
    ).toEqual([]);
    expect(
      findMatchingSandboxEnvironmentIds({
        sandboxName: "dev",
        profile: "alpha",
        authority: { kind: "host-environment", hostEnvironmentId: laptopA },
        catalogEntries: entries,
      }),
    ).toEqual([devAId]);
    expect(
      matchSandboxConnectedEnvironment(
        {
          name: "dev",
          sshHost: null,
          profile: "beta",
          authority: { kind: "host-environment", hostEnvironmentId: laptopA },
        },
        entries,
      ),
    ).toBe(prodAId);
  });
});

describe("sandbox classification and connections partitioning", () => {
  it("classifies relay sandboxes using explicit linkKind and metadata before label fallback", () => {
    expect(isSandboxRelayEnvironment({ label: "sbx-alpha", linkKind: "manual" })).toBe(false);
    expect(isSandboxRelayEnvironment({ label: "custom-box", linkKind: "sandbox" })).toBe(true);
    expect(
      isSandboxRelayEnvironment({
        label: "custom-box",
        sandbox: { sandboxName: "custom-box", profile: "default" },
      }),
    ).toBe(true);
    expect(isSandboxRelayEnvironment({ label: "sbx-legacy" })).toBe(true);
    expect(isSandboxRelayEnvironment({ label: "workstation" })).toBe(false);
  });

  it("resolves catalog and relay sandbox fleet status", () => {
    const sandboxEntry = relayEntry("sbx-alpha");
    const regularEntry = relayEntry("desktop");
    expect(
      resolveCatalogSandboxFleetStatus({ entry: regularEntry, phase: "connected" }),
    ).toBeNull();
    expect(resolveCatalogSandboxFleetStatus({ entry: sandboxEntry, phase: "connected" })).toBe(
      "active",
    );
    expect(resolveCatalogSandboxFleetStatus({ entry: sandboxEntry, phase: "connecting" })).toBe(
      "active",
    );
    expect(
      resolveCatalogSandboxFleetStatus({
        entry: { ...sandboxEntry, enabled: false },
        phase: "connected",
      }),
    ).toBe("sleeping");
    expect(
      resolveCatalogSandboxFleetStatus({
        entry: sandboxEntry,
        phase: "available",
        dormant: true,
      }),
    ).toBe("sleeping");
    expect(
      resolveCatalogSandboxFleetStatus({
        entry: {
          ...sandboxEntry,
          sandbox: {
            sandboxName: "alpha",
            profile: "default",
            lifecycle: "deleted",
          },
        },
        phase: "connecting",
      }),
    ).toBe("sleeping");

    expect(
      resolveRelaySandboxFleetStatus({
        environment: { label: "desktop", linkKind: "manual" },
        availability: "online",
      }),
    ).toBeNull();
    expect(
      resolveRelaySandboxFleetStatus({
        environment: { label: "alpha", linkKind: "sandbox", tunnelReleased: true },
        availability: "online",
      }),
    ).toBe("sleeping");
    expect(
      resolveRelaySandboxFleetStatus({
        environment: { label: "alpha", linkKind: "sandbox" },
        availability: "online",
      }),
    ).toBe("active");
    expect(
      resolveRelaySandboxFleetStatus({
        environment: { label: "alpha", linkKind: "sandbox" },
        availability: "offline",
      }),
    ).toBe("sleeping");
  });

  it("partitions pinned, regular environments, and active-first sandboxes", () => {
    const items = [
      { id: "sleep-1", pinned: false, sandbox: "sleeping" as const },
      { id: "host-1", pinned: false, sandbox: null },
      { id: "pin-sbx", pinned: true, sandbox: "sleeping" as const },
      { id: "active-1", pinned: false, sandbox: "active" as const },
      { id: "pin-host", pinned: true, sandbox: null },
      { id: "sleep-2", pinned: false, sandbox: "sleeping" as const },
    ];
    const result = partitionEnvironmentsForConnectionsList(items, {
      isPinned: (item) => item.pinned,
      isSandbox: (item) => item.sandbox !== null,
      isActiveSandbox: (item) => item.sandbox === "active",
    });
    expect(result.pinned.map((item) => item.id)).toEqual(["pin-sbx", "pin-host"]);
    expect(result.environments.map((item) => item.id)).toEqual(["host-1"]);
    expect(result.sandboxes.map((item) => item.id)).toEqual(["active-1", "sleep-1", "sleep-2"]);
  });
});
