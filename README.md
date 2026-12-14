# Agentic Preview · development build

Give a reviewer a short-lived link to an approved app on your computer. Agents can publish, update and stop a named preview from its worktree. A live preview changes with your files. For a static review, pin a committed directory to a full Git object ID.

**Local testing only.** No public release or verified hosted endpoint exists. Remote authentication, Cloudflare resource cleanup and release security review remain open. The self-hosted path needs no managed account. No usage telemetry is sent to the studio.

Licensed under [Apache 2.0](LICENSE). Maintained by [Lightning Dust Mite](https://github.com/Lightning-Dust-Mite/agentic-preview-core).

## Try a trusted checkout

Use Node 24, npm, Git, ps and lsof on a disposable developer machine. An earlier signed evaluation build passed installation smoke tests on Ubuntu 24.04 and macOS 15 on both Intel and Apple silicon. Check the [candidate workflow](https://github.com/Lightning-Dust-Mite/agentic-preview-core/actions/workflows/candidate.yml) for evidence on your exact revision. Windows is unsupported. Keep agent access limited to the app worktree and the preview tools. Code running with the operator's full account permissions can modify configuration, binaries and credentials. Use an OS sandbox and a trusted connector installation.

```sh
npm ci --ignore-scripts
npm test
./install.sh
export PATH="$HOME/.local/bin:$PATH"
preview list
```

Run tests with loopback ports 48971 and 48972 free. The installer copies runtime files from the current directory. Use a clean trusted checkout or verified source archive. It installs locked runtime dependencies in a new private directory and refuses to overwrite files. A list outside an authorized worktree returns NO_CONNECTOR_FOR_WORKTREE.

## Connect a test app

1. Follow the [Cloudflare setup guide](provider/README.md). Start with the dry run. The operator controls an isolated domain, Access identity policy, one tunnel for the device and per-service hostnames. Keep private configuration outside all worktrees.
2. Run `preview start` in the owner terminal to start the connector and verified cloudflared together. Keep it running while you review. The connector accepts IPv4 loopback listeners bound only to 127.0.0.1. The named PID, user, working directory and process start must match. On restart the owner must recheck the application identity and refresh a changed PID. Nothing is published automatically.
3. From the configured worktree root, run the commands below. Replace workshop with the approved name. Verify the returned URL from another network as the intended reviewer. A published local mapping alone gives no remote availability guarantee.

```sh
preview doctor
preview publish workshop
preview update workshop
preview share workshop
preview get workshop
preview stop workshop
```

Update keeps the same active URL and expiry. Share returns that URL with existing access only. Stop interrupts connected requests. To remove access immediately stop the preview, revoke at Access and update the owner configuration. A SIGHUP to the exact connector PID rereads reviewer lists and stops affected routes. It can only narrow access. Re-provision for additions. A previous token cannot reopen a stopped route until a fresh login. Restarting the connector loses in-memory revocation history, so revoke upstream too. Keep Access applications and audiences unique per service. Remove Cloudflare resources using the provider rollback procedure.

## Agent setup

Use the installed skill under ~/.local/share/preview/skills/private-preview in your selected client. Register the same stdio server from the authorized root. Use one of these commands with the preview binary on PATH.

```sh
codex mcp add preview -- preview mcp
claude mcp add --scope local preview -- preview mcp
```

Ask either agent to “List approved previews in this worktree. Publish workshop, report remote health separately, then stop it when I finish.” Approve only the necessary local tool calls. A sandbox may block the connector socket. Do not weaken sandbox permissions or grant a general shell to work around that. The tools have no API to add a host, port, reviewer, worktree or credential.

## Boundaries

- HTTP requests have a 1 MiB body limit. Cookies, authorization, redirects and most headers are deliberately not forwarded. Same-origin resources and external script files work best. Avoid applications needing authenticated upstream state, third-party embeds or service workers. Connections close within 60 seconds. Expect reconnects for SSE.
- Self-hosted WebSockets require an exact optional websocketPath on a live service, same origin, a fresh Access assertion and at most 1 MiB per message. No arbitrary TCP, query-string HMR endpoints or managed WebSockets. Verify your framework before relying on hot reload.
- [Git review](review/README.md) is experimental. Replace the live port and pid with revision and folder to serve a committed static folder. Only web assets are read, with a limit of 1,000 files, 8 MiB per blob and 64 MiB total. Symlinks fail closed. No build commands run. The review helper suspends stale or closed routes across connector restarts. Use a newly approved audience for any replacement.
- Managed device support is for isolated integration testing. A control-plane allocation can remain unrouted. There is no public endpoint, billing or production service.
- Uninstall with the trusted checkout's uninstall.sh after stopping sessions and completing provider rollback. It preserves operator configuration and credentials. Remove client registrations with their own MCP tools.

## Verify an evaluation archive

Use a trusted copy of this checkout, Node 24, npm, Git, lsof, ps, shasum and an authenticated GitHub CLI with attestation support. Choose a successful [candidate run](https://github.com/Lightning-Dust-Mite/agentic-preview-core/actions/workflows/candidate.yml) and independently confirm its full commit on main. Run `bash scripts/install-verified.sh RUN_ID COMMIT_SHA` with those two values. The installer verifies the studio workflow identity, main branch, reviewed commit, hosted runner and archive digest before extraction. Artifacts expire after seven days. Signing verifies origin and integrity only. The development builds have no production service guarantee.

### Managed connector integration tests

An operator can prepare the file without choosing a port or editing device JSON. Use a trusted terminal at the Git worktree root, on a named branch. First install and pin cloudflared in the private [transport settings](provider/README.md). Use a clean owner shell without recording or clipboard history. From the dashboard, create a device token. Independently confirm the management hostname. Replace the sample hostname, name and PID below with your own. Use the actual application PID, excluding any package manager wrapper.

```sh
preview pair control.example.test workshop 12345
preview managed "$HOME/.preview-local/device.json"
```

Paste the complete device settings only into the hidden terminal prompt. Clear the clipboard immediately after pairing and close the dashboard dialog. The first command checks a single IPv4 loopback listener for that process, owner, directory, branch and pinned executable. It records the process start time to reject a reused PID and refuses to overwrite an existing file. No service is started or exposed during pairing. The second command requests a 30-minute lease and starts the connector. Do not run either command from an agent. Unpair in the dashboard before discarding an old binding. The generated binding stops serving after a branch switch or process change. Pair again from the correct worktree.

Only an operator may start `preview managed /absolute/path/device.json`. Keep the 0600 file outside every worktree. It must include the management hostname in `management`, the separate `previewDomain`, the paired `device` UUID and `token`, the trusted ES256 SPKI PEM in `publicKey` and one approved `service` with name, branch, absolute physical worktree root, PID, loopback port and duration in seconds. Use lower-case `pid`, `port` and `seconds` keys.

An isolated operator can opt in to managed transport by adding `tunnel` with an installed `binary` path and its independently verified lowercase `sha256`. Supported paths are /usr/bin/cloudflared, /usr/local/bin/cloudflared and /opt/homebrew/bin/cloudflared. Trust the configured management service and its Cloudflare account before connecting. Cloudflare controls the remotely managed ingress. Use a dedicated restricted machine for testing. Never supply operator or account secrets to an agent.

Starting the managed connector requests one lease immediately. From the configured worktree root, use the same CLI commands or MCP tools as above. Discovery shows `managed: true` and `kind: live-worktree`. Publish, update and share only report the active lease. They cannot create one, extend its expiry or add a reviewer. This mode does not support static Git review or persistent suspension.

Without transport the device stays unrouted. With transport the connector verifies ownership of the loopback readiness listener on port 48972, removes its temporary credential after startup and stops on readiness loss. Only a ready tunnel with a confirmed route on the current heartbeat yields a URL. Until then, get reports `unrouted` and publish, update and share return `UNROUTED`. During a redemption cooldown all discovery and sharing results hide the URL and report MANAGED_429 with a UTC retryAt. Stop remains available. A URL still needs a remote reviewer check.

Use `preview stop NAME`, the corresponding MCP tool or Ctrl-C to close the local session and request cleanup of that lease. The application stays running. After stop or expiry the socket disappears, so another call returns `NO_CONNECTOR_FOR_WORKTREE` until the operator starts a fresh session. For `STOP_UNCONFIRMED`, verify cleanup in the management account. A throttled request is never retried automatically. For `MANAGED_429`, wait until the UTC `retryAt` deadline before any operator retry. A missing or invalid Retry-After uses a 60-second fallback.

The connector launches a private copy of the verified executable. The temporary directory must allow execution. Shutdown allows the child five seconds for a graceful exit before forcing termination of that child. Treat TUNNEL_EXIT_UNCONFIRMED or abrupt parent termination as incomplete cleanup. Check the device in the control plane and revoke its credentials before reuse.
