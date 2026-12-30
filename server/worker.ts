import { formats } from "../shared/backup";
import { members, storage, uuid } from "./config";
import { type Entry, interval } from "./library";
import { type StorageEnv, s3 } from "./s3";

export { Household } from "./household";

type Env = StorageEnv & {
  ASSETS: Fetcher;

  HOUSEHOLD: DurableObjectNamespace;
  AUD: string;
  SHARE_EPOCH?: string;
  MEMBERS: string | string[];
  SEED?: string;
};
function reply(status: number) {
  return new Response(null, { status });
}

async function serve(request: Request, env: Env, ctx: ExecutionContext) {
  const access = ctx.access;
  if (!access || !env.AUD || !access.aud) return reply(401);
  const local =
    env.AUD === "dev" &&
    new URL(request.url).hostname === "127.0.0.1" &&
    typeof env.OBJECTS?.fetch === "function";
  const ids =
    local && Array.isArray(env.MEMBERS)
      ? env.MEMBERS
      : members(typeof env.MEMBERS === "string" ? env.MEMBERS : "");
  if (ids?.length !== 2 || ids[0] === ids[1]) return reply(403);
  if (local) {
    if (access.aud !== env.AUD) return reply(401);
  } else {
    if (
      new URL(request.url).protocol !== "https:" ||
      env.SEED !== undefined ||
      env.OBJECTS !== undefined ||
      !env.SHARE_EPOCH ||
      !uuid.test(env.SHARE_EPOCH) ||
      !storage(env.B2_BUCKET, env.B2_REGION) ||
      !env.B2_KEY_ID?.trim() ||
      !env.B2_APPLICATION_KEY?.trim()
    )
      return reply(503);
    if (!/^[a-f0-9]{64}$/.test(access.aud)) return reply(401);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(access.aud),
    );
    if (
      "sha256:" +
        Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("") !==
      env.AUD
    )
      return reply(401);
  }
  const viewer = (await access.getIdentity().catch(() => undefined))?.user_uuid;
  if (!viewer) return reply(401);
  if (!ids.includes(viewer)) return reply(403);
  const slot = ids.indexOf(viewer) === 0 ? "a" : "b";
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/"))
    return request.method === "GET" ? env.ASSETS.fetch(request) : reply(405);
  const write = request.method !== "GET";
  if (write && url.pathname === "/api/media") return reply(405);
  if (
    write &&
    (request.headers.get("origin") !== url.origin ||
      request.headers.get("X-Photo-Member") !== slot)
  )
    return reply(403);
  const headersIn = new Headers({ "X-Owner": slot });
  if (env.SHARE_EPOCH) headersIn.set("X-Share-Epoch", env.SHARE_EPOCH);
  const length = request.headers.get("content-length");
  if (length !== null) headersIn.set("content-length", length);
  const stub = env.HOUSEHOLD.getByName(JSON.stringify(ids));
  const query = () =>
    stub.fetch(url, {
      method: request.method,
      headers: headersIn,
      body: request.body,
    });
  if (write) return query();
  if (url.pathname === "/api/media") {
    const list = await query();
    const response = new Response(list.body, list);
    response.headers.set("X-Photo-Member", slot);
    response.headers.set("X-Photo-Storage", local ? "local" : "b2");
    return response;
  }
  const match = /^\/api\/media\/([a-z0-9-]+)\/(thumb|original|download)$/.exec(
    url.pathname,
  );
  if (!match) return reply(404);
  const metadata = await query();
  if (!metadata.ok) return reply(metadata.status);
  const item: Entry = await metadata.json();
  const thumb = match[2] === "thumb";
  const size = thumb ? item.thumbnailBytes : item.bytes;
  if (!size) return reply(404);
  const mime = thumb
    ? "image/jpeg"
    : (item.type ?? (item.kind === "video" ? "video/mp4" : "image/jpeg"));
  const file = `${item.id + (thumb ? "-thumb" : "")}.${formats[mime]}`;
  const range = request.headers.get("Range");
  const part =
    range === null ? { start: 0, end: size - 1 } : interval(range, size);
  if (!part)
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  const { start, end } = part;
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": mime,
    "Content-Length": String(end - start + 1),
  });
  if (range !== null)
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  const title = item.title;
  const safeName =
    title.toLowerCase().endsWith(`.${formats[mime]}`) ||
    (mime === "image/jpeg" && /\.jpeg$/i.test(title))
      ? title
      : `${title}.${formats[mime]}`;
  if (match[2] === "download")
    headers.set(
      "Content-Disposition",
      `attachment; filename="${file}"${item.type ? `; filename*=UTF-8''${encodeURIComponent(safeName).replaceAll("'", "%27")}` : ""}`,
    );
  const status = range === null ? 200 : 206;
  const upstream = await s3(env, file, {
    method: "GET",
    range: range === null ? undefined : `bytes=${start}-${end}`,
  });
  if (
    upstream.status !== status ||
    (item.identity &&
      upstream.headers.get("x-amz-meta-identity") !== item.identity) ||
    !upstream.body ||
    upstream.headers.get("Content-Length") !== headers.get("Content-Length") ||
    upstream.headers.get("Content-Range") !== headers.get("Content-Range")
  )
    return reply(502);
  return new Response(upstream.body, { status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const result = await serve(request, env, ctx).catch(() => reply(502));
    const response = new Response(result.body, result);
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set(
      "Content-Security-Policy",
      "default-src 'self'; media-src 'self' blob:; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    );
    return response;
  },
} satisfies ExportedHandler<Env>;
