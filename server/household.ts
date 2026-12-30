import { DurableObject } from "cloudflare:workers";
import {
  block,
  formats,
  hash,
  type Manifest,
  maxThumb,
  type Receipt,
} from "../shared/backup";
import { contentId, fits, matchesHeader, valid } from "./backup";
import { initialize } from "./db/schema";
import { describeMedia, type Entry } from "./library";

type Bindings = { SEED?: string; OBJECTS: Fetcher };
type Upload = { hashes: string[]; tags: string[]; uploadId?: string };
type Row = {
  id: string;
  data: string;
  recipient: string | null;
  ready: number;
  pending: string | null;
};
const empty = (status: number) => new Response(null, { status });
function item(row: Row): Entry {
  return { ...JSON.parse(row.data), recipient: row.recipient ?? undefined };
}
function receipt(row: Row) {
  return Response.json({
    id: row.id,
    complete: !!row.ready,
    next: row.pending ? JSON.parse(row.pending).tags.length : 0,
  } satisfies Receipt);
}
function sized(req: Request, max: number) {
  const n = req.headers.get("content-length");
  return n !== null && /^\d+$/.test(n) && Number(n) <= max;
}

export class Household extends DurableObject<Bindings> {
  private sql = this.ctx.storage.sql;
  private busy = new Set<string>();
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    initialize(this.sql);
    if (env.SEED) {
      for (const entry of JSON.parse(env.SEED)) {
        this.sql.exec(
          "INSERT OR IGNORE INTO media(id,owner,digest,recipient,reserved,ready,data) VALUES(?,?,?,?,?,1,?)",
          entry.id,
          entry.owner,
          entry.digest,
          entry.recipient ? `initial:${entry.recipient}` : null,
          entry.bytes + entry.thumbnailBytes,
          JSON.stringify(entry),
        );
      }
    }
  }
  async fetch(req: Request) {
    const url = new URL(req.url);
    const path = url.pathname;
    const owner = req.headers.get("X-Owner");
    if (owner !== "a" && owner !== "b") return empty(403);
    // A restored catalog must not reuse old grants. The generation lives outside SQLite.
    const epoch = req.headers.get("X-Share-Epoch");
    const grant = epoch ? `${epoch}:${owner}` : null;
    if (req.method === "GET") {
      if (path === "/api/media") {
        const cursor = url.searchParams.get("before") ?? "9999-12-31:z";
        if (!/^\d{4}-\d{2}-\d{2}:[a-z0-9-]{1,40}$/.test(cursor))
          return empty(400);
        const [date, id] = cursor.split(":");
        const rows = this.sql
          .exec<Row>(
            `SELECT data,recipient FROM media WHERE ready=1 AND (owner=? OR recipient=?)
           AND (json_extract(data,'$.date'),id)<(?,?) ORDER BY json_extract(data,'$.date') DESC,id DESC LIMIT 49`,
            owner,
            grant,
            date,
            id,
          )
          .toArray();
        const page = rows.slice(0, 48).map((row) => {
          const entry = item(row);
          if (!epoch || !entry.recipient?.startsWith(`${epoch}:`))
            delete entry.recipient;
          return describeMedia(entry, owner);
        });
        const headers = new Headers();
        const last = page.at(-1);
        if (rows.length > 48 && last)
          headers.set("X-Next", `${last.date}:${last.id}`);
        return Response.json(page, { headers });
      }
      const id = path.split("/")[3];
      const row = this.sql
        .exec<Row>(
          "SELECT data,recipient FROM media WHERE ready=1 AND id=? AND (owner=? OR recipient=?)",
          id,
          owner,
          grant,
        )
        .toArray()[0];
      return row ? Response.json(item(row)) : empty(404);
    }
    if (path === "/api/uploads" && req.method === "POST") {
      if (!sized(req, 160000)) return empty(413);
      const input = await req.json<Manifest>().catch(() => null);
      if (!input || !valid(input)) return empty(400);
      const digest = await contentId(input);
      // No await between the quota check and the unique reservation.
      const known = this.sql
        .exec<Row>(
          "SELECT id,ready,pending FROM media WHERE owner=? AND digest=?",
          owner,
          digest,
        )
        .toArray()[0];
      if (known) return receipt(known);
      const { used } = this.sql
        .exec<{ used: number }>("SELECT used FROM usage WHERE id=1")
        .one();
      if (!fits(used, input.bytes)) return empty(507);
      const id = crypto.randomUUID();
      const data: Entry = {
        id,
        owner,
        title: input.title,
        bytes: input.bytes,
        type: input.type,
        kind: input.type.startsWith("image/") ? "photo" : "video",
        thumbnailBytes: 0,
        date: new Date().toISOString().slice(0, 10),
      };
      this.sql.exec(
        "INSERT INTO media(id,owner,digest,reserved,ready,data,pending) VALUES(?,?,?,?,0,?,?)",
        id,
        owner,
        digest,
        input.bytes + maxThumb,
        JSON.stringify(data),
        JSON.stringify({ hashes: input.hashes, tags: [] }),
      );
      return Response.json({ id, next: 0, complete: false } satisfies Receipt);
    }
    const share = /^\/api\/media\/([a-z0-9-]+)\/share$/.exec(path);
    if (share && (req.method === "PUT" || req.method === "DELETE")) {
      if (req.method === "PUT" && !epoch) return empty(409);
      const result = this.sql
        .exec(
          "UPDATE media SET recipient=? WHERE id=? AND owner=? AND ready=1 RETURNING id",
          req.method === "DELETE"
            ? null
            : `${epoch}:${owner === "a" ? "b" : "a"}`,
          share[1],
          owner,
        )
        .toArray();
      return empty(result.length ? 204 : 404);
    }
    const match = /^\/api\/uploads\/([a-z0-9-]+)\/(\d+|finish)$/.exec(path);
    if (!match || req.method !== "PUT") return empty(405);
    const [, id, action] = match;
    const row = this.sql
      .exec<Row>("SELECT * FROM media WHERE id=? AND owner=?", id, owner)
      .toArray()[0];
    if (!row) return empty(404);
    if (row.ready) return action === "finish" ? receipt(row) : empty(409);
    if (this.busy.has(id)) return empty(409);
    if (this.busy.size >= 2) return empty(429);
    this.busy.add(id);
    try {
      return await this.write(req, url, row, action);
    } finally {
      this.busy.delete(id);
    }
  }
  private async write(req: Request, url: URL, row: Row, action: string) {
    const data = item(row);
    if (!data.type || !row.pending) return empty(409);
    const state: Upload = JSON.parse(row.pending);
    const id = data.id;
    const key = new URL(`/${id}.${formats[data.type]}`, url);
    const save = () =>
      this.sql.exec(
        "UPDATE media SET pending=? WHERE id=?",
        JSON.stringify(state),
        id,
      );
    const send = async (
      target: URL,
      method: string,
      body?: ArrayBuffer | string,
    ) => {
      const response = await this.env.OBJECTS.fetch(target, { method, body });
      if (!response.ok) throw Error("storage failed");
      return response;
    };
    const next = state.tags.length;
    const multiple = state.hashes.length > 1;
    if (action !== "finish") {
      if (Number(action) !== next || next >= state.hashes.length)
        return empty(409);
      const expected = Math.min(block, data.bytes - next * block);
      if (!sized(req, expected)) return empty(413);
      const bytes = await req.arrayBuffer();
      if (
        bytes.byteLength !== expected ||
        (next === 0 && !matchesHeader(data.type, bytes)) ||
        (await hash(bytes)) !== state.hashes[next]
      )
        return empty(422);
      if (multiple) {
        if (!state.uploadId) {
          const create = await send(new URL("?uploads", key), "POST");
          const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(
            await create.text(),
          )?.[1];
          if (!uploadId) throw Error("missing upload ID");
          state.uploadId = uploadId;
          save();
        }
        key.searchParams.set("uploadId", state.uploadId);
        key.searchParams.set("partNumber", String(next + 1));
      }
      const result = await send(key, "PUT", bytes);
      const tag = result.headers.get("etag");
      if (!tag || !/^"[a-zA-Z0-9-]+"$/.test(tag))
        throw Error("invalid part tag");
      state.tags.push(tag);
      save();
      return Response.json({
        id,
        next: next + 1,
        complete: false,
      } satisfies Receipt);
    }
    if (next !== state.hashes.length) return empty(409);
    if (!sized(req, maxThumb)) return empty(413);
    const thumb = await req.arrayBuffer();
    if (thumb.byteLength) {
      if (!matchesHeader("image/jpeg", thumb)) return empty(422);
      await send(new URL(`/${id}-thumb.jpg`, url), "PUT", thumb);
      data.thumbnailBytes = thumb.byteLength;
    }
    if (multiple && state.uploadId) {
      key.searchParams.set("uploadId", state.uploadId);
      const parts = state.tags
        .map(
          (tag, i) =>
            `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`,
        )
        .join("");
      const complete = await send(
        key,
        "POST",
        `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
      );
      if (!(await complete.text()).includes("<CompleteMultipartUploadResult"))
        throw Error("completion failed");
    }
    this.sql.exec(
      "UPDATE media SET ready=1,reserved=?,data=?,pending=NULL WHERE id=?",
      data.bytes + data.thumbnailBytes,
      JSON.stringify(data),
      id,
    );
    return Response.json({ id, next, complete: true } satisfies Receipt);
  }
}
