import { assets } from "../.worker/assets";
import { formats, hash } from "../shared/backup";
import { address, allowedEmails, storage, uuid } from "./config";
import { type Entry, interval } from "./library";
import { type StorageEnv, s3 } from "./s3";

export { Household } from "./household";

type Env = StorageEnv & {
  HOUSEHOLD: DurableObjectNamespace;
  AUD: string;
  SHARE_EPOCH?: string;
  ACCESS_ALLOWED_EMAILS_JSON: string;
  SEED?: string;
};
function reply(status: number) {
  return new Response(null, { status });
}

const revalidate = "private, no-cache, must-revalidate";
function matches(request: Request, etag: string) {
  return request.headers
    .get("If-None-Match")
    ?.split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""));
}

function shell(request: Request, url: URL) {
  const file = assets.get(url.pathname);
  if (!file || url.search) return reply(404);
  if (request.method !== "GET" && request.method !== "HEAD") return reply(405);
  if (request.headers.has("Range")) return reply(416);
  const headers = {
    "Content-Type": file.type,
    ETag: file.etag,
    "Cache-Control": revalidate,
  };
  if (
    request.headers.get("If-None-Match")?.trim() === "*" ||
    matches(request, file.etag)
  )
    return new Response(null, { status: 304, headers });
  const body =
    request.method === "HEAD"
      ? null
      : file.type === "image/png"
        ? Uint8Array.from(atob(file.body), (c) => c.charCodeAt(0))
        : file.body;
  return new Response(body, { headers });
}

