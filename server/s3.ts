import { hash } from "../shared/backup";

export type StorageEnv = {
  B2_BUCKET: string;
  B2_REGION: string;
  B2_KEY_ID: string;
  B2_APPLICATION_KEY: string;
  OBJECTS?: Pick<Fetcher, "fetch">;
};
const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
async function sign(key: BufferSource, value: string) {
  const hmac = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", hmac, encoder.encode(value));
}
type Operation = {
  method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE";
  uploadId?: string;
  part?: number;
  range?: string;
  body?: ArrayBuffer | string;
  verifiedHash?: string;
  identity?: string;
};
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// The caller supplies a catalog key, never a destination or a browser header set.
export async function s3(env: StorageEnv, file: string, op: Operation) {
  const {
    B2_REGION: region,
    B2_BUCKET: bucket,
    B2_KEY_ID: id,
    B2_APPLICATION_KEY: secret,
  } = env;
  if (
    !id ||
    !secret ||
    !/^us-west-\d{3}$/.test(region) ||
    !/^[a-z0-9][a-z0-9-]{4,48}[a-z0-9]$/.test(bucket) ||
    !/^[a-z0-9-]+\.(jpg|mp4|png|mov|heic|heif|webp)$/.test(file)
  )
    throw Error("invalid storage configuration");
  const { method, uploadId, part, body } = op;
  if (method === "DELETE" && !uploadId) throw Error("missing multipart id");
  if (
    part !== undefined &&
    (!uploadId || !Number.isInteger(part) || part < 1 || part > 10000)
  )
    throw Error("invalid part");
  const query = uploadId
    ? `${part ? `partNumber=${part}&` : ""}uploadId=${encode(uploadId)}`
    : method === "POST"
      ? "uploads="
      : "";
  const host = env.OBJECTS ? "mock.invalid" : `s3.${region}.backblazeb2.com`;
  const path = `/${bucket}/photo-backup/v1/${file}`;
  const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = date.slice(0, 8);
  const payload =
    op.verifiedHash ??
    (await hash(
      body instanceof ArrayBuffer ? body : encoder.encode(body ?? "").buffer,
    ));
  const values: Record<string, string> = {
    host,
    "x-amz-date": date,
    "x-amz-content-sha256": payload,
  };
  if (op.identity) values["x-amz-meta-identity"] = op.identity;
  if (op.range) values.range = op.range;
  const names = Object.keys(values).sort();
  const list = names.join(";");
  const canonical = [
    method,
    path,
    query,
    names.map((k) => `${k}:${values[k]}\n`).join(""),
    list,
    payload,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const digest = await hash(encoder.encode(canonical).buffer);
  const key = await sign(
    await sign(
      await sign(await sign(encoder.encode(`AWS4${secret}`), day), region),
      "s3",
    ),
    "aws4_request",
  );
  const signature = hex(
    await sign(key, ["AWS4-HMAC-SHA256", date, scope, digest].join("\n")),
  );
  const headers = new Headers(values);
  headers.set(
    "Authorization",
    `AWS4-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${list}, Signature=${signature}`,
  );
  const request = new Request(
    `https://${host}${path}${query ? `?${query}` : ""}`,
    { method, headers, body, redirect: "manual" },
  );
  return env.OBJECTS ? env.OBJECTS.fetch(request) : fetch(request);
}

export async function present(
  env: StorageEnv,
  file: string,
  identity: string,
  size: number,
) {
  const res = await s3(env, file, { method: "HEAD" });
  if (res.status === 404) return false;
  if (
    res.status !== 200 ||
    res.headers.get("x-amz-meta-identity") !== identity ||
    res.headers.get("content-length") !== String(size)
  )
    throw Error("unverified object");
  return true;
}
