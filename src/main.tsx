import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { Media } from "../shared/media";
import { Backup } from "./BackupPanel";
import "./style.css";

type Preview = { group: Media[]; index: number };
function releaseOnDetach(video: HTMLVideoElement | null) {
  if (video)
    return () => {
      video.removeAttribute("src");
      video.load();
    };
}
function Viewer({
  group,
  index,
  member,
  refresh,
  close,
}: Preview & { member: string; refresh: () => void; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [position, move] = useState(index);
  const item = group[position];
  const [sharing, setSharing] = useState<{ id: string; failed: boolean }>();
  const [failed, setFailed] = useState("");

  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  const path = `/api/media/${item.id}/`;
  async function share() {
    setSharing({ id: item.id, failed: false });
    try {
      const result = await fetch(`${path}share`, {
        method: item.shared ? "DELETE" : "PUT",
        headers: { "X-Photo-Member": member },
        redirect: "error",
      });
      if (!result.ok) throw Error();
      refresh();
    } catch {
      setSharing({ id: item.id, failed: true });
    }
  }
  function change(i: number) {
    setFailed("");
    move(i);
  }
  const error = () => setFailed(item.id);
  return (
    <dialog id="preview" ref={dialog} aria-labelledby="title" onClose={close}>
      <form method="dialog">
        <h2 id="title">{item.title}</h2>
        {item.mine && (
          <button
            type="button"
            id="share"
            onClick={share}
            disabled={sharing?.id === item.id}
          >
            {sharing?.id === item.id && sharing.failed
              ? "失敗・更新してください"
              : item.shared
                ? "共有を解除"
                : "相手に共有"}
          </button>
        )}
        <button type="submit">閉じる</button>
      </form>
      <div id="viewer">
        {failed === item.id ? (
          "読み込めません。一覧を再読み込みしてください。"
        ) : item.kind === "video" ? (
          <video
            key={item.id}
            ref={releaseOnDetach}
            controls
            playsInline
            muted
            autoPlay
            src={`${path}original`}
            onError={error}
          />
        ) : (
          <img
            key={item.id}
            src={`${path}original`}
            alt={item.title}
            onError={error}
          />
        )}
      </div>
      <footer>
        <button
          type="button"
          id="prev"
          aria-label="前へ"
          disabled={!position}
          onClick={() => change(position - 1)}
        >
          ‹
        </button>
        <a href={`${path}download`} download>
          原本をダウンロード ↓
        </a>
        <button
          type="button"
          id="next"
          aria-label="次へ"
          disabled={position === group.length - 1}
          onClick={() => change(position + 1)}
        >
          ›
        </button>
      </footer>
    </dialog>
  );
}
function Thumbnail({
  id,
  thumbnailVersion,
}: Pick<Media, "id" | "thumbnailVersion">) {
  const [error, fail] = useState(false);
  return (
    <img
      alt={error ? "プレビューなし" : ""}
      draggable={false}
      loading="lazy"
      src={`/api/media/${id}/thumb${thumbnailVersion ? `?v=${thumbnailVersion}` : ""}`}
      onError={() => fail(true)}
    />
  );
}
type Page = {
  catalogId?: string;
  member: string;
  local: boolean;
  items: Media[];
  cursor: string;
};
const filters = ["すべて", "写真", "動画", "共有中"];
function App() {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState(0);
  const [chosen, choose] = useState<Set<string>>();
  const [preview, show] = useState<Preview>();
  const backup = useRef<Backup>(null);
  const pending = useRef<AbortController | null>(null);
  const press = useRef({ timer: 0, x: 0, y: 0, ignore: false });
  useLayoutEffect(() => {
    const cancel = () => {
      clearTimeout(press.current.timer);
      press.current.ignore = true;
    };
    window.addEventListener("scroll", cancel);
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      cancel();
      window.removeEventListener("scroll", cancel);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, []);
  const clear = useCallback((preserve = false) => {
    pending.current?.abort();
    backup.current?.clear(preserve);
    setPage(undefined);
    choose(undefined);
    show(undefined);
    setError(false);
    setLoading(true);
  }, []);
  const load = useCallback(
    async (previous?: Page, preserve = false) => {
      if (!previous) clear(preserve);
      if (document.hidden) return;
      setLoading(true);
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      try {
        const result = await fetch(
          previous
            ? `/api/media?before=${encodeURIComponent(previous.cursor)}`
            : "/api/media",
          { signal, redirect: "error" },
        );
        if (!result.ok) throw Error();
        const data: Media[] = await result.json();
        if (signal.aborted) return;
        const member = result.headers.get("X-Photo-Member");
        const storage = result.headers.get("X-Photo-Storage");
        if (
          !member ||
          (previous && member !== previous.member) ||
          !Array.isArray(data) ||
          (storage !== "local" && storage !== "b2")
        )
          throw Error();
        const id = result.headers.get("X-Photo-Catalog-Id");
        const catalogId =
          result.status === 200 && id && /^[0-9a-f]{64}$/.test(id)
            ? id
            : undefined;
        if (
          previous?.catalogId &&
          catalogId &&
          previous.catalogId !== catalogId
        )
          throw Error();
        setPage({
          catalogId,
          member,
          local: storage === "local",
          cursor: result.headers.get("X-Next") ?? "",
          items: previous ? [...previous.items, ...data] : data,
        });
        setLoading(false);
      } catch {
        if (signal.aborted) return;
        clear();
        setError(true);
      }
    },
    [clear],
  );
  useLayoutEffect(() => {
    // ブラウザがページのスナップショットを取る前に、非公開の内容を同期的に取り除く。
    const visibility = () =>
      flushSync(() => {
        void load(undefined, true);
      });
    const hide = () => flushSync(() => clear());
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    void load();
    return () => {
      pending.current?.abort();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
    };
  }, [clear, load]);
  const items = page?.items ?? [];
  const shown = items.filter(
    (item) =>
      [true, item.kind === "photo", item.kind === "video", item.shared][filter],
  );
  const visible = new Set(shown.map((item) => item.id));
  const refresh = () => void load();
  function toggle(item: Media) {
    const next = new Set(chosen);
    if (!next.delete(item.id)) next.add(item.id);
    choose(next.size ? next : undefined);
  }
  return (
    <Backup
      ref={backup}
      catalogId={page?.catalogId}
      member={page?.member ?? ""}
      local={page?.local ?? false}
      refresh={refresh}
    >
      <div className="toolbar" id="selection" hidden={!chosen}>
        <button type="button" onClick={() => choose(undefined)}>
          選択終了
        </button>
        <output>{chosen?.size ?? 0}件選択中</output>
        <button
          type="button"
          id="inspect"
          disabled={!chosen?.size}
          onClick={() =>
            show({
              group: shown.filter((item) => chosen?.has(item.id)),
              index: 0,
            })
          }
        >
          選択分を見る
        </button>
      </div>
      <nav aria-label="表示する項目" hidden={!!chosen}>
        {filters.map((label, i) => (
          <button
            type="button"
            key={label}
            disabled={!page}
            aria-pressed={filter === i}
            onClick={() => setFilter(i)}
          >
            {label}
          </button>
        ))}
      </nav>
      <p role="status">
        {error
          ? "一覧を取得できません。ログイン状態と接続を確認してください。"
          : !page
            ? "読み込み中…"
            : shown.length
              ? ""
              : "表示できる項目がありません"}
      </p>
      <button type="button" id="retry" hidden={!error} onClick={refresh}>
        再読み込み
      </button>
      {!page && !error && loading && (
        <div id="loadingTiles" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
          <span />
          <span />
        </div>
      )}
      <div id="gallery">
        {Object.entries(Object.groupBy(items, (item) => item.date)).map(
          ([date, group]) => (
            <section
              key={date}
              data-date={date}
              hidden={!group?.some((item) => visible.has(item.id))}
            >
              <h2>
                {new Date(`${date}T00:00:00`).toLocaleDateString("ja-JP", {
                  dateStyle: "long",
                })}
              </h2>
              {group?.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  data-id={item.id}
                  hidden={!visible.has(item.id)}
                  aria-pressed={chosen?.has(item.id)}
                  title="長押しまたは Shift + Enter で選択"
                  aria-keyshortcuts="Shift+Enter"
                  onContextMenu={(e) => e.preventDefault()}
                  onPointerDown={(e) => {
                    const p = press.current;
                    clearTimeout(p.timer);
                    p.ignore = !e.isPrimary || e.button !== 0;
                    if (p.ignore) return;
                    p.x = e.clientX;
                    p.y = e.clientY;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    p.timer = window.setTimeout(() => {
                      p.ignore = true;
                      toggle(item);
                    }, 500);
                  }}
                  onPointerMove={(e) => {
                    const p = press.current;
                    if (
                      e.currentTarget.hasPointerCapture(e.pointerId) &&
                      Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10
                    ) {
                      clearTimeout(p.timer);
                      p.ignore = true;
                    }
                  }}
                  onPointerCancel={() => {
                    clearTimeout(press.current.timer);
                    press.current.ignore = true;
                  }}
                  onPointerUp={() => clearTimeout(press.current.timer)}
                  onClick={(e) => {
                    // 長押しやスワイプ直後の合成クリックでは閲覧も選択も行わない。
                    if (e.detail && press.current.ignore) return;
                    if (chosen || e.shiftKey) toggle(item);
                    else show({ group: shown, index: shown.indexOf(item) });
                  }}
                >
                  {item.preview && (
                    <Thumbnail
                      key={item.thumbnailVersion}
                      id={item.id}
                      thumbnailVersion={item.thumbnailVersion}
                    />
                  )}
                  <span>
                    {item.kind === "video" ? "▶ " : ""}
                    {item.title}
                  </span>
                  {item.shared && <small>共有中</small>}
                </button>
              ))}
            </section>
          ),
        )}
      </div>
      <button
        type="button"
        id="more"
        hidden={!page?.cursor}
        disabled={loading}
        onClick={() => load(page)}
      >
        さらに読み込む
      </button>
      {preview && page && (
        <Viewer
          {...preview}
          member={page.member}
          refresh={refresh}
          close={() => show(undefined)}
        />
      )}
    </Backup>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
