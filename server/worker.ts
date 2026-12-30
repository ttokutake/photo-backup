import { describe, type Entry, interval, visible } from "./library";

type Env = {
  ASSETS: Fetcher;
  OBJECTS: Fetcher;
  CATALOG: Entry[];
  AUD: string;
  MEMBERS: string[];
};
function reply(status: number) {
  return new Response(null, { status });
}

async function serve(request: Request, env: Env, ctx: ExecutionContext) {
  const access = ctx.access;
  if (!env.AUD || access?.aud !== env.AUD) return reply(401);
  const viewer = (await access.getIdentity().catch(() => undefined))?.user_uuid;
  if (!viewer) return reply(401);
  if (!env.MEMBERS?.includes(viewer)) return reply(403);
  if (request.method !== "GET") return reply(405);
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  const library = visible(env.CATALOG, viewer);
  if (url.pathname === "/api/media")
    return Response.json(library.map(describe));
  const match = /^\/api\/media\/([a-z0-9-]+)\/(thumb|original|download)$/.exec(
    url.pathname,
  );
  if (!match) return reply(404);
  const item = library.find((entry) => entry.id === match[1]);
  if (!item) return reply(404);
  const thumb = match[2] === "thumb";
  const size = thumb ? item.thumbnailBytes : item.bytes;
  const video = !thumb && item.kind === "video";
  const file = item.id + (thumb ? "-thumb" : "") + (video ? ".mp4" : ".jpg");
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
    "Content-Type": video ? "video/mp4" : "image/jpeg",
    "Content-Length": String(end - start + 1),
  });
  if (range !== null)
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  if (match[2] === "download")
    headers.set("Content-Disposition", `attachment; filename="${file}"`);
  const status = range === null ? 200 : 206;
  const upstream = await env.OBJECTS.fetch(new URL(`/${file}`, url), {
    headers: range === null ? {} : { Range: `bytes=${start}-${end}` },
  });
  if (
    upstream.status !== status ||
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
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    );
    return response;
  },
} satisfies ExportedHandler<Env>;
