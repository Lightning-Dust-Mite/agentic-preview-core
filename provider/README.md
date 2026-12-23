# Self-hosted Cloudflare setup

Use only an isolated, owner-approved Cloudflare test account and unused domain. This helper is independent of the managed product. Verify Access, TLS, browser behavior and cleanup on your own test resources. Do not deploy to production.

After installation, run these commands in each terminal where you use the CLI. Check that the printed path is `$HOME/.local/bin/preview` before continuing.

```sh
export PATH="$HOME/.local/bin:$PATH"
command -v preview
```

## One-time authorization

Use an active zone with a separate registrable domain from account-management pages, a configured Zero Trust team, trusted email identity provider and available seats and tunnel capacity. Use unique, single-label hostnames reserved for these previews. Check provider pricing, conflicts and DNS wildcard coverage before applying. Never put customer data, other services, or account management cookies on this zone.

Install [cloudflared](https://developers.cloudflare.com/tunnel/reference/run-parameters/) with token file support (2025.4.0 or newer) and Node 24. Keep the owner shell, token and files outside untrusted applications and coding agent sandboxes. File permissions do not isolate programs running as the same OS user.

Create `~/.preview-local` with mode 0700. Using a secure local editor or secret provisioner, create `~/.preview-local/cloudflare.json` with mode 0600. Use a short-lived API token scoped to the intended account and zone. Required privileges include Zone Read, DNS Write, Cloudflare Tunnel Write, Access Apps and Policies Write and Access Organization Read. Never paste the token into a prompt, command line or project file.

### Configure one app

Use this example in your private editor. Replace the sample values with your approved settings there. The angle brackets mark placeholders. Keep the token out of chat, terminal history and source control.

```json
{
  "accountId": "<32 lowercase hex characters>",
  "zoneId": "<32 lowercase hex characters>",
  "zone": "example.test",
  "team": "studio",
  "device": "laptop",
  "token": "<scoped token>",
  "services": [
    {
      "name": "workshop",
      "host": "workshop.example.test",
      "reviewers": ["reviewer@example.test"],
      "root": "/absolute/path/to/workshop",
      "pid": 12345,
      "port": 3000,
      "seconds": 1800
    }
  ]
}
```

For a live preview, use the PID of the approved server process listening on 127.0.0.1 and its actual working directory. Start the server before checking those values. The example sets a 30-minute preview lifetime. Choose 1 to 86400 seconds. Give each service a distinct name and hostname. Live ports must be distinct, between 1024 and 65535, excluding 48971 and 48972. Use lowercase letters, digits and hyphens for team, device and service names. Start with a letter and keep each to 40 characters or fewer.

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

### Optional request limits

Count the requests your browser starts during a page load and an immediate reload, including assets and API calls. A burst of 20 can work for a small page but will throttle a fast load of 300 assets. For a single reviewer of a large app, merge this example into the service object before setup only if your app can handle the burst.

```json
{ "requestLimits": { "concurrency": 8, "perMinute": 600, "burst": 1024 } }
```

This example allows eight open requests and starts with 1,024 tokens. Two loads of 305 requests each and one WebSocket handshake consume 611 tokens. The bucket refills at ten starts per second up to 1,024. A larger burst cannot sustain a higher rate. Size both limits for all simultaneous reviewers and leave room for background requests.

All services on a connector share a ceiling of 64 incoming connections. Leave headroom for idle connections and upgrades. A connection over that ceiling can close before the connector can send an HTTP response.

HTTP requests and WebSocket handshakes share the same per-service limits across all reviewers. Each accepted start counts even if the app fails. An open socket holds a slot until it closes. If a request reaches one of these limits, the connector returns HTTP 429 with a Retry-After hint in seconds. The connector does not queue or retry them.

To limit simultaneous connections from one reviewer, add `"perReviewer": 7` inside `requestLimits` in the eight-slot example. This leaves one slot available to other reviewers when one person has six HTTP requests and a WebSocket open. Each allowed Access email shares its slots across browsers, tabs and networks. Reviewers on the same IP have separate counts. Choose a positive integer up to `concurrency`. Omit the setting to share all slots. The rate and burst still apply to the entire service. With only a connection limit, one reviewer can still consume the shared burst through sequential requests.

If one reviewer opens enough tabs to use every WebSocket, other reviewers can still load pages but miss live updates. With `"webSockets": 2`, add `"reviewerWebSockets": 1` to limit each allowed email to one live socket. This keeps both reviewers able to connect when two people share the service and other limits allow it. A second tab for the same email must wait for the first connection to close. Omit this setting to share the socket pool freely. Choose a positive integer no greater than `webSockets` or the optional `perReviewer`. HTTP requests do not consume socket slots.

To limit starts too, add `reviewerStarts` inside `requestLimits`. Set both `perMinute` and `burst` to positive integers no greater than the corresponding service limits. Each allowed Access email gets a separate bucket for HTTP requests and WebSocket handshakes. This works with or without `perReviewer`. Closing a connection frees its slot but does not restore a start. An admission spends one start from both buckets. A refusal spends neither. If both are empty, wait for the longer retry interval.

Size the reviewer burst for the largest expected load and reload. For example, a burst of 700 covers the 611 starts above for one person. Two such bursts exceed the service maximum of 1,024 without refill. Allow time for replenishment. This setting limits individual demand and cannot guarantee reserved capacity when several reviewers are active. Omit it to use only the shared start budget.

For a live service with an authorized `websocketPath`, add `"webSockets": 2` inside `requestLimits` to let up to two of those eight slots carry WebSockets. This leaves room for HTTP even when both sockets stay open. HTTP can use all eight slots when there are no sockets. A handshake occupies a slot as soon as it is admitted. A refused upgrade consumes no start. The optional ceiling must be a positive integer at most equal to `concurrency`. Omit it to share every slot. It does not enable a WebSocket path.

Specify `concurrency`, `perMinute` and `burst` together. Concurrency accepts 1 to 32, perMinute 1 to 60000 and burst 1 to 1024. Omit the field to keep the existing connection limits without a rate limit. Restarting the connector resets all local buckets. These local controls cannot cap provider charges.

### Optional output limits

If one reviewer downloads large assets, a request count alone cannot limit the bytes they receive. Add `"outputBytes": 100000000, "reviewerOutputBytes": 60000000` inside `requestLimits` to allow up to 100 MB of application output for this service and at most 60 MB for each allowed Access email. Use positive safe integers in bytes. The optional reviewer limit requires a service limit and cannot exceed it. Omit both to keep the existing behavior.

Each running connector tracks HTTP response bodies, committed file bodies and outbound WebSocket application messages together. Reloads, extra tabs, stopping and republishing the same route do not reset the count. Restarting the connector resets it. Bytes count when offered for sending, even if a browser disconnects. Headers, uploads, control frames and network overhead are excluded. Keep separate provider limits for infrastructure and billing.

When the allowance runs out, new requests receive HTTP 403 with `X-Preview-Error: output_limit`. A response with a known length larger than the remaining allowance can be refused before it starts. For an open stream or concurrent transfers, the connector closes the connection before sending any chunk or message that no longer fits. A failed transfer can leave a partial response. Do not automatically retry. Ask the service operator to check the configured allowance.

## Preview

The connector needs room for a private Unix socket under `~/.preview-local`. If you see `SOCKET_PATH_TOO_LONG`, use a private owner account with a shorter home path (up to 58 bytes on macOS or 62 on Linux). Changing project directories will not shorten this path. Keep the original home available for rollback and offline history. Never move credentials into a shared directory.

From a trusted owner terminal, run a read-only preflight. Use the installed helper for every step, including rollback.

```sh
node "$HOME/.local/share/preview/provider/setup.js" plan "$HOME/.preview-local/cloudflare.json"
```

Expect `dryRun: true` and the requested hosts. If the helper reports `OWNER_CONFIG_REQUIRED`, check the file location and owner. For `INVALID_OWNER_JSON`, check JSON syntax. For `INVALID_OWNER_CONFIG` or `INVALID_SERVICES`, compare the named setting or service list with the example. A plan checks provider conflicts. It cannot verify the running app or remote access.

Check the proposed hosts. Only with authorization to create these resources, run the next command. It creates a single [remote tunnel](https://developers.cloudflare.com/tunnel/get-started/), per-host [allow policy](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/create/) and [Access app](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/create/), then writes [validated ingress](https://developers.cloudflare.com/tunnel/reference/origin-parameters/) before creating proxied DNS. It does not buy capacity or change existing records. Check your own account for any usage charges.

```sh
node "$HOME/.local/share/preview/provider/setup.js" apply "$HOME/.preview-local/cloudflare.json"
```

## Start the device

Keep the generated connector, journal and device token private. Independently verify the installed cloudflared binary against its trusted distribution. In your owner shell create `~/.preview-local/transport.json` with mode 0600. Include exactly two fields. Set `binary` to `/usr/bin/cloudflared`, `/usr/local/bin/cloudflared` or `/opt/homebrew/bin/cloudflared`. Set `sha256` to the verified lowercase 64-character SHA-256 digest of the executable. Recheck and update the pin after an upgrade.

For example, if you installed cloudflared under `/usr/local/bin`, replace the placeholder below with the hash you verified against the trusted distribution.

```json
{
  "binary": "/usr/local/bin/cloudflared",
  "sha256": "REPLACE_WITH_VERIFIED_SHA256"
}
```

If `preview start` returns `START_FAILED`, follow the `check` field. A `TRANSPORT_MISSING`, `TRANSPORT_INVALID` or `TRANSPORT_PRIVATE_REQUIRED` reason refers to the settings file. For `BINARY_UNREADABLE`, check the installation path. For `BINARY_MISMATCH`, stop and verify the executable independently before changing the pin.

Start the approved apps, confirm their configured PIDs and working directories, and leave ports 48971 and 48972 free. Run this in the trusted owner terminal.

```sh
preview start
```

The command checks the private files and launches a private copy of the pinned executable. The temporary directory must allow execution. No Cloudflare API token or managed account is needed to start. A connected result confirms local tunnel readiness only. Publishing stays disabled during startup. Losing tunnel readiness or the supervised child stops the connector and active routes. Check the app identity, binary pin and assigned ports before retrying. The standalone `preview serve "$HOME/.preview-local/cloudflare/connector.json"` command still runs the local connector without supervising any tunnel.

Leave the connector running. In a second terminal, repeat the PATH check above and change to the approved app’s working directory. Use `preview list` to find its name, then `preview publish NAME`. Verify the resulting URL in an authorized remote browser. Verify denial in an unrelated session as well. A successful setup does not establish remote health.

### When an app restarts

`preview start` reads `~/.preview-local/cloudflare/connector.json`. Editing `cloudflare.json` alone cannot refresh a running service. Keep that original setup file for rollback. Do not rerun `apply` for a PID change.

If startup cannot verify an app, no routes open. Look for `unavailableIndexes` in the `START_FAILED` result. For example, `[0, 2]` means the first and third entries in the `services` array. Check each listed entry before retrying. Only update a PID for a verified live app. Pinned reviews have no PID.

1. In the owner terminal, stop the connector with Ctrl-C if it is running. This stops every route on this device. Wait for tunnel shutdown before editing.
2. Independently confirm the same approved app, owner, working directory and loopback port. Use the app server's new PID. If you cannot verify the process, leave the connector stopped.
3. In a private editor, change only the matching live service's `pid` in `~/.preview-local/cloudflare/connector.json`. Preserve file mode 0600. Leave all other settings, credentials and journal entries intact.
4. Run `preview start`. Routes start stopped. From the authorized checkout, run `preview get NAME` and confirm `stopped`. Revoke stale Access sessions before republishing an approved preview.

## Stop or dismantle

Use `preview stop NAME` for a single route. For a complete device teardown stop every authorized route and use Ctrl-C in the owner terminal. The connector signals only its own tunnel child. If shutdown is interrupted or reports TUNNEL_EXIT_UNCONFIRMED, check for that child before restarting. Confirm cloudflared disconnected before running the command below. It disables ingress, removes journaled DNS, [revokes application sessions](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/revoke-tokens/), removes apps, unused policies and tunnel, and removes generated credentials after success. The owner retains control of the separate API token and must retire it when done.

```sh
node "$HOME/.local/share/preview/provider/setup.js" rollback "$HOME/.preview-local/cloudflare.json"
```

No automatic cleanup follows a failed apply. Use the same rollback command. Preserve `~/.preview-local/cloudflare/journal.json` throughout. A lost response, changed resource, active tunnel or ambiguous pending creation may require owner reconciliation against Cloudflare audit logs. Never delete resources by hostname alone. Never run concurrent setup jobs or modify provisioned objects externally.

This helper handles up to 32 services per setup. Incomplete resource listings fail closed. Changing reviewers currently requires stopping and reprovisioning the device. Continuous revocation checking, token rotation, live Access policy readback compatibility, provider propagation and browser tests remain open. Local fixtures run with `node --test provider/*.test.js`.

### If Cloudflare limits requests

Keep one device tunnel running for its approved services. Publishing or updating a service does not require running setup again. The setup helper serializes plans and changes locally. A 429 response records a private retry deadline from Retry-After, with a one-minute fallback if no usable hint is present. The helper reports the UTC deadline and sends no further API requests until it passes. It never replays writes automatically. Check the rollback journal and resolve any pending change before applying again. This workflow uses your named tunnel. It does not depend on TryCloudflare availability.

## Recover after a connector crash

On supported Node 24 hosts a separate local process owns the tunnel and
retains the gateway port during shutdown. If the connector exits abruptly,
that process stops its own tunnel. Wait for ports 48971 and 48972 to be free,
then run `preview start` again. The new connector starts with all routes
stopped. Revoke stale Access sessions upstream before republishing.

Setup and startup share an OS lock in `setup.sqlite`. Keep this file in the
private configuration directory. An older installation may also have a
`setup.lock` directory. Do not run multiple installer versions concurrently
or remove a lock while a connector or setup job may still be running.

If the tunnel supervisor itself dies, the connector reports
`TUNNEL_EXIT_UNCONFIRMED` and exits unsuccessfully. The verified tunnel
process inherits a copy of the gateway listener as a final safeguard
against port reuse. Check the device’s named tunnel connections in
Cloudflare and disconnect that device before recovery. Never signal a
process by port number or reuse a stale PID.

### Confirming provider rollback

Rollback saves deletion intent before each delete. It removes the journal
entry only after checking the provider again. DNS requires the exact missing
record response and an empty hostname lookup. Access applications and
policies require a complete inventory without the recorded identity. The
tunnel needs a matching dated deletion record and no active result.

If the process stops or the reply is lost, keep the private journal and
rerun rollback with the same configuration. A retry first checks the last
deletion. A remaining object must pass ownership checks before another
delete. A partial list, ambiguous receipt, changed resource or rate limit
leaves unfinished work in the journal. Wait for any cooldown and reconcile
the recorded IDs with the provider. Do not mark cleanup complete manually.
