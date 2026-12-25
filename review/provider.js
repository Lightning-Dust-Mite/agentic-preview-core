import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

export function requireRule(valid, reason = "INVALID_BINDING") {
  if (!valid) throw Error(reason);
}

export function validateBinding(c) {
  requireRule(["github", "gitlab"].includes(c.provider));
  const parts = c.repo.split("/");
  requireRule(
    parts.length >= 2 &&
      (c.provider === "gitlab" || parts.length === 2) &&
      parts.every((x) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(x)),
  );
  requireRule(
    [c.projectId, c.number, c.botId].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ),
  );
  requireRule(
    /^[a-z][a-z0-9-]{0,39}$/.test(c.name) &&
      typeof c.branch === "string" &&
      c.branch.length > 0 &&
      !/[\s\x00-\x1f]/.test(c.branch),
  );
  requireRule(/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(c.url));
  requireRule(
    typeof c.token === "string" && c.token.length >= 16 && !/\s/.test(c.token),
  );
}

function equal(a, b) {
  if (typeof b !== "string") return false;
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function requireInstallation(c) {
  requireRule(
    Number.isSafeInteger(c.installationId) && c.installationId > 0,
    "INSTALLATION_REQUIRED",
  );
}

export function signingKey(c) {
  requireRule(
    typeof c.secret === "string" && c.secret.length >= 32,
    "NO_SIGNING_SECRET",
  );
  if (c.provider === "github") {
    requireInstallation(c);
    return c.secret;
  }
  requireRule(/^whsec_[A-Za-z0-9+/]+=*$/.test(c.secret), "NO_SIGNING_SECRET");
  const key = Buffer.from(c.secret.slice(6), "base64");
  requireRule(key.length >= 24, "NO_SIGNING_SECRET");
  return key;
}

// A delivery can trigger reconciliation, never supply an authoritative SHA,
// URL, route, repository, status or operation.
export function verifyDelivery(c, headers, body, now = Date.now()) {
  const key = signingKey(c);
  const gh = c.provider === "github";
  if (gh) {
    const mac = createHmac("sha256", key).update(body).digest("hex");
    requireRule(
      equal("sha256=" + mac, headers["x-hub-signature-256"]),
      "BAD_SIGNATURE",
    );
  } else {
    const id = headers["webhook-id"],
      time = headers["webhook-timestamp"];
    requireRule(
      /^[\w-]{1,128}$/.test(id ?? "") &&
        /^\d{10}$/.test(time) &&
        Math.abs(now / 1000 - Number(time)) <= 300,
      "INVALID_DELIVERY",
    );
    const mac = createHmac("sha256", key)
      .update(id + "." + time + ".")
      .update(body)
      .digest("base64");
    requireRule(
      (headers["webhook-signature"] ?? "")
        .split(" ")
        .some((s) => equal("v1," + mac, s)),
      "BAD_SIGNATURE",
    );
  }
  const event = JSON.parse(body.toString("utf8"));
  requireRule(
    gh
      ? headers["x-github-event"] === "pull_request" &&
          event.installation?.id === c.installationId &&
          ["opened", "reopened", "synchronize", "closed"].includes(
            event.action,
          ) &&
          event.number === c.number &&
          event.pull_request?.base?.repo?.id === c.projectId &&
          event.pull_request?.head?.repo?.id === c.projectId &&
          event.repository?.id === c.projectId &&
          event.repository.full_name === c.repo &&
          event.pull_request?.number === c.number
      : event.object_kind === "merge_request" &&
          event.project?.id === c.projectId &&
          event.project.path_with_namespace === c.repo &&
          event.object_attributes?.iid === c.number,
    "UNRELATED_EVENT",
  );
  // GitHub's delivery ID is unsigned. Deduplicate the signed bytes instead.
  return createHash("sha256").update(body).digest("hex");
}

function commentCount(header, prior) {
  if (header === null) return prior;
  const n = Number(header);
  requireRule(
    Number.isSafeInteger(n) &&
      n >= 0 &&
      header === String(n) &&
      (prior === undefined || n === prior),
    "BAD_COMMENTS",
  );
  return n;
}

function commentLinks(header, page, c) {
  const links = new Map();
  if (header === null) return links;
  // GitLab echoes the route parameters and default activity filter in Link.
  // Accept only the requested project, MR and complete, stable notes order.
  const expected = new Map([["per_page", "100"]]);
  if (c.provider === "gitlab") {
    expected.set("id", String(c.projectId));
    expected.set("noteable_id", String(c.number));
    expected.set("activity_filter", "all_notes");
    expected.set("order_by", "created_at");
    expected.set("sort", "asc");
  }
  // Both list endpoints use numbered pages. Accept only their pagination
  // relations. Extract page numbers, never a destination for credentials.
  for (const part of header.split(",")) {
    const match = /^<([^<>\s]+)>\s*;\s*rel\s*=\s*(?:"(\w+)"|(\w+))$/i.exec(
      part.trim(),
    );
    requireRule(match && URL.canParse(match[1]), "BAD_COMMENTS");
    const rel = (match[2] ?? match[3]).toLowerCase();
    const query = new URL(match[1]).searchParams;
    const values = query.getAll("page");
    const number = Number(values[0]);
    requireRule(
      !links.has(rel) &&
        values.length === 1 &&
        Number.isSafeInteger(number) &&
        number > 0 &&
        values[0] === String(number) &&
        [...query].every(
          ([key, value]) =>
            key === "page" ||
            (expected.get(key) === value && query.getAll(key).length === 1),
        ) &&
        ((rel === "next" && number === page + 1) ||
          (rel === "prev" && number === page - 1) ||
          (rel === "first" && number === 1) ||
          (rel === "last" && number >= page)),
      "BAD_COMMENTS",
    );
    links.set(rel, number);
  }
  return links;
}

// Construct once per owner config. Each new reconciliation, including a
// poll, rechecks this token's scope after webhook admission and deduplication.
// Only the trusted issuer can attest the token's installation and permissions.
export function reviewJob(binding, send = fetch, readBinding) {
  validateBinding(binding);
  if (binding.provider === "github") requireInstallation(binding);
  return async () => {
    // Pin one token for both the scope check and all work on this delivery.
    // A listener must never adopt a new generation, signer or destination.
    const current = readBinding ? readBinding() : binding;
    const c = { ...binding, token: current.token };
    requireRule(isDeepStrictEqual(current, c), "BINDING_CONFLICT");
    const api = provider(c, send);
    if (c.provider !== "github") return api;
    const response = await send(
      "https://api.github.com/installation/repositories?per_page=2",
      {
        method: "GET",
        headers: githubHeaders(c),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (
      response.status !== 200 ||
      response.headers.has("link") ||
      response.headers.has("content-range")
    ) {
      await response.body?.cancel();
      throw Error("INSTALLATION_UNVERIFIED");
    }
    const scope = await response.json();
    requireRule(
      scope?.total_count === 1 &&
        Array.isArray(scope.repositories) &&
        scope.repositories.length === 1 &&
        scope.repositories[0]?.id === c.projectId &&
        scope.repositories[0].full_name === c.repo,
      "INSTALLATION_UNVERIFIED",
    );
    return api;
  };
}

function githubHeaders(c) {
  return {
    Authorization: "Bearer " + c.token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
  };
}

export function provider(c, send = fetch) {
  validateBinding(c);
  const gh = c.provider === "github";
  const base = gh
    ? "https://api.github.com/repos/" + c.repo
    : "https://gitlab.com/api/v4/projects/" + c.projectId;
  const requestPath = gh ? "/pulls/" + c.number : "/merge_requests/" + c.number;
  const comments = gh
    ? "/issues/" + c.number + "/comments"
    : requestPath + "/notes";
  const marker =
    "<!-- preview:" + c.provider + ":" + c.projectId + ":" + c.number + " -->";
  async function request(path, method = "GET", body) {
    const response = await send(base + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Content-Type": "application/json",
        ...(gh ? githubHeaders(c) : { "PRIVATE-TOKEN": c.token }),
      },
      body: body === undefined ? undefined : JSON.stringify({ body }),
    });
    requireRule(response.ok, "PROVIDER_" + response.status);
    return {
      value: await response.json(),
      headers: response.headers,
      status: response.status,
    };
  }
  async function read() {
    const { value: r } = await request(requestPath);
    requireRule(
      gh
        ? r.number === c.number &&
            r.base?.repo?.id === c.projectId &&
            r.base.repo.full_name === c.repo
        : r.iid === c.number && r.target_project_id === c.projectId,
      "UNRELATED_REQUEST",
    );
    const closed = gh
      ? r.state === "closed"
      : ["closed", "merged"].includes(r.state);
    requireRule(
      closed || r.state === (gh ? "open" : "opened"),
      "UNKNOWN_STATE",
    );
    if (closed) return { closed };
    const allowed = gh
      ? r.head?.repo?.id === c.projectId && r.head.ref === c.branch
      : r.source_project_id === c.projectId && r.source_branch === c.branch;
    requireRule(allowed, "FORK_OR_BRANCH_MISMATCH");
    const head = gh ? r.head.sha : r.sha;
    requireRule(/^[a-f0-9]{40}$/.test(head), "BAD_HEAD");
    return { closed, head };
  }
  async function findNote() {
    const seen = new Set();
    let own,
      totalPages,
      total,
      expected = false;
    for (let page = 1; page <= 20; page++) {
      const {
        value: list,
        headers: h,
        status,
      } = await request(
        comments +
          "?per_page=100&page=" +
          page +
          (gh ? "" : "&order_by=created_at&sort=asc"),
      );
      // A partial page cannot prove absence, uniqueness or withdrawal.
      // Always construct the next URL locally. Never forward bot credentials
      // to a URL taken from a pagination header.
      const links = commentLinks(h.get("link"), page, c);
      const next = h.get("x-next-page");
      total = commentCount(h.get("x-total"), total);
      totalPages = commentCount(h.get("x-total-pages"), totalPages);
      totalPages ??= links.get("last");
      const more = Boolean(next || links.has("next") || page < totalPages);
      requireRule(
        status === 200 &&
          Array.isArray(list) &&
          list.length <= 100 &&
          (!expected || more || list.length > 0) &&
          !h.has("content-range") &&
          (!h.has("x-per-page") || h.get("x-per-page") === "100") &&
          (!h.has("x-prev-page") ||
            h.get("x-prev-page") === (page === 1 ? "" : String(page - 1))) &&
          (!next || next === String(page + 1)) &&
          (!links.has("last") || links.get("last") === totalPages) &&
          (next !== "" || !more) &&
          (totalPages === undefined ||
            (totalPages === 0 && page === 1 && !list.length && !more) ||
            (more ? page < totalPages : page === totalPages)) &&
          (!h.has("x-page") || h.get("x-page") === String(page)),
        "BAD_COMMENTS",
      );
      for (const item of list) {
        requireRule(
          Number.isSafeInteger(item?.id) && item.id > 0 && !seen.has(item.id),
          "BAD_COMMENTS",
        );
        seen.add(item.id);
        if (
          (gh ? item.user : item.author)?.id !== c.botId ||
          !item.body?.includes(marker)
        )
          continue;
        requireRule(!own, "COMMENT_CONFLICT");
        own = item;
      }
      const probe =
        list.length === 100 &&
        totalPages === undefined &&
        next === null &&
        seen.size !== total;
      if (total !== undefined)
        requireRule(
          more || probe ? seen.size < total : seen.size === total,
          "BAD_COMMENTS",
        );
      requireRule(seen.size < 2000, "COMMENT_PAGE_LIMIT");
      if (!more && !probe) break;
      expected = more;
      requireRule(page < 20, "COMMENT_PAGE_LIMIT");
    }
    return own;
  }
  async function upsert(message, recheck = () => {}, withdraw = false, proof) {
    const end = "<!-- /preview -->";
    let body = marker + "\n" + message + "\n" + end;
    const own = await findNote();
    if (proof) {
      // Never replace a removed or edited note with a fresh success receipt.
      if (proof.id != null)
        requireRule(own?.id === proof.id, "COMMENT_CONFLICT");
      else if (!own) {
        if ((withdraw || proof.verified) && proof.id === undefined) {
          recheck();
          return null;
        }
        requireRule(
          proof.create && proof.id === undefined,
          "UNCONFIRMED_COMMENT",
        );
      }
      if (own && proof.id == null) proof.remember(own.id);
    }
    if (own) {
      const before = own.body;
      const offset = before.indexOf(marker);
      const section = before.slice(offset + marker.length);
      const newline = section.startsWith("\r\n") ? "\r\n" : "\n";
      requireRule(
        offset >= 0 &&
          offset === before.lastIndexOf(marker) &&
          section.startsWith(newline),
        "COMMENT_CONFLICT",
      );
      const rest = section.slice(newline.length);
      const finish = rest.indexOf(end);
      let suffix;
      if (finish >= 0) {
        requireRule(finish === rest.lastIndexOf(end), "COMMENT_CONFLICT");
        // Keep the editor’s line endings without rewriting surrounding prose.
        if (newline === "\r\n") body = body.replaceAll("\n", newline);
        suffix = rest.slice(finish + end.length);
      } else {
        // Migrate only an exact legacy generated section. An edited or
        // ambiguous old comment is left intact for owner inspection.
        const legacy =
          /^(?:Private preview suspended after review closure\.|(?:Preview suspended\. The revision or worktree no longer matches\.|Private preview unavailable\.|(?:Committed static snapshot at [0-9a-f]{40}|Mutable worktree \(local HEAD [0-9a-f]{40}\)\. May include uncommitted changes\. Ineligible for revision approval\.)\n\n\[Private preview\]\(https:\/\/[a-z0-9.-]+\) · Remote health unverified · expires [0-9T:.Z-]+)\n\nReview head [0-9a-f]{40}\. Recheck the head before accepting\. Prior approvals do not transfer\.)/.exec(
            rest,
          );
        requireRule(newline === "\n" && legacy, "COMMENT_CONFLICT");
        suffix = rest.slice(legacy[0].length);
      }
      body = before.slice(0, offset) + body + suffix;
    }
    recheck();
    if (own?.body === body) return own.id;
    const path = own
      ? (gh ? "/issues/comments/" : comments + "/") + own.id
      : comments;
    if (!own && proof) proof.start();
    const { value: updated } = await request(
      path,
      own ? (gh ? "PATCH" : "PUT") : "POST",
      body,
    );
    requireRule(
      (gh ? updated.user : updated.author)?.id === c.botId &&
        updated.body === body &&
        Number.isSafeInteger(updated.id) &&
        (!own || updated.id === own.id),
      "UNCONFIRMED_COMMENT",
    );
    if (proof && !own) proof.remember(updated.id);
    if (withdraw) {
      // A successful PATCH/PUT response can precede a failed or stale read.
      // Re-read the unique bot-authored section on the same review.
      const persisted = await findNote();
      requireRule(
        persisted?.id === updated.id && persisted.body === body,
        "UNCONFIRMED_COMMENT",
      );
    } else {
      // A stop can land while the provider writes the link. Preserve the
      // note ID above for recovery before rejecting a stale acknowledgement.
      recheck();
    }
    return updated.id;
  }
  return { read, upsert };
}
