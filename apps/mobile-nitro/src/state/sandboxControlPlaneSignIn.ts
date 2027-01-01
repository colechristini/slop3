/**
 * This device's own sign-ins to sbxctl control planes, at the issuer each names, kept in the
 * Keychain/Keystore via `t3Platform()`.
 */
import {
  type ControlPlaneSession,
  createControlPlaneSignIns,
} from "@t3tools/shared/sandbox/controlPlaneSignIn";

import { t3Platform } from "../platform/native.ts";

const keyFor = (url: string) =>
  `t3code.sandbox-control-plane.${url.replace(/[^A-Za-z0-9._-]/g, "_")}`;

export const controlPlaneSignIns = createControlPlaneSignIns({
  store: {
    read: async (url) => {
      const raw = t3Platform().getSecureItem(keyFor(url));
      if (!raw) return null;
      try {
        const session = JSON.parse(raw) as ControlPlaneSession;
        return typeof session.token === "string" ? session : null;
      } catch {
        return null;
      }
    },
    write: async (url, session) => {
      if (session) t3Platform().setSecureItem(keyFor(url), JSON.stringify(session));
      else t3Platform().removeSecureItem(keyFor(url));
    },
  },
});
