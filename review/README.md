# Private Git reviews

One trusted installation can maintain a single preview note on a GitHub.com PR or GitLab.com MR. Only authorized, already published routes can appear. The helper cannot publish, run builds, fetch code, merge or grant approval. Keep the connector configuration and bot credentials outside the checkout. Only operate on isolated test projects until real provider tests and security review pass.

## Bind one preview

Use a dedicated checkout per review. Keep a local-only check separate. For a review of a live app, publish a distinct authorized self-hosted service and keep the app process borrowed. Its origin must be the canonical HTTPS or SSH repository, and the current branch must match the request's same-project source branch. Configure the connector with a unique service name and host for this review. Reserve that combination permanently for the review. Use the connector's pinned static tree mode to review a particular commit, or its process mode to inspect mutable work.

Create a private JSON file directly under `~/.preview-local` with mode 0600. Keep the directory at mode 0700. Use a trusted credential provisioner and the following fields.

| Field | Required value |
| --- | --- |
| provider | `github` or `gitlab` |
| repo | Exact owner and repository path without a leading slash or trailing .git |
| projectId | Numeric repository or project ID |
| number | Numeric PR number or project-local MR IID |
| branch | Source branch |
| root | Absolute physical checkout root |
| name | Authorized local service |
| url | Exact private HTTPS origin without a trailing slash |
| id, generation | Copy both UUIDs from the published service’s `lifecycle` object in `preview get NAME`. Never reuse a previous generation. |
| head | Full 40-character lowercase SHA from the trusted provider. For a snapshot this must equal the published revision. |
| botId | Numeric author ID for the dedicated bot |
| installationId | GitHub only. Positive numeric ID of the GitHub App installation, distinct from the App ID and the bot's author ID |
| token | Short-lived GitHub App installation token for this repository with pull request read/write, or restricted GitLab project token with API and note permissions |
| secret | Required only for hooks. Use a high-entropy GitHub secret of at least 32 characters or a GitLab signing token beginning with whsec_ |

