import { expect, it } from "vitest";
import { block, fingerprint, maxFile, maxThumb } from "../shared/backup";
import { capacity, contentId, fits, valid } from "./backup";

it("admits 15 GB and reserves thumbnails at the shared 100 GB boundary", () => {
  expect(fits(capacity - maxFile - maxThumb, maxFile)).toBe(true);
  expect(fits(capacity - maxFile - maxThumb + 1, maxFile)).toBe(false);
  for (const bytes of [0, -1, NaN, Infinity, 1.5, maxFile + 1])
    expect(fits(0, bytes)).toBe(false);
});
it("binds the ordered chunks and exact length", async () => {
  const data = new Blob([new Uint8Array(block), "x"]);
  const progress: number[] = [];
  const hashes = await fingerprint(data, new AbortController().signal, (n) =>
    progress.push(n),
  );
  expect(progress).toEqual([block, data.size]);
  const input = {
    bytes: data.size,
    hashes,
    title: "same.jpg",
    type: "image/jpeg" as const,
  };
  expect(valid(input)).toBe(true);
  expect(valid({ ...input, hashes: hashes.slice(1) })).toBe(false);
  expect(valid({ ...input, type: "text/html" as never })).toBe(false);
  expect(await contentId(input)).not.toBe(
    await contentId({ ...input, hashes: hashes.toReversed() }),
  );
  expect(await contentId(input)).not.toBe(
    await contentId({ ...input, bytes: data.size + 1 }),
  );
});
