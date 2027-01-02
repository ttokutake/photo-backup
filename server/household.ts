import { DurableObject } from "cloudflare:workers";
import {
  block,
  formats,
  hash,
  type Manifest,
  maxThumb,
  type Receipt,
  uploadSlots,
} from "../shared/backup";
import { validCapture } from "../shared/capture";
import { shareBatchSize } from "../shared/media";
import { contentId, fits, matchesHeader, valid } from "./backup";
import { bind, calendarKey, initialize, retention } from "./db/schema";
import { describeMedia, type Entry } from "./library";

import { checkParts, present, type StorageEnv, s3, versions } from "./s3";

type Bindings = StorageEnv & { SEED?: string };
type Upload = {
  hashes: string[];
  tags: string[];
  uploadId?: string;
  putting?: boolean;
  reconcile?: boolean;
  completing?: boolean;
  thumbnail?: number;
  aborting?: boolean;
};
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
function receipt(row: Row, captureAdded?: true) {
  return Response.json({
    id: row.id,
    complete: !!row.ready,
    captureAdded,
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
    initialize(ctx.storage);
    if (this.sql.exec("SELECT 1 FROM expiry LIMIT 1").toArray().length)
      void ctx.blockConcurrencyWhile(async () => {
        if ((await ctx.storage.getAlarm()) === null) await this.schedule();
      });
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
  // 一度に一件だけ処理する。期限のないときは次のアラームを登録しない。
  private async schedule() {
    const { due } = this.sql
      .exec<{ due: number | null }>("SELECT min(due) AS due FROM expiry")
      .one();
    if (due !== null)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 60000, due));
  }

  async alarm() {
    const row = this.sql
      .exec<Row & { digest: string; cleaning: number }>(
        `SELECT media.*,cleaning FROM expiry JOIN media USING(id)
      WHERE ready=0 AND recipient IS NULL AND due<=? ORDER BY due LIMIT 1`,
        Date.now(),
      )
      .toArray()[0];
    if (row && !this.busy.has(row.id) && this.busy.size < 2) {
      this.busy.add(row.id);
      try {
        await this.expire(row);
      } catch {
        // 権限不足や結果不明では容量を解放しない。後続の予約を塞がず翌日に再照合する。
        this.sql.exec(
          "UPDATE expiry SET due=? WHERE id=?",
          Date.now() + 86400000,
          row.id,
        );
      } finally {
        this.busy.delete(row.id);
      }
    }
    await this.schedule();
  }

  private async expire(row: Row & { digest: string; cleaning: number }) {
    const data = item(row);
    const id = row.id;
    if (
      !data.type ||
      !row.pending ||
      data.id !== id ||
      data.identity !== `${id}-${row.digest}`
    )
      throw Error("invalid pending");
    const state: Upload = JSON.parse(row.pending);
    if (
      (await contentId({ bytes: data.bytes, hashes: state.hashes })) !==
      row.digest
    )
      throw Error("invalid digest");
    if (
      state.tags.length > state.hashes.length ||
      (state.uploadId && state.putting) ||
      (state.completing && !state.uploadId) ||
      (state.thumbnail && !state.completing && !state.putting)
    )
      throw Error("inconsistent upload");
    const file = `${id}.${formats[data.type]}`;
    const lock = () => {
      if (
        !this.sql.exec(
          "UPDATE expiry SET cleaning=1 WHERE id=? AND EXISTS(SELECT 1 FROM media WHERE id=? AND ready=0 AND recipient IS NULL AND pending=?)",
          id,
          id,
          row.pending,
        ).rowsWritten
      )
        throw Error("changed");
    };
    if (state.uploadId && !state.completing) {
      lock();
      await this.cancelParts(file, state.uploadId);
      if (await present(this.env, file, data.identity, data.bytes))
        throw Error("unexpected completion");
    } else if (state.putting || state.completing) {
      // 完了要求や単一 PUT の応答が失われた場合も、原本と縮小版の両方を照合する。
      if (state.uploadId) {
        lock();
        await this.cancelParts(file, state.uploadId);
      }
      const exists = await present(this.env, file, data.identity, data.bytes);
      if (!exists && !row.cleaning && state.tags.length && !state.completing)
        throw Error("missing original");
      const batch = await versions(this.env, file);
      if (!batch || exists !== batch.some((v) => v.file === file))
        throw Error("cannot verify");
      if (batch.some((v) => v.file !== file)) {
        if (!state.thumbnail) throw Error("unexpected thumbnail");
        if (
          !(await present(
            this.env,
            `${id}-thumb.jpg`,
            data.identity,
            state.thumbnail,
          ))
        )
          throw Error("missing thumbnail");
      }
      lock();
      for (const part of batch) {
        const result = await s3(this.env, part.file, {
          method: "DELETE",
          versionId: part.versionId,
        });
        if (result.status !== 204) throw Error("delete failed");
      }
      if (batch.length && (await versions(this.env, file))?.length !== 0)
        throw Error("versions remain");
    } else if (state.tags.length || state.thumbnail)
      throw Error("unexpected parts");
    this.sql.exec(
      "DELETE FROM media WHERE id=? AND ready=0 AND recipient IS NULL AND pending=?",
      id,
      row.pending,
    );
  }

  private async cancelParts(file: string, uploadId: string) {
    const result = await s3(this.env, file, { method: "DELETE", uploadId });
    if (
      result.status !== 204 &&
      !(
        result.status === 404 &&
        (await result.text()).includes("<Code>NoSuchUpload</Code>")
      )
    )
      throw Error("abort failed");
  }
  async fetch(req: Request) {
    const url = new URL(req.url);
    const path = url.pathname;
    const owner = req.headers.get("X-Owner");
    if (owner !== "a" && owner !== "b") return empty(403);
    // 検証済みの各アカウントを初回利用時に、非同期処理を始める前に固定する。
    const subject = req.headers.get("X-Subject");
    if (!subject || !/^[a-f0-9]{64}$/.test(subject)) return empty(403);
    // 試用中だけ。初期化要求では新たに本人を登録しない。
    if (path === "/api/trial-reset") {
      if (req.method !== "POST") return empty(405);
      if (this.busy.size) return empty(409);
      const reset = this.sql.exec(
        `INSERT INTO catalog_reset(confirmation)
         SELECT 'RESET PHOTO BACKUP' FROM identities
         WHERE slot=? AND subject=? AND stamp=coalesce(?, stamp)
           AND NOT EXISTS (SELECT 1 FROM identities WHERE slot<>?)
           AND NOT EXISTS (SELECT 1 FROM media WHERE owner<>? OR pending='deleting')
         RETURNING 1`,
        owner,
        subject,
        req.headers.get("X-Photo-Generation"),
        owner,
        owner,
      );
      return empty(reset.toArray().length === 1 ? 204 : 409);
    }
    const stamp = bind(
      this.sql,
      owner,
      subject,
      req.headers.get("X-Photo-Generation"),
    );
    if (!stamp) return empty(403);
    // 稼働中も Data Studio で初期化できるため、共有権限や本人の紐付けをキャッシュしない。
    const epoch = req.headers.get("X-Share-Epoch");
    const stored = this.sql
      .exec<{ epoch: string }>("SELECT epoch FROM generation WHERE id=1")
      .toArray()[0];
    if (stored?.epoch !== (epoch ?? "")) {
      this.ctx.storage.transactionSync(() => {
        if (stored || !this.env.SEED || epoch !== "initial")
          this.sql.exec(
            "UPDATE media SET recipient=NULL WHERE recipient IS NOT NULL",
          );
        this.sql.exec(
          "INSERT OR REPLACE INTO generation VALUES(1,?)",
          epoch ?? "",
        );
      });
    }
    const grant = epoch ? `${epoch}:${owner}` : null;
    if (req.method === "GET") {
      if (path === "/api/media") {
        const period = url.searchParams.get("period") ?? "";
        if (
          period &&
          !/^(?:unknown|[0-9]{4}(?:-(?:0[1-9]|1[0-2]))?)$/.test(period)
        )
          return empty(400);
        const focus = url.searchParams.getAll("item");
        if (
          focus.length > 48 ||
          focus.some((id) => !/^[a-z0-9-]{1,40}$/.test(id))
        )
          return empty(400);
        const prefix = period === "unknown" ? "0" : period ? `1${period}` : "";
        const day = url.searchParams.get("day");
        if (
          day !== null &&
          (focus.length ||
            day.length !== 10 ||
            !validCapture(day) ||
            !day.startsWith(period))
        )
          return empty(400);
        const start = day ? `1${day}` : prefix;
        const cursor = url.searchParams.get("before");
        const [key, id] = cursor?.split("|") ?? [`${start}~`, ""];
        if (
          cursor !== null &&
          (!/^[01][0-9]{4}-[0-9]{2}-[0-9]{2}(?:T[0-9]{2}:[0-9]{2}:[0-9]{2})?\|[a-z0-9-]{1,40}$/.test(
            cursor,
          ) ||
            !key.startsWith(start))
        )
          return empty(400);
        const rows = this.sql
          .exec<Row & { sortKey: string; deleting: number }>(
            `SELECT data,recipient,pending='deleting' AS deleting,${calendarKey} AS sortKey FROM media WHERE ready=1 AND (owner=? OR (recipient=? AND pending IS NULL))
            ${focus.length ? "AND id IN (SELECT value FROM json_each(?))" : ""} AND ${calendarKey}>=? AND (${calendarKey},id)<(?,?) ORDER BY ${calendarKey} DESC,id DESC LIMIT 49`,
            owner,
            grant,
            ...(focus.length ? [JSON.stringify(focus)] : []),
            prefix,
            key,
            id,
          )
          .toArray();
        // 日別選択では翌ページの有無だけを調べ、他の日の項目は返さない。
        const boundary = day
          ? rows.findIndex((row) => !row.sortKey.startsWith(start))
          : -1;
        const page = rows.slice(0, boundary < 0 ? 48 : boundary).map((row) => {
          const entry = item(row);
          if (!epoch || !entry.recipient?.startsWith(`${epoch}:`))
            delete entry.recipient;
          const media = describeMedia(entry, owner);
          if (row.deleting)
            return {
              ...media,
              deleting: true,
              shared: false,
              preview: false,
              thumbnailVersion: undefined,
            };
          return media;
        });
        const headers = new Headers({ "X-Photo-Generation": stamp });
        const last = page.at(-1);
        if (last && rows.length > page.length) {
          headers.set("X-Next", `${rows[page.length - 1].sortKey}|${last.id}`);
          const date = last.captured?.slice(0, 10);
          if (date && rows[page.length].sortKey.startsWith(`1${date}`))
            headers.set("X-Continues-Day", date);
        }
        return Response.json(page, { headers });
      }
      const id = path.split("/")[3];
      const row = this.sql
        .exec<Row>(
          "SELECT data,recipient FROM media WHERE ready=1 AND pending IS NULL AND id=? AND (owner=? OR recipient=?)",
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
      // 本文の読み込みやハッシュ計算と管理者による初期化が競合し得る。
      if (
        !this.sql
          .exec(
            "SELECT 1 FROM identities WHERE slot=? AND stamp=?",
            owner,
            stamp,
          )
          .toArray().length
      )
        return empty(409);
      // 容量の確認と一意な予約の確保の間に await を挟まない。
      const known = this.sql
        .exec<Row & { captured: string | null }>(
          "SELECT id,ready,pending,json_extract(data,'$.captured') AS captured FROM media WHERE owner=? AND digest=?",
          owner,
          digest,
        )
        .toArray()[0];
      if (known && !known.ready) {
        if (
          this.busy.has(known.id) ||
          !this.sql.exec(
            "UPDATE expiry SET due=? WHERE id=? AND cleaning=0",
            Date.now() + retention,
            known.id,
          ).rowsWritten
        )
          return empty(409);
      }
      if (known) {
        if (
          known.pending === "deleting" ||
          (known.ready && this.busy.has(known.id))
        )
          return empty(409);
        // 内容が一致した本人の確定済み項目だけを対象に、最初の有効な日時を残す。
        if (
          known.ready &&
          known.captured === null &&
          input.captured &&
          this.sql.exec(
            `UPDATE media SET data=json_set(data,'$.captured',?)
           WHERE id=? AND owner=? AND digest=? AND ready=1 AND pending IS NULL
             AND json_extract(data,'$.captured') IS NULL`,
            input.captured,
            known.id,
            owner,
            digest,
          ).rowsWritten
        )
          return receipt(known, true);
        return receipt(known);
      }
      const { used } = this.sql
        .exec<{ used: number }>("SELECT used FROM usage WHERE id=1")
        .one();
      if (!fits(used, input.bytes)) return empty(507);
      const id = crypto.randomUUID();
      const data: Entry = {
        id,
        owner,
        identity: `${id}-${digest}`,
        title: input.title,
        captured: input.captured,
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
      this.sql.exec(
        "INSERT INTO expiry(id,due) VALUES(?,?)",
        id,
        Date.now() + retention,
      );
      if ((await this.ctx.storage.getAlarm()) === null) await this.schedule();
      return Response.json({ id, next: 0, complete: false } satisfies Receipt);
    }
    const target = /^\/api\/media\/([a-f0-9-]{36})$/.exec(path);
    if (target && req.method === "DELETE") {
      const id = target[1];
      const row = this.sql
        .exec<Row>(
          "SELECT * FROM media WHERE id=? AND owner=? AND ready=1",
          id,
          owner,
        )
        .toArray()[0];
      if (!row) return empty(404);
      if (this.busy.has(id) || this.busy.size >= 2) return empty(409);
      this.busy.add(id);
      try {
        return await this.remove(row);
      } catch {
        return empty(502);
      } finally {
        this.busy.delete(id);
      }
    }
    if (
      path === "/api/shares" &&
      (req.method === "PUT" || req.method === "DELETE")
    ) {
      if (!epoch || !req.headers.has("X-Photo-Generation")) return empty(409);
      if (!sized(req, 4096)) return empty(413);
      const ids = await req.json<unknown>().catch(() => null);
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > shareBatchSize ||
        ids.some(
          (id) => typeof id !== "string" || !/^[a-z0-9-]{1,40}$/.test(id),
        ) ||
        new Set(ids).size !== ids.length
      )
        return empty(400);
      if (ids.some((id) => this.busy.has(id))) return empty(404);
      // 初期化や削除との競合時に一部だけ更新しないよう、同じ文で全件を確認する。
      const result = this.sql.exec(
        `WITH targets AS (
          SELECT id FROM media WHERE id IN (SELECT value FROM json_each(?))
          AND owner=? AND ready=1 AND pending IS NULL
        )
        UPDATE media SET recipient=? WHERE id IN (SELECT id FROM targets)
          AND (SELECT count(*) FROM targets)=?
          AND EXISTS (SELECT 1 FROM identities WHERE slot=? AND stamp=?)
        RETURNING id`,
        JSON.stringify(ids),
        owner,
        req.method === "DELETE"
          ? null
          : `${epoch}:${owner === "a" ? "b" : "a"}`,
        ids.length,
        owner,
        stamp,
      );
      return empty(result.toArray().length === ids.length ? 204 : 404);
    }
    const share = /^\/api\/media\/([a-z0-9-]+)\/share$/.exec(path);
    if (share && (req.method === "PUT" || req.method === "DELETE")) {
      if (req.method === "PUT" && !epoch) return empty(409);
      const result = this.sql
        .exec(
          "UPDATE media SET recipient=? WHERE id=? AND owner=? AND ready=1 AND pending IS NULL RETURNING id",
          req.method === "DELETE"
            ? null
            : `${epoch}:${owner === "a" ? "b" : "a"}`,
          share[1],
          owner,
        )
        .toArray();
      return empty(result.length ? 204 : 404);
    }
    const match = /^\/api\/uploads\/([a-z0-9-]+)\/(\d+|finish|abort)$/.exec(
      path,
    );
    if (!match || req.method !== (match[2] === "abort" ? "DELETE" : "PUT"))
      return empty(405);
    const [, id, action] = match;
    const row = this.sql
      .exec<Row>("SELECT * FROM media WHERE id=? AND owner=?", id, owner)
      .toArray()[0];
    if (!row) return empty(404);
    if (row.pending === "deleting") return empty(409);
    if (row.ready) return action === "finish" ? receipt(row) : empty(409);
    if (this.busy.has(id)) return empty(409);
    if (this.busy.size >= uploadSlots) return empty(429);
    if (
      this.sql
        .exec("SELECT 1 FROM expiry WHERE id=? AND cleaning=1", id)
        .toArray().length
    )
      return empty(409);
    this.busy.add(id);
    try {
      return await this.write(req, row, action);
    } finally {
      this.busy.delete(id);
    }
  }
  private async remove(row: Row) {
    const entry = item(row);
    if (!entry.type || entry.id !== row.id || !entry.identity)
      return empty(409);
    const file = `${row.id}.${formats[entry.type]}`;
    let batch = await versions(this.env, file);
    if (!batch) return empty(424);
    const first = row.pending === null;
    if (first) {
      if (!batch.length) return empty(409);
      // 外部への削除要求より先に、配信・共有・同一内容の再登録を止める。
      if (
        !this.sql.exec(
          "UPDATE media SET pending='deleting' WHERE id=? AND ready=1 AND pending IS NULL",
          row.id,
        ).rowsWritten
      )
        return empty(409);
    }
    let removed = 0;
    // 削除後は先頭から再照合。1 回の要求に上限を設け、残りは本人が再試行する。
    while (batch.length) {
      for (const part of batch) {
        if (removed >= 24) return empty(503);
        const result = await s3(this.env, part.file, {
          method: "DELETE",
          versionId: part.versionId,
        });
        if (result.status === 403) {
          if (first && !removed)
            this.sql.exec(
              "UPDATE media SET pending=NULL WHERE id=? AND pending='deleting'",
              row.id,
            );
          return empty(424);
        }
        if (result.status !== 204) return empty(502);
        removed++;
      }
      batch = await versions(this.env, file);
      if (!batch) return empty(424);
    }
    // 全版が消えた後だけ、既存の settle トリガーで容量を戻し重複判定を解放する。
    this.ctx.storage.transactionSync(() => {
      if (
        !this.sql.exec(
          "UPDATE media SET reserved=0 WHERE id=? AND pending='deleting'",
          row.id,
        ).rowsWritten
      )
        throw Error("missing deletion");
      this.sql.exec(
        "DELETE FROM media WHERE id=? AND pending='deleting'",
        row.id,
      );
    });
    return empty(204);
  }
  private async write(req: Request, row: Row, action: string) {
    const data = item(row);
    if (!data.type || !row.pending) return empty(409);
    const state: Upload = JSON.parse(row.pending);
    const id = data.id;
    const file = `${id}.${formats[data.type]}`;
    const identity = data.identity;
    if (!identity) return empty(409);
    const save = () => {
      this.sql.exec(
        "UPDATE expiry SET due=? WHERE id=?",
        Date.now() + retention,
        id,
      );
      return (
        this.sql.exec(
          "UPDATE media SET pending=? WHERE id=?",
          JSON.stringify(state),
          id,
        ).rowsWritten > 0
      );
    };
    if (action === "abort") {
      if (!state.uploadId || state.completing) return empty(409);
      state.aborting = true;
      if (!save()) return empty(409);
      try {
        await this.cancelParts(file, state.uploadId);
      } catch {
        return empty(502);
      }
      if (await present(this.env, file, identity, data.bytes))
        return empty(409);
      this.sql.exec("DELETE FROM media WHERE id=? AND ready=0", id);
      return empty(204);
    }
    if (state.aborting) return empty(409);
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
      if (multiple && !state.uploadId) {
        const create = await s3(this.env, file, { method: "POST", identity });
        if (create.status !== 200) return empty(502);
        const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(
          await create.text(),
        )?.[1];
        if (!uploadId) return empty(502);
        state.uploadId = uploadId;
        if (!save()) return empty(409);
      }
      const alreadyStored =
        !multiple &&
        state.putting &&
        (await present(this.env, file, identity, data.bytes));
      if (!alreadyStored) {
        if (!multiple) {
          state.putting = true;
          if (!save()) return empty(409);
        }
        const put = () =>
          s3(this.env, file, {
            method: "PUT",
            body: bytes,
            verifiedHash: state.hashes[next],
            identity: multiple ? undefined : identity,
            uploadId: state.uploadId,
            part: multiple ? next + 1 : undefined,
          });
        if (state.reconcile && state.uploadId)
          await checkParts(
            this.env,
            file,
            state.uploadId,
            state.tags,
            expected,
          );
        let result = await put().catch(() => null);
        const accepted = (response: Response | null) =>
          response?.status === 200 &&
          /^"[a-zA-Z0-9-]+"$/.test(response.headers.get("etag") ?? "");
        if (
          multiple &&
          state.uploadId &&
          !accepted(result) &&
          (!result ||
            result.status >= 500 ||
            result.status === 408 ||
            result.status === 200)
        ) {
          state.reconcile = true;
          if (!save()) return empty(409);
          await result?.body?.cancel().catch(() => {});
          await checkParts(
            this.env,
            file,
            state.uploadId,
            state.tags,
            expected,
          );
          // 検証済みの同じ内容と枠を使う。一覧の ETag だけでは応答を失った PUT の成功を証明できない。
          result = await put();
        }
        const tag = result?.headers.get("etag");
        if (!tag || !accepted(result)) return empty(502);
        delete state.reconcile;
        state.tags.push(tag);
      } else state.tags.push("confirmed");
      if (!save()) return empty(409);
      return Response.json({
        id,
        next: next + 1,
        complete: false,
      } satisfies Receipt);
    }
    if (next !== state.hashes.length) return empty(409);
    if (!sized(req, maxThumb)) return empty(413);
    const thumb = await req.arrayBuffer();
    if (thumb.byteLength && !matchesHeader("image/jpeg", thumb))
      return empty(422);
    if (multiple) {
      if (!state.uploadId) return empty(409);
      if (
        !state.completing ||
        !(await present(this.env, file, identity, data.bytes))
      ) {
        state.completing = true;
        if (!save()) return empty(409);
        const parts = state.tags
          .map(
            (tag, i) =>
              `<Part><PartNumber>${i + 1}</PartNumber><ETag>${tag}</ETag></Part>`,
          )
          .join("");
        // タイムアウトや NoSuchUpload のほか、HTTP 200 でも XML に Error があれば成否は不明。
        // この予約の不変キーに対応するオブジェクトの一致だけがアップロード完了の根拠となる。
        const complete = await s3(this.env, file, {
          method: "POST",
          uploadId: state.uploadId,
          body: `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`,
        }).catch(() => null);
        await complete?.text().catch(() => {});
        if (!(await present(this.env, file, identity, data.bytes)))
          return empty(502);
      }
    }
    const preview = `${id}-thumb.jpg`;
    if (
      state.thumbnail &&
      (await present(this.env, preview, identity, state.thumbnail))
    ) {
      data.thumbnailBytes = state.thumbnail;
    } else if (thumb.byteLength) {
      state.thumbnail = thumb.byteLength;
      if (!save()) return empty(409);
      const verifiedHash = await hash(thumb);
      const saved = await s3(this.env, preview, {
        verifiedHash,
        method: "PUT",
        body: thumb,
        identity,
      });
      if (saved.status !== 200) return empty(502);
      data.thumbnailBytes = thumb.byteLength;
      // 確定した縮小画像の実バイトと項目 ID で版を固定する。応答喪失後の
      // HEAD 照合だけでは再送された画像と同じと限らないため版を付けない。
      data.thumbnailVersion = await hash(
        new TextEncoder().encode(`${id}:${verifiedHash}`).buffer,
      );
    }
    const committed = this.sql.exec(
      "UPDATE media SET ready=1,reserved=?,data=?,pending=NULL WHERE id=?",
      data.bytes + data.thumbnailBytes,
      JSON.stringify(data),
      id,
    );
    if (!committed.rowsWritten) return empty(409);
    return Response.json({ id, next, complete: true } satisfies Receipt);
  }
}
