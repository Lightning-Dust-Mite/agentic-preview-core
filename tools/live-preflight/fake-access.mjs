// LOCAL_SYNTHETIC: preload (node --import) that answers the Access certs fetch with a LOCAL public JWK so the REAL gateway code verifies locally minted JWTs. Not Cloudflare.
const jwks = process.env.PF_JWKS_FILE && (await import("node:fs")).readFileSync(process.env.PF_JWKS_FILE, "utf8");
const real = globalThis.fetch;
globalThis.fetch = (u, o) => String(u).endsWith("/cdn-cgi/access/certs") && jwks ? Promise.resolve(new Response(jwks, { headers: { "content-type": "application/json" } })) : real(u, o);
