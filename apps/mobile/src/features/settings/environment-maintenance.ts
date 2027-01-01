import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import {
  cliReleaseChannelOf,
  cliReleaseFeedUrl,
  parseReleaseFeedVersion,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { getMessages, msg } from "gt-react-native";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

async function fetchReleases(url: string, accept: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Accept: accept } });
  if (!response.ok) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  return response;
}

/** S3 Code publishes only stable releases, to its own feed rather than GitHub. */
export async function findEnvironmentUpdate(currentVersion: string, signal: AbortSignal) {
  const channel = cliReleaseChannelOf(currentVersion);
  const response = await fetchReleases(cliReleaseFeedUrl(), "text/yaml", signal);
  const version = parseReleaseFeedVersion(await response.text());
  if (version === undefined || cliReleaseChannelOf(version) !== channel) {
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  }
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}