For GitHub, configure a dedicated [GitHub App installation](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app) for the selected repository only. Grant Pull requests read and write plus automatic Metadata read. Subscribe to pull request events. Keep the App private key with a separate trusted issuer. Have the issuer verify the installation, repository selection, permissions and bot identity when minting each short-lived token. The job checks the [token's visible repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation) before each new reconciliation. Exactly one matching repository must appear on a complete page. That read cannot establish the identity of the issuer or the absence of excess permissions.

Upgrade older GitHub configurations by adding the trusted installation ID and replacing any owner credential with the installation token. Keep existing publication IDs and journals. A missing ID returns `INSTALLATION_REQUIRED`. Resolve `INSTALLATION_UNVERIFIED` by checking expiry, repository scope and provider availability. Keep the preview suspended if scope cannot be verified.

After publishing, run the following in the owner terminal. The first command binds this exact publication and can write a bot comment. The second synchronizes the bound generation and can suspend its route. A webhook cannot create a binding. An older configuration without the three publication fields fails closed with `PUBLICATION_REQUIRED`.

```sh
node "$HOME/.local/share/preview/review/sync.js" "$HOME/.preview-local/review.json" bind
node "$HOME/.local/share/preview/review/sync.js" "$HOME/.preview-local/review.json"
```

Use a single job on the device for each review. Run a one-shot sync after updates, expiration and closure if the receiver is offline. While listening the helper also checks authoritative state every 30 seconds, doubling the interval on failure up to five minutes. Polling and signed events share one reconciliation at a time. The receiver stays available while cleanup is pending. Confirmed cleanup or a superseded generation stops polling and closes that review's local listener. Configure the forwarder with the new URL when you start a replacement receiver. Renew short-lived credentials through the existing trusted provisioner. Local SQLite serializes writes and rejects conflicting bindings. Preserve the journal across restarts.

For signed events, append `hook` to the one-shot command. A trusted delivery job must stream a JSON object on stdin with lowercase, single-value `headers` and the exact raw body encoded as `base64`. Limit the envelope to 2 MiB. Never let the request specify the command, mode or config path. The helper checks [GitHub HMAC](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) or [GitLab webhook signatures](https://docs.gitlab.com/user/project/integrations/webhooks/), deduplicates signed payloads and reloads current provider state. GitLab requires signatures within five minutes. Use a separate secret for each provider.

## Receive signed events on the same device

With a trusted local delivery job, use the optional receiver instead of stdin. In a default installation run

```sh
node "$HOME/.local/share/preview/review/sync.js" "$HOME/.preview-local/review.json" listen
```

The process prints a JSON object with a temporary `url` on `127.0.0.1`. Configure the local job to POST to that exact URL. Leave the device firewall closed. Never publish this listener as a preview or expose it through an unrestricted tunnel. The receiver supplies no external delivery service.

Forward the original signed body unchanged with `Content-Type: application/json`, its byte count in `Content-Length`, and the local URL's exact host and port in `Host`. Send only the necessary event and authentication headers once each. GitHub needs `X-GitHub-Event` and `X-Hub-Signature-256`. GitLab needs `webhook-id`, `webhook-timestamp` and `webhook-signature`. The limit is 1 MiB of body, 16 KiB of HTTP headers and ten seconds for upload. Browser origins, compression and chunked requests are rejected.

GitHub requires a signed App payload for the configured installation, repository, same-project head and base, and PR number. Forward only `opened`, `reopened`, `synchronize` and `closed` actions. A plain repository webhook lacks the installation ID and fails closed. Keep the publicly reachable HTTPS endpoint on a trusted dedicated forwarder. Verify the signature before forwarding, preserve original bytes and use a separate authenticated private connection to the listener. Never accept a destination, command or credentials from the event. Handle ping separately at the forwarder. Follow [GitHub's delivery guidance](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) for missed deliveries and the ten-second response deadline. Check authoritative state if delivery times out.

A 204 acknowledges a reconciled event or an already committed delivery. Local cleanup may still be pending. A 4xx indicates a rejected request. Retry 503 responses with backoff and run a trusted one-shot sync after missed or expired deliveries. Only one reconciliation runs at a time. Stop with Ctrl-C.

For a provider API token renewal, have the trusted issuer atomically replace the same private file (mode 0600), changing only the `token` value. Each new poll or delivery reads a single token for its entire reconciliation. No listener restart is needed. If the replacement is missing or invalid, reconciliation fails without reusing the old token. The existing preview can stay live until its lease expires. Stop it locally if immediate revocation is needed. A completed replay needs no provider request. Stop and restart after changing any other field, including the webhook signing secret, then update the local job with the new URL. Keep the SQLite journal intact for replay protection.

## Recovery

Keep the connector and review helper on the same build. Older readers reject journals containing `reviewCreation`. Avoid downgrading either tool while those entries remain. Preserve the journal and use the matching build for recovery.

If a preview stops before the first comment is sent, run `sync` again. The helper can confirm cleanup with `comment: null` only after route revocation, a successful provider listing with no matching note and durable evidence that creation never started. A lost POST response or ambiguous older record remains pending when the note is missing.

A close, merge or head change persists stop intent before any note edit. Check `access` and `cleanup` separately. With the device offline, `unknown` and `pending` mean that access has not been verified as revoked. Restart the authorized connector or restore the device and run a one-shot sync. After local revocation, cleanup stays pending until the helper reads back the final withdrawal from the same bot on the same review. A denied edit or stale read can leave the old link visible. Restore the bot’s permission and run the one-shot sync with the original generation before publishing a replacement. Older receipts without proof of withdrawal also require a fresh sync. The helper changes only its marked section in the dedicated bot note. It never edits the review description, pasted links or human comments.

Keep `reviews.sqlite` under the private owner directory. It stores provider, numeric project and review IDs, digests of the worktree/service pair and origin, and up to 2,048 recent signed payload digests. Older events can only request a fresh provider read. On first use this version hashes existing service and origin values in place. Up to 256 reviews can be reserved. The limit refuses a new binding without dropping unresolved work. A failed sync can still reserve the pair. Preserve both journals during repairs. Do not roll back to a helper capable of unscoped suspension. For rollback disable delivery, withdraw the affected routes, confirm denial and complete pending cleanup with the matching connector version before reverting both tools.

## Review boundaries

A mutable preview cannot establish acceptance for a revision. Static review requires the connector's loaded commit to equal the current provider head. A mismatch suspends the bound route on reconciliation. On closure the helper requests suspension of that generation and withdraws its link from the bot note. Suspension persists across connector restarts. To resume a legitimate review, the owner must authorize a fresh Access application audience for this service, load and publish the newly authorized snapshot, copy the new publication fields and run `bind` again. Restart the receiver with the new configuration. An ordinary agent publish cannot clear suspension. It never terminates a development process. Use the original PR or MR discussion for feedback.

Link freshness depends on successful synchronization and the connector TTL. A provider outage, credential expiry or lost event can delay cleanup. A note can race a new push. Independently verify the exact current head before approval and enforce dismissal of stale approvals in the provider. This helper does not configure provider approval policy. One installation per review is required to prevent competing comment writers. Comment scans stop after 20 pages of at most 100 entries. A short page with a continuation still requires another read from the configured provider. The provider must return distinct comment IDs and consistent totals across pages. Partial responses, skipped or ambiguous page numbers and histories reaching 2,000 entries fail closed. The helper constructs each request locally and never forwards credentials to a pagination URL. Keep cleanup pending and retry with a complete listing. Remote health remains unverified.

Run `node --test review/*.test.js` for local coverage. Tests use loopback HTTP, real local Git worktrees, SQLite and provider fixtures. These tests do not establish live provider behavior, remote browser access or merge policy for this version.
