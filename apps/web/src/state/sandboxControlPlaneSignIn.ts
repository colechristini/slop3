/**
 * This browser's own sign-ins to sbxctl control planes, at the issuer each names, kept in
 * localStorage by address so hosted web clients can list and wake sandboxes with no host online.
 */
import {
  type ControlPlaneSession,
  createControlPlaneSignIns,
} from "@t3tools/shared/sandbox/controlPlaneSignIn";

const STORAGE_KEY = "t3code:sandbox-control-plane-sessions:v1";

function readStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined") {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function readSessions(): Record<string, ControlPlaneSession> {
  const storage = readStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, ControlPlaneSession> = {};
    for (const [url, value] of Object.entries(parsed)) {
      if (
        value &&
        typeof value === "object" &&
        typeof (value as ControlPlaneSession).token === "string"
      ) {
        result[url] = value as ControlPlaneSession;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function writeSessions(sessions: Record<string, ControlPlaneSession>): void {
  const storage = readStorage();
  if (!storage) return;
  try {
    if (Object.keys(sessions).length === 0) {
      storage.removeItem(STORAGE_KEY);
    } else {
      storage.setItem(STORAGE_KEY, JSON.stringify(sessions));
    }
  } catch {
    // Ignore storage quota or security errors in restricted contexts.
  }
}

export const controlPlaneSignIns = createControlPlaneSignIns({
  store: {
    read: async (url) => readSessions()[url] ?? null,
    write: async (url, session) => {
      const next = readSessions();
      if (session) next[url] = session;
      else delete next[url];
      writeSessions(next);
    },
  },
});
