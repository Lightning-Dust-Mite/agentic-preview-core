# PeekFinch

Open your agent’s local frontend on your phone or another computer. You authorize an app and its reviewers. From the approved worktree, the agent can publish a short-lived link, update the preview and stop it. A live preview follows local edits. For a static review, pin a committed directory to a full Git object ID.

**Start with [self-hosting](provider/README.md)** using your own Cloudflare test account and isolated domain. No PeekFinch account is required. Managed enrollment is closed. No usage telemetry is sent to the studio.

PeekFinch keeps the Agentic Preview repository name, `preview` CLI and `private-preview` skill. Licensed under [Apache 2.0](LICENSE) and maintained by [Lightning Dust Mite](https://github.com/Lightning-Dust-Mite/agentic-preview-core).

**Check the build before installing.** Only an approved [published release](#verify-a-published-release) with a matching tag, commit and archive digest is a stable build. Treat workflow artifacts and source checkouts as evaluation builds even if their version number matches a release.

## Install for evaluation

Use Node 24, npm, Git, `ps` and `lsof` on a disposable developer machine. Installation runs `npm ci` and requires connectivity to `registry.npmjs.org` or a populated npm cache. The install and uninstall scripts use a POSIX shell and standard utilities (`dirname`, `mkdir`, `cp`, `uname`, `mv`, `rm`, `readlink`). An earlier signed candidate passed installation smoke tests on Ubuntu 24.04 and macOS 15 on both Intel and Apple silicon. Check the results for your exact revision. Windows is unsupported.

Choose **one** installation path. Each installs locked runtime dependencies under `~/.local/share/preview` and refuses to overwrite an existing installation. Keep the operator’s configuration, binaries and credentials outside the agent sandbox. Code running with your full account permissions can modify them.

If setup stops, check `node -v` and run `command -v` with the missing tool’s name in the same terminal. If either install path already exists, check who owns it before making changes. For a previous PeekFinch installation, follow the [uninstall instructions](#boundaries) before reinstalling. Leave unrelated files and links in place.

### Verify an evaluation archive

Use a trusted checkout, `shasum` and an authenticated GitHub CLI with attestation support. Choose a successful [candidate run](https://github.com/Lightning-Dust-Mite/agentic-preview-core/actions/workflows/candidate.yml) and independently check the review for its full commit on `main`. Artifacts expire after seven days. From the checkout root, replace `RUN_ID` and `COMMIT_SHA` with the numeric run ID and full 40-character commit ID.

```sh
bash scripts/install-verified.sh RUN_ID COMMIT_SHA
```

Before extraction the installer checks the archive digest and GitHub attestation against the repository, candidate workflow, branch, supplied commit and hosted runner requirement. These checks establish origin and integrity. Review, production readiness and remote access require separate evidence.

### Verify a published release

Once a stable [release](https://github.com/Lightning-Dust-Mite/agentic-preview-core/releases) is available, use a trusted checkout and an authenticated GitHub CLI with attestation verification, the `isImmutable` release field and `release verify-asset` support. Copy the stable tag, full reviewed main commit and 64-character lowercase archive SHA-256 from the approved release announcement. Obtain these pins independently of the downloaded files.

```sh
bash scripts/install-verified.sh TAG COMMIT_SHA ARCHIVE_SHA256
```

The script checks the published tag before download and again before extraction. It accepts lightweight tags or a single annotated tag pointing directly to the reviewed commit. It requires an exact match to the supplied digest, the checksum file and the same candidate provenance described above. For immutable releases it also checks GitHub's release attestation. Before installation, the package version must match the tag without its leading `v`. If a check fails, stop and verify all three pins.

Maintainers should preserve the original `preview.tar.gz` and `SHA256SUMS` from the successful signed candidate before the seven-day artifact expiry. Before publishing those exact files, record the maintainer’s self-review of the exact revision, passing automated checks, verified signature and release authorization. GitHub's automatic source archives have different bytes. Retain the reviewed commit, archive digest and verified candidate run in the release evidence.

### Try a trusted checkout

This path runs local source without verifying an attestation. Start at the root of a clean checkout you trust. Tests require free loopback ports 48971 and 48972.

```sh
npm ci --ignore-scripts
npm test
./install.sh
```

### Rehearse a single-owner review on loopback

Use Node 24, the [install prerequisites](#install-for-evaluation) and free TCP port 48971.
From a trusted checkout, prepare the default npm cache and Chromium once.
These downloads require internet access. The trial itself runs offline.
The optional `playwright-core` tool is intentionally outside `package-lock.json` and installed with `--no-save`.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm install --no-save --ignore-scripts --no-audit --no-fund playwright-core@1.66.0
./node_modules/.bin/playwright-core install chromium --only-shell
node scripts/local-owner-trial.js
```

Expect `PASS` lines on stderr and one JSON line on stdout. Each run also appends
one line to `~/.local/state/peekfinch/owner-trials.jsonl`, including failed runs.
A modified checkout reports `-dirty` and a source archive reports `unknown`.
Run the last command again to repeat. Each run installs into a fresh temporary HOME, starts a sample Git
worktree and runs the installed `preview serve` and `preview publish sample`.
A second Chromium context sees **First version**. Anonymous access returns 403.
The gateway rejects a management Host (404) and management Origin (403).
After a file edit and `preview update sample`, the reviewer sees **Edited version**
on reload, loses access while Chromium is offline and sees the edit again on reconnect. `preview stop sample` revokes the same generation (404).
The old assertion still fails in a fresh browser context after republication (403). The script stops that
replacement too, closes the browser, connector and app, checks both ports can
be rebound, runs `./uninstall.sh` and removes only its scratch directory.

**LOCAL_SYNTHETIC.** The browser forwards the reserved preview URL to loopback.
A temporary key simulates Access identity and its public-key endpoint. The CLI,
connector, signature checks, registry, lifecycle and browser are real. No shared
managed routing or provider automation runs. Real Cloudflare, a management site,
physical devices and cross-network access remain unverified.

Timings count milliseconds from startup through the first rendered heading,
from write through reload, from stop through denial, and for teardown.
Zero cost means no paid services were used. A failure exits nonzero and records
the failed step. Unreached timings are null.

### Watch live changes in the same tab

After the [loopback prerequisites](#rehearse-a-single-owner-review-on-loopback), run the live variant.

```sh
node scripts/local-owner-trial.js --live
```

The Node sample serves a page with instructions and a status badge. In a
390 × 844 Chromium viewport, the page polls the connector every 400 ms.
Expect **Version 1** and **Version 2** in the same tab, a red **disconnected**
badge when Chromium goes offline, then a green **live** badge with **Version 3**
and **Version 4** after reconnect. The script verifies the original document
survived, stops the preview and checks that both polling and navigation get 404.
It repeats the fresh-context stale replay and teardown checks above.

Each run appends to the same JSONL log. Look for `environment.mode` set to
`live` or `reload`. The live edit timing includes the polling delay.
This is a **LOCAL_SYNTHETIC** browser test. No phone, cellular connection,
external tunnel or shared preview service participates.

### Record a live baseline

With the same [loopback prerequisites](#rehearse-a-single-owner-review-on-loopback), run one command.

```sh
node scripts/local-owner-trial.js --baseline
```

This runs the live trial once and keeps its usual JSONL history. Each run also
writes a new private `~/.local/state/peekfinch/baseline-v1-<uuid>.json` and
prints the path on stderr. The file contains `schemaVersion: 1`, the revision,
a separate `dirty` flag (`null` outside Git), environment, timings, failures
and observed cost. Failed trials exit nonzero and retain null timings for
unreached steps. Results are **LOCAL_SYNTHETIC**. No timing threshold is applied.

## Connect a test app

After installation, run this in each terminal that uses the CLI. Confirm it resolves to your installed `~/.local/bin/preview`.

```sh
export PATH="$HOME/.local/bin:$PATH"
command -v preview
```

Run `preview --version` to check the installed version in JSON. The MCP server reports the same version. Run `preview --help` for an offline JSON guide to owner setup, authorized worktree commands, MCP and cleanup.

For an existing self-hosted ingress, set top-level `"listen": 48980` in the private connector JSON to match its port and run `preview serve PATH`. The gateway binds only `127.0.0.1` and defaults to 48971. Choose an integer from 1024 to 65535 other than 48972 or any app port. Stop the previous connector and any supervised tunnel before switching ports or versions. Reloading a changed port stops routes without rebinding.

1. Follow the [Cloudflare setup guide](provider/README.md) through the transport settings. Start with the dry run. The operator controls an isolated domain, Access identity policy, one tunnel for the device and per-service hostnames. Keep private configuration outside all worktrees.
2. Run `preview start` in the owner terminal to start the connector and verified cloudflared together. Keep it running while you review. The connector accepts IPv4 loopback listeners bound only to 127.0.0.1. The named PID, user, working directory and process start must match. On macOS, the installer can use existing Apple developer tools to build a local helper. The installer checks that a compiled helper can run before it installs the CLI. The connector verifies each connected HTTP socket against the authorized application and its working directory. Without a compiler, the connector keeps its standard listener checks. On restart the owner must recheck the application identity and [refresh a changed PID](provider/README.md#when-an-app-restarts). Nothing is published automatically.
3. From the configured worktree root, run the commands below. Replace `workshop` with the approved name. If `preview list` returns `NO_CONNECTOR_FOR_WORKTREE`, check the connector and the worktree root.

```sh
preview list
preview doctor
preview publish workshop
```

Open the link on another network as the intended reviewer. Interact with the app and check that an unauthorized session cannot access it. A published mapping reports `remoteHealth: "unverified"`. After making an edit, update the preview and reload the page.

```sh
preview update workshop
preview share workshop
preview get workshop
```

When the review ends, stop the preview and check for `stopped`.

```sh
preview stop workshop
preview get workshop
```

Update keeps the same active URL and expiry. Share returns that URL with existing access only. If either returns `INACTIVE`, confirm a new review is wanted before running `preview publish NAME` again. Stop interrupts connected requests. To remove access immediately stop the preview, revoke at Access and update the owner configuration. A SIGHUP to the exact connector PID rereads reviewer lists and stops affected routes. It can only narrow access. Re-provision for additions. A previous token cannot reopen a stopped route until a fresh login. Restarting the connector loses in-memory revocation history, so revoke upstream too. Keep Access applications and audiences unique per service. Remove Cloudflare resources using the provider rollback procedure.

## Agent setup

Load the installed `~/.local/share/preview/skills/private-preview/SKILL.md` in your selected client. The installer does not configure your client. Run `preview --help` to find these instructions after installation. If `preview` is already registered, check the existing entry before making changes. Otherwise, run one command from the authorized worktree root. Codex registers the server for your user. Claude Code registers it locally for this project.

```sh
codex mcp add preview -- "$HOME/.local/bin/preview" mcp
claude mcp add --scope local preview -- "$HOME/.local/bin/preview" mcp
```

Ask Codex or Claude Code to “List approved previews in this worktree. If workshop is authorized, publish it and report its URL, expiry and remote health. Wait until I finish reviewing before stopping it.” Approve only the necessary local tool calls. A sandbox may block the connector socket. Do not weaken sandbox permissions or grant a general shell to work around that. The tools have no API to add a host, port, reviewer, worktree or credential.

## Track and recover a preview

For a **local check** without a connector or cloud account, start your app on IPv4 loopback. From the Git root on a named branch, run `preview local workshop PID` in an owner terminal. Replace `PID` with the app’s process ID. PeekFinch checks that the process belongs to you and has one loopback listener, then records a 30-minute reference. Continue using the app’s original local address. This creates no public link. An agent with an existing self-hosted connector can use `preview check workshop` for an approved running app instead. This uses the service’s configured lifetime.

A local check and a published review can share a name. Match the purpose and generation before stopping anything. Run these commands from the approved worktree root. Replace `ID` and `GENERATION` with the two UUIDs from the same entry. All results are JSON.

```sh
preview list --all
preview inspect ID
preview cleanup ID GENERATION --dry-run
```

To request cleanup, run `preview cleanup ID GENERATION --apply`, then `preview inspect ID`. With MCP use `preview_history`, `preview_inspect` and `preview_cleanup`. The last tool defaults to a dry run. Set `apply` to `true` only for the intended generation. A stale generation cannot stop its replacement. The original named `stop` acts on the current connected preview.

| Observation | What to do |
| --- | --- |
| `access: local` | The reference tracks a borrowed application. Cleanup releases the reference and leaves the app running. |
| `access: unverified` | Check the preview in a separate authorized browser. |
| `access: unknown` | Reachability is uncertain. For urgent revocation use the trusted Access or managed owner controls. |
| `access: revoked` and `cleanup: pending` | Access has stopped at the reporting authority. Inspect the outstanding resources and retry deadline. |
| `cleanup: action-required` | Have the owner inspect the service and provider. Keep the journal intact. |
| `cleanup: verified` | This generation’s recorded references have been released or intentionally retained. A shared tunnel, device resources and borrowed app may still be running. |

**Why a preview can still use disk space after a review**

In this anonymized field example, a browser test on a shared development machine couldn’t start because free disk space was below its safety threshold. Clearing build caches and unused worktrees freed about 16 GiB, leaving a shortfall of roughly 18 GiB.

Two older previews for another project still had servers running after several days. Their files occupied about 30 GiB. A separate directory for active previews was growing too. Nobody had verified which files were safe to remove or how much space that would free. Stopping the wrong server could interrupt a live review.

In PeekFinch, revoke access to the reviewed revision first. Release only resources that you’ve confirmed belong exclusively to that preview. Leave shared services and borrowed apps running. Verify each release. If cleanup is interrupted or ownership is unclear, keep the work visible for inspection and retry. A verified cleanup receipt doesn’t tell you how much disk space you recovered.

For a deleted checkout, use `preview owner-history` in a trusted interactive owner terminal. Use `preview owner-cleanup ID GENERATION --dry-run` to inspect, then `--apply` to request the same limited operation. There is no agent tool for machine-wide inventory. Keep the owner account and terminal outside the agent sandbox.

A connected self-hosted service checks for stop requests while running. After a crash, restart the trusted connector to recover old in-memory routes once it holds the exclusive gateway. The route receipt covers this preview only. Use the [provider rollback guide](provider/README.md#stop-or-dismantle) for a full device teardown. A bound review retires its Access audience after stop. Use a freshly approved audience for another review.

When a suspended preview has a pending `review` resource, the bot note may still contain a link. Follow [review recovery](review/README.md#recovery) with the original binding. Check `preview inspect ID` for the withdrawal result. Confirmed cleanup leaves the preview suspended.

**The dashboard shows verified cleanup but the device still shows pending.** A reply may have been lost. On the original paired device, run `preview list --all` in the original worktree, then `preview inspect ID`. For a stopped managed preview with pending cleanup and `nextAction` set to `retry`, wait until any `retryAt` deadline passes. In an owner terminal, run `preview retry ID GENERATION` using both values from the same record. Inspect again. If the generation differs, the record requires inspection or the device returns `NO_RETRY_AUTHORITY`, keep the record and ask the operator to verify shutdown. Offline help includes the command and conditions under `owner.managedRecovery` in `preview --help`.

Managed acknowledgement requires confirmed local shutdown. An owner with the same paired device at `~/.preview-local/device.json` can run `preview retry ID GENERATION` after `retryAt` to resend a proven detachment without starting the app. On a restart the same paired device can revoke a previous route from the same worktree and service after acquiring both local listeners. Each startup retries up to four eligible records. If the connector crashed after saving its remote identity, the device sends a stop request with that ID and generation. A successful revocation can still show `action-required`. When local shutdown is uncertain, inspect the transport and the managed dashboard. The device will not acknowledge detachment without proof. If the managed service committed a publication but the reply was lost, a paired Pages device with Service Auth can request revocation using a private SHA-256 digest of the one-time lease. It saves the digest in the same SQLite transaction as the temporary receipt. The connector never sends its provisional local IDs as remote stop targets. A read-only lookup recovers the remote ID and generation. The owner journal replaces the temporary identity before requesting a stop of that exact generation. Use `preview history` to find the recovered ID. A missing match, an older service or an unconfirmed shutdown stays visible for inspection. Recovery cannot start a replacement. Older clients ignore the separate publications table. Keep the journal on rollback and resume pending recovery with a compatible client. A missing socket alone proves nothing about cleanup.

### Local receipt storage

The version 1 journal at `~/.preview-local/lifecycle.sqlite` is private to the operator. It stores names, hashed worktree and service identifiers, optional revision and review metadata, timestamps and resource outcomes. It omits source, request bodies, credentials, raw paths and preview URLs. No local check or self-hosted inventory is uploaded. Keep the directory outside all checkouts.

At most 256 records are retained. New allocations compact verified receipts older than 24 hours and may reclaim the oldest verified receipt at capacity. Unfinished work remains until resolved. A full or unreadable journal blocks new publications. Preserve it and resolve outstanding work before removal. Existing installations start with an empty history. Stop existing connectors before upgrading or rolling back. An older binary cannot reconcile these receipts. Uninstall leaves private state and suspension markers in place.

## If the page opens but controls do nothing

Run `preview doctor` and compare `browserPolicy.contentSecurityPolicy` with the browser console. The self-hosted connector blocks inline scripts, inline event handlers and data URL images. This setting alone does not confirm what failed or whether a remote browser reached the app.

For a matching browser error, serve scripts and images as same-origin files. Load JavaScript with `<script src="/app.js" defer></script>` and attach handlers with `addEventListener`. Reload the page and test the control.

## Boundaries

- HTTP requests have a 1 MiB body limit. Cookies, authorization, redirects and most headers are deliberately not forwarded. Avoid applications needing authenticated upstream state, third-party embeds or service workers. Connections close within 60 seconds. Expect reconnects for SSE.
- Self-hosted WebSockets require an exact optional websocketPath on a live service, same origin, a fresh Access assertion and at most 1 MiB per message. Self-hosted WebSockets do not accept query strings. Arbitrary TCP is unsupported.
- [Git review](review/README.md) is experimental. Replace the live port and pid with revision and folder to serve a committed static folder. Only web assets are read, with a limit of 1,000 files, 8 MiB per blob and 64 MiB total. Symlinks fail closed. No build commands run. The review helper suspends stale or closed routes across connector restarts. Use a newly approved audience for any replacement.
- Managed device support is for isolated integration testing. A device can receive a lease before a route is ready.
- Uninstall with the trusted checkout's uninstall.sh after stopping sessions and completing provider rollback. It removes `~/.local/bin/preview` and `~/.local/share/preview` only when the link points to that installation's `cli.js` and the installation directory is not a symlink. Uninstall removes only these two paths and preserves private state along with the npm cache and log files created during installation. If either check fails, inspect ownership before making changes. Keep operator configuration, credentials and private state outside the installation directory. Remove client registrations with their own MCP tools.

## Managed connector integration tests

An operator can prepare the file without choosing a port or editing device JSON. Use a trusted terminal at the Git worktree root, on a named branch. First install and pin cloudflared in the private [transport settings](provider/README.md). Use a clean owner shell without recording or clipboard history. From the dashboard, create a device token. Independently confirm the management hostname. Replace the sample hostname and PID below. Choose a short alias for the app, such as `packing-list` for Packing List. Start with a lowercase letter and use up to 40 lowercase letters, digits or hyphens. Use the actual application PID, excluding any package manager wrapper.

```sh
preview pair control.example.test packing-list 12345
preview managed "$HOME/.preview-local/device.json"
```

Paste the complete device settings only into the hidden terminal prompt. Clear the clipboard immediately after pairing and close the dashboard dialog. The first command checks a single IPv4 loopback listener for that process, owner, directory, branch and pinned executable. It records the process start time to reject a reused PID and refuses to overwrite an existing file. No service is started or exposed during pairing. The second command requests a 30-minute lease and starts the connector. Do not run either command from an agent. Unpair in the dashboard before discarding an old binding. The generated binding stops serving after a branch switch or process change. Pair again from the correct worktree.

Linux pairings now bind the process to its boot and PID namespace. After a reboot or an upgrade from a timestamp-only binding, the old pairing will fail closed. Stop the old connector, unpair the device in the dashboard and confirm its preview access is revoked. Retain the local cleanup history. Once pending cleanup is resolved, remove only the obsolete device settings file and pair the running app again with a fresh device token.

Only an operator may start `preview managed /absolute/path/device.json`. Keep the 0600 file outside every worktree. It must include the management hostname in `management`, the separate `previewDomain`, the paired `device` UUID and `token`, the trusted ES256 SPKI PEM in `publicKey` and one approved `service` with name, branch, absolute physical worktree root, PID, loopback port and duration in seconds. Use lower-case `pid`, `port` and `seconds` keys.

For a restricted Pages test with `previewDomain` set to `pages.dev`, confirm the dashboard's `entryDomain` before pairing. It must be a lowercase public hostname without a scheme, path or port. Management and entry must use separate registrable domains outside private hosting suffixes. Unpair and pair again if the old settings lack this field. Omit it for other providers.

For Pages the connector only returns a link of the form `https://review.example.net/p/<publication UUID>`. It builds the link from the paired hostname after a healthy heartbeat confirms entry access for the current publication. The link can expire before the lease. CLI and MCP return the link deadline in `entryExpires` (UTC). They hide the link once that time passes or when an older controller omits the deadline. The original lease and cleanup history remain available for inspection. Never construct or share a direct project URL. Each reviewer must still authenticate. This integration is for controlled tests while hosted dispatch and remote access remain unverified.

Managed Pages application sessions default to off. A trusted deployment can approve up to eight exact application cookie names for ordinary GET and POST requests. The connector requires a signed per-request grant and successful online redemption. It ignores ambient browser and provider credentials. Each private cookie field has a 4 KiB limit and counts against the transfer grant. Use root-path session cookies. Replies enforce host-only scope, Secure, HttpOnly and SameSite=Strict. Domain attributes, persistent cookies, cross-site login, stream and range requests, and WebSocket cookies are unsupported. Clear sessions with Max-Age=0. Hosted cookie delivery still requires independent verification.

An isolated operator can opt in to managed transport by adding `tunnel` with an installed `binary` path and its independently verified lowercase `sha256`. Supported paths are /usr/bin/cloudflared, /usr/local/bin/cloudflared and /opt/homebrew/bin/cloudflared. Trust the configured management service and its Cloudflare account before connecting. Cloudflare controls the remotely managed ingress. Use a dedicated restricted machine for testing. Never supply operator or account secrets to an agent.

For a restricted Pages test behind Cloudflare Access Service Auth, an operator can add a private `serviceAuth` object to the stopped connector's paired file. Copy the exact `management` hostname and `device` UUID into that object and set `clientId` and `clientSecret` from a separate secure channel. Use a dedicated service token for that device only. Keep the paired generation and verified tunnel settings. The connector sends the extra credentials only to the pinned management host alongside the device token, refusing redirects. Never put them in the pairing prompt, repository, logs or agent messages. Revoke both credentials on removal. Leave this setting absent for ordinary managed use. Self-hosting needs no managed credentials.

Managed hot reload is an **opt-in evaluation feature**. It requires a matching managed edge with live authorization checks. By default, reload the page to see an edit. To test hot reload on an approved live service, stop the connector and set `service.hmr` in the paired device file to `vite` or `next`. Keep its paired process generation and verified tunnel settings. Restart the connector. To disable it, stop the connector, remove that field and restart. Agents cannot enable it through preview tools.

Only the Vite root handshake with its HMR token and `vite-hmr` subprotocol, or the Next.js `/_next/hmr` handshake without a subprotocol, can pass. Keep the Vite handshake query private. Each connection needs an exact-origin, single-use WebSocket grant. The connector allows one connection per live route, up to 15 seconds, 128 messages and 65,536 payload bytes combined across both directions. Reconnects need fresh authorization. Large edits, reconnect behavior and remote compatibility still require verification. Pinned reviews cannot opt in.

Starting the managed connector requests one lease immediately. From the configured worktree root, use the same CLI commands or MCP tools as above. Discovery shows `managed: true` and `kind: live-worktree`. Publish, update and share only report the active lease. They cannot create one, extend its expiry or add a reviewer. This mode does not support static Git review or persistent suspension.

Without transport the device stays unrouted. With transport the connector verifies ownership of the loopback readiness listener on port 48972, removes its temporary credential after startup and stops on readiness loss. Only a ready tunnel with a confirmed route on the current heartbeat yields a URL. Until then, get reports `unrouted` and publish, update and share return `UNROUTED`. During a redemption cooldown all discovery and sharing results hide the URL and report MANAGED_429 with a UTC retryAt. Stop remains available. A URL still needs a remote reviewer check.

During a brief managed Pages handoff, get can report `suspended` with a UTC `resumeBefore` deadline. There is no shareable link. Checking this state does not renew the lease or confirm remote health. The connector must receive a fresh authorized heartbeat before that deadline. Otherwise it stops and requests cleanup. After expiry, confirm cleanup and start a new session.

Use `preview stop NAME`, the corresponding MCP tool or Ctrl-C to close the local session and request cleanup of that lease. The application stays running. After stop or expiry the socket disappears, so another call returns `NO_CONNECTOR_FOR_WORKTREE` until the operator starts a fresh session. For `STOP_UNCONFIRMED`, verify cleanup in the management account. A throttled request is never retried automatically. For `MANAGED_429`, wait until the UTC `retryAt` deadline before any operator retry. A missing or invalid Retry-After uses a 60-second fallback.

The connector launches a private copy of the verified executable. The temporary directory must allow execution. Shutdown allows the child five seconds for a graceful exit before forcing termination of that child. After an abrupt connector exit, the transport supervisor can record a one-use receipt only after observing its child exit and checking that the private directory is gone. A restart can use it for the same paired device, service, checkout and generation after reacquiring both listeners. The receipt does not prove remote release. Treat `TUNNEL_EXIT_UNCONFIRMED`, a missing receipt or a disputed shutdown as incomplete cleanup. Inspect the device and revoke its credentials before reuse.

### Restore Vite hot updates in a managed test

Run `preview doctor` from the approved worktree. For a published managed preview, check `services[].hotReload.device`. The same information appears in `preview update NAME` and the matching MCP results. An `off` device requires a manual reload. An `idle` device has no hot socket. An `occupied` slot can still be opening, and the tab may belong to another authorized reviewer. Confirm the edit in the intended browser. These checks leave the connection and lease unchanged.

If edits stop appearing after a short connection expires, save any unsent form input first. Reload the private preview once. A reload resets page state and requests a new grant. In our local Vite 8.4.1 test, the browser blocked a reconnect worker when the socket closed. Keep the preview policy intact. Change a line of text to confirm updates resume in place.

A reload only works while you still have access, the preview is live, the connector and app are online, and transfer capacity remains. If access is denied, stop retrying. Ask the owner to check the dashboard and share a current authorized link if needed. Reloading cannot restore revoked access or restart a stopped preview.

### Try Next.js Fast Refresh in a managed test

Use a disposable development worktree. In our Next.js 16.5.1 Pages Router test, default Turbopack opened the socket but reloaded the entire page after a code edit. The preview policy blocked dynamic code evaluation. A successful WebSocket connection alone does not establish that Fast Refresh works.

For this version, use webpack and disable its browser eval source-map plugin in development. This reduces client debugging detail. Merge the example into your existing webpack hook if you have one. Never replace unrelated app settings or relax the preview's Content Security Policy.

```js
// next.config.js in the test app (CommonJS)
module.exports = {
  webpack(config, { dev, isServer }) {
    if (dev && !isServer) {
      config.plugins = config.plugins.filter(
        (plugin) => plugin?.constructor?.name !== "EvalSourceMapDevToolPlugin",
      );
    }
    return config;
  },
};
```

From the app root, use the project's installed Next.js binary. Bind only to loopback. Use the approved application port for `PORT`.

```sh
./node_modules/.bin/next dev --webpack --hostname 127.0.0.1 --port "$PORT"
```

Pair the actual listening process. When the connector and edge both allow Next.js hot reload, open the private preview and change a component's text. Confirm the text updates in place without losing state. Recheck after any framework upgrade. Large scripts still face the four MiB object limit. For a full reload or a policy warning, keep restrictions intact and use a manual refresh. To revert, stop the preview, disable hot reload on the connector and undo only the test app change.
