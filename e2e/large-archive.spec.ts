import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { crc32 } from "node:zlib";
import { expect, test } from "@playwright/test";

// 非圧縮の 2 GiB 分はスパースファイルの穴にして、目次だけを実際に書き込む。
function large(path: string, n: string, checksum: number) {
  const size = 2 ** 31;
  const name = Buffer.from(`Takeout/Google フォト/旅行/${n}.mp4`);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x800, 6);
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(size, 18);
  header.writeUInt32LE(size, 22);
  header.writeUInt16LE(name.length, 26);
  const offset = 30 + name.length + size;
  const dir = Buffer.alloc(46);
  dir.writeUInt32LE(0x02014b50);
  dir.writeUInt16LE(20, 4);
  header.copy(dir, 6, 4);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(dir.length + name.length, 12);
  end.writeUInt32LE(offset, 16);
  const fd = openSync(path, "wx");
  try {
    writeSync(fd, Buffer.concat([header, name]));
    const tail = Buffer.concat([dir, name, end]);
    writeSync(fd, tail, 0, tail.length, offset);
  } finally {
    closeSync(fd);
  }
}
test("2 GiB × 2 パートの目次を範囲読みする", async ({
  page,
  browserName,
}, info) => {
  test.skip(
    browserName !== "chromium",
    "ローカルファイルとヒープを CDP で計測",
  );
  const blank = Buffer.alloc(1024 * 1024);
  let checksum = 0;
  for (let i = 0; i < 2048; i++) checksum = crc32(blank, checksum);
  const files = ["001", "002"].map((n) => {
    const path = info.outputPath(`takeout-20260401T120000Z-1-${n}.zip`);
    large(path, n, checksum);
    return path;
  });
  try {
    await page.goto("/");
    await page.locator("#pick").click();
    const cdp = await page.context().newCDPSession(page);
    const before = await cdp.send("Runtime.getHeapUsage");
    await page.evaluate(() => {
      const original = Blob.prototype.arrayBuffer;
      const stream = Blob.prototype.stream;
      let read = 0;
      Blob.prototype.arrayBuffer = function () {
        read += this.size;
        return original.call(this);
      };
      Blob.prototype.stream = function () {
        read += this.size;
        return stream.call(this);
      };
      Object.assign(window, { read: () => read });
    });
    const picker = page.waitForEvent("filechooser");
    await page.locator("#chooseZip").click();
    await (await picker).setFiles(files);
    await expect(page.locator("#total")).toContainText("候補 2件");
    const after = await cdp.send("Runtime.getHeapUsage");
    const bytes = await page.evaluate(() => Reflect.get(window, "read")());
    console.log(
      "読み出し合計",
      bytes,
      "JS ヒープ差",
      after.usedSize - before.usedSize,
    );
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(1024 * 1024);
  } finally {
    for (const file of files) unlinkSync(file);
  }
});
