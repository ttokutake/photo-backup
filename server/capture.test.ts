import { expect, it } from "vitest";
import { validCapture } from "../shared/capture";
import { capture, sidecars } from "../src/capture";
import { contentId, valid } from "./backup";

function jpg(value: string) {
  const exif = Buffer.alloc(44 + value.length + 1);
  exif.write("II");
  exif.writeUInt16LE(42, 2);
  exif.writeUInt32LE(8, 4);
  exif.writeUInt16LE(1, 8);
  exif.writeUInt16LE(0x8769, 10);
  exif.writeUInt16LE(4, 12);
  exif.writeUInt32LE(1, 14);
  exif.writeUInt32LE(26, 18);
  exif.writeUInt16LE(1, 26);
  exif.writeUInt16LE(0x9003, 28);
  exif.writeUInt16LE(2, 30);
  exif.writeUInt32LE(value.length + 1, 32);
  exif.writeUInt32LE(44, 36);
  exif.write(value, 44);
  return new File(
    [
      new Uint8Array([255, 216, 255, 225, 0, 8 + exif.length]),
      "Exif\0\0",
      exif,
    ],
    "PHOTO.jpg",
  );
}
it("preserves local midnight and date-only originals without using modification time", async () => {
  expect(await capture(jpg("2024:02:29 00:02:03"), "image/jpeg")).toBe(
    "2024-02-29T00:02:03",
  );
  expect(await capture(jpg("2020:01:01"), "image/jpeg")).toBe("2020-01-01");
  expect(await capture(jpg("2023:02:29"), "image/jpeg")).toBeUndefined();
  expect(
    await capture(new File(["broken"], "2024-01-01.jpg"), "image/jpeg"),
  ).toBeUndefined();
});
it("uses explicit QuickTime creation time past mdat, never the container clock", async () => {
  const box = (tag: string, data: string) =>
    String.fromCharCode(0, 0, 0, data.length + 8) + tag + data;
  const key = box(
    "keys",
    `\0\0\0\0\0\0\0\x01${box("mdta", "com.apple.quicktime.creationdate")}`,
  );
  const list = box(
    "ilst",
    box(
      "\0\0\0\x01",
      box("data", "\0\0\0\x01\0\0\0\0" + "2021-04-02T00:02:01+0900"),
    ),
  );
  const mov = (meta: string) =>
    new File(
      [
        new Uint8Array(
          Buffer.from(
            box("mdat", "video") + box("moov", box("mvhd", "123456789") + meta),
            "latin1",
          ),
        ),
      ],
      "clip.mov",
    );
  expect(await capture(mov(box("meta", key + list)), "video/quicktime")).toBe(
    "2021-04-02T00:02:01+09:00",
  );
  expect(await capture(mov(""), "video/mp4")).toBeUndefined();
});
it("matches only one exact companion in the same folder selection", async () => {
  const file = (path: string, title = "photo.jpg") =>
    Object.defineProperty(
      new File(
        [
          JSON.stringify({
            title,
            photoTakenTime: { timestamp: "1704067200" },
          }),
        ],
        path.split("/").pop() ?? "",
      ),
      "webkitRelativePath",
      { value: path },
    );
  const photo = file("A/photo.jpg");
  const json = file("A/photo.jpg.json");
  const match = (...others: File[]) => sidecars([photo, ...others])(photo);
  expect(match(file("B/photo.jpg.json"))).toBeUndefined();
  expect(
    match(json, file("A/photo.jpg.supplemental-metadata.json")),
  ).toBeUndefined();
  expect(match(json, json)).toBeUndefined();
  expect(match(json, file("A/photo.jpg"))).toBeUndefined();
  expect(
    await capture(
      photo,
      "image/jpeg",
      match(file("A/photo.jpg.json", "other")),
    ),
  ).toBeUndefined();
  expect(await capture(photo, "image/jpeg", match(json))).toBe(
    "2024-01-01T00:00:00Z",
  );
});
it("同じ出力の分割番号だけを無視し、別の親・出力・アルバム・複数候補を結び付けない", () => {
  const file = (path: string) =>
    Object.defineProperty(
      new File([], path.split("/").at(-1) ?? ""),
      "webkitRelativePath",
      { value: path },
    );
  const root = "本人/takeout-20261001T123456Z-3-";
  const path = "/Takeout/Google フォト/旅行/clip.MP4";
  const video = file(`${root}001${path}`);
  const second = `${root}002${path}.supplemental-metadata.json`;
  const json = file(second);
  const match = (...others: File[]) => sidecars([video, ...others])(video);
  expect(match(json)).toBe(json);
  for (const invalid of [
    second.replace("本人", "相手"),
    second.replace("123456", "123457"),
    second.replace("Z-3", "Z-4"),
    second.replace("旅行", "家族"),
    second.replace("MP4", "mp4"),
    second.replace("002", "000"),
    second.replace("Google フォト", "Google Photos"),
  ])
    expect(match(file(invalid))).toBeUndefined();
  expect(match(json, file(second.replace("002", "003")))).toBeUndefined();
  expect(match(json, file(`${root}003${path}`))).toBeUndefined();
  const plain = file(`写真/001${path}`);
  expect(
    sidecars([plain, file(`写真/002${path}.json`)])(plain),
  ).toBeUndefined();
});

it("validates calendar values independently of digest and byte count", async () => {
  const plain = {
    title: "a",
    type: "image/jpeg" as const,
    bytes: 1,
    hashes: ["0".repeat(64)],
  };
  for (const captured of [
    "2020-00-00",
    "2022-01-01T24:01:01",
    "2020-01-01T00:00:00+23:00",
    "2023-02-29",
    "2024-01-01 GPS",
  ]) {
    expect(validCapture(captured)).toBe(false);
    expect(valid({ ...plain, captured })).toBe(false);
  }
  const dated = { ...plain, captured: "2024-02-29" };
  expect(valid(dated)).toBe(true);
  expect(await contentId(dated)).toEqual(await contentId(plain));
});

it("follows only the primary HEIF image's explicit Exif reference", async () => {
  const be = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const box = (name: string, ...chunks: Buffer[]) => {
    const data = Buffer.concat(chunks);
    return Buffer.concat([be(8 + data.length), Buffer.from(name), data]);
  };
  const payload = Buffer.concat([
    be(0),
    Buffer.from(await jpg("2021:03:04").slice(12).arrayBuffer()),
  ]);
  const make = (target: number, offset: number) =>
    box(
      "meta",
      be(0),
      box("pitm", be(0), Buffer.from([0, 1])),
      box("iref", be(0), box("cdsc", Buffer.from([0, 2, 0, 1, 0, target]))),
      box(
        "iinf",
        be(0),
        Buffer.from([0, 1]),
        box("infe", be(2 << 24), be(2 << 16), Buffer.from("Exif\0")),
      ),
      box(
        "iloc",
        be(0),
        Buffer.from([0x44, 0, 0, 1, 0, 2, 0, 0, 0, 1]),
        be(offset),
        be(payload.length),
      ),
    );
  const heic = (target: number) =>
    new File(
      [make(target, make(target, 0).length + 8), box("mdat", payload)],
      "sample.heic",
    );
  expect(await capture(heic(1), "image/heic")).toBe("2021-03-04");
  expect(await capture(heic(3), "image/heic")).toBeUndefined();
});
