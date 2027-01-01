import {
  Component,
  createRef,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { fingerprint, maxFile } from "../shared/backup";
import {
  type Candidate,
  format,
  type Progress,
  runBackup,
  size,
} from "./backup";
import { sidecars } from "./capture";
import { type Checkpoint, digest, forget, restore, writer } from "./checkpoint";
import { Icon } from "./Icon";

const pageSize = 50;
const network = () =>
  (navigator as Navigator & { connection?: EventTarget & { type?: string } })
    .connection;
const supportsFolder = "webkitdirectory" in HTMLInputElement.prototype;
function connection(wifi: boolean) {
  const type = network()?.type;
  const blocked = !navigator.onLine || (wifi && type !== "wifi");
  const notice = !navigator.onLine
    ? "オフラインです。接続してください。"
    : !wifi
      ? "モバイル通信料にご注意ください。"
      : type === "wifi"
        ? "Wi-Fi 接続中"
        : !type || type === "unknown"
          ? "Wi-Fi を確認できないため停止中。端末のモバイル通信をオフにしてから制限を解除してください。"
          : "送信には Wi-Fi 接続が必要です。";
  return { blocked, notice };
}
function preferenceKey(member: string) {
  return `photo-backup:wifi:${member}`;
}
function preference(member: string) {
  try {
    return {
      wifi: localStorage.getItem(preferenceKey(member)) === "1",
      temporary: false,
    };
  } catch {
    return { wifi: true, temporary: true };
  }
}

// 転送中かつ再認証済みの画面だけで要求する。非対応・拒否時も転送を続ける。
function KeepAwake() {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (document.hidden || !navigator.wakeLock) return;
    let disposed = false;
    let lock: WakeLockSentinel | undefined;
    const release = () => void lock?.release().catch(() => {});
    const lost = () => setHeld(false);
    void navigator.wakeLock
      .request("screen")
      .then((sentinel) => {
        lock = sentinel;
        if (disposed || document.hidden) return release();
        lock.addEventListener("release", lost);
        setHeld(!lock.released);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      lock?.removeEventListener("release", lost);
      release();
    };
  }, []);
  return held ? <small> ・ 自動スリープ防止中</small> : null;
}

function CatalogId({ id }: { id: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(id);
      setMessage("コピーしました");
    } catch {
      field.current?.focus();
      field.current?.select();
      setMessage(
        "自動コピーできません。目録 ID を全選択してコピーしてください。",
      );
    }
  }
  return (
    <div id="catalog">
      <b>目録 ID</b>
      <textarea
        ref={field}
        aria-label="目録 ID"
        readOnly
        autoComplete="off"
        spellCheck={false}
        rows={4}
        value={id}
      />
      <button type="button" onClick={copy}>
        目録 ID をコピー
      </button>
      <p aria-live="polite">{message}</p>
    </div>
  );
}

