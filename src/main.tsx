import {
  useCallback,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { type Media, shareBatchSize } from "../shared/media";
import { Backup } from "./BackupPanel";
import { forget } from "./checkpoint";
import { Icon, Spinner } from "./Icon";
import { clearPhotos, Photo, photoScope } from "./Photo";
import "./style.css";

type Preview = {
  group: Media[];
  index: number;
  restored?: boolean;
  showDetails?: boolean;
};
type Bookmark = {
  viewer?: { id: string; details: boolean };
  selected?: Set<string>;
  selectedDays?: Set<string>;
  scroll: number;
  draft?: string;
  member: string;
  catalogId: string;
  generation: string;
  filter: number;
};
function matchesFilter(item: Media, filter: number) {
  return [true, item.kind === "photo", item.kind === "video", item.shared][
    filter
  ];
}
function releaseOnDetach(video: HTMLVideoElement | null) {
  if (video)
    return () => {
      video.removeAttribute("src");
      video.load();
    };
}
function detailDate(value: string) {
  // 時差のない撮影日時や日付だけの保存日は端末の時刻として解釈しない。
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return value.replace("T", " ");
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(value));
  const { year, month, day, hour, minute, second } = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${year.padStart(4, "0")}-${month}-${day} ${hour}:${minute}:${second}`;
}
// 一覧とモーダル内にそれぞれ読み上げ領域を置き、フォーカスは移さない。
function useToast() {
  const [text, notify] = useState("");
  useLayoutEffect(() => {
    if (!text) return;
    const dismiss = () => notify("");
    const timer = window.setTimeout(dismiss, 5000);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", dismiss, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", dismiss, true);
    };
  }, [text]);
  return [
    <div key="toast" className="toast" role="status" aria-atomic="true">
      {text}
    </div>,
    notify,
  ] as const;
}

function Viewer({
  group,
  index,
  restored,
  showDetails,
  remember,
  catalog,
  generation,
  member,
  remove,
  update,
  close,
}: Preview & {
  catalog?: string;
  generation: string;
  remember: (id: string, details: boolean) => void;
  member: string;
  remove: (items: Media[]) => void;
  update: (item: Media) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [position, move] = useState(index);
  const item = group[position];
  const [details, info] = useState(!!showDetails);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [toast, notify] = useToast();
  const [sharing, setSharing] = useState<{ id: string; failed: boolean }>();
  const [failed, setFailed] = useState("");
  const [restorePaused, setRestorePaused] = useState(!!restored);
  const playId =
    item.kind === "video" && !restorePaused && failed !== item.id
      ? item.id
      : undefined;

  useLayoutEffect(() => {
    dialog.current?.showModal();
  }, []);
  useLayoutEffect(() => {
    // 開いた直後の操作中に再生を要求する。端末が拒否しても標準の操作は残す。
    if (!playId || document.hidden) return;
    const player = dialog.current?.querySelector("video");
    if (player?.paused) void player.play().catch(() => {});
  }, [playId]);
  useLayoutEffect(() => {
    // 一覧側で表示を消す前に、スワイプ後の現在位置だけを記憶する。
    const hide = () => {
      if (document.hidden && dialog.current?.open && failed !== item.id)
        remember(item.id, details);
    };
    document.addEventListener("visibilitychange", hide, true);
    return () => document.removeEventListener("visibilitychange", hide, true);
  }, [remember, item.id, failed, details]);
  const path = `/api/media/${item.id}/`;
  async function share() {
    setSharing({ id: item.id, failed: false });
    try {
      const result = await fetch(`${path}share`, {
        method: item.shared ? "DELETE" : "PUT",
        headers: { "X-Photo-Member": member },
        redirect: "error",
      });
      if (result.status !== 204) throw Error();
      update({ ...item, shared: !item.shared });
      setSharing(undefined);
      if (dialog.current?.getAttribute("data-item") === item.id)
        notify(item.shared ? "共有を解除しました。" : "相手に共有しました。");
    } catch {
      setSharing({ id: item.id, failed: true });
    }
  }
  function change(i: number) {
    if (i < 0 || i >= group.length) return;
    info(false);
    setRestorePaused(false);
    setFailed("");
    move(i);
  }
  const error = useCallback(() => setFailed(item.id), [item.id]);
  return (
    <dialog
      id="preview"
      data-item={item.id}
      ref={dialog}
      aria-label={item.title}
      onClose={close}
      onKeyDown={(event) => {
        if (
          event.target instanceof HTMLVideoElement ||
          event.altKey ||
          event.metaKey ||
          event.ctrlKey
        )
          return;
        if (event.key === "ArrowLeft") change(position - 1);
        if (event.key === "ArrowRight") change(position + 1);
      }}
    >
      <form method="dialog">
        <button type="submit" aria-label="閉じる">
          <Icon name="close" />
        </button>
        <b>
          {position + 1} / {group.length}
        </b>
        <button
          type="button"
          aria-label="詳細"
          aria-controls={details ? "metadata" : undefined}
          aria-expanded={details}
          onClick={() => info(!details)}
        >
          <Icon name="info" />
        </button>
      </form>
      <div
        id="viewer"
        onTouchStart={(e) => {
          const t = e.touches[0];
          touch.current =
            e.touches.length === 1 &&
            !(e.target instanceof HTMLVideoElement) &&
            (window.visualViewport?.scale ?? 1) <= 1
              ? { x: t.clientX, y: t.clientY }
              : null;
        }}
        onTouchCancel={() => {
          touch.current = null;
        }}
        onTouchEnd={(e) => {
          const from = touch.current;
          touch.current = null;
          if (
            !from ||
            e.touches.length ||
            (window.visualViewport?.scale ?? 1) > 1
          )
            return;
          const end = e.changedTouches[0];
          const dx = end.clientX - from.x;
          if (
            Math.abs(dx) > 55 &&
            Math.abs(dx) > 2 * Math.abs(end.clientY - from.y)
          )
            change(position + (dx < 0 ? 1 : -1));
        }}
      >
        {failed === item.id ? (
          item.kind === "video" ? (
            <div>
              <p role="alert">動画を読み込めませんでした。</p>
              <button
                type="button"
                onClick={() => {
                  setRestorePaused(false);
                  setFailed("");
                }}
              >
                もう一度再生
              </button>
            </div>
          ) : (
            "読み込めません。一覧を再読み込みしてください。"
          )
        ) : item.kind === "video" ? (
          <video
            key={item.id}
            ref={releaseOnDetach}
            controls
            playsInline
            muted
            autoPlay={!restorePaused}
            preload={restorePaused ? "none" : undefined}
            src={`${path}original`}
            onError={error}
          />
        ) : (
          <Photo
            key={item.id}
            path={`${path}original`}
            thumbnail={
              item.preview && item.thumbnailVersion
                ? `${path}thumb?v=${item.thumbnailVersion}`
                : undefined
            }
            title={item.title}
            member={member}
            catalog={item.direct ? undefined : catalog}
            generation={generation}
            failed={error}
          />
        )}
      </div>
      {details && (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: 横向きなどで収まらない詳細をキーボードでもスクロールできるようにする。
        <aside id="metadata" aria-label="詳細" tabIndex={0}>
          <h2 id="title">{item.title}</h2>
          <p>
            {item.captured ? `撮影 ${detailDate(item.captured)}` : "撮影日不明"}
            <br />
            保存日 {detailDate(item.date)}
          </p>
        </aside>
      )}
      {toast}
      <div id="viewerActions">
        {sharing?.id === item.id && sharing.failed && (
          <p role="alert">共有状態を確認できません。再読み込みしてください。</p>
        )}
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
          {item.mine ? (
            <button
              type="button"
              id="share"
              onClick={share}
              disabled={
                !!sharing && (!sharing.failed || sharing.id === item.id)
              }
            >
              <Icon name="people" />
              {item.shared ? "共有を解除" : "相手に共有"}
            </button>
          ) : (
            <small>共有された項目</small>
          )}
          <a href={`${path}download`} download>
            <Icon name="save" />
            ダウンロード
          </a>
          {item.mine && (
            <button
              type="button"
              className="remove"
              disabled={!!sharing && !sharing.failed}
              onClick={() => remove([item])}
            >
              <Icon name="trash" />
              削除
            </button>
          )}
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
      </div>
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
  period: string;
  catalogId?: string;
  generation: string;
  member: string;
  local: boolean;
  items: Media[];
  cursor: string;
  extra?: Set<string>;
  continues?: string;
  filled?: Set<string>;
};
const filters = ["すべて", "写真", "動画", "共有中"];
function Period({
  initialDraft,
  loading,
  value,
  change,
}: {
  initialDraft?: string;
  loading: boolean;
  value: string;
  change: (period: string) => void;
}) {
  const sheet = useRef<HTMLDialogElement>(null);
  const [year, month] = value.split("-");
  const [draft, setDraft] = useState(initialDraft ?? "");
  useLayoutEffect(() => {
    if (initialDraft !== undefined) sheet.current?.showModal();
  }, [initialDraft]);
  const n = Number(draft);
  const valid = n >= 1 && n <= 9999;
  const key = draft.padStart(4, "0");
  const period =
    value === "unknown"
      ? "撮影日不明"
      : value
        ? `${year}年${month ? `${Number(month)}月` : ""}`
        : "";
  const label = period ? `絞り込み：${period}` : "絞り込み";
  function select(next: string) {
    sheet.current?.close();
    if (next !== value) change(next);
  }
  return (
    <>
      <button
        id="period"
        type="button"
        aria-haspopup="dialog"
        aria-label={loading ? `${label}、一覧を読み込み中` : label}
        aria-busy={loading}
        onClick={() => {
          if (loading) return;
          setDraft(String(Number(year) || new Date().getFullYear()));
          sheet.current?.showModal();
        }}
      >
        {period || "絞り込み"}
        {loading && <Spinner />}
      </button>
      <dialog id="calendar" ref={sheet} aria-labelledby="calendarTitle">
        <div className="toolbar">
          <h2 id="calendarTitle">絞り込み</h2>
          <button
            type="button"
            aria-label="閉じる"
            onClick={() => sheet.current?.close()}
          >
            <Icon name="close" />
          </button>
        </div>
        <button type="button" aria-pressed={!value} onClick={() => select("")}>
          全期間
        </button>
        <div className="year">
          <button
            type="button"
            aria-label="前年"
            disabled={!valid || n === 1}
            onClick={() => setDraft(String(n - 1))}
          >
            ‹
          </button>
          <label>
            <input
              aria-label="年"
              inputMode="numeric"
              maxLength={4}
              value={draft}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && valid) e.currentTarget.blur();
              }}
            />
            年
          </label>
          <button
            type="button"
            aria-label="翌年"
            disabled={!valid || n === 9999}
            onClick={() => setDraft(String(n + 1))}
          >
            ›
          </button>
        </div>
        <div className="months">
          {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => {
            const date = `${key}-${String(m).padStart(2, "0")}`;
            return (
              <button
                type="button"
                key={m}
                aria-pressed={date === value}
                disabled={!valid}
                onClick={() => select(date)}
              >
                {m}月
              </button>
            );
          })}
        </div>
        <button
          type="button"
          disabled={!valid}
          aria-pressed={value === key}
          onClick={() => select(key)}
        >
          {valid ? `${n}年のすべて` : "1〜9999年を入力してください"}
        </button>
        <button
          type="button"
          aria-pressed={value === "unknown"}
          onClick={() => select("unknown")}
        >
          撮影日不明
        </button>
      </dialog>
    </>
  );
}
type Deletion = {
  member: string;
  catalogId: string;
  generation: string;
  ids: string[];
  expires: number;
  done: number;
  step: "delete" | "check" | "retry";
  stopped?: boolean;
};

// 応答を受け取れなかった1件だけ、絞り込みやページ位置に依存せず目録で確認する。
async function deleteStep(job: Deletion) {
  const id = job.ids[job.done];
  try {
    if (job.step === "check") {
      const result = await fetch(`/api/media?item=${id}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
      if (
        result.status !== 200 ||
        result.headers.has("X-Next") ||
        result.headers.get("X-Photo-Member") !== job.member ||
        result.headers.get("X-Photo-Catalog-Id") !== job.catalogId ||
        result.headers.get("X-Photo-Generation") !== job.generation
      )
        return "unknown";
      const rows: Media[] = await result.json();
      if (!Array.isArray(rows)) return "unknown";
      if (!rows.length) return "removed";
      return rows.length === 1 && rows[0].id === id && rows[0].mine === true
        ? "remaining"
        : "unknown";
    }
    const response = await fetch(`/api/media/${id}`, {
      method: "DELETE",
      headers: {
        "X-Photo-Member": job.member,
        "X-Photo-Catalog-Id": job.catalogId,
        "X-Photo-Generation": job.generation,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(60_000),
    });
    if (response.status === 204) return "removed";
    return response.status === 424 ? "denied" : "failed";
  } catch {
    return "unknown";
  }
}

