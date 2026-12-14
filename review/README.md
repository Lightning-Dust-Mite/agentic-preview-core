# Private Git reviews · development build

One trusted installation can maintain a single preview note on a GitHub.com PR or GitLab.com MR. Only authorized, already published routes can appear. The helper cannot publish, run builds, fetch code, merge or grant approval. Keep the connector configuration and bot credentials outside the checkout. Only operate on isolated test projects until real provider tests and security review pass.

## Bind one preview

Use a dedicated checkout per review. Its origin must be the canonical HTTPS or SSH repository, and the current branch must match the request's same-project source branch. Configure the connector with a unique service name and host for this review. Reserve that combination permanently for the review. Use the connector's pinned static tree mode to review a particular commit, or its process mode to inspect mutable work.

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
| botId | Numeric author ID for the dedicated bot |
| token | Short-lived GitHub App installation token for this repository with pull request read/write, or restricted GitLab project token with API and note permissions |
| secret | Required only for hooks. Use a high-entropy GitHub secret of at least 32 characters or a GitLab signing token beginning with whsec_ |

Run from a trusted installation of core. The following command **can write a comment and suspend the bound route**.

```sh
node review/sync.js "$HOME/.preview-local/review.json"
```

Use a single job on the device for each review. Invoke it on publish, updates, expiration and closure, and reconcile periodically from the same installation to recover missed events. Retry transient failures with backoff. Stop periodic reconciliation after closure. Renew short-lived credentials through the existing trusted provisioner. Local SQLite serializes writes and rejects conflicting bindings. Preserve the journal across restarts.

For signed events, append `hook` to that command. A trusted delivery job must stream a JSON object on stdin with lowercase, single-value `headers` and the exact raw body encoded as `base64`. Limit the envelope to 2 MiB. Never let the request specify the command, mode or config path. The helper checks [GitHub HMAC](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) or [GitLab webhook signatures](https://docs.gitlab.com/user/project/integrations/webhooks/), deduplicates signed payloads and reloads current provider state. GitLab requires signatures within five minutes. Use a separate secret for each provider.

## Receive signed events on the same device

With a trusted local delivery job, use the optional receiver instead of stdin. In a default installation run

```sh
node "$HOME/.local/share/preview/review/sync.js" "$HOME/.preview-local/review.json" listen
```

The process prints a JSON object with a temporary `url` on `127.0.0.1`. Configure the local job to POST to that exact URL. Leave the device firewall closed. Never publish this listener as a preview or expose it through an unrestricted tunnel. The receiver supplies no external delivery service.

Forward the original signed body unchanged with `Content-Type: application/json`, its byte count in `Content-Length`, and the local URL's exact host and port in `Host`. Send only the necessary event and authentication headers once each. GitHub needs `X-GitHub-Event` and `X-Hub-Signature-256`. GitLab needs `webhook-id`, `webhook-timestamp` and `webhook-signature`. The limit is 1 MiB of body, 16 KiB of HTTP headers and ten seconds for upload. Browser origins, compression and chunked requests are rejected.

A 204 acknowledges completed work or an already committed delivery. A 4xx indicates a rejected request. Retry 503 responses with backoff and run a trusted one-shot sync after missed or expired deliveries. Only one reconciliation runs at a time. Stop with Ctrl-C. Restart after credential rotation and update the local job with the new URL. Keep the SQLite journal intact for replay protection.

## Review boundaries

A mutable preview cannot establish acceptance for a revision. Static review requires the connector's loaded commit to equal the current provider head. A mismatch suspends the bound route on reconciliation. On closure the helper suspends that route and removes the link from its note. Suspension persists across connector restarts. To resume a legitimate review, the owner must authorize a fresh Access application audience for this service, load and publish the newly authorized snapshot, then reconcile again. An ordinary agent publish cannot clear suspension. It never terminates a development process. Use the original PR or MR discussion for feedback.

Link freshness depends on successful synchronization and the connector TTL. A provider outage, credential expiry or lost event can delay cleanup. A note can race a new push. Independently verify the exact current head before approval and enforce dismissal of stale approvals in the provider. This helper does not configure provider approval policy. One installation per review is required to prevent competing comment writers. Comment histories of 2,000 or more entries fail closed. Remote health remains unverified.

Run `node --test review/*.test.js` for local coverage. Tests use loopback HTTP, real local Git worktrees, SQLite and provider fixtures. Live webhook delivery, scoped bot identities, PR and MR actions, remote browser behavior and merge policy remain unverified.
