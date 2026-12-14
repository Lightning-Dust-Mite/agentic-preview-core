# Self-hosted Cloudflare setup · development build

Use only an isolated, owner-approved Cloudflare test account and unused domain. This helper is independent of the managed product. No live account, browser, TLS or cleanup validation has been completed. Do not deploy to production.

## One-time authorization

Use an active zone with a separate registrable domain from account-management pages, a configured Zero Trust team, trusted email identity provider and available seats and tunnel capacity. Use unique, single-label hostnames reserved for these previews. Check provider pricing, conflicts and DNS wildcard coverage before applying. Never put customer data, other services, or account management cookies on this zone.

Install [cloudflared](https://developers.cloudflare.com/tunnel/reference/run-parameters/) with token file support (2025.4.0 or newer) and Node 24. Keep the owner shell, token and files outside untrusted applications and coding agent sandboxes. File permissions do not isolate programs running as the same OS user.

Create `~/.preview-local` with mode 0700. Using a secure local editor or secret provisioner, create `~/.preview-local/cloudflare.json` with mode 0600. Use a short-lived API token scoped to the intended account and zone. Required privileges include Zone Read, DNS Write, Cloudflare Tunnel Write, Access Apps and Policies Write and Access Organization Read. Never paste the token into a prompt, command line or project file.

The JSON object has these fields.

| Field | Value |
| --- | --- |
| accountId, zoneId | Lowercase Cloudflare IDs |
| zone | Exact zone, for example `example.test` |
| team | Team prefix before `.cloudflareaccess.com` |
| device | Unique lowercase device name starting with a letter |
| token | Scoped API token, only used by this helper |
| services | Array of authorized connector service objects. Omit `aud`, which comes from Access |

For a live service, supply `name`, `host`, `reviewers` (lowercase email array), `root` (absolute working directory), `pid`, `port` and `seconds`. For a pinned static tree replace PID and port with `revision` and `folder`. The root, service and process must be independently trusted. The helper does not inspect application content.

## Preview

From a trusted core installation, run a read-only preflight.

```sh
node provider/setup.js plan "$HOME/.preview-local/cloudflare.json"
```

Check the proposed hosts. Only with authorization to create these resources, run the next command. It creates a single [remote tunnel](https://developers.cloudflare.com/tunnel/get-started/), per-host [allow policy](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/create/) and [Access app](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/create/), then writes [validated ingress](https://developers.cloudflare.com/tunnel/reference/origin-parameters/) before creating proxied DNS. It does not buy capacity or change existing records. Check your own account for any usage charges.

```sh
node provider/setup.js apply "$HOME/.preview-local/cloudflare.json"
```

Run these as separate, supervised processes. Keep both generated files private. Protect the tunnel token as a device credential.

```sh
preview serve "$HOME/.preview-local/cloudflare/connector.json"
cloudflared tunnel run --token-file "$HOME/.preview-local/cloudflare/tunnel.token"
```

From the authorized checkout, use `preview publish NAME` and verify the resulting URL in an authorized remote browser. Verify denial in an unrelated session as well. A successful setup does not establish remote health.

## Stop or dismantle

Use `preview stop NAME` for a single route. For a complete device teardown stop every authorized route, then stop only this device's cloudflared and connector processes. Confirm cloudflared disconnected before running the command below. It disables ingress, removes journaled DNS, [revokes application sessions](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/revoke-tokens/), removes apps, unused policies and tunnel, and removes generated credentials after success. The owner retains control of the separate API token and must retire it when done.

```sh
node provider/setup.js rollback "$HOME/.preview-local/cloudflare.json"
```

No automatic cleanup follows a failed apply. Use the same rollback command. Preserve `~/.preview-local/cloudflare/journal.json` throughout. A lost response, changed resource, active tunnel or ambiguous pending creation may require owner reconciliation against Cloudflare audit logs. Never delete resources by hostname alone. If interrupted, verify no setup process remains before removing an abandoned empty `setup.lock` directory. Never run concurrent setup jobs or modify provisioned objects externally.

This release candidate helper handles up to 32 services per setup. Incomplete resource listings fail closed. Changing reviewers currently requires stopping and reprovisioning the device. Continuous revocation checking, token rotation, live Access policy readback compatibility, provider propagation and browser tests remain open. Local fixtures run with `node --test provider/*.test.js`.
