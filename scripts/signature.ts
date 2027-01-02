// ローカルのサービスバインディング用の独立した検証器。認証情報は 1 回の実行中だけ有効。
import { createHash, createHmac, randomUUID } from "node:crypto";
export const bindings = {
  B2_KEY_ID: randomUUID(),
  B2_APPLICATION_KEY: randomUUID(),
  B2_REGION: "us-west-004",
  B2_BUCKET: "local-fixtures",
};
export async function verified(request: import("miniflare").Request) {
  const url = new URL(request.url);
  const h = request.headers;
  const date = h.get("x-amz-date");
  const payload = createHash("sha256")
    .update(Buffer.from(await request.clone().arrayBuffer()))
    .digest("hex");
  if (
    payload !== h.get("x-amz-content-sha256") ||
    !date ||
    url.host !== "mock.invalid" ||
    !(
      url.pathname.startsWith("/local-fixtures/photo-backup/v1/") ||
      (url.pathname === "/local-fixtures/" &&
        url.searchParams.has("versions") &&
        /^photo-backup\/v1\/[0-9a-f-]{36}$/.test(
          url.searchParams.get("prefix") ?? "",
        ))
    )
  )
    return false;
  const keys = [
    "host",
    "range",
    "x-amz-content-sha256",
    "x-amz-date",
    "x-amz-meta-identity",
  ].filter((k) => k === "host" || h.has(k));
  const headers = keys
    .map((k) => `${k}:${k === "host" ? url.host : h.get(k)}`)
    .join("\n");
  const names = keys.join(";");
  const query = [...url.searchParams]
    .sort()
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  const canonical = [
    request.method,
    url.pathname,
    query,
    headers,
    "",
    names,
    payload,
  ].join("\n");
  const algorithm = "AWS4-HMAC-SHA256";
  const scope = [date.slice(0, 8), bindings.B2_REGION, "s3", "aws4_request"];
  let key = Buffer.from(`AWS4${bindings.B2_APPLICATION_KEY}`);
  for (const field of scope)
    key = createHmac("sha256", key).update(field).digest();
  const string = [
    algorithm,
    date,
    scope.join("/"),
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n");
  const signature = createHmac("sha256", key).update(string).digest("hex");
  return (
    h.get("authorization") ===
    `${algorithm} Credential=${bindings.B2_KEY_ID}/${scope.join("/")}, SignedHeaders=${names}, Signature=${signature}`
  );
}