function App() {
  const requestedPeriod = useRef("");
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [readingDay, setReadingDay] = useState("");
  const [saved, setSaved] = useState(false);
  const operation = useRef<HTMLDialogElement>(null);
  const [deletion, setDeletion] = useState<Deletion>();
  const flight = useRef<{
    job: Deletion;
    response: ReturnType<typeof deleteStep>;
  } | null>(null);
  const [activity, setActivity] = useState("");
  const [toast, notify] = useToast();
  const [message, setMessage] = useState("");
  const [filter, setFilter] = useState(0);
  const [chosen, choose] = useState<Set<string>>();
  const [selectedDays, setSelectedDays] = useState<Set<string>>();
  const [preview, show] = useState<Preview>();
  const bookmark = useRef<Bookmark | null>(null);
  const viewer = useRef<Bookmark["viewer"]>(undefined);
  const restore = useRef<Bookmark | null>(null);
  useLayoutEffect(() => {
    if (page && restore.current) {
      window.scrollTo(0, restore.current.scroll);
      restore.current = null;
    }
  }, [page]);
  const rememberPage = useEffectEvent(() => {
    if (!page?.catalogId || !page.generation) {
      viewer.current = undefined;
      return;
    }
    bookmark.current = {
      member: page.member,
      catalogId: page.catalogId,
      generation: page.generation,
      filter,
      scroll: window.scrollY,
      selected:
        chosen &&
        new Set(page.items.filter((m) => chosen.has(m.id)).map((m) => m.id)),
      selectedDays: chosen ? selectedDays : undefined,
      viewer: viewer.current,
      draft: document.querySelector<HTMLInputElement>("#calendar[open] input")
        ?.value,
    };
    viewer.current = undefined;
  });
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
  const clear = useCallback(
    (preserve = false, keepDisk = false) => {
      if (!preserve) {
        setDeletion(undefined);
        if (bookmark.current) requestedPeriod.current = "";
        bookmark.current = null;
        viewer.current = undefined;
        restore.current = null;
        clearPhotos(keepDisk);
      }
      pending.current?.abort();
      operation.current?.close();
      setActivity("");
      setMessage("");
      notify("");
      backup.current?.clear(preserve);
      setSaved(false);
      setPage(undefined);
      setReadingDay("");
      setSelectedDays(undefined);
      choose(undefined);
      setFilter(0);
      show(undefined);
      setError(false);
      setLoading(true);
    },
    [notify],
  );
  const load = useCallback(
    async ({
      previous,
      preserve,
      replace,
    }: {
      previous?: Page;
      preserve?: boolean;
      replace?: Page;
    } = {}) => {
      // 撮影年月の変更と保存結果の反映では、表示中の一覧と転送キューを保つ。
      if (replace) {
        pending.current?.abort();
        setSaved(false);
      } else if (!previous) clear(preserve);
      if (document.hidden) return;
      setLoading(true);
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      try {
        const url = new URL("/api/media", location.origin);
        const period = requestedPeriod.current;
        if (period) url.searchParams.set("period", period);
        if (previous) url.searchParams.set("before", previous.cursor);
        const result = await fetch(url.pathname + url.search, {
          signal,
          redirect: "error",
        });
        if (result.status === 401 || result.status === 403) forget();
        if (!result.ok) throw Error();
        const data: Media[] = await result.json();
        if (signal.aborted) return;
        const member = result.headers.get("X-Photo-Member");
        const storage = result.headers.get("X-Photo-Storage");
        if (
          !member ||
          (previous && member !== previous.member) ||
          (replace && member !== replace.member) ||
          !Array.isArray(data) ||
          (storage !== "local" && storage !== "b2")
        )
          throw Error();
        const generation = result.headers.get("X-Photo-Generation") ?? "";
        const current = previous ?? replace;
        if (current && current.generation !== generation) throw Error();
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
        if (replace && replace.catalogId !== catalogId) throw Error();
        if (replace && replace.period !== period) {
          choose(undefined);
          show(undefined);
        }
        const target = preserve ? bookmark.current : null;
        let items = data;
        let extra: Set<string> | undefined;
        if (previous && !previous.extra) items = [...previous.items, ...data];
        else if (previous) {
          // 復帰時に先に照合した項目を通常ページに戻し、二重表示を防ぐ。
          const ids = new Set(data.map((m) => m.id));
          const tail = previous.items.filter(
            (m) => previous.extra?.has(m.id) && !ids.has(m.id),
          );
          items = [
            ...previous.items.filter((m) => !previous.extra?.has(m.id)),
            ...data,
            ...tail,
          ];
          if (tail.length) extra = new Set(tail.map((m) => m.id));
        }
        if (
          target &&
          target.member === member &&
          target.catalogId === catalogId &&
          target.generation === generation
        ) {
          // 全ページをたどらず、先頭にない選択・閲覧対象だけを48件ずつ照合する。
          const wanted = target.viewer
            ? [target.viewer.id]
            : [...(target.selected ?? [])];
          const first = new Set(data.map((m) => m.id));
          const missing = result.headers.has("X-Next")
            ? wanted.filter((id) => !first.has(id))
            : [];
          const found = new Map<string, Media>();
          for (let i = 0; i < missing.length; i += 48) {
            const batch = missing.slice(i, i + 48);
            url.searchParams.delete("item");
            for (const id of batch) url.searchParams.append("item", id);
            const response = await fetch(url.pathname + url.search, {
              signal,
              redirect: "error",
            });
            if (
              response.status !== 200 ||
              response.headers.get("X-Photo-Member") !== member ||
              response.headers.get("X-Photo-Catalog-Id") !== catalogId ||
              response.headers.get("X-Photo-Generation") !== generation
            )
              throw Error();
            const rows: Media[] = await response.json();
            if (signal.aborted) return;
            for (const row of rows) {
              if (!batch.includes(row.id) || found.has(row.id)) throw Error();
              if (!row.deleting && matchesFilter(row, target.filter))
                found.set(row.id, row);
            }
          }
          if (found.size) {
            extra = new Set(found.keys());
            items = [...data, ...found.values()];
          }
          const group = items.filter(
            (m) => !m.deleting && matchesFilter(m, target.filter),
          );
          if (target.viewer) {
            const index = group.findIndex((m) => m.id === target.viewer?.id);
            if (index >= 0)
              show({
                group,
                index,
                restored: true,
                showDetails: target.viewer.details,
              });
          }
          if (target.selected) {
            const ids = group
              .filter((m) => target.selected?.has(m.id))
              .map((m) => m.id);
            if (ids.length) {
              choose(new Set(ids));
              setSelectedDays(target.selectedDays);
            }
          }
          setFilter(target.filter);
          restore.current = target;
        } else if (target && period) {
          // 別の利用者に以前の絞り込みを引き継がない。
          throw Error();
        }
        bookmark.current = null;
        photoScope(member, catalogId, generation);
        setPage({
          period,
          catalogId,
          generation,
          member,
          local: storage === "local",
          cursor: result.headers.get("X-Next") ?? "",
          continues: result.headers.get("X-Continues-Day") ?? undefined,
          filled: previous?.filled,
          items,
          extra,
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
    let waiting = false;
    const visibility = () =>
      flushSync(() => {
        if (document.hidden) rememberPage();
        waiting = !document.hidden && !navigator.onLine;
        if (waiting) clear(true);
        else void load({ preserve: true });
      });
    const online = () => {
      if (waiting) visibility();
    };
    const hide = () => {
      waiting = false;
      flushSync(() => clear(false, true));
    };
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    void load({ preserve: true });
    return () => {
      pending.current?.abort();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("online", online);
    };
  }, [clear, load]);
  useLayoutEffect(() => {
    if (!saved || !page || loading || preview || chosen) return;
    // 読み込んだ続きや閲覧位置を先頭ページの差し替えで失わないようにする。
    const update = () => {
      if (window.scrollY > 0) return;
      window.removeEventListener("scroll", update);
      void load({ replace: page });
    };
    window.addEventListener("scroll", update, { passive: true });
    update();
    return () => window.removeEventListener("scroll", update);
  }, [saved, page, loading, preview, chosen, load]);
  const items = page?.items ?? [];
  const shown = items.filter((item) => matchesFilter(item, filter));
  const visible = new Set(shown.map((item) => item.id));
  const refresh = () => void load();
  const period = page?.period ?? "";
  const changePeriod = (value: string) => {
    requestedPeriod.current = value;
    void load({ replace: page });
  };
  const selected = chosen ? shown.filter((item) => chosen.has(item.id)) : [];
  const owned = selected.filter((item) => item.mine && !item.deleting);
  const unshared = owned.filter((item) => !item.shared);
  const revoke = owned.length > 0 && !unshared.length;
  const shareTargets = revoke ? owned : unshared;
  const shareLabel = revoke ? "共有解除" : "共有";
  async function shareSelected() {
    if (
      !page?.generation ||
      loading ||
      operation.current?.open ||
      !shareTargets.length
    )
      return;
    const request = pending.current;
    if (
      !(await backup.current?.ask({
        title: revoke ? "パートナーとの共有を解除" : "パートナーに共有",
        action: revoke ? "共有を解除する" : "共有する",
        message: revoke
          ? `自分の写真・動画${shareTargets.length}件の共有を解除しますか？`
          : `自分の未共有分${shareTargets.length}件を共有しますか？`,
      })) ||
      pending.current !== request ||
      operation.current?.open
    )
      return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setMessage("");
    operation.current?.showModal();
    let done = 0;
    try {
      while (done < shareTargets.length) {
        const ids = shareTargets
          .slice(done, done + shareBatchSize)
          .map((item) => item.id);
        setActivity(`${shareLabel}中 ${done} / ${shareTargets.length}件`);
        const response = await fetch("/api/shares", {
          method: revoke ? "DELETE" : "PUT",
          headers: {
            "X-Photo-Member": page.member,
            "X-Photo-Generation": page.generation,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(ids),
          signal,
          redirect: "error",
        });
        if (signal.aborted) return;
        if (response.status !== 204) throw Error();
        done += ids.length;
      }
      const ids = new Set(shareTargets.map((item) => item.id));
      setPage({
        ...page,
        items: page.items.map((item) =>
          ids.has(item.id) ? { ...item, shared: !revoke } : item,
        ),
      });
      notify(
        revoke
          ? `${done}件の共有を解除しました。`
          : `${done}件を相手に共有しました。`,
      );
    } catch {
      if (signal.aborted) return;
      setMessage(
        `${done} / ${shareTargets.length}件の${shareLabel}を確認しました。残りは一覧で共有状態を確認してください。`,
      );
      void load({ replace: page });
    } finally {
      if (!signal.aborted) {
        operation.current?.close();
        setActivity("");
        choose(undefined);
      }
    }
  }
  async function remove(targets: Media[]) {
    if (
      !page?.catalogId ||
      !page.generation ||
      deletion ||
      !targets.length ||
      targets.some((item) => !item.mine) ||
      operation.current?.open
    )
      return;
    if (loading || !backup.current?.canRemove()) {
      void backup.current?.ask({
        title: "今は削除できません",
        message: "読み込みやバックアップの完了後に削除できます。",
      });
      return;
    }
    const request = pending.current;
    if (
      !(await backup.current.ask({
        title: "完全に削除しますか？",
        action: "削除する",
        danger: true,
        message: `写真・動画${targets.length}件を Photo Backup から削除し、共有も解除します。元に戻せません。端末や Google フォトの原本は残ります。`,
      })) ||
      pending.current !== request ||
      operation.current?.open ||
      !backup.current.canRemove()
    )
      return;
    clearPhotos();
    show(undefined);
    choose(undefined);
    if (backup.current.state.started) backup.current.clear();
    setSaved(false);
    setMessage("");
    setDeletion({
      member: page.member,
      catalogId: page.catalogId,
      generation: page.generation,
      ids: [...new Set(targets.map((item) => item.id))],
      expires: Date.now() + 30 * 60 * 1000,
      step: "delete",
      done: 0,
    });
  }

  useLayoutEffect(() => {
    if (!deletion) {
      flight.current = null;
      return;
    }
    // 非表示中は一覧を消して次の送信を止める。送信中の1件は復帰後も同じ応答を待つ。
    if (!page || document.hidden) return;
    const { member, catalogId, generation, ids, done, expires, stopped } =
      deletion;
    if (
      page.member !== member ||
      page.catalogId !== catalogId ||
      page.generation !== generation
    ) {
      setDeletion(undefined);
      return;
    }
    function finish(current: Page, count: number, error = "") {
      operation.current?.close();
      setDeletion(undefined);
      setActivity("");
      if (error)
        setMessage(`${count} / ${ids.length}件の削除を確認しました。${error}`);
      else notify(`${count}件を削除しました。`);
      const removed = new Set(ids.slice(0, count));
      const items = current.items.filter((item) => !removed.has(item.id));
      if (error || saved || (current.cursor && !items.length))
        void load({ replace: current });
      else setPage({ ...current, items });
    }
    const last = flight.current?.job;
    const resumed =
      last?.ids === ids && last.done === done && last.step === deletion.step;
    if (!resumed && (stopped || Date.now() >= expires)) {
      finish(
        page,
        done,
        stopped ? "残りの削除を中止しました。" : "確認の有効期限が切れました。",
      );
      return;
    }
    operation.current?.showModal();
    setActivity(`削除中 ${done + 1} / ${ids.length}件`);
    let active = true;
    if (!flight.current || !resumed)
      flight.current = { job: deletion, response: deleteStep(deletion) };
    const advance = (step: Deletion["step"], index = done) =>
      setDeletion((current) => current && { ...current, step, done: index });
    void flight.current.response.then((result) => {
      if (!active) return;
      if (result === "removed") {
        if (done + 1 === ids.length) finish(page, done + 1);
        else advance("delete", done + 1);
      } else if (
        result === "unknown" &&
        resumed &&
        !stopped &&
        deletion.step === "delete" &&
        Date.now() < expires
      ) {
        advance("check");
      } else if (result === "remaining") {
        advance("retry");
      } else
        finish(
          page,
          done,
          result === "denied"
            ? "保存先の権限が不足しています。管理者に確認してください。"
            : result === "unknown"
              ? "削除結果が不明です。一覧を確認してください。"
              : "削除を完了できませんでした。一覧を確認して再試行してください。",
        );
    });
    return () => {
      active = false;
    };
  }, [deletion, page, load, notify, saved]);

  async function selectDay(date: string, remove: boolean, incomplete: boolean) {
    if (!page || !chosen || loading) return;
    let rows = page.items;
    if (incomplete && !remove) {
      const controller = new AbortController();
      pending.current = controller;
      const { signal } = controller;
      setReadingDay(date);
      setLoading(true);
      try {
        // 復帰時に先のページから選択項目だけ戻した日は、その日の先頭から補う。
        const continuation = page.continues === date;
        const url = new URLSearchParams({ day: date });
        if (period) url.set("period", period);
        let cursor = continuation ? page.cursor : "";
        const missing = new Map<string, Media>();
        for (;;) {
          if (cursor) url.set("before", cursor);
          const response = await fetch(`/api/media?${url}`, {
            signal,
            redirect: "error",
          });
          if (signal.aborted) return;
          if (response.status >= 500 || response.status === 429) {
            notify(
              "この日の続きが読み込めませんでした。もう一度お試しください。",
            );
            return;
          }
          if (response.status === 401 || response.status === 403) forget();
          if (
            response.status !== 200 ||
            response.headers.get("X-Photo-Member") !== page.member ||
            response.headers.get("X-Photo-Catalog-Id") !== page.catalogId ||
            response.headers.get("X-Photo-Generation") !== page.generation
          )
            throw Error();
          const data: Media[] = await response.json();
          if (signal.aborted) return;
          for (const item of data) {
            if (item.captured?.slice(0, 10) !== date || missing.has(item.id))
              throw Error();
            missing.set(item.id, item);
          }
          cursor = response.headers.get("X-Next") ?? "";
          if (response.headers.get("X-Continues-Day") !== date) break;
          if (!cursor || !data.length) throw Error();
        }
        const extra = new Set(page.extra);
        // 他の日のページや選択を維持し、復帰時に先に表示した項目は重複させない。
        const regular = rows.filter((item) => !extra.has(item.id));
        const tail = rows.filter(
          (item) => extra.has(item.id) && item.captured?.slice(0, 10) !== date,
        );
        rows = [...regular, ...missing.values(), ...tail];
        const extras = continuation ? tail : rows.slice(regular.length);
        setPage({
          ...page,
          items: rows,
          extra: new Set(extras.map((item) => item.id)),
          filled: new Set(page.filled).add(date),
          cursor: continuation && missing.size ? cursor : page.cursor,
          continues: continuation ? undefined : page.continues,
        });
      } catch {
        if (!signal.aborted) {
          clear();
          setError(true);
        }
        return;
      } finally {
        if (!signal.aborted) {
          setReadingDay("");
          setLoading(false);
        }
      }
    }
    const ids = new Set(rows.map((item) => item.id));
    const next = new Set([...chosen].filter((id) => ids.has(id)));
    for (const item of rows) {
      if (
        item.captured?.slice(0, 10) !== date ||
        item.deleting ||
        !matchesFilter(item, filter)
      )
        continue;
      if (remove) next.delete(item.id);
      else next.add(item.id);
    }
    const days = new Set(selectedDays);
    if (remove) days.delete(date);
    else days.add(date);
    setSelectedDays(days);
    choose(next.size ? next : undefined);
  }
  function toggle(item: Media) {
    if (readingDay) return;
    if (!chosen) setSelectedDays(undefined);
    choose((current) => {
      const next = new Set(current);
      if (!next.delete(item.id)) next.add(item.id);
      return next.size ? next : undefined;
    });
  }
  function dayHeading(date: string, group: Media[] | undefined) {
    const title =
      date === "unknown"
        ? "撮影日不明"
        : new Date(`${date}T00:00:00Z`).toLocaleDateString("ja-JP", {
            dateStyle: "long",
            timeZone: "UTC",
          });
    const eligible =
      chosen && date !== "unknown"
        ? group?.filter((item) => visible.has(item.id) && !item.deleting)
        : undefined;
    const incomplete =
      !page?.filled?.has(date) &&
      (page?.continues === date ||
        !!group?.some((item) => page?.extra?.has(item.id)));
    // 復帰時は選択した項目だけが戻る。日別選択の解除には再取得を要しない。
    const removeDay =
      (!incomplete || !!selectedDays?.has(date)) &&
      eligible?.every((item) => chosen?.has(item.id)) === true;
    const action = removeDay ? "解除" : "選択";
    return (
      <div className="dayHeading">
        <h2>{title}</h2>
        {!!eligible?.length && (
          <button
            type="button"
            className="dayToggle"
            aria-label={`${title}、この日を${action}`}
            aria-busy={readingDay === date}
            disabled={loading}
            onClick={() => void selectDay(date, removeDay, incomplete)}
          >
            {readingDay === date && <Spinner />}この日を{action}
          </button>
        )}
      </div>
    );
  }
  return (
    <Backup
      ref={backup}
      catalogId={page?.catalogId}
      generation={page?.generation ?? ""}
      member={page?.member ?? ""}
      local={page?.local ?? false}
      refresh={refresh}
      onReset={() => {
        refresh();
        if (!document.hidden) notify("試用目録を初期化しました。");
      }}
      onSaved={() => setSaved(true)}
    >
      <dialog
        ref={operation}
        aria-label={activity}
        onCancel={(e) => e.preventDefault()}
      >
        <p role="status">{activity}</p>
        {deletion && page && deletion.done + 1 < deletion.ids.length && (
          <button
            type="button"
            disabled={deletion.stopped}
            onClick={() =>
              setDeletion((current) => current && { ...current, stopped: true })
            }
          >
            残りの削除を中止
          </button>
        )}
      </dialog>
      {toast}
      {message && <p role="status">{message}</p>}
      <div className="toolbar" id="selection" hidden={!chosen}>
        <output>{chosen?.size ?? 0}件選択中</output>
        <button
          className="share"
          type="button"
          disabled={!shareTargets.length || !page?.generation || loading}
          onClick={shareSelected}
        >
          {shareLabel}
        </button>
        {selected.length > 0 && selected.every((item) => item.mine) && (
          <button
            type="button"
            className="remove"
            disabled={!!readingDay}
            onClick={() => remove(selected)}
          >
            削除
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (readingDay) {
              pending.current?.abort();
              setReadingDay("");
              setLoading(false);
            }
            choose(undefined);
          }}
        >
          選択終了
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
      {page && !chosen && (
        <Period
          initialDraft={restore.current?.draft}
          loading={loading}
          value={period}
          change={changePeriod}
        />
      )}
      {page && !period && !items.length && (
        <div className="empty">
          <Icon name="photo" />
          <h2>最初の写真を追加</h2>
        </div>
      )}
      <p role="status">
        {error ? (
          "一覧を読み込めません。ログインと接続を確認してください。"
        ) : !page ? (
          navigator.onLine ? (
            <>
              <Spinner />
              <span className="visuallyHidden">一覧を読み込み中</span>
            </>
          ) : (
            "接続待ち…"
          )
        ) : !shown.length && (items.length || period) ? (
          "この条件に合う項目はありません"
        ) : (
          ""
        )}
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
        {Object.entries(
          Object.groupBy(
            items,
            (item) => item.captured?.slice(0, 10) ?? "unknown",
          ),
        ).map(([date, group]) => (
          <section
            key={date}
            data-date={date}
            hidden={!group?.some((item) => visible.has(item.id))}
          >
            {dayHeading(date, group)}
            {group?.map((item) => (
              <button
                type="button"
                key={item.id}
                data-id={item.id}
                aria-label={`${item.deleting ? "削除を再試行、" : ""}${item.title}、${item.kind === "video" ? "動画" : "写真"}${item.shared ? "、共有中" : ""}`}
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
                  else if (item.deleting) void remove([item]);
                  else {
                    const group = shown.filter((m) => !m.deleting);
                    show({ group, index: group.indexOf(item) });
                  }
                }}
              >
                {item.preview && (
                  <Thumbnail
                    key={item.thumbnailVersion}
                    id={item.id}
                    thumbnailVersion={item.thumbnailVersion}
                  />
                )}
                {item.deleting && <span>削除を再試行</span>}
                {!item.deleting && !item.preview && (
                  <Icon name={item.kind === "video" ? "video" : "photo"} />
                )}
                {item.shared && (
                  <small className="shared">
                    <Icon name="people" />
                  </small>
                )}
                {item.kind === "video" && (
                  <small className="video">
                    <Icon name="video" />
                  </small>
                )}
              </button>
            ))}
          </section>
        ))}
      </div>
      <button
        type="button"
        id="more"
        hidden={!page?.cursor}
        disabled={loading}
        onClick={() => load({ previous: page })}
      >
        さらに読み込む
      </button>
      {preview && page && (
        <Viewer
          {...preview}
          catalog={page.catalogId}
          generation={page.generation}
          remember={(id, details) => {
            viewer.current = { id, details };
          }}
          remove={remove}
          member={page.member}
          update={(updated) => {
            const replace = (m: Media) => (m.id === updated.id ? updated : m);
            setPage((current) =>
              current &&
              current.member === page.member &&
              current.catalogId === page.catalogId
                ? { ...current, items: current.items.map(replace) }
                : current,
            );
            show((current) =>
              current === preview
                ? { ...current, group: current.group.map(replace) }
                : current,
            );
          }}
          close={() => show(undefined)}
        />
      )}
    </Backup>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
