import { useLayoutEffect, useRef, useState } from "react";
import { photoLimit } from "../shared/media";
import { Spinner } from "./Icon";
import {
  type Cached,
  countLimit,
  lifetime,
  lookup,
  prune,
  save,
} from "./photoStore";

const recent = new Map<string, Cached>();
let scope = "";

export function clearPhotos(keepDisk = false) {
  if (!keepDisk) prune("");
  recent.clear();
  scope = "";
}

export function photoScope(
  member: string,
  catalog: string | undefined,
  generation: string,
) {
  const next = JSON.stringify([member, catalog, generation]);
  if (scope !== next) {
    recent.clear();
    prune(catalog && generation ? next : "");
  }
  scope = next;
}

function remember(path: string, entry: Cached) {
  recent.delete(path);
  if (entry.blob.size > photoLimit) return;
  let bytes = entry.blob.size;
  for (const photo of recent.values()) bytes += photo.blob.size;
  for (const [key, photo] of recent) {
    if (recent.size < countLimit && bytes <= photoLimit) break;
    recent.delete(key);
    bytes -= photo.blob.size;
  }
  recent.set(path, entry);
}

export function Photo({
  path,
  thumbnail,
  title,
  member,
  catalog,
  generation,
  failed,
}: {
  path: string;
  thumbnail?: string;
  title: string;
  member: string;
  catalog?: string;
  generation: string;
  failed: () => void;
}) {
  const [ready, setReady] = useState(false);
  const preview = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = preview.current;
    if (!canvas || !thumbnail) return;
    const image = document.querySelector<HTMLImageElement>(
      `[data-id] img[src="${CSS.escape(thumbnail)}"]`,
    );
    if (!image?.complete || !image.naturalWidth) return;
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (context) {
      context.drawImage(image, 0, 0);
      canvas.hidden = false;
    }
  }, [thumbnail]);
  const img = useRef<HTMLImageElement>(null);
  useLayoutEffect(() => {
    if (!catalog || !generation) {
      // WebKit が同じページ内の画像を無通信で再利用しないよう、直接表示にも毎回固有の URL を使う。
      if (img.current) img.current.src = `${path}?view=${crypto.randomUUID()}`;
      return;
    }
    const catalogId = catalog;
    const controller = new AbortController();
    const signal = controller.signal;
    let url: string | undefined;
    async function load() {
      const session = JSON.stringify([member, catalogId, generation]);
      const entry = recent.get(path) ?? (await lookup(session, path));
      if (signal.aborted || document.hidden) return;
      const cached = entry && entry.until > Date.now() ? entry : undefined;
      const headers = new Headers({
        "X-Photo-Member": member,
        "X-Photo-Catalog-Id": catalogId,
        "X-Photo-Generation": generation,
      });
      if (cached) headers.set("X-Photo-Version", cached.tag);
      const response = await fetch(path, {
        headers,
        signal,
        redirect: "error",
        cache: "no-store",
      });
      const tag = response.headers.get("ETag");
      let blob: Blob;
      if (response.status === 204 && cached && tag === cached.tag) {
        blob = cached.blob;
      } else if (
        response.status === 200 &&
        response.headers.get("Content-Type")?.startsWith("image/")
      ) {
        blob = await response.blob();
      } else throw Error();
      if (signal.aborted || document.hidden || !img.current) return;
      if (tag && blob.size <= photoLimit) {
        const next = {
          blob,
          tag,
          until:
            response.status === 204 && cached
              ? cached.until
              : Date.now() + lifetime,
        };
        remember(path, next);
        void save(session, path, next, response.status === 204);
      } else clearPhotos();
      url = URL.createObjectURL(blob);
      img.current.src = url;
    }
    load().catch(() => {
      if (!signal.aborted) {
        clearPhotos();
        failed();
      }
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, member, catalog, generation, failed]);
  return (
    <>
      {!ready && (
        <div className="pendingPhoto">
          {thumbnail && <canvas ref={preview} hidden />}
          <span aria-busy="true" role="status" aria-label="写真を読み込み中">
            <Spinner />
          </span>
        </div>
      )}
      <img
        ref={img}
        hidden={!ready}
        alt={ready ? title : ""}
        onLoad={() => setReady(true)}
        onError={() => {
          clearPhotos();
          failed();
        }}
      />
    </>
  );
}
