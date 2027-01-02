import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { block, maxFile } from "../shared/backup";
import { checkParts, type StorageEnv, s3, versions } from "./s3";

it("refuses object deletion, invalid storage destinations and unsafe names before sending", async () => {
  let calls = 0;
  const env: StorageEnv = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: randomUUID(),
    B2_APPLICATION_KEY: randomUUID(),
    OBJECTS: {
      fetch: async () => {
        calls++;
        return new Response();
      },
    },
  };
  await expect(s3(env, "item.jpg", { method: "DELETE" })).rejects.toThrow();
  await expect(s3(env, "../item.jpg", { method: "GET" })).rejects.toThrow();
  await expect(
    s3({ ...env, B2_REGION: "invalid" }, "item.jpg", { method: "GET" }),
  ).rejects.toThrow();
  await expect(
    s3(env, "item.jpg", { method: "PUT", part: 0 }),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});

function mockList(
  total: number,
  change = (xml: string, _marker: number) => xml,
) {
  const requests: string[] = [];
  const tags = Array.from({ length: total - 1 }, (_, i) => `"tag-${i + 1}"`);
  const tail = total === 1789 ? maxFile % block : 17;
  const env: StorageEnv = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: randomUUID(),
    B2_APPLICATION_KEY: randomUUID(),
    OBJECTS: {
      async fetch(input) {
        const req = input as Request;
        const url = new URL(req.url);
        expect(req.method).toBe("GET");
        expect(req.headers.has("authorization")).toBe(true);
        requests.push(url.search);
        const marker = Number(url.searchParams.get("part-number-marker") ?? 0);
        const last = Math.min(total, marker + 1000);
        let xml = `<ListPartsResult xmlns="urn:s3"><Bucket>local-fixtures</Bucket><Key>photo-backup/v1/test.mp4</Key><UploadId>test+/=</UploadId><PartNumberMarker>${marker}</PartNumberMarker><NextPartNumberMarker>${last}</NextPartNumberMarker><IsTruncated>${last < total}</IsTruncated>`;
        for (let i = marker + 1; i <= last; i++)
          xml += `<Part><ETag>&quot;tag-${i}&quot;</ETag><PartNumber>${i}</PartNumber><Size>${i === total ? tail : block}</Size></Part>`;
        return new Response(change(`${xml}</ListPartsResult>`, marker));
      },
    },
  };
  return {
    requests,
    tags,
    run: () => checkParts(env, "test.mp4", "test+/=", tags, tail),
  };
}

it.each([1000, 1001, 1789])(
  "validates a lost part %i across the exact B2 page boundary",
  async (n) => {
    const { run, requests } = mockList(n);
    await run();
    const first = "?max-parts=1000&uploadId=test%2B%2F%3D";
    const second =
      "?max-parts=1000&part-number-marker=1000&uploadId=test%2B%2F%3D";
    expect(requests).toEqual(n === 1000 ? [first] : [first, second]);
  },
);
it("fails closed on stalled markers, wrong identity, gaps, wrong lengths or changed confirmed tags", async () => {
  for (const [from, to] of [
    ["<NextPartNumberMarker>1000", "<NextPartNumberMarker>0"],
    ["<UploadId>test", "<UploadId>other"],
    ["<PartNumber>1001", "<PartNumber>1000"],
    ["<Size>17", "<Size>18"],
    ["tag-999", "tag-other"],
    ["<IsTruncated>true", "<IsTruncated>unknown"],
    ["<PartNumberMarker>1000", "<PartNumberMarker>0"],
  ]) {
    const { run, requests } = mockList(1002, (xml) => xml.replace(from, to));
    await expect(run()).rejects.toThrow();
    expect(requests.length).toBeLessThanOrEqual(2);
  }
});
it("restarts after a lost second page without appending unverified tags", async () => {
  let lost = true;
  const { run, tags, requests } = mockList(1001, (xml, marker) => {
    if (marker && lost) {
      lost = false;
      throw Error("lost page");
    }
    return xml;
  });
  await expect(run()).rejects.toThrow("lost page");
  expect(tags).toHaveLength(1000);
  await run();
  expect(requests.slice(2)).toEqual(requests.slice(0, 2));
  expect(tags).toHaveLength(1000);
});

it("allows only the unconfirmed tail to be absent and rejects oversized manifests before I/O", async () => {
  const omitted = mockList(1001, (xml) =>
    xml.replace("<IsTruncated>true", "<IsTruncated>false"),
  );
  await omitted.run();
  expect(omitted.requests).toHaveLength(1);
  const gap = mockList(1002, (xml) =>
    xml.replace("<IsTruncated>true", "<IsTruncated>false"),
  );
  await expect(gap.run()).rejects.toThrow("missing confirmed part");
  const oversized = mockList(1790);
  await expect(oversized.run()).rejects.toThrow("invalid manifest");
  expect(oversized.requests).toHaveLength(0);
});

it("原本・旧版・削除マーカー・縮小画像の版を限定し、別のキーや不完全な空結果を拒否する", async () => {
  const id = randomUUID();
  const file = `${id}.jpg`;
  const prefix = `photo-backup/v1/${id}`;
  const row = (name: string, version: string) =>
    `<Version><Key>${prefix}${name}</Key><VersionId>${version}</VersionId><Size>100</Size></Version>`;
  const xml = (rows: string, truncated = false) =>
    `<ListVersionsResult><Name>local-fixtures</Name><Prefix>${prefix}</Prefix><IsTruncated>${truncated}</IsTruncated>${rows}</ListVersionsResult>`;
  let reply = xml(
    row(".jpg", "v1") +
      row(".jpg", "v2") +
      row("-thumb.jpg", "v3") +
      `<DeleteMarker><Key>${prefix}.jpg</Key><VersionId>v4</VersionId></DeleteMarker>`,
    true,
  );
  const env: StorageEnv = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: randomUUID(),
    B2_APPLICATION_KEY: randomUUID(),
    OBJECTS: {
      async fetch(input) {
        const req = input as Request;
        expect(req.method).toBe("GET");
        expect(new URL(req.url).searchParams.get("prefix")).toBe(prefix);
        return new Response(reply);
      },
    },
  };
  expect(await versions(env, file)).toEqual([
    { file, versionId: "v1" },
    { file, versionId: "v2" },
    { file: `${id}-thumb.jpg`, versionId: "v3" },
    { file, versionId: "v4" },
  ]);
  for (reply of [
    xml("", true),
    xml(row(".png", "v1")),
    xml(row(".jpg", "null")),
    xml(row(".jpg", "")),
    xml("<Version>"),
    xml("").replace(prefix, "other"),
    "<Error/>",
  ])
    await expect(versions(env, file)).rejects.toThrow();
});

it("動画再生用の署名付き GET だけキャッシュと圧縮を避ける", async () => {
  const requests: Request[] = [];
  const env: StorageEnv = {
    B2_BUCKET: "local-fixtures",
    B2_REGION: "us-west-004",
    B2_KEY_ID: randomUUID(),
    B2_APPLICATION_KEY: randomUUID(),
    OBJECTS: {
      async fetch(input) {
        requests.push(input as Request);
        return new Response();
      },
    },
  };
  await s3(env, "test.mp4", {
    method: "GET",
    playback: true,
    range: "bytes=45-50",
  });
  await s3(env, "test.mp4", { method: "GET" });
  expect(
    requests.map((r) => [
      r.cache,
      r.headers.get("Accept-Encoding"),
      r.headers.get("Range"),
    ]),
  ).toEqual([
    ["no-store", "identity", "bytes=45-50"],
    ["default", null, null],
  ]);
});
