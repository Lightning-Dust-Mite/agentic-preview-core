// Only the managed Pages grant can opt in. The tunnel never carries ambient
// Cookie or Set-Cookie headers. All accepted wire values are ASCII.
const namePattern = /^(?:__Host-|__Secure-)?([A-Za-z][A-Za-z0-9_.-]{0,63})$/;
const privileged =
  /^(?:cf|cloudflare|access|peekfinch|preview|pf(?:[._-]|$)|host-|secure-|http-|control)/i;
const octets = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
function check(ok) {
  if (!ok) throw Error("APP_COOKIE_DENIED");
}
function pair(text, names, used) {
  const i = text.indexOf("=");
  const name = text.slice(0, i);
  check(
    i > 0 &&
      names.includes(name) &&
      !used.has(name) &&
      octets.test(text.slice(i + 1)),
  );
  used.add(name);
}

export function appRequest(req, names) {
  const h = req.headers;
  const value = h["x-preview-app-cookie"];
  if (names === undefined) {
    check(value === undefined);
    return;
  }
  check(
    ["GET", "POST"].includes(req.method) &&
      ![
        "upgrade",
        "range",
        "if-match",
        "if-range",
        "if-none-match",
        "if-modified-since",
        "if-unmodified-since",
        "last-event-id",
      ].some((k) => h[k] !== undefined) &&
      !/text\/event-stream/i.test(h.accept ?? "") &&
      Array.isArray(names) &&
      names.length > 0 &&
      names.length <= 8,
  );
  const seen = new Set();
  for (const name of names) {
    const match = typeof name === "string" && namePattern.exec(name);
    check(match && !privileged.test(match[1]) && !seen.has(name.toLowerCase()));
    seen.add(name.toLowerCase());
  }
  if (value !== undefined) {
    check(
      req.headersDistinct?.["x-preview-app-cookie"]?.length === 1 &&
        typeof value === "string" &&
        value.length <= 4096,
    );
    const used = new Set();
    for (const item of value.split("; ")) pair(item, names, used);
  }
  return { names, value };
}

// Canonicalize only root-scoped session cookies. Reject attributes whose
// removal might widen the application's intended lifetime or scope.
export function appResponse(r, names, path) {
  const values = r.headers["set-cookie"];
  if (
    !values ||
    r.statusCode < 200 ||
    r.statusCode >= 300 ||
    r.statusCode === 206 ||
    r.headers["content-range"] !== undefined ||
    /text\/event-stream/i.test(r.headers["content-type"] ?? "")
  )
    return;
  const used = new Set(),
    output = [];
  for (const raw of values) {
    const [text, ...attrs] = raw.split(";");
    if (!names.includes(text.split("=", 1)[0])) continue;
    check(raw.length <= 4096 && /^[ -~]+$/.test(raw));
    pair(text, names, used);
    const seen = new Set();
    for (const item of attrs) {
      const attr = item.trim().toLowerCase();
      const field = attr.split("=", 1)[0];
      check(
        !seen.has(field) &&
          [
            "path=/",
            "secure",
            "httponly",
            "samesite=lax",
            "samesite=strict",
            "max-age=0",
            "expires=thu, 01 jan 1970 00:00:00 gmt",
          ].includes(attr),
      );
      seen.add(field);
    }
    check(
      seen.has("path") ||
        (!text.startsWith("__Host-") &&
          path.split("?", 1)[0].lastIndexOf("/") === 0),
    );
    const clear = seen.has("max-age") || seen.has("expires");
    output.push(
      text +
        "; Path=/; Secure; HttpOnly; SameSite=Strict" +
        (clear ? "; Max-Age=0" : ""),
    );
  }
  if (!output.length) return;
  const result = JSON.stringify(output);
  check(result.length <= 4096);
  return result;
}
