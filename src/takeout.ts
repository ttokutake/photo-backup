import {
  BlobReader,
  type FileEntry,
  ZipReader,
} from "@zip.js/zip.js/lib/zip-core-native.js";
import { maxFile } from "../shared/backup";
import { type Candidate, format } from "./backup";
import { sidecars } from "./capture";

const MiB = 1024 * 1024;
const album = /^Takeout\/Google (?:フォト|Photos)\/(?:[^/]+\/)+[^/]+$/;

// 異常な目次長を指定されても、巨大なバッファを割り当てない。
class Part extends BlobReader {
  override readUint8Array(offset: number, length: number) {
    if (length > 16 * MiB || offset < 0 || offset + length > this.size)
      throw Error();
    return super.readUint8Array(offset, length);
  }
}

type Member = {
  name: string;
  archive: File;
  entry: FileEntry;
  webkitRelativePath: string;
};

export type ZipSource = {
  name: string;
  size: number;
  webkitRelativePath: string;
  open(signal: AbortSignal): Promise<{
    file: File;
    sidecar?: File;
    release?: () => Promise<void>;
  }>;
};

async function extract(
  { archive, entry, name }: Member,
  type: string,
  signal: AbortSignal,
) {
  const size = entry.uncompressedSize;
  const stored = entry.compressionMethod === 0;
  const chunks: BlobPart[] = [];
  let output: FileSystemWritableFileStream | undefined;
  let release: (() => Promise<void>) | undefined;
  let temp: FileSystemFileHandle | undefined;
  try {
    signal.throwIfAborted();
    // 圧縮された大きい動画だけ一時ファイルに流す。ZIP 内のパスは使わない。
    if (!stored && size > 32 * MiB) {
      const root = await navigator.storage.getDirectory();
      const key = `photo-takeout-${crypto.randomUUID()}`;
      temp = await root.getFileHandle(key, { create: true });
      release = () => root.removeEntry(key);
      output = await temp.createWritable();
    }
    let written = 0;
    await entry.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          signal.throwIfAborted();
          written += chunk.byteLength;
          if (written > size) throw Error();
          if (output) return output.write(chunk as Uint8Array<ArrayBuffer>);
          if (!stored)
            chunks.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
        },
      }),
      { signal },
    );
    signal.throwIfAborted();
    if (written !== size) throw Error();
    if (output && temp) {
      await output.close();
      chunks.push(await temp.getFile());
    } else if (stored) {
      // CRC 検証後も原本のコピーは作らず、ZIP の該当範囲を参照する。
      const offset = entry.localDirectory?.dataOffset;
      if (offset === undefined || entry.compressedSize !== size) throw Error();
      chunks.push(archive.slice(offset, offset + size));
    }
    const file = new File(chunks, name, { type });
    if (file.size !== size) throw Error();
    return { file, release };
  } catch (error) {
    await output?.abort().catch(() => {});
    await release?.();
    throw error;
  }
}

export async function scanTakeout(files: FileList, signal: AbortSignal) {
  const archives = Array.from(files).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (!archives.length || archives.length > 999) throw Error();
  const group = /^(takeout-\d{8}T\d{6}Z(?:-\d+)?-)(\d{3})\.zip$/;
  const prefix = group.exec(archives[0].name)?.[1];
  if (
    !prefix ||
    archives.some(
      (file, i) =>
        file.name !== `${prefix}${String(i + 1).padStart(3, "0")}.zip`,
    )
  )
    throw Error("parts");
  const members: Member[] = [];
  let count = 0;
  let bytes = 0;
  let skipped = 0;
  let directoryBytes = 0;
  for (const archive of archives) {
    signal.throwIfAborted();
    const reader = new ZipReader(new Part(archive), {
      useWebWorkers: false,
      strictness: "strict",
      checkCrc32: true,
      checkOverlappingEntry: true,
    });
    try {
      let found = false;
      // strict で絶対パス・親ディレクトリ・空のパス要素も拒否する。
      for await (const entry of reader.getEntriesGenerator()) {
        signal.throwIfAborted();
        const { filename, uncompressedSize: size, compressedSize } = entry;
        bytes += size;
        if (
          ++count > 50000 ||
          bytes > 100_000_000_000 ||
          !Number.isSafeInteger(size) ||
          size > Math.max(MiB, compressedSize * 200) ||
          compressedSize > archive.size ||
          filename.length > 1024 ||
          filename.includes("\\") ||
          filename.includes("\uFFFD") ||
          entry.symlink ||
          entry.encrypted ||
          ![0, 8].includes(entry.compressionMethod)
        )
          throw Error();
        if (entry.directory) continue;
        if (!album.test(filename)) {
          if (!filename.endsWith(".json")) skipped++;
          continue;
        }
        found = true;
        members.push({
          archive,
          entry,
          name: filename.slice(filename.lastIndexOf("/") + 1),
          webkitRelativePath: filename,
        });
      }
      directoryBytes += reader.directoryLength ?? Infinity;
      if (!found || directoryBytes > 32 * MiB) throw Error();
    } finally {
      await reader.close();
    }
  }
  // 同じ出力と確認できたので、パート名を含まない相対パスでフォルダと同じ照合を行う。
  const companion = sidecars(members);
  const media = new Set<string>();
  const candidates: Candidate[] = [];
  for (const member of members) {
    const { webkitRelativePath: path, entry, name } = member;
    if (path.endsWith(".json")) continue;
    const type = format({ name, type: "" });
    const size = entry.uncompressedSize;
    if (!type || !size || size > maxFile) {
      skipped++;
      continue;
    }
    if (media.has(path)) throw Error();
    media.add(path);
    const meta = companion(member);
    const file: ZipSource = {
      name,
      size,
      webkitRelativePath: path,
      async open(signal) {
        const sidecar =
          meta && meta.entry.uncompressedSize <= 256 * 1024
            ? (await extract(meta, "application/json", signal)).file
            : undefined;
        return { ...(await extract(member, type, signal)), sidecar };
      },
    };
    candidates.push({
      key: candidates.length,
      file,
      type,
      checked: true,
      done: false,
    });
  }
  return { candidates, skipped };
}
