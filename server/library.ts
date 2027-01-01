import { type Media, photoLimit } from "../shared/media";

export type Entry = Omit<Media, "shared" | "mine" | "preview"> & {
  identity?: string;
  owner: string;
  recipient?: string;
  bytes: number;
  thumbnailBytes: number;
  type?: import("../shared/backup").Format;
};

export function describeMedia(
  {
    id,
    title,
    kind,
    date,
    captured,
    recipient,
    owner,
    bytes,
    thumbnailBytes,
    thumbnailVersion,
  }: Entry,
  viewer: string,
): Media {
  return {
    id,
    title,
    kind,
    date,
    captured,
    shared: !!recipient,
    mine: viewer === owner,
    direct: kind === "photo" && bytes > photoLimit ? true : undefined,
    preview: thumbnailBytes > 0,
    thumbnailVersion,
  };
}

// 両端を含む単一区間だけを扱う。複数範囲の応答は意図的にサポートしない。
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