type Props = {
  catalogId?: string;
  generation: string;
  member: string;
  local: boolean;
  refresh: () => void;
  onSaved: () => void;
  onReset: () => void;
  children: ReactNode;
};
function sessionKey({ member, catalogId, generation }: Props) {
  return [member, catalogId, generation].join(":");
}
function empty() {
  return {
    checkpoint: undefined as Checkpoint | undefined,
    candidates: [] as Candidate[],
    offset: 0,
    skipped: 0,
    emptyFolder: false,
    scanning: "",
    reading: false,
    progress: null as Progress | null,
    running: false,
    stopping: "",
    resume: false,
    started: false,
  };
}
type State = ReturnType<typeof empty> & {
  question?: {
    title: string;
    message: string;
    action?: string;
    danger?: boolean;
  };
  resetNotice: string;
  resetting: boolean;
  checkOnClose: boolean;
  settingsOpen: boolean;
  wifi: boolean;
  temporary: boolean;
  blocked: boolean;
  notice: string;
};
export class Backup extends Component<Props, State> {
  state: State = {
    ...empty(),
    resetNotice: "",
    resetting: false,
    checkOnClose: false,
    settingsOpen: false,
    wifi: false,
    temporary: false,
    ...connection(false),
  };
  private promptBox = createRef<HTMLDialogElement>();
  private decision?: PromiseWithResolvers<boolean>;
  ask(question: NonNullable<State["question"]>) {
    if (this.decision || document.hidden || !this.props.member) return false;
    const decision = Promise.withResolvers<boolean>();
    this.decision = decision;
    this.setState({ question }, () => {
      if (this.decision === decision) this.promptBox.current?.showModal();
    });
    return decision.promise;
  }
  private answer(accepted = false) {
    if (!this.decision) return;
    const decision = this.decision;
    this.decision = undefined;
    this.promptBox.current?.close();
    this.setState({ question: undefined });
    decision.resolve(accepted && !document.hidden);
  }
  private reopen?: "settings" | "addition";
  private addition = createRef<HTMLDialogElement>();
  private settings = createRef<HTMLDialogElement>();
  private dock = createRef<HTMLButtonElement>();
  private files = createRef<HTMLInputElement>();
  private directory = createRef<HTMLInputElement>();
  private scan: FileList | null = null;
  private resumeFile = createRef<HTMLInputElement>();
  private picker?: {
    source: HTMLInputElement;
    session: string;
    pending: boolean;
  };
  private owner = "";
  private session = "";
  private run?: {
    controller: AbortController;
    transport: AbortController;
    queue: Candidate[];
  };
  private validation?: PromiseWithResolvers<void>;
  private release() {
    this.validation?.resolve();
    this.validation = undefined;
  }
  // ファイル選択時にはバブリングしない change や cancel イベントも発生する。
  private fileChange = (event: Event) => {
    const source = event.currentTarget;
    if (!(source instanceof HTMLInputElement)) return;
    if (
      source === this.directory.current &&
      !source.files?.length &&
      (event.type === "input" || this.picker?.pending === false)
    )
      return;
    void this.add(source);
  };
  componentDidMount() {
    this.directory.current?.addEventListener("input", this.fileChange);
    for (const input of [
      this.files.current,
      this.directory.current,
      this.resumeFile.current,
    ]) {
      input?.addEventListener("change", this.fileChange);
      input?.addEventListener("cancel", this.cancel);
    }
    window.addEventListener("storage", this.storage);
    window.addEventListener("offline", this.checkConnection);
    window.addEventListener("online", this.checkConnection);
    network()?.addEventListener("change", this.checkConnection);
  }
  componentWillUnmount() {
    this.directory.current?.removeEventListener("input", this.fileChange);
    this.decision?.resolve(false);
    for (const input of [
      this.files.current,
      this.directory.current,
      this.resumeFile.current,
    ]) {
      input?.removeEventListener("change", this.fileChange);
      input?.removeEventListener("cancel", this.cancel);
    }
    window.removeEventListener("storage", this.storage);
    window.removeEventListener("offline", this.checkConnection);
    window.removeEventListener("online", this.checkConnection);
    network()?.removeEventListener("change", this.checkConnection);
    this.run?.controller.abort();
    this.release();
    this.scan = null;
  }
  componentDidUpdate(prev: Props) {
    const { member } = this.props;
    if (
      !member ||
      (member === prev.member &&
        this.props.catalogId === prev.catalogId &&
        this.props.generation === prev.generation)
    )
      return;
    const same = this.session === sessionKey(this.props);
    const reopen = this.reopen;
    this.reopen = undefined;
    if (!same) {
      this.clear();
      if (!this.props.catalogId || !this.props.generation) forget();
    } else if (reopen === "settings" && !this.run) this.openSettings();
    else if (
      reopen === "addition" ||
      (!this.state.progress &&
        !this.dismissed &&
        (this.state.candidates.length ||
          this.state.scanning ||
          this.state.skipped ||
          this.state.emptyFolder))
    )
      this.addition.current?.showModal();
    this.owner = member;
    this.session = sessionKey(this.props);
    if (!same && this.props.catalogId && this.props.generation) {
      const session = this.session;
      void restore(session).then((checkpoint) => {
        if (this.session === session && !this.run && !this.state.started)
          this.setState({ checkpoint });
      });
    }
    const pref =
      same && this.state.temporary
        ? { wifi: this.state.wifi, temporary: true }
        : preference(member);
    if (same && this.state.wifi && this.run) pref.wifi = true;
    this.setState({ ...pref, ...connection(pref.wifi) }, () => {
      if (!this.props.member) return;
      this.checkConnection();
      this.release();
      // OS からの復帰時は change より先に選択結果が届く場合もある。
      const picker = this.picker;
      if (same && picker?.pending && picker.source === this.directory.current)
        queueMicrotask(() => {
          if (
            picker === this.picker &&
            picker.pending &&
            picker.source.files?.length
          )
            void this.add(picker.source);
        });
    });
  }
  clear(preserve = false) {
    if (!preserve) this.reopen = undefined;
    else if (
      document.hidden &&
      this.props.member &&
      this.props.catalogId &&
      this.props.generation
    ) {
      if (
        this.settings.current?.open &&
        !this.state.resetting &&
        !this.state.checkOnClose
      )
        this.reopen = "settings";
      else if (this.addition.current?.open) this.reopen = "addition";
    }
    this.answer();
    this.addition.current?.close();
    this.settings.current?.close();
    if (preserve) {
      // 非表示中は転送を維持し、復帰時の一覧取得中だけ次の送信を待つ。
      if (!document.hidden && this.run)
        this.validation ??= Promise.withResolvers<void>();
      return;
    }
    this.run?.controller.abort();
    this.run = undefined;
    this.release();
    this.dismissed = false;
    this.invalidatePicker();
    this.scan = null;
    for (const source of [
      this.files.current,
      this.directory.current,
      this.resumeFile.current,
    ])
      if (source) source.value = "";
    this.setState(empty());
  }
  canRemove() {
    return (
      !this.run &&
      !this.state.reading &&
      !this.state.resetting &&
      (!this.state.started ||
        (!!this.state.progress && !this.state.resume && !this.state.running))
    );
  }
  private resetTrial = async () => {
    const { member, refresh, generation } = this.props;
    if (
      !member ||
      this.state.started ||
      this.run ||
      this.state.resetting ||
      !generation ||
      !(await this.ask({
        title: "試用データを初期化しますか？",
        action: "初期化する",
        danger: true,
        message:
          "先に他の端末での操作を止めてください。保存記録・予約・使用量・共有・本人登録を消します。原本は残りますが、アプリから開けなくなります。",
      })) ||
      !this.settings.current?.open ||
      this.state.started ||
      !this.canRemove() ||
      this.state.checkOnClose
    )
      return;
    this.setState({ resetting: true, resetNotice: "" });
    try {
      const response = await fetch("/api/trial-reset", {
        method: "POST",
        headers: { "X-Photo-Member": member, "X-Photo-Generation": generation },
        redirect: "error",
      });
      if (response.status === 409) {
        this.setState({
          resetNotice: "本人だけが登録され、転送中でない場合に初期化できます。",
        });
        return;
      }
      if (response.status !== 204) throw Error();
      this.settings.current?.close();
      forget();
      this.props.onReset();
    } catch {
      if (!this.settings.current?.open) refresh();
      this.setState({
        resetNotice:
          "結果が不明です。再送せず、設定を閉じて一覧を確認してください。",
        checkOnClose: !!this.settings.current?.open,
      });
    } finally {
      this.setState({ resetting: false });
    }
  };
  private storage = (event: StorageEvent) => {
    if (event.key === preferenceKey(this.owner) && event.newValue === "1") {
      flushSync(() => this.setState({ wifi: true }));
      this.checkConnection();
    }
  };
  private checkConnection = () => {
    const status = connection(this.state.wifi);
    if (this.run && status.blocked && !this.run.controller.signal.aborted) {
      if (document.hidden && !this.state.wifi && !navigator.onLine) {
        // 通信だけ止め、同じ処理の受領記録と再試行の待ち時間を維持する。
        this.validation ??= Promise.withResolvers<void>();
        this.run.transport.abort("offline");
      } else {
        this.run.controller.abort("connection");
        this.setState({ stopping: "接続が変わったため停止中…" });
      }
    }
    if (
      this.state.blocked !== status.blocked ||
      this.state.notice !== status.notice
    )
      this.setState(status);
  };
  private setWifi = async (wifi: boolean) => {
    if (
      !wifi &&
      (!(await this.ask({
        title: "Wi-Fi 制限を解除しますか？",
        action: "解除する",
        message: "この端末でモバイル通信料がかかる場合があります。",
      })) ||
        !this.settings.current?.open ||
        !!this.run)
    )
      return;
    try {
      localStorage.setItem(preferenceKey(this.owner), wifi ? "1" : "0");
      this.setState({ temporary: false });
    } catch {
      this.setState({ temporary: true });
    }
    this.setState({ wifi, ...connection(wifi) });
  };
  private openSettings = () => {
    this.checkConnection();
    this.setState({ settingsOpen: true, resetNotice: "" });
    this.settings.current?.showModal();
  };
  private dismissed = false;
  private invalidatePicker() {
    if (!this.picker?.pending) return;
    // 閉じた後や利用者変更後に届いた選択結果も、次の明示的な選択まで受け取らない。
    this.picker.session = "";
    this.picker.pending = false;
  }
  private dismiss = () => {
    if (this.picker?.pending) {
      this.invalidatePicker();
      this.setState({ scanning: "" });
    }
    if (this.state.candidates.length) {
      this.dismissed = true;
      this.addition.current?.close();
    } else if (this.state.checkpoint) this.addition.current?.close();
    else this.clear();
  };
  private discard = () => {
    if (this.run) return;
    if (this.state.started) forget();
    if (!this.state.progress || this.state.resume) {
      if (this.state.candidates.some((c) => c.status === "完了"))
        this.props.onSaved();
    }
    this.clear();
  };
  private choose = (source: HTMLInputElement | null) => {
    if (!source || this.picker?.pending) return;
    this.picker = { source, session: this.session, pending: true };
    this.setState({
      scanning: "ファイル選択中 ・ 未送信",
    });
    source.click();
  };
  private cancel = (event?: Event) => {
    if (
      this.scan ||
      (event &&
        (!this.picker?.pending || event.currentTarget !== this.picker.source))
    )
      return;
    if (this.picker) this.picker.source.value = "";
    this.picker = undefined;
    this.setState({ scanning: "" });
  };
  private add = async (source: HTMLInputElement) => {
    const files = source.files;
    if (this.scan) return;
    const picker = this.picker;
    if (
      (picker?.pending && picker.source !== source) ||
      (picker?.source === source && picker.session !== this.session)
    ) {
      source.value = "";
      return;
    }
    // 再認証中は入力欄に結果を残し、本人・目録・世代が一致したときだけ読む。
    if (
      picker?.pending &&
      source === this.directory.current &&
      files?.length &&
      (document.hidden || !this.props.member)
    )
      return;
    if (picker) picker.pending = false;
    if (!files || this.run || !this.owner) {
      source.value = "";
      this.setState({ scanning: "" });
      return;
    }
    if (this.props.member === this.owner && !this.addition.current?.open)
      this.addition.current?.showModal();
    this.scan = files;
    const checkpoint = this.state.checkpoint;
    if (
      source === this.resumeFile.current &&
      (!checkpoint || files.length !== 1)
    ) {
      this.scan = null;
      source.value = "";
      this.cancel();
      return;
    }
    if (source === this.resumeFile.current && checkpoint) {
      const file = files[0];
      this.setState({ reading: true, scanning: "内容を確認中…" });
      try {
        const type = format(file);
        if (!type || file.size !== checkpoint.bytes) throw Error();
        const hashes = await fingerprint(
          file,
          new AbortController().signal,
          () => {},
        );
        if ((await digest(hashes)) !== checkpoint.digest) throw Error();
        if (this.scan !== files) return;
        source.value = "";
        this.scan = null;
        this.setState({
          reading: false,
          scanning: "",
          candidates: [
            {
              key: 0,
              file,
              type,
              restoredDate: checkpoint.captured,
              checked: true,
              done: false,
              hashes,
            },
          ],
        });
      } catch {
        if (this.scan !== files) return;
        source.value = "";
        this.scan = null;
        this.setState({
          reading: false,
          scanning: "元のファイルを確認できません。選び直してください。",
        });
      }
      return;
    }
    const total = files.length;
    const companion =
      source === this.directory.current ? sidecars(files) : undefined;
    let last = 0;
    const additions: Candidate[] = [];
    for (let i = 0; i < total; i++) {
      if (
        total > 250 &&
        i % 100 === 0 &&
        (!i || performance.now() - last >= 40)
      ) {
        flushSync(() =>
          this.setState({
            reading: true,
            scanning: `候補を確認中 ${i} / ${total}件 ・ 未送信`,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 16));
        if (this.scan !== files) return;
        last = performance.now();
      }
      const file = files[i];
      const type = format(file);
      if (type && file.size && file.size <= maxFile)
        additions.push({
          sidecar: companion?.(file),
          key: this.state.candidates.length + i + this.state.skipped,
          file,
          type,
          checked: true,
          done: false,
        });
    }
    source.value = "";
    this.scan = null;
    this.setState((s) => ({
      candidates: s.candidates.concat(additions),
      skipped: s.skipped + total - additions.length,
      emptyFolder: source === this.directory.current && !total,
      reading: false,
      scanning: "",
      progress: null,
      resume: false,
    }));
    this.checkConnection();
  };
  private start = async () => {
    if (this.run) {
      this.run.controller.abort();
      this.setState({ stopping: "停止中…" });
      return;
    }
    this.checkConnection();
    const { member } = this.props;
    const { candidates, wifi } = this.state;
    if (
      !member ||
      this.session !== sessionKey(this.props) ||
      !this.props.catalogId ||
      !this.props.generation ||
      this.scan ||
      this.picker?.pending ||
      connection(wifi).blocked ||
      !candidates.some((c) => c.checked && !c.done)
    )
      return;
    const controller = new AbortController();
    // 転送処理専用の作業コピーを使い、React が保持する選択ファイルは変更しない。
    const queue = candidates.map((c) => ({ ...c }));
    const run = { controller, queue, transport: new AbortController() };
    controller.signal.addEventListener("abort", () => run.transport.abort(), {
      once: true,
    });
    this.run = run;
    this.addition.current?.close();
    this.setState(
      { checkpoint: undefined, running: true, started: true, resume: false },
      () => this.dock.current?.focus({ preventScroll: true }),
    );
    const stopped = await runBackup(
      queue,
      member,
      this.props.generation,
      controller.signal,
      async (recovering) => {
        controller.signal.throwIfAborted();
        if (recovering && document.hidden)
          this.validation ??= Promise.withResolvers<void>();
        this.checkConnection();
        while (this.validation) {
          await this.validation.promise;
          controller.signal.throwIfAborted();
          this.checkConnection();
        }
        controller.signal.throwIfAborted();
        if (run.transport.signal.aborted) run.transport = new AbortController();
        return run.transport.signal;
      },
      (progress) => {
        if (controller === this.run?.controller) this.setState({ progress });
      },
      writer(this.session, controller.signal),
    );
    if (controller !== this.run?.controller) return;
    if (!stopped) forget();
    this.run = undefined;
    if (!document.hidden && !stopped && queue.some((c) => c.status === "完了"))
      this.props.onSaved();
    this.setState({
      candidates: queue,
      running: false,
      stopping: "",
      resume: !!stopped,
      offset: stopped
        ? Math.floor(queue.indexOf(stopped) / pageSize) * pageSize
        : this.state.offset,
    });
    this.checkConnection();
  };
  private change = (checked: boolean, one?: Candidate) => {
    this.setState((s) => ({
      progress: null,
      resume: false,
      candidates: s.candidates.map((c) =>
        c.done || (one && one !== c) ? c : { ...c, checked },
      ),
    }));
  };
  render() {
    const { member, local, children, refresh } = this.props;
    const active = !!member && sessionKey(this.props) === this.session;
    const {
      candidates,
      skipped,
      offset,
      emptyFolder,
      reading,
      scanning,
      running,
      progress,
      stopping,
      resume,
      started,
    } = active ? this.state : empty();
    const checkpoint =
      active && !candidates.length && !started
        ? this.state.checkpoint
        : undefined;
    const { blocked, notice, temporary, wifi } = this.state;
    const warning =
      notice +
      (temporary ? " 設定を保存できません。次回も確認してください。" : "");
    const busy = !active || running || reading || this.state.resetting;
    const waiting = !!this.picker?.pending;
    const panel = !reading && !!(candidates.length || skipped || emptyFolder);
    let selected = 0,
      bytes = 0,
      available = 0;
    if (!running)
      for (const c of candidates) {
        if (c.done) continue;
        available++;
        if (c.checked) {
          selected++;
          bytes += c.file.size;
        }
      }
    const end = Math.min(offset + pageSize, candidates.length);
    const complete = !!progress && !running && !resume;
    const actionDisabled = running
      ? !!stopping
      : waiting ||
        !selected ||
        blocked ||
        busy ||
        !this.props.generation ||
        !this.props.catalogId;
    const processed = progress ? progress.saved + progress.duplicates : 0;
    return (
      <>
        <dialog
          id="question"
          role="alertdialog"
          aria-labelledby="questionTitle"
          aria-describedby="questionText"
          ref={this.promptBox}
          onCancel={(event) => {
            event.preventDefault();
            this.answer();
          }}
        >
          <h2 id="questionTitle">{this.state.question?.title}</h2>
          <p id="questionText">{this.state.question?.message}</p>
          <div>
            <button type="button" onClick={() => this.answer()}>
              {this.state.question?.action ? "キャンセル" : "閉じる"}
            </button>
            {this.state.question?.action && (
              <button
                type="button"
                className={
                  this.state.question.danger ? "destructive" : "approve"
                }
                onClick={() => this.answer(true)}
              >
                {this.state.question.action}
              </button>
            )}
          </div>
        </dialog>
        <header>
          <svg
            width="30"
            height="30"
            viewBox="0 0 32 32"
            fill="none"
            aria-hidden="true"
          >
            <rect x="1" y="1" width="30" height="30" rx="9" fill="#ac365f" />
            <circle cx="21" cy="10" r="3" fill="#ffdbb7" />
            <path d="M5 22L12 12L18 20L22 16L27 23H5Z" fill="white" />
          </svg>
          <div>
            <h1>Photo Backup</h1>
            <small hidden={!local}>合成データ</small>
          </div>
          <button
            type="button"
            id="openSettings"
            aria-label="設定"
            aria-haspopup="dialog"
            disabled={busy}
            onClick={this.openSettings}
          >
            <Icon name="settings" />
          </button>
          <button
            type="button"
            id="pick"
            aria-haspopup="dialog"
            disabled={busy || resume}
            onClick={() => {
              if (complete) this.clear();
              this.dismissed = false;
              this.addition.current?.showModal();
            }}
          >
            <Icon name="plus" />
            追加
          </button>
        </header>
        <main>
          {active && !this.state.settingsOpen && this.state.resetNotice && (
            <p role="status">{this.state.resetNotice}</p>
          )}
          <dialog
            id="addition"
            aria-labelledby="additionTitle"
            ref={this.addition}
            onCancel={(event) => {
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              if (!busy || running) this.dismiss();
            }}
          >
            <div className="toolbar">
              <h2 id="additionTitle">
                {running
                  ? "バックアップ中"
                  : resume
                    ? "一時停止中"
                    : progress
                      ? "バックアップ完了"
                      : panel
                        ? "バックアップ候補"
                        : "写真・動画を追加"}
              </h2>
              <button
                type="button"
                id="dismiss"
                disabled={reading}
                onClick={this.dismiss}
              >
                閉じる
              </button>
            </div>
            <input type="file" id="resumeFile" hidden ref={this.resumeFile} />
            {checkpoint && !waiting && (
              <section id="resumeRecord">
                <strong>
                  前回の続き ・ {checkpoint.processed} / {checkpoint.total}
                  件処理済み
                </strong>
                <p>
                  {checkpoint.name} ・ 前回確認 {size(checkpoint.confirmed)} /{" "}
                  {size(checkpoint.bytes)}
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => this.choose(this.resumeFile.current)}
                >
                  この原本を選び直す
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    forget();
                    this.setState({ checkpoint: undefined, scanning: "" });
                  }}
                >
                  記録を消す
                </button>
                {!!checkpoint.upcoming.length && (
                  <details>
                    <summary>ほかの未処理分（先頭8件まで）</summary>
                    <p>{checkpoint.upcoming.join("、")}</p>
                    {checkpoint.total - checkpoint.processed > 9 &&
                      "ほか…"}{" "}
                  </details>
                )}
              </section>
            )}
            <p id="scanning" hidden={!scanning} aria-live="polite">
              {scanning}
            </p>
            <div id="backup" hidden={!panel}>
              <div id="meter">
                <p
                  id="connection"
                  aria-live="polite"
                  hidden={!blocked && !temporary}
                >
                  {blocked || temporary ? warning : ""}
                </p>
                <p id="total" aria-live="polite">
                  {progress
                    ? processed === progress.total
                      ? `完了・保存済み ${processed}件`
                      : `処理済み ${processed} / ${progress.total}件（${Math.floor((processed * 100) / progress.total)}%）`
                    : `候補 ${selected}件 ・ ${size(bytes)}`}
                </p>
                {!progress && !!available && (
                  <p id="matching">保存済みはスキップ。新規分は非公開。</p>
                )}
                <div id="details" hidden={!progress}>
                  <progress
                    id="progress"
                    aria-label="処理済み件数"
                    value={processed}
                    max={progress?.total ?? 1}
                  />
                  <p id="results">
                    {progress &&
                      `新規 ${progress.saved} ・ 保存済み ${progress.duplicates} ・ 失敗 ${progress.failed} ・ 残り ${progress.total - processed}件`}
                  </p>
                  <p id="volume">
                    {progress &&
                      `処理済み ${size(progress.processedBytes)} / ${size(progress.bytes)}\n原本の送信確認済み ${size(progress.sent)}`}
                  </p>
                  <div id="current">{progress?.current}</div>
                  <strong id="stage">{stopping || progress?.stage}</strong>
                  {running && !stopping && <KeepAwake />}
                </div>
                <div className="toolbar">
                  {" "}
                  <button
                    type="button"
                    id="begin"
                    hidden={!!progress && !running && !resume && !available}
                    disabled={actionDisabled}
                    onClick={this.start}
                  >
                    {running
                      ? "一時停止"
                      : resume
                        ? "再開"
                        : "未保存分をバックアップ"}
                  </button>
                </div>
              </div>
              {(!progress || running || resume) && (
                <p id="destination">
                  {local && "合成データのみ。"}
                  アプリ切替で中断する場合があります。終了・再読込後は同じファイルを再選択。
                </p>
              )}
              <p
                id="excluded"
                hidden={!skipped && !emptyFolder}
                aria-live="polite"
              >
                {emptyFolder && "ファイルがありません。"}
                {skipped > 0 &&
                  `対象外 ${skipped}件（非対応形式・空・15 GB超）`}
              </p>
              <details
                id="choices"
                key={candidates.length ? "items" : "empty"}
                hidden={!candidates.length}
              >
                <summary>
                  {progress ? "処理の内訳" : "選択を変更"}（{candidates.length}
                  件）
                </summary>
                <div className="toolbar">
                  <label hidden={running || !available}>
                    <input
                      type="checkbox"
                      id="all"
                      disabled={busy || !available}
                      checked={selected > 0 && selected === available}
                      ref={(el) => {
                        if (el)
                          el.indeterminate =
                            selected > 0 && selected < available;
                      }}
                      onChange={(e) => this.change(e.target.checked)}
                    />
                    全選択
                  </label>
                  <button
                    type="button"
                    id="clearFiles"
                    disabled={busy}
                    onClick={this.discard}
                  >
                    候補をクリア
                  </button>
                </div>
                <div id="candidates" key={offset}>
                  {(running && this.run ? this.run.queue : candidates)
                    .slice(offset, end)
                    .map((c) => (
                      <label key={c.key}>
                        <input
                          type="checkbox"
                          checked={c.checked}
                          disabled={c.done || busy}
                          onChange={(e) => this.change(e.target.checked, c)}
                        />
                        {c.file.webkitRelativePath || c.file.name}
                        <span
                          data-saved={
                            c.done
                              ? c.status === "保存済み"
                                ? "existing"
                                : "new"
                              : undefined
                          }
                        >
                          {c.status ?? size(c.file.size)}
                        </span>
                      </label>
                    ))}
                </div>
                <div
                  className="toolbar"
                  id="pages"
                  hidden={candidates.length <= pageSize}
                >
                  <button
                    type="button"
                    id="backPage"
                    disabled={!offset}
                    onClick={() => this.setState({ offset: offset - pageSize })}
                  >
                    前へ
                  </button>
                  <b id="range">
                    {offset + 1}–{end} / {candidates.length}件
                  </b>
                  <button
                    type="button"
                    id="nextPage"
                    disabled={end === candidates.length}
                    onClick={() => this.setState({ offset: offset + pageSize })}
                  >
                    次へ
                  </button>
                </div>
              </details>
            </div>
            <div
              className={panel ? "compact" : "methods"}
              hidden={!!progress || running || waiting || reading}
            >
              <button
                type="button"
                id="pickFiles"
                disabled={busy}
                onClick={() => this.choose(this.files.current)}
              >
                <Icon name="photo" />
                写真・動画を選ぶ
              </button>
              <input
                id="files"
                ref={this.files}
                type="file"
                accept="image/*,video/*"
                multiple
                hidden
              />
              <input
                id="directory"
                ref={this.directory}
                type="file"
                {...{ webkitdirectory: "" }}
                multiple
                hidden
              />
              <button
                type="button"
                id="folder"
                hidden={!supportsFolder}
                disabled={busy}
                onClick={() => this.choose(this.directory.current)}
              >
                <Icon name="folder" />
                {candidates.length
                  ? "別のフォルダを追加"
                  : "フォルダから一括追加"}
              </button>
            </div>
          </dialog>
          <div id="library">{children}</div>
          {progress && (
            <aside id="transfer" aria-label="バックアップ状況">
              <button
                type="button"
                ref={this.dock}
                id="showTransfer"
                aria-haspopup="dialog"
                onClick={() => this.addition.current?.showModal()}
              >
                <span aria-live="polite">
                  {complete ? "完了" : resume ? "一時停止中" : "バックアップ中"}{" "}
                  {processed} / {progress.total}件
                  {!complete &&
                    progress.duplicates > 0 &&
                    `（保存済み ${progress.duplicates}件）`}
                </span>
                <progress
                  aria-label="バックアップの進捗"
                  value={processed}
                  max={progress.total}
                />
                <small>
                  {complete
                    ? `新規 ${progress.saved} ・ 保存済み ${progress.duplicates}`
                    : stopping || (blocked && resume ? notice : progress.stage)}
                </small>
              </button>
              <button
                type="button"
                id="transferAction"
                disabled={!complete && actionDisabled}
                onClick={complete ? this.discard : this.start}
              >
                {complete ? "閉じる" : running ? "一時停止" : "再開"}
              </button>
            </aside>
          )}
        </main>
        <dialog
          id="settings"
          onClose={() => {
            if (this.settings.current?.open) return;
            if (this.state.checkOnClose && active) {
              this.setState({ resetNotice: "" });
              refresh();
            }
            this.setState({ settingsOpen: false, checkOnClose: false });
          }}
          ref={this.settings}
          aria-labelledby="settingsTitle"
        >
          <form method="dialog">
            <h2 id="settingsTitle">設定</h2>
            <button type="submit">完了</button>
          </form>
          <label id="network">
            <input
              type="checkbox"
              id="wifi"
              autoComplete="off"
              checked={wifi}
              disabled={busy}
              onChange={(e) => this.setWifi(e.target.checked)}
            />
            Wi-Fi 接続時のみ送信
          </label>
          <p>このブラウザで自分にのみ適用。</p>
          <p id="networkStatus" aria-live="polite">
            {warning}
          </p>
          {this.state.settingsOpen && (
            <details id="admin">
              <summary>試用・管理</summary>
              {active && this.props.catalogId && (
                <CatalogId
                  key={this.props.catalogId}
                  id={this.props.catalogId}
                />
              )}
              <button
                type="button"
                disabled={busy || started || this.state.checkOnClose}
                onClick={this.resetTrial}
              >
                試用データを初期化
              </button>
              {this.state.resetNotice && (
                <p role="status">{this.state.resetNotice}</p>
              )}
            </details>
          )}
        </dialog>
      </>
    );
  }
}
