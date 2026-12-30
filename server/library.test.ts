import { expect, it } from "vitest";
import { describeMedia, type Entry, interval } from "./library";

it("distinguishes an owner from a recipient in the view", () => {
  const entry: Entry = {
    id: "one",
    owner: "a",
    recipient: "b",
    title: "image",
    kind: "photo",
    date: "2026-01-01",
    bytes: 2,
    thumbnailBytes: 1,
  };
  expect(describeMedia(entry, "b")).toMatchObject({
    mine: false,
    shared: true,
  });
  delete entry.recipient;
  expect(describeMedia(entry, "b").shared).toBe(false);
  expect(describeMedia(entry, "a").mine).toBe(true);
});
it.each([
  "bytes=-0",
  "bytes=-",
  "bytes=9-8",
  "bytes=10-",
  "bytes=0-1,4-7",
  "items=1-2",
])("rejects %s", (header) => {
  expect(interval(header, 10)).toBeNull();
});
it.each([
  ["bytes=2-", 2],
  ["bytes=-3", 7],
  ["bytes=0-20", 0],
] as const)("bounds %s", (header, start) => {
  expect(interval(header, 10)).toEqual({ start, end: 9 });
});
