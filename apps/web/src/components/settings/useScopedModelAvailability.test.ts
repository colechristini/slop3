import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { withPeerFallbackModels } from "../chat/providerSignIn.logic";
import { targetLacksModel } from "./useScopedModelAvailability";

const server = { environmentId: EnvironmentId.make("Server") };

describe("targetLacksModel", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const antigravity = ProviderInstanceId.make("antigravity");
  const customClaude = ProviderInstanceId.make("claude-work");
  const antigravityDriver = ProviderDriverKind.make("antigravity");
  const codexDriver = ProviderDriverKind.make("codex");
  const claudeDriver = ProviderDriverKind.make("claudeAgent");

  const makeProvider = (
    overrides: Partial<ServerProvider> & {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
    },
  ): ServerProvider => ({
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  });

  const makeTarget = (overrides: Partial<ServerSettings> = {}) => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, ...overrides };
    return {
      environment: {
        environmentId: server.environmentId,
        label: "Sandbox",
        connection: { phase: "connected" as const },
        serverConfig: { settings },
      },
      environmentId: server.environmentId,
      label: "Sandbox",
      projectId: null,
      settings,
      sources: resolveProjectSettings(settings, null).sources,
    };
  };

  it("treats sideChatModelSelection as a chat setting even when supportsTextGeneration is false", () => {
    const provider = makeProvider({
      instanceId: antigravity,
      driver: antigravityDriver,
      supportsTextGeneration: false,
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
    });
    const target = makeTarget({
      providerInstances: {
        [antigravity]: { driver: antigravityDriver, enabled: true },
      },
    });
    expect(
      targetLacksModel(
        target,
        [provider],
        "sideChatModelSelection",
        { instanceId: antigravity, model: "gemini-4-neon" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(false);
    expect(
      targetLacksModel(
        target,
        [provider],
        "textGenerationModelSelection",
        { instanceId: antigravity, model: "gemini-4-neon" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
  });

  it("allows unauthenticated, empty-catalog, and peer-fallback sandbox targets for chat and side chat models", () => {
    const uncatalogedAntigravity = makeProvider({
      instanceId: antigravity,
      driver: antigravityDriver,
      status: "warning",
      auth: { status: "unknown" },
      setup: { canAuthenticate: true, canInstall: true },
      models: [],
    });
    const peerFallbackAntigravity = {
      ...uncatalogedAntigravity,
      models: withPeerFallbackModels([
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ]),
    };
    const unauthCodex = makeProvider({
      instanceId: codex,
      driver: codexDriver,
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    });
    const unauthClaude = makeProvider({
      instanceId: claude,
      driver: claudeDriver,
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [
        { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
      ],
    });
    const target = makeTarget({
      providerInstances: {
        [antigravity]: { driver: antigravityDriver, enabled: true },
      },
    });

    for (const key of ["sideChatModelSelection", "defaultModelSelection"] as const) {
      expect(
        targetLacksModel(
          target,
          [uncatalogedAntigravity],
          key,
          { instanceId: antigravity, model: "gemini-4-neon" },
          { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
          DEFAULT_CLIENT_SETTINGS,
        ),
      ).toBe(false);
      expect(
        targetLacksModel(
          target,
          [peerFallbackAntigravity],
          key,
          { instanceId: antigravity, model: "gemini-4-neon" },
          { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
          DEFAULT_CLIENT_SETTINGS,
        ),
      ).toBe(false);
      expect(
        targetLacksModel(
          target,
          [unauthCodex],
          key,
          { instanceId: codex, model: "gpt-5.6" },
          { settings: DEFAULT_SERVER_SETTINGS, driver: codexDriver },
          DEFAULT_CLIENT_SETTINGS,
        ),
      ).toBe(false);
      expect(
        targetLacksModel(
          target,
          [unauthClaude],
          key,
          { instanceId: claude, model: "claude-opus-4-8" },
          { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
          DEFAULT_CLIENT_SETTINGS,
        ),
      ).toBe(false);
    }
  });

  it("allows disabled providers for sideChatModelSelection only", () => {
    const disabledProvider = makeProvider({
      instanceId: antigravity,
      driver: antigravityDriver,
      enabled: false,
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
    });
    const target = makeTarget({
      providerInstances: {
        [antigravity]: { driver: antigravityDriver, enabled: false },
      },
    });
    expect(
      targetLacksModel(
        target,
        [disabledProvider],
        "sideChatModelSelection",
        { instanceId: antigravity, model: "gemini-4-neon" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(false);
    expect(
      targetLacksModel(
        target,
        [disabledProvider],
        "defaultModelSelection",
        { instanceId: antigravity, model: "gemini-4-neon" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: antigravityDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
  });

  it("still rejects unavailable, missing, mismatched, hidden, or absent authenticated models", () => {
    const target = makeTarget({
      providerModelPreferences: {
        [claude]: { hiddenModels: ["claude-hidden"], modelOrder: [] },
      },
    });
    const unavailable = makeProvider({
      instanceId: claude,
      driver: claudeDriver,
      availability: "unavailable",
      models: [],
    });
    const mismatched = makeProvider({
      instanceId: customClaude,
      driver: codexDriver,
      models: [],
    });
    const authenticatedClaude = makeProvider({
      instanceId: claude,
      driver: claudeDriver,
      models: [
        { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
        { slug: "claude-hidden", name: "Claude Hidden", isCustom: false, capabilities: null },
      ],
    });

    expect(
      targetLacksModel(
        target,
        [unavailable],
        "sideChatModelSelection",
        { instanceId: claude, model: "claude-sonnet-4-6" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
    expect(
      targetLacksModel(
        target,
        [authenticatedClaude],
        "sideChatModelSelection",
        { instanceId: customClaude, model: "claude-sonnet-4-6" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
    expect(
      targetLacksModel(
        target,
        [mismatched],
        "sideChatModelSelection",
        { instanceId: customClaude, model: "claude-sonnet-4-6" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
    expect(
      targetLacksModel(
        target,
        [authenticatedClaude],
        "sideChatModelSelection",
        { instanceId: claude, model: "claude-hidden" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
    expect(
      targetLacksModel(
        target,
        [authenticatedClaude],
        "sideChatModelSelection",
        { instanceId: claude, model: "claude-missing" },
        { settings: DEFAULT_SERVER_SETTINGS, driver: claudeDriver },
        DEFAULT_CLIENT_SETTINGS,
      ),
    ).toBe(true);
  });
});
