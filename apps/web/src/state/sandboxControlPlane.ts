/**
 * An sbxctl control plane in place of the local `sbx`. Prefers this browser's direct sign-in
 * token when available so hosted web clients can list and wake sandboxes without any host online;
 * otherwise sends only the address so the S3 server uses its own sign-in.
 */
import {
  SandboxOperationError,
  type SandboxControlPlane,
  type SandboxControlPlaneSignInState,
} from "@t3tools/contracts/sandbox";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import type { PendingControlPlaneSignIn } from "@t3tools/shared/sandbox/controlPlaneSignIn";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { controlPlaneSignIns } from "./sandboxControlPlaneSignIn";

/** Dev builds only: the sbx sandbox's own control plane, used while Settings names none. */
export const DEV_SANDBOX_CONTROL_PLANE_URL = import.meta.env.VITE_DEV_SANDBOX_CONTROL_PLANE_URL;

export function selectSandboxControlPlaneUrl(settings: {
  readonly sandboxControlPlaneUrl: string;
}): string {
  return (settings.sandboxControlPlaneUrl.trim() || DEV_SANDBOX_CONTROL_PLANE_URL).replace(
    /\/+$/,
    "",
  );
}

/** The control plane set in Settings, or null to use the local `sbx`. */
export function configuredControlPlaneUrl(): string | null {
  const url = selectSandboxControlPlaneUrl(getClientSettings());
  return url.length > 0 ? url : null;
}

const controlPlaneUrlBackingAtom = Atom.make<string | null>(configuredControlPlaneUrl()).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:control-plane-url"),
);

let urlSubscriptionInstalled = false;
function ensureControlPlaneUrlSubscription(): void {
  if (urlSubscriptionInstalled) return;
  urlSubscriptionInstalled = true;
  subscribeClientSettings(() => {
    const next = configuredControlPlaneUrl();
    if (appAtomRegistry.get(controlPlaneUrlBackingAtom) !== next) {
      appAtomRegistry.set(controlPlaneUrlBackingAtom, next);
    }
  });
}

export const controlPlaneUrlAtom = Atom.make((get) => {
  ensureControlPlaneUrlSubscription();
  return get(controlPlaneUrlBackingAtom);
}).pipe(Atom.withLabel("sandbox:control-plane-url-view"));

export const controlPlaneAccountRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:control-plane-account-revision"),
);

export const controlPlaneAccountAtom = Atom.make((get) => {
  get(controlPlaneAccountRevisionAtom);
  const url = get(controlPlaneUrlAtom);
  return Effect.promise((): Promise<SandboxControlPlaneSignInState | null> =>
    url === null ? Promise.resolve(null) : controlPlaneSignIns.state(url).catch(() => null),
  );
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-account"));

export const controlPlaneSignedInAtom = Atom.make((get) => {
  const account = get(controlPlaneAccountAtom);
  return AsyncResult.isSuccess(account) && account.value?.signedIn === true;
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-signed-in"));

function controlPlaneAccountChanged(): void {
  appAtomRegistry.update(controlPlaneAccountRevisionAtom, (revision) => revision + 1);
}

export async function requireDirectControlPlane(): Promise<SandboxControlPlane> {
  const url = configuredControlPlaneUrl();
  if (url === null) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Connections first.")),
    });
  }
  const controlPlane = await controlPlaneSignIns.controlPlane(url).catch(() => null);
  if (!controlPlane) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg`Sign in to the control plane at ${{ url }} to manage sandboxes from here.`),
    });
  }
  return controlPlane;
}

export async function startDirectControlPlaneSignIn(
  url: string,
): Promise<PendingControlPlaneSignIn> {
  return controlPlaneSignIns.start(url);
}

export async function finishDirectControlPlaneSignIn(
  pending: PendingControlPlaneSignIn,
  signal?: AbortSignal,
): Promise<SandboxControlPlaneSignInState> {
  const state = await controlPlaneSignIns.finish(pending, signal);
  controlPlaneAccountChanged();
  void syncDirectControlPlaneS3ConnectAccount();
  return state;
}

export async function openControlPlaneVerificationUri(uri: string): Promise<void> {
  const localApi = readLocalApi();
  if (localApi) {
    await localApi.shell.openExternal(uri).catch(() => undefined);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(uri, "_blank", "noopener,noreferrer");
  }
}

export async function signOutOfControlPlaneDirect(url: string): Promise<void> {
  await controlPlaneSignIns.signOut(url);
  controlPlaneAccountChanged();
}

async function syncDirectControlPlaneS3ConnectAccount(): Promise<void> {
  const email = s3ConnectAccountEmail;
  const url = configuredControlPlaneUrl();
  if (email === null || url === null) return;
  try {
    const controlPlane = await controlPlaneSignIns.controlPlane(url);
    if (!controlPlane) return;
    await ControlPlaneSandboxes.syncS3ConnectAccountDirect(controlPlane, email, {
      fetch: globalThis.fetch,
    });
  } catch (cause) {
    console.warn("Could not set the S3 Connect account on the control plane.", cause);
  }
}

/** What a sandbox request carries to use the control plane: undefined when none is set. */
export async function controlPlaneForRequest(): Promise<SandboxControlPlane | undefined> {
  const url = configuredControlPlaneUrl();
  if (url === null) return undefined;
  return (await controlPlaneSignIns.controlPlane(url).catch(() => null)) ?? { url };
}

let s3ConnectAccountEmail: string | null = null;

/** The signed-in S3 Connect account's email: set by the S3 account service, null when signed out. */
export function setS3ConnectAccountEmail(email: string | null): void {
  s3ConnectAccountEmail = email;
}

export function readS3ConnectAccountEmail(): string | null {
  return s3ConnectAccountEmail;
}
