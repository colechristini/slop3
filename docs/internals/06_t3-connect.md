# T3 Connect

[Setup](../operations/02_connect-setup.md) · [Environment authorization](04_environment-auth.md)

The relay brokers access. Clients redeem one-use DPoP-bound grants directly with the host.
Regular traffic goes through the tunnel. Only [automation webhooks](../../infra/relay/src/hooks/HookForwarder.ts)
are forwarded. Verify them at the host. Keep bodies and tokens out of traces.
Offline holding is opt-in and ordered per link.

## Trust boundaries

- Bind [relay proofs](../../apps/server/src/cloud/CloudLink.ts) to the environment, linked user
  and operation. Check expiry and replay. Verify signed replies against nonce and client key.
  Only contact managed allocations, never follow redirects or accept caller-supplied origins.
- With `requireConnectDeviceApproval` enabled (off by default), new device keys need approval
  from a holder of `access:write`. Revoking a key invalidates its sessions and pending grants.
- [Outage renewal](../../apps/server/src/cloud/ConnectRenewal.ts) is allowed only within a day of
  relay approval. The host must independently confirm relay failure, a connected tunnel,
  the last unrevoked device session with its proof key and a live Clerk token from the same
  sign-in. Send the plain Clerk token only through the HTTPS tunnel, never via LAN.
- Direct pairing from Connect binds the code to the session key. Remove these routes on
  sign-out or account change. Keep the primary listener loopback. The [private listener](../../apps/server/src/environment/PrivateNetworkListener.ts)
  restricts Linux VMs to tailnet because private networks can include other tenants.

## Mint key rotation

Ship [manifest support](../../apps/server/src/cloud/CloudMintKeys.ts) first. Preserve every signed
generation for idle hosts. Publish both keys under the old signature, wait for adoption, switch
signing, then retire the old key with the new signature. Switching cuts off incompatible builds.
Never retire the last key a host can verify.

Once retirement is sent, sign for that host only with retained keys even if the response was lost.
New links must pin a trusted successor directly. Unknown keys during rollout need retryable errors,
including webhook retries with the same delivery ID. Held deliveries are signed again on send.

## Link lifetime

- Restart with `renewOnly`. Only explicit linking can restore a removed link. Refuse active ID
  reassignment to another key. Match removal to `linkedAt`. Revoke access before external teardown.
  Fence [cleanup](../../infra/relay/src/environments/ManagedEndpointProvider.ts) by allocation
  generation. Reclaim idle tunnels only for hosts that registered recovery.
- Unlink tears down with the connector dropped: a revoked host keeps it up and Cloudflare refuses
  to delete a connected tunnel. A link commits only if the generation is still the one its
  provisioning returned, and moves it in the same transaction, so a teardown claimed after that
  goes stale. Any other allocation write in between fails the link; the client retries.
- Normal CLI shutdown releases the tunnel and its DNS record (the zone caps records) but reserves
  the hostname. Preserve tunnels during updates and for client-installed links. Logout must leave
  the service installed.
- The tunnel zone needs a proxied wildcard record (`*.<zone>` AAAA `100::`). Without it, a released
  hostname's NXDOMAIN stays cached for the SOA negative TTL (30 minutes on Cloudflare Free) after
  the host comes back.
- When Cloudflare refuses a provision because the zone's DNS records or the account's tunnels are
  full, release the recoverable endpoint whose tunnel has been down longest and retry. Evictions
  mark the release on the claimed generation, so concurrent links never share a victim.
- Links an sbxctl control plane makes with the service link secret are sandbox links. Idle cleanup
  runs in two tiers ([`StaleSandboxLinks.ts`](../../infra/relay/src/environments/StaleSandboxLinks.ts)):
  once unused (no successful connect or applied publish) for the retention period, or immediately
  when sbxctl calls `DELETE /v1/client/environment-links/:environmentId/tunnel` on sleep, the relay
  releases the Cloudflare tunnel and DNS record (`tunnelReleasedAt`) while keeping the link row
  dormant and freeing tunnel capacity. Clients see `linkKind`, `tunnelReleased`, and optional
  `sandbox` metadata in `listEnvironments`, and status checks return `offline` with
  `offlineReason: "tunnel_released"` instead of probing upstream or returning `403`. Only after the
  longer dormant retention (default 90 days) does the relay revoke the link and delete its
  allocation and credentials. Who linked decides, not what the host claims, so a person's own
  machine is never swept; links from before the relay recorded it were classified once by their
  `sbx-<name>` label. On a wake, sbxctl asks `GET /v1/client/environment-links/:environmentId` (the
  only read the service link secret allows alongside tunnel release, and it answers only `linked`)
  and pairs again when the relay no longer holds the link. A freshly woken server still reports its
  old link until its first relay call is refused.
- Host request codes identify machines only. Recheck verified email on decisions. Bind approval
  to the displayed host key and approving account even if the address moves. Consume before
  linking. Failure needs fresh approval. Rejection and expiry never refund network limits.
- Browser login starts at hosted `/connect` to preserve parameters. Headless CLI uses Clerk device
  authorization. Keep both session-template and CLI OAuth support.
- T3 Chat owns plan state. Failure keeps the default cap without disrupting existing slots.
