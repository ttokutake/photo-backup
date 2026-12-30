import type { Media } from "../shared/media";

export type Entry = Omit<Media, "shared"> & {
  owner: string;
  recipient?: string;
  bytes: number;
  thumbnailBytes: number;
};

export function visible(entries: Entry[], viewer: string) {
  return entries.filter(
    (item) => item.owner === viewer || item.recipient === viewer,
  );
}

export function describe({ id, title, kind, date, recipient }: Entry): Media {
  return { id, title, kind, date, shared: recipient !== undefined };
}

// A single inclusive interval. Multi-range responses are deliberately unsupported.
export function interval(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1]
    ? Number(match[1])
    : Math.max(0, size - Number(match[2]));
  const end =
    match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end ? { start, end } : null;
}
