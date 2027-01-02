import { block, hash, maxFile } from "../shared/backup";
import { storage, uuid } from "./config";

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
  versions?: boolean;
  versionId?: string;
  part?: number;
  marker?: number;
  range?: string;
  playback?: boolean;
  body?: ArrayBuffer | string;
  verifiedHash?: string;
  identity?: string;
};
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// 呼び出し側は目録のキーを渡す。送信先やブラウザのヘッダー一式は渡さない。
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
    !storage(bucket, region) ||
    !/^[a-z0-9-]+\.(jpg|mp4|png|mov|heic|heif|webp)$/.test(file)
  )
    throw Error("invalid storage configuration");
  const { method, uploadId, part, body } = op;
  if (op.versions && (method !== "GET" || uploadId))
    throw Error("invalid listing");
  if (
    op.versionId !== undefined &&
    (method !== "DELETE" || uploadId || !validVersion(op.versionId))
  )
    throw Error("invalid version");
  if (method === "DELETE" && !uploadId && !op.versionId)
    throw Error("missing multipart id");
  if (
    part !== undefined &&
    (!uploadId || !Number.isInteger(part) || part < 1 || part > 10000)
  )
    throw Error("invalid part");
  const marker = op.marker;
  if (
    marker !== undefined &&
    (method !== "GET" ||
      !uploadId ||
      !Number.isInteger(marker) ||
      marker < 0 ||
      marker >= Math.ceil(maxFile / block))
  )
    throw Error("invalid marker");
  const query = op.versions
    ? `max-keys=12&prefix=${encode(`photo-backup/v1/${file.split(".")[0]}`)}&versions=`
    : op.versionId
      ? `versionId=${encode(op.versionId)}`
      : marker !== undefined
        ? `max-parts=1000&${marker ? `part-number-marker=${marker}&` : ""}uploadId=${encode(uploadId as string)}`
        : uploadId
          ? `${part ? `partNumber=${part}&` : ""}uploadId=${encode(uploadId)}`
          : method === "POST"
            ? "uploads="
            : "";
  const host = env.OBJECTS ? "mock.invalid" : `s3.${region}.backblazeb2.com`;
  const path = op.versions
    ? `/${bucket}/`
    : `/${bucket}/photo-backup/v1/${file}`;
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
  if (op.playback) headers.set("Accept-Encoding", "identity");
  const request = new Request(
    `https://${host}${path}${query ? `?${query}` : ""}`,
    {
      method,
      headers,
      body,
      redirect: "manual",
      cache: op.playback ? "no-store" : undefined,
    },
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

// ListParts を参照するのは UploadPart の応答から成否を判断できないときだけ。
// 不透明な ETag から内容のダイジェストを推測したり、不完全なページを公開したりしない。
function field(xml: string, name: string) {
  const pair = xml.split(`<${name}>`);
  if (pair.length !== 2) throw Error("missing or duplicate field");
  const end = pair[1].indexOf(`</${name}>`);
  if (end < 0 || pair[1].slice(0, end).includes("<"))
    throw Error("invalid field");
  return pair[1]
    .slice(0, end)
    .trim()
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"');
}

export async function checkParts(
  env: StorageEnv,
  file: string,
  uploadId: string,
  confirmed: readonly string[],
  lastSize: number,
) {
  const target = confirmed.length + 1;
  if (target > Math.ceil(maxFile / block) || lastSize < 1 || lastSize > block)
    throw Error("invalid manifest");
  let marker = 0;
  for (let page = 0; page < 4; page++) {
    const res = await s3(env, file, { method: "GET", uploadId, marker });
    if (res.status !== 200) throw Error("parts unavailable");
    const xml = (await res.text()).trim();
    if (
      !/^(?:<\?xml[^>]*>\s*)?<ListPartsResult(?:\s[^>]*)?>/.test(xml) ||
      !xml.endsWith("</ListPartsResult>") ||
      field(xml, "Bucket") !== env.B2_BUCKET ||
      field(xml, "Key") !== `photo-backup/v1/${file}` ||
      field(xml, "UploadId") !== uploadId ||
      field(xml, "PartNumberMarker") !== String(marker)
    )
      throw Error("unexpected parts");
    const parts = xml.split("<Part>").slice(1);
    if (parts.length > 1000 || parts.length !== xml.split("</Part>").length - 1)
      throw Error("bad part count");
    let seen = marker;
    for (const item of parts) {
      const end = item.indexOf("</Part>");
      if (end < 0) throw Error("incomplete part");
      const part = item.slice(0, end);
      const tag = field(part, "ETag");
      seen++;
      if (
        seen > target ||
        field(part, "PartNumber") !== String(seen) ||
        field(part, "Size") !== String(seen === target ? lastSize : block) ||
        !/^"[a-zA-Z0-9-]+"$/.test(tag) ||
        (seen < target && confirmed[seen - 1] !== tag)
      )
        throw Error("part mismatch");
    }
    const more = field(xml, "IsTruncated");
    if (more === "false") {
      if (seen < confirmed.length) throw Error("missing confirmed part");
      return;
    }
    if (
      more !== "true" ||
      seen <= marker ||
      seen >= target ||
      field(xml, "NextPartNumberMarker") !== String(seen)
    )
      throw Error("bad marker");
    marker = seen;
  }
  throw Error("too many pages");
}

// 目録の UUID だけで対象を絞り、完全一致する原本と縮小画像だけを扱う。
function validVersion(id: string) {
  return id !== "null" && /^[a-zA-Z0-9_.+=/-]{1,512}$/.test(id);
}

export async function versions(env: StorageEnv, file: string) {
  const id = file.split(".")[0];
  if (!uuid.test(id)) throw Error("invalid media");
  const response = await s3(env, file, { method: "GET", versions: true });
  if (response.status === 403) return null;
  if (response.status !== 200) throw Error("version listing failed");
  const xml = (await response.text()).trim();
  const prefix = `photo-backup/v1/${id}`;
  const truncated = field(xml, "IsTruncated");
  if (
    !/^(?:<\?xml[^>]*>\s*)?<ListVersionsResult(?:\s[^>]*)?>/.test(xml) ||
    !xml.endsWith("</ListVersionsResult>") ||
    field(xml, "Name") !== env.B2_BUCKET ||
    (xml.includes("<Prefix") && field(xml, "Prefix") !== prefix) ||
    !["true", "false"].includes(truncated)
  )
    throw Error("invalid version list");
  const found: { file: string; versionId: string }[] = [];
  const remaining = xml.replace(
    /<(Version|DeleteMarker)>(.*?)<\/\1>/gs,
    (_, tag: string, body: string) => {
      const key = field(body, "Key");
      const versionId = field(body, "VersionId");
      if (
        (key !== `photo-backup/v1/${file}` && key !== `${prefix}-thumb.jpg`) ||
        !validVersion(versionId) ||
        (tag === "Version" && !body.includes("<Size>"))
      )
        throw Error("unexpected version");
      found.push({ file: key.slice("photo-backup/v1/".length), versionId });
      return "";
    },
  );
  if (
    /<\/?(?:Version|DeleteMarker|Key|VersionId|CommonPrefixes)\b/.test(
      remaining,
    ) ||
    found.length > 12 ||
    (!found.length && truncated === "true")
  )
    throw Error("incomplete version list");
  return found;
}
