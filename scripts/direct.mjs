// 実 B2 でのチェックサム検証を確認できるまでは隔離 E2E 専用。
// 鍵はプロセス内で生成し、接続先をループバックから変更できない。
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { bindings } from "./signature.mjs";

const origin = "http://127.0.0.1:4176";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const mac = (key, b) => createHmac("sha256", key).update(b).digest();
const encode = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

// SigV4 のクエリ署名は UNSIGNED-PAYLOAD。長さと SHA-256 ヘッダーも署名する。
function signed(url, bytes, sum, date) {
  const scope = [date.slice(0, 8), bindings.B2_REGION, "s3", "aws4_request"];
  const algorithm = "AWS4-HMAC-SHA256";
  const names = "content-length;host;x-amz-checksum-sha256";
  const params = {
    "X-Amz-Algorithm": algorithm,
    "X-Amz-Credential": [bindings.B2_KEY_ID, ...scope].join("/"),
    "X-Amz-Date": date,
    "X-Amz-Expires": "60",
    "X-Amz-SignedHeaders": names,
    partNumber: url.searchParams.get("partNumber"),
    uploadId: url.searchParams.get("uploadId"),
  };
  const query = Object.entries(params)
    .map(([k, v]) => `${k}=${encode(v)}`)
    .join("&");
  const headers = `content-length:${bytes}\nhost:${url.host}\nx-amz-checksum-sha256:${sum}\n`;
  const canonical = [
    "PUT",
    url.pathname,
    query,
    headers,
    names,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const key = scope.reduce(mac, `AWS4${bindings.B2_APPLICATION_KEY}`);
  const signature = mac(
    key,
    [algorithm, date, scope.join("/"), sha(canonical)].join("\n"),
  ).toString("hex");
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${signature}`;
}
export async function direct(saved) {
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.origin !== origin) return res.writeHead(403).end();
      // ブラウザーが自動送信する事前確認も送信先で数える。署名や URL は残さない。
      if (req.method === "OPTIONS" || req.method === "PUT")
        appendFileSync(".seed/direct-methods", `${req.method}\n`);
      res.setHeader("Access-Control-Allow-Origin", origin);
      if (req.method === "OPTIONS")
        return res
          .writeHead(204, {
            "Access-Control-Allow-Methods": "PUT",
            "Access-Control-Max-Age": "600",
            "Access-Control-Allow-Headers":
              "x-amz-checksum-sha256, x-test-space",
          })
          .end();
      const url = new URL(req.url, base);
      const sum = req.headers["x-amz-checksum-sha256"];
      const bytes = Number(req.headers["content-length"]);
      const date = url.searchParams.get("X-Amz-Date");
      const age =
        Date.now() -
        Date.parse(
          date?.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z"),
        );
      if (
        req.method !== "PUT" ||
        url.origin !== base ||
        !sum ||
        !date ||
        !(age >= 0 && age < 60000) ||
        !(bytes > 0 && bytes <= 8388608)
      )
        return res.writeHead(403).end();
      const expected = Buffer.from(signed(url, bytes, sum, date));
      const actual = Buffer.from(url.href);
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        return res.writeHead(403).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = Buffer.concat(chunks);
      if (
        data.length !== bytes ||
        createHash("sha256").update(data).digest("base64") !== sum
      )
        return res.writeHead(400).end();
      if (
        !/^\/local-fixtures\/photo-backup\/v1\/[a-f0-9-]{36}\.mp4$/.test(
          url.pathname,
        )
      )
        return res.writeHead(403).end();
      appendFileSync(
        `.seed/${url.pathname.split("/").pop()}.trace`,
        "direct\n",
      );
      const result = await saved(
        new Request(url, { method: "PUT", body: data }),
      );
      res
        .writeHead(result.status, {
          "Access-Control-Expose-Headers": "ETag",
          ETag: result.headers.get("ETag") ?? "",
        })
        .end();
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.unref();
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async handler(req) {
      const { file, uploadId, part, bytes, digest, check, expired } =
        await req.json();
      if (!/^[a-f0-9-]{36}\.mp4$/.test(file)) throw Error("scope");
      const url = new URL(`/local-fixtures/photo-backup/v1/${file}`, base);
      url.searchParams.set("uploadId", uploadId);
      if (check) {
        url.searchParams.set("part-number-marker", String(part - 1));
        appendFileSync(`.seed/${file}.trace`, "list\n");
        const response = await saved(new Request(url));
        if (!response.ok) throw Error("list");
        const xml = await response.text();
        if (
          !xml.includes(`<Key>photo-backup/v1/${file}</Key>`) ||
          !xml.includes(`<UploadId>${uploadId}</UploadId>`) ||
          !xml.includes("<IsTruncated>false</IsTruncated>")
        )
          throw Error("receipt");
        const match =
          /<Part><PartNumber>(\d+)<\/PartNumber><Size>(\d+)<\/Size><ETag>("[a-zA-Z0-9-]+")<\/ETag><\/Part>/.exec(
            xml,
          );
        if (!match && !xml.includes("<Part>")) return Response.json({});
        if (!match || Number(match[1]) !== part || Number(match[2]) !== bytes)
          throw Error("part");
        return Response.json({ tag: match[3] });
      }
      const sum = Buffer.from(digest, "hex").toString("base64");
      url.searchParams.set("partNumber", String(part));
      const date = new Date(Date.now() - (expired ? 61000 : 0))
        .toISOString()
        .replace(/[-:]|\.\d{3}/g, "");
      return Response.json({ url: signed(url, bytes, sum, date), sum });
    },
  };
}

// 認証・予約・排他・先頭区間・完了はアプリ本体を通す。送信先は目録からだけ導出する。
export function experiment(Household) {
  return class extends Household {
    async write(req, row, action) {
      const mode = new URL(req.url).searchParams.get("direct");
      if (!mode) return super.write(req, row, action);
      const state = JSON.parse(row.pending);
      const data = JSON.parse(row.data);
      const next = state.tags.length;
      if (
        !req.headers.get("X-Photo-Generation") ||
        !state.uploadId ||
        state.completing ||
        state.aborting ||
        !next ||
        next >= state.hashes.length ||
        action !== String(next) ||
        data.type !== "video/mp4" ||
        !["grant", "expired", "ack"].includes(mode)
      )
        return new Response(null, { status: 409 });
      const call = async (check) =>
        (
          await this.env.DIRECT.fetch("https://fixture.invalid/", {
            method: "POST",
            body: JSON.stringify({
              file: `${row.id}.mp4`,
              uploadId: state.uploadId,
              part: next + 1,
              bytes: Math.min(8388608, data.bytes - next * 8388608),
              digest: state.hashes[next],
              check,
              expired: mode === "expired",
            }),
          })
        ).json();
      const update = () => {
        if (
          !this.sql.exec(
            "UPDATE media SET pending=? WHERE id=? AND pending=? AND ready=0",
            JSON.stringify(state),
            row.id,
            row.pending,
          ).rowsWritten
        )
          throw Error("stale");
      };
      if (state.offered === next) {
        const { tag } = await call(true);
        if (tag) {
          state.tags.push(tag);
          delete state.offered;
          update();
          this.sql.exec(
            "UPDATE expiry SET due=? WHERE id=?",
            Date.now() + 7 * 86400000,
            row.id,
          );
          return Response.json({ id: row.id, next: next + 1, complete: false });
        }
      }
      if (mode === "ack") return new Response(null, { status: 409 });
      state.offered = next;
      update();
      return Response.json(await call(false));
    }
  };
}