async function serve(request: Request, env: Env, ctx: ExecutionContext) {
  const access = ctx.access;
  if (!access || !env.AUD || !access.aud) return reply(401);
  const local =
    env.AUD === "dev" &&
    new URL(request.url).hostname === "127.0.0.1" &&
    typeof env.OBJECTS?.fetch === "function";
  const emails = allowedEmails(env.ACCESS_ALLOWED_EMAILS_JSON);
  if (!emails) return reply(403);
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
    if (
      `sha256:${await hash(new TextEncoder().encode(access.aud).buffer)}` !==
      env.AUD
    )
      return reply(401);
  }
  const identity = await access.getIdentity().catch(() => undefined);
  const viewer = address(identity?.email);
  if (!viewer) return reply(401);
  if (!emails.includes(viewer)) return reply(403);
  const account = identity?.user_uuid?.toLowerCase();
  if (!account || !uuid.test(account) || /^0{8}(-0{4}){3}-0{12}$/.test(account))
    return reply(401);
  const slot = emails[0] === viewer ? "a" : "b";
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return shell(request, url);
  const write = request.method !== "GET";
  if (write && url.pathname === "/api/media") return reply(405);
  if (
    write &&
    (request.headers.get("origin") !== url.origin ||
      request.headers.get("X-Photo-Member") !== slot)
  )
    return reply(403);
  const digest = (values: string[]) =>
    hash(new TextEncoder().encode(JSON.stringify(values)).buffer);
  const [catalog, subject] = await Promise.all([
    digest(["photo-catalog-v1", env.AUD, ...emails]),
    digest(["photo-account-v1", env.AUD, account]),
  ]);
  const headersIn = new Headers({ "X-Owner": slot, "X-Subject": subject });
  const generation = request.headers.get("X-Photo-Generation");
  if (write && generation !== null)
    headersIn.set("X-Photo-Generation", generation);
  if (env.SHARE_EPOCH) headersIn.set("X-Share-Epoch", env.SHARE_EPOCH);
  const length = request.headers.get("content-length");
  if (length !== null) headersIn.set("content-length", length);
  const stub = env.HOUSEHOLD.getByName(catalog);
  const query = () =>
    stub.fetch(url, {
      method: request.method,
      headers: headersIn,
      body: request.body,
    });
  if (
    request.method === "DELETE" &&
    request.headers.has("X-Photo-Catalog-Id") &&
    request.headers.get("X-Photo-Catalog-Id") !== stub.id.toString()
  )
    return reply(403);
  if (write) return query();
  if (url.pathname === "/api/media") {
    const list = await query();
    const response = new Response(list.body, list);
    if (list.status === 200)
      response.headers.set("X-Photo-Catalog-Id", stub.id.toString());
    response.headers.set("X-Photo-Member", slot);
    response.headers.set("X-Photo-Storage", local ? "local" : "b2");
    return response;
  }
  const match = /^\/api\/media\/([a-z0-9-]+)\/(thumb|original|download)$/.exec(
    url.pathname,
  );
  if (!match) return reply(404);
  const viewerPhoto =
    match[2] === "original" &&
    generation !== null &&
    !request.headers.has("Range");
  if (
    viewerPhoto &&
    (!generation ||
      request.headers.get("X-Photo-Member") !== slot ||
      request.headers.get("X-Photo-Catalog-Id") !== stub.id.toString())
  )
    return reply(403);
  if (viewerPhoto) headersIn.set("X-Photo-Generation", generation);
  const metadata = await query();
  if (!metadata.ok) return reply(metadata.status);
  const item: Entry & { digest?: string } = await metadata.json();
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
  // 確定後は上書きしない。再登録は新しい UUID になる。認可済みの目録を
  // 照合した後、通常の縮小画像だけ端末の保存分を使えるようにする。
  const version = item.thumbnailVersion;
  if (
    thumb &&
    url.searchParams.has("v") &&
    url.searchParams.get("v") !== version
  )
    return reply(404);
  if (
    thumb &&
    range === null &&
    version &&
    /^[a-f0-9]{64}$/.test(version) &&
    item.id === match[1]
  ) {
    const etag =
      'W/"' +
      (await digest([
        "thumb-v2",
        stub.id.toString(),
        slot,
        subject,
        item.id,
        version,
        String(size),
      ])) +
      '"';
    const cache = { ETag: etag, "Cache-Control": revalidate };
    if (matches(request, etag))
      return new Response(null, { status: 304, headers: cache });
    headers.set("ETag", etag);
    headers.set("Cache-Control", revalidate);
  }
  // 原本の端末 HTTP キャッシュは使わない。毎回、現在の権限を照合してから版を判定する。
  const revision = item.identity ?? (local ? item.digest : undefined);
  if (
    viewerPhoto &&
    item.kind === "photo" &&
    item.id === match[1] &&
    revision
  ) {
    const etag =
      '"' +
      (await digest([
        "photo-v1",
        stub.id.toString(),
        slot,
        subject,
        generation,
        item.id,
        revision,
        mime,
        String(size),
      ])) +
      '"';
    if (request.headers.get("X-Photo-Version") === etag)
      return new Response(null, { status: 204, headers: { ETag: etag } });
    headers.set("ETag", etag);
  }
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
  const playback = item.kind === "video" && match[2] === "original";
  // 動画全体を要求された場合だけ、保管先からは通常 GET で取得する。
  // ブラウザーには要求どおりの 206 と Content-Range を返す。
  const whole = start === 0 && end === size - 1;
  const partial = range !== null && !(playback && whole);
  const upstream = await s3(env, file, {
    method: "GET",
    playback,
    range: partial ? `bytes=${start}-${end}` : undefined,
  }).catch(() => null);
  // MP4 の索引は末尾にもある。先頭と小さな末尾の一時障害に限り、
  // 再生中のブラウザーから認証・目録照合を経て同じ要求を一度だけやり直す。
  const tail = start > 0 && end === size - 1 && size - start <= 1024 * 1024;
  if (
    playback &&
    (start === 0 || tail) &&
    !url.search &&
    (!upstream ||
      (([408, 500, 502, 503, 504].includes(upstream.status) ||
        (start === 0 && upstream.status === 404)) &&
        !upstream.headers.has("Retry-After")))
  ) {
    await upstream?.body?.cancel().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 600));
    return new Response(null, {
      status: 307,
      headers: { Location: `${url.pathname}?retry=1` },
    });
  }
  const failed = (reason: string) => {
    void upstream?.body?.cancel().catch(() => {});
    const response = reply(502);
    if (playback) {
      const phase = whole
        ? "WHOLE"
        : start === 0
          ? "HEAD"
          : tail
            ? "TAIL"
            : "PART";
      response.headers.set("X-Photo-Read", `${phase}-${reason}`);
    }
    return response;
  };
  if (!upstream) return failed("TRANSPORT");
  if (upstream.status !== (partial ? 206 : 200)) {
    const known = [200, 206, 401, 403, 404, 408, 416, 429, 500, 502, 503, 504];
    return failed(
      known.includes(upstream.status)
        ? `STATUS-${upstream.status}`
        : "STATUS-OTHER",
    );
  }
  if (
    item.identity &&
    upstream.headers.get("x-amz-meta-identity") !== item.identity
  )
    return failed(
      upstream.headers.has("x-amz-meta-identity")
        ? "IDENTITY"
        : "MISSING-IDENTITY",
    );
  if (!upstream.body) return failed("BODY");
  if (
    playback &&
    (upstream.headers.get("Content-Encoding") ?? "identity").toLowerCase() !==
      "identity"
  )
    return failed("ENCODING");
  if (upstream.headers.get("Content-Length") !== headers.get("Content-Length"))
    return failed(
      upstream.headers.has("Content-Length") ? "LENGTH" : "MISSING-LENGTH",
    );
  if (
    upstream.headers.get("Content-Range") !==
    (partial ? headers.get("Content-Range") : null)
  )
    return failed(
      upstream.headers.has("Content-Range") ? "RANGE" : "MISSING-RANGE",
    );
  return new Response(upstream.body, { status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const result = await serve(request, env, ctx).catch(() => reply(502));
    const response = new Response(result.body, result);
    if (
      !response.headers.has("ETag") ||
      response.headers.get("Cache-Control") !== revalidate
    )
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
