// ループバック専用の非公開サービスバインディング。使用する S3 操作だけを実装する。
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  statSync,
} from "node:fs";
import {
  link,
  readdir,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const tag = (bytes: Uint8Array) =>
  `"${createHash("sha256").update(bytes).digest("hex")}"`;
const fail = () => new Response(null, { status: 409 });
async function publish(path: string, source: AsyncIterable<Uint8Array>) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await pipeline(source, createWriteStream(temporary, { flags: "wx" }));
    await link(temporary, path);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
export function storage(directory: string) {
  mkdirSync(directory, { recursive: true });
  return async (
    request: Pick<Request, "url" | "method" | "arrayBuffer" | "text"> & {
      headers: Pick<Headers, "get">;
    },
  ) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.searchParams.has("versions")) {
      const prefix = url.searchParams.get("prefix") ?? "";
      if (!/^photo-backup\/v1\/[0-9a-f-]{36}$/.test(prefix)) return fail();
      const id = prefix.split("/").pop() ?? "";
      let xml = `<ListVersionsResult><Name>local-fixtures</Name><Prefix>${prefix}</Prefix><IsTruncated>false</IsTruncated>`;
      for (const name of (await readdir(directory)).sort()) {
        if (
          !name.startsWith(id) ||
          !/^[a-f0-9-]{36}(-thumb)?\.(jpg|png|mp4|mov|webp|heic|heif)$/.test(
            name,
          )
        )
          continue;
        xml += `<Version><Key>photo-backup/v1/${name}</Key><VersionId>local-${name}</VersionId><Size>${statSync(`${directory}/${name}`).size}</Size></Version>`;
      }
      return new Response(`${xml}</ListVersionsResult>`);
    }
    const key = url.pathname.split("/").pop() ?? "";
    const identity = request.headers.get("x-amz-meta-identity") as string;
    if (!/^[a-f0-9-]{36}(-thumb)?\.(jpg|png|mp4|mov|webp|heic|heif)$/.test(key))
      return fail();
    const path = `${directory}/${key}`;
    const query = url.searchParams;
    if (request.method === "DELETE" && query.has("versionId")) {
      if (query.get("versionId") !== `local-${key}`) return fail();
      await unlink(path);
      await unlink(`${path}.meta`);
      return new Response(null, { status: 204 });
    }
    if (
      !query.has("uploadId") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      if (!existsSync(path)) return new Response(null, { status: 404 });
      const size = statSync(path).size;
      const range = /^bytes=(\d+)-(\d+)$/.exec(
        request.headers.get("range") ?? "",
      );
      const start = range ? Number(range[1]) : 0;
      const end = range ? Number(range[2]) : size - 1;
      const headers = new Headers({
        "Content-Length": String(end - start + 1),
      });
      if (existsSync(`${path}.meta`))
        headers.set(
          "x-amz-meta-identity",
          await readFile(`${path}.meta`, "utf8"),
        );
      if (request.method === "HEAD") return new Response(null, { headers });
      if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      return new Response(
        Readable.toWeb(createReadStream(path, { start, end })) as BodyInit,
        { status: range ? 206 : 200, headers },
      );
    }
    if (query.has("uploads") && request.method === "POST") {
      const id = `${randomUUID()}+=`;
      mkdirSync(`${path}.${id}`);
      await writeFile(`${path}.${id}/meta`, identity);
      return new Response(
        `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    const upload = query.get("uploadId");
    const folder = `${path}.${upload}`;
    if (upload && !/^[0-9a-f-]{36}\+=$/.test(upload)) return fail();
    if (upload && !existsSync(folder))
      return new Response("<Error><Code>NoSuchUpload</Code></Error>", {
        status: 404,
      });
    if (upload && request.method === "GET") {
      const marker = Number(query.get("part-number-marker") ?? 0);
      const numbers = (await readdir(folder))
        .map(Number)
        .filter((n) => n > marker)
        .sort((a, b) => a - b);
      const page = numbers.slice(0, 1000);
      let xml = `<ListPartsResult><Bucket>local-fixtures</Bucket><Key>photo-backup/v1/${key}</Key><UploadId>${upload}</UploadId><PartNumberMarker>${marker}</PartNumberMarker><NextPartNumberMarker>${page.at(-1) ?? marker}</NextPartNumberMarker><IsTruncated>${numbers.length > page.length}</IsTruncated>`;
      for (const n of page) {
        const data = await readFile(`${folder}/${n}`);
        xml += `<Part><PartNumber>${n}</PartNumber><Size>${data.length}</Size><ETag>${tag(data)}</ETag></Part>`;
      }
      return new Response(`${xml}</ListPartsResult>`);
    }
    if (upload && request.method === "DELETE") {
      await rm(folder, { recursive: true });
      return new Response(null, { status: 204 });
    }
    if (request.method === "PUT") {
      const number = query.get("partNumber") ?? "";
      if (upload && !/^[1-9]\d*$/.test(number)) return fail();
      const target = upload ? `${folder}/${number}` : path;
      const bytes = Buffer.from(await request.arrayBuffer());
      if (existsSync(target)) {
        if (!(await readFile(target)).equals(bytes)) return fail();
      } else {
        await publish(target, Readable.from([bytes]));
        if (!upload) await writeFile(`${path}.meta`, identity, { flag: "wx" });
      }
      return new Response(null, { headers: { ETag: tag(bytes) } });
    }
    if (upload && request.method === "POST") {
      const parts = [
        ...(await request.text()).matchAll(
          /<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g,
        ),
      ];
      if (!parts.length) return fail();
      if (!existsSync(path)) {
        async function* assemble() {
          for (const [i, [, number, etag]] of parts.entries()) {
            const bytes = await readFile(`${folder}/${number}`);
            if (Number(number) !== i + 1 || tag(bytes) !== etag)
              throw Error("invalid multipart object");
            yield bytes;
          }
        }
        await publish(path, assemble());
        await link(`${folder}/meta`, `${path}.meta`);
        await rm(folder, { recursive: true });
      }
      return new Response("<CompleteMultipartUploadResult/>");
    }
    return fail();
  };
}
