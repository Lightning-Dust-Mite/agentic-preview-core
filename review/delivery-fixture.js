import { createHmac, randomBytes } from "node:crypto";

const key = randomBytes(32);

export function signedDelivery(config, action) {
  const gh = config.provider === "github";
  const { projectId: id, repo, number } = config;
  const project = { id, full_name: repo, path_with_namespace: repo };

  const secret = gh ? key.toString("hex") : "whsec_" + key.toString("base64");
  const body = Buffer.from(
    JSON.stringify(
      gh
        ? {
            action,
            number,
            installation: { id: 7 },
            repository: project,
            pull_request: {
              number,
              base: { repo: project },
              head: { repo: project, sha: config.head },
            },
          }
        : {
            project,
            object_kind: "merge_request",
            object_attributes: {
              iid: number,
              action,
              last_commit: { id: config.head },
            },
          },
    ),
  );
  const now = Date.now(),
    time = String(Math.floor(now / 1000));
  const headers = gh
    ? {
        "x-github-event": "pull_request",
        "x-hub-signature-256":
          "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
      }
    : {
        "webhook-id": "msg-test",
        "webhook-timestamp": time,
        "webhook-signature":
          "v1," +
          createHmac("sha256", key)
            .update("msg-test." + time + ".")
            .update(body)
            .digest("base64"),
      };
  const binding = { ...config, secret, installationId: 7 };
  return { binding, headers, body, now };
}
