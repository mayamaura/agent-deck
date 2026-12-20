import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import type {
  AgentSettings,
  AgentSummary,
  AppConfigDto,
  AppEvent,
  CreditStatus,
  HistoryEntry,
  QueueStatusDto,
  Recurrence,
  Schedule,
  SyncSummary,
  UpdateInfoDto,
} from "./types";
import { EVENT_CHANNEL } from "./types";
import { buildTree } from "./tree";
import type { AgentRow, TreeState } from "./tree";
import { sessionSummary } from "./sessions";
import { chatUrlTransform, rehypeLinkifyPaths } from "./mdLinks";
import { AGENTS_CHANGED } from "./AgentEditor";
import DeletedAgents from "./DeletedAgents";
import RunDefinitionView from "./RunDefinitionView";
import { useContextMenu } from "./contextMenu";
import type { MenuItem } from "./contextMenu";

// 実行ビュー上部のダッシュボード帯・タブに残す「直近の完了/失敗/中断セッション」件数の上限
// (docs/roadmap.md v0.5: 実行中+直近数件のセッション)。実行中セッションは件数に含めない。
const MAX_RECENT_FINISHED_SESSIONS = 5;

const NO_RESPONSES = new Set<string>();

/** Record から 1 キーを除いた新しい Record を返す(無ければそのまま)。 */
function removeKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}

// 3 ペイン構成の骨格(docs/requirements.md §3.1)。
// 実行ビューはツリー表示(docs/requirements.md §3.3。このアプリの主目的)。
// 生イベントの時系列ログ・トークン使用量・出力ファイルは詳細ペインへ移設。

/** スケジュール追加・編集フォームの状態(docs/roadmap.md v0.4)。周期の種類ごとの
 * フィールド(weekday/day)は保存時に選択中の type のものだけを Recurrence へ詰める。 */
interface ScheduleFormState {
  id: string | null;
  agentId: string;
  prompt: string;
  type: Recurrence["type"];
  time: string;
  weekday: number;
  day: number;
  enabled: boolean;
  lastRunAt: string | null;
}

const EMPTY_SCHEDULE_FORM: ScheduleFormState = {
  id: null,
  agentId: "",
  prompt: "",
  type: "daily",
  time: "09:00",
  weekday: 1,
  day: 1,
  enabled: true,
  lastRunAt: null,
};

const WEEKDAY_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

function formatRecurrence(r: Recurrence): string {
  switch (r.type) {
    case "daily":
      return `毎日 ${r.time}`;
    case "weekly":
      return `毎週${WEEKDAY_LABELS[r.weekday] ?? "?"}曜 ${r.time}`;
    case "monthly":
      return `毎月${r.day}日 ${r.time}`;
  }
}

/** ペイン境界の初期サイズ(px)。l=エージェント幅 / r=詳細幅 / h=実行履歴の高さ。 */
const PANE_DEFAULT = { l: 260, r: 300, h: 200 };
type PaneKey = keyof typeof PANE_DEFAULT;
const PANE_MIN = 140;
const PANE_STORAGE_KEY = "agent-deck.paneSizes";

function loadPaneSizes(): typeof PANE_DEFAULT {
  try {
    const v = JSON.parse(localStorage.getItem(PANE_STORAGE_KEY) ?? "null");
    if (v && [v.l, v.r, v.h].every((n) => Number.isFinite(n))) return { l: v.l, r: v.r, h: v.h };
  } catch {
    // 読めなければ既定値(保存は利便性のみ)
  }
  return PANE_DEFAULT;
}

/** list_history に渡す「全件」相当の上限(セッション復元・一覧のまとめ用)。 */
const HISTORY_ALL = 100_000;

/** 新しい順の履歴を sessionId ごとに1行へまとめる(先頭=最新の実行、runs=やり取りの回数)。 */
export function groupHistory(rows: HistoryEntry[]): { latest: HistoryEntry; runs: number; topic: string }[] {
  const map = new Map<string, { latest: HistoryEntry; runs: number; topic: string }>();
  for (const r of rows) {
    const g = map.get(r.sessionId);
    if (g) {
      g.runs++;
      g.topic = r.title || r.prompt; // 新しい順なので、最後に見た行 = 会話の最初の行
    } else map.set(r.sessionId, { latest: r, runs: 1, topic: r.title || r.prompt });
  }
  return [...map.values()];
}

/** 一覧用の概要: AI の見出し、無ければ最初の依頼文の1行目を短く切る(全文はツールチップ)。 */
function topicLabel(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/)[0];
  return line.length > 40 ? line.slice(0, 40) + "…" : line || "(依頼内容なし)";
}

/** 保存は UTC(RFC3339)のまま、表示だけ日本時間にする。 */
export function formatJst(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
}

const TRIGGER_LABEL: Record<HistoryEntry["trigger"], string> = {
  manual: "🖐 手動",
  scheduled: "⏰ 定期",
};

/** イベント 1 件を短い日本語要約にする(詳細ペインの時系列ログ用)。 */
function summarize(ev: AppEvent): string {
  switch (ev.kind) {
    case "taskStarted":
      return `タスク開始(session: ${ev.sessionId})`;
    case "agentIntent":
      return "意図"; // 本文は会話と重複するためログには出さない(表示側で除外)
    case "subagentStarted":
      return `サブエージェント開始: ${ev.displayName}`;
    case "subagentCompleted":
      return `サブエージェント完了: ${ev.agentId}(${Math.round(ev.durationMs / 1000)}秒${
        ev.totalTokens != null ? `, ${ev.totalTokens} tokens` : ""
      })`;
    case "subagentFailed":
      return `サブエージェント失敗: ${ev.agentId} — ${ev.error}`;
    case "toolStarted":
      return `ツール実行開始: ${ev.toolName}`;
    case "toolCompleted":
      return `ツール実行${ev.success ? "成功" : "失敗"}: ${ev.toolName}`;
    case "permissionRequested":
      return `権限確認要求: ${ev.permissionKind} — ${ev.detail}`;
    case "usageUpdated":
      return `トークン使用量: ${ev.currentTokens}${ev.tokenLimit != null ? ` / ${ev.tokenLimit}` : ""}`;
    case "taskCompleted":
      return "タスク完了";
    case "taskFailed":
      return `タスク失敗: ${ev.error}`;
    case "taskCancelled":
      return "タスク中断";
    case "allowRuleAdded":
      return `常に許可を登録しました: ${ev.pattern}`;
    case "userInputRequested":
      return "質問(ユーザー入力待ち)";
    case "modelChanged":
      return `使用モデル: ${ev.model}`;
  }
}

interface LoggedEvent {
  time: string;
  event: AppEvent;
}

/** セッション 1 本分のイベント束(docs/roadmap.md v0.5: 並行実行)。実行ビューのタブ 1 枚に対応する。
 * respondedRequestIds はセッションごとに持つ(承認ダイアログはタブに紐づく)。 */
interface SessionState {
  agentId: string;
  events: LoggedEvent[];
  rowStartedAt: Record<string, number>;
  respondedRequestIds: Set<string>;
  /** タスク前後のクレジット取得結果(ログ欄に差分を出す)。アカウント全体の累計なので
   * 並行実行中は他タスクの消費も含む。 */
  credit?: { before?: CreditStatus; after?: CreditStatus; error?: string };
}

function sessionElapsedMs(rowStartedAt: Record<string, number>, nowTick: number): number | null {
  const start = rowStartedAt.main;
  return start != null ? nowTick - start : null;
}

/** 実行中でないセッションのうち古いものから間引く(タブ・ダッシュボードの肥大化防止)。
 * 実行中セッションは対象外(件数上限を超えても常に表示する)。 */
function pruneOldFinishedSessions(sessions: Record<string, SessionState>): Record<string, SessionState> {
  const finishedIds = Object.keys(sessions).filter(
    (sid) => sessionSummary(sessions[sid].events.map((e) => e.event)).status !== "running",
  );
  const excess = finishedIds.length - MAX_RECENT_FINISHED_SESSIONS;
  if (excess <= 0) return sessions;
  const next = { ...sessions };
  for (const sid of finishedIds.slice(0, excess)) delete next[sid];
  return next;
}

const STATUS_LABEL: Record<AgentRow["status"], string> = {
  running: "▶ 実行中",
  completed: "✅ 完了",
  failed: "❌ 失敗",
  cancelled: "⏹ 中断",
};

const TOOL_STATUS_LABEL: Record<"running" | "ok" | "failed", string> = {
  running: "実行中",
  ok: "完了",
  failed: "失敗",
};

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 吹き出し横に出す時刻(LINE 風)。パースできない値なら出さない。 */
function bubbleTime(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * 行の経過/確定時間(ミリ秒)。AppEvent には壁時計の終了時刻が無いため、
 * 実行中は rowStartedAt(App.tsx が受信時刻で記録)と nowTick(1秒毎に更新)から
 * 計算する。完了済みで確定値(サブエージェントの durationMs)があればそれを使う。
 * 確定値が無い完了行(メイン、または duration_ms を持たない失敗)は、running が
 * false になった時点で nowTick の更新も止まる(App.tsx 側)ため、最後の tick 値が
 * そのまま確定値として表示される。
 */
function elapsedMsFor(row: AgentRow, rowStartedAt: Record<string, number>, nowTick: number): number | null {
  if (row.status !== "running" && row.durationMs != null) return row.durationMs;
  const start = rowStartedAt[row.key];
  return start != null ? nowTick - start : null;
}

/** エージェント名から決まる色相(0-359)。同じエージェントは毎回同じ顔色になり、
 * 一覧・実行ツリー・ダッシュボードのどこで見ても「同じ人」だと分かる。 */
function agentHue(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return h;
}

/** エージェントの顔。status を渡すと実行中はリングが脈打つ(生きている感じを出す)。 */
function Avatar({ name, status }: { name: string; status?: AgentRow["status"] }) {
  return (
    <span
      className={status ? `avatar avatar-${status}` : "avatar"}
      style={{ "--hue": agentHue(name) } as CSSProperties}
      aria-hidden
    >
      {[...name][0] ?? "?"}
    </span>
  );
}

/** 承認ダイアログの3択(docs/architecture.md §7.1 拡張)。respond_permission コマンドの
 * decision 引数と同じ文字列(Rust 側で copilot::PermissionReply に変換される)。 */
type PermissionDecision = "approveOnce" | "approveAlways" | "deny";

/** ask_user への回答カード(v1.0 経路A)。choices があれば選択ボタン、allowFreeform なら
 * 自由入力欄+送信ボタンも出す。「回答しない」は常に出す(answer=null で respond_user_input へ)。 */
function UserInputRowView({
  q,
  onRespond,
}: {
  q: AgentRow["pendingUserInputs"][number];
  onRespond: (requestId: string, answer: string | null) => void;
}) {
  const [freeform, setFreeform] = useState("");
  return (
    <div className="permission-dialog">
      <span>❓ 質問: {q.question}</span>
      {q.choices.map((choice) => (
        <button type="button" key={choice} onClick={() => onRespond(q.requestId, choice)}>
          {choice}
        </button>
      ))}
      {q.allowFreeform && (
        <>
          <input
            type="text"
            value={freeform}
            onChange={(e) => setFreeform(e.target.value)}
            placeholder="自由回答"
          />
          <button type="button" onClick={() => onRespond(q.requestId, freeform)} disabled={!freeform.trim()}>
            送信
          </button>
        </>
      )}
      <button type="button" onClick={() => onRespond(q.requestId, null)}>
        回答しない
      </button>
    </div>
  );
}

/**
 * エージェントの発言を markdown として整形表示する。生 HTML は react-markdown が既定で無効化する。
 * 本文中のリンク(URL・ファイルパス。パスは rehypeLinkifyPaths が検出)はクリックで
 * Rust の open_chat_link に渡す — URL は既定ブラウザ、相対パスは作業フォルダ基準で解決して開く。
 * agentId は相対パスの基準(作業フォルダ)を引くために必要。
 */
export function Md({ text, agentId }: { text: string; agentId: string }) {
  const [linkError, setLinkError] = useState<string | null>(null);
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeLinkifyPaths]}
        urlTransform={chatUrlTransform}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              title={href}
              onClick={(e) => {
                e.preventDefault();
                setLinkError(null);
                invoke("open_chat_link", { agentId, target: href ?? "" }).catch((err) =>
                  setLinkError(String(err)),
                );
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
      {linkError && <p className="error">⚠ {linkError}</p>}
    </div>
  );
}

/** ユーザー側(右)の吹き出し。LINE 同様、時刻は吹き出しの左下に出す。 */
function UserBubble({ text, time }: { text: string; time?: string | null }) {
  return (
    <div className="chat-msg user">
      {time && <span className="chat-meta">{time}</span>}
      <div className="chat-bubble">{text}</div>
    </div>
  );
}

/** エージェント側(左)の発言枠。アバター+名前+吹き出し+メタ情報(状態・時間)。 */
function AgentMessage({
  name,
  status,
  sub,
  meta,
  children,
}: {
  name: string;
  status?: AgentRow["status"];
  sub?: boolean;
  meta?: string | null;
  children: ReactNode;
}) {
  return (
    <div className={sub ? "chat-msg agent sub" : "chat-msg agent"}>
      <Avatar name={name} status={status} />
      <div className="chat-msg-body">
        <span className="chat-sender">
          {name}
          {sub && "(サブ)"}
        </span>
        <div className="chat-row">
          <div className="chat-bubble">{children}</div>
          {meta && <span className="chat-meta">{meta}</span>}
        </div>
      </div>
    </div>
  );
}

function AgentRowView({
  row,
  agentId,
  elapsedMs,
  isSub,
  model,
  onRespond,
  onRespondUserInput,
}: {
  row: AgentRow;
  /** 発言中のパスリンクを作業フォルダ基準で解決するためのエージェント ID */
  agentId: string;
  elapsedMs: number | null;
  isSub: boolean;
  /** 実行中のモデル(メイン行のみ表示。サブ行は常に未指定)。 */
  model?: string | null;
  onRespond: (requestId: string, decision: PermissionDecision) => void;
  onRespondUserInput: (requestId: string, answer: string | null) => void;
}) {
  // 状態を色だけで表現しない(docs/requirements.md §3.5)ため、メタ情報はテキストで併記する。
  const meta = [
    STATUS_LABEL[row.status],
    elapsedMs != null ? formatDuration(elapsedMs) : null,
    row.status !== "running" && row.totalTokens != null ? `${row.totalTokens} tokens` : null,
    model,
  ]
    .filter(Boolean)
    .join(" · ");
  const bubbleEmpty =
    !row.currentIntent && row.tools.length === 0 && !row.error && row.status !== "running";
  return (
    <AgentMessage name={row.label} status={row.status} sub={isSub} meta={meta}>
      {row.currentIntent && <Md text={row.currentIntent} agentId={agentId} />}
      {row.status === "running" && (
        <span className="typing" role="status" aria-label="作業中">
          <i />
          <i />
          <i />
        </span>
      )}
      {bubbleEmpty && <p className="muted">(この実行の発言は記録されていません)</p>}
      {row.error && <p className="error">⚠ {row.error}</p>}
      {row.tools.length > 0 && (
        <ul className="tool-list">
          {row.tools.map((t) => (
            <li key={t.toolCallId}>
              🔧 {t.toolName} — {TOOL_STATUS_LABEL[t.status]}
            </li>
          ))}
        </ul>
      )}
      {row.pendingPermissions.map((p) => (
        <div key={p.requestId} className="permission-dialog">
          <span>⚠ 承認が必要: {p.detail}</span>
          <button type="button" onClick={() => onRespond(p.requestId, "approveOnce")}>
            今回のみ承認
          </button>
          {p.suggestedPattern && (
            <button type="button" onClick={() => onRespond(p.requestId, "approveAlways")}>
              常に許可(このエージェント)
            </button>
          )}
          <button type="button" onClick={() => onRespond(p.requestId, "deny")}>
            拒否
          </button>
          {p.suggestedPattern && <span className="muted">以後 {p.suggestedPattern} を自動承認します</span>}
        </div>
      ))}
      {row.pendingUserInputs.map((q) => (
        <UserInputRowView key={q.requestId} q={q} onRespond={onRespondUserInput} />
      ))}
    </AgentMessage>
  );
}

/**
 * エージェント 1 件の設定ウインドウ(定義+入出力設定)を開く。頻度の低い設定を
 * 一覧ペインから追い出すため別ウインドウにしている(ユーザー要望)。
 * 既に開いていれば作り直さず前面に出す。
 */
async function openAgentEditor(agentId: string, onError: (message: string) => void) {
  // ponytail: ラベルに使えない文字は _ に潰すだけ。別 ID が同じラベルに衝突すると
  // 既存ウインドウが前面に出る。実運用の ID(英数字+ハイフン)では起きないので放置。
  const label = `agent-editor-${agentId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const w = new WebviewWindow(label, {
    url: `index.html?agent=${encodeURIComponent(agentId)}`,
    title: `エージェント設定 — ${agentId}`,
    width: 560,
    height: 900,
  });
  w.once("tauri://error", (e) => onError(`設定ウインドウを開けませんでした: ${JSON.stringify(e.payload)}`));
}

/** エージェント 1 件のサマリ(会話・成果物の一覧)ウインドウを開く。AgentSummary.tsx。 */
async function openAgentSummary(agentId: string, onError: (message: string) => void) {
  const label = `agent-summary-${agentId.replace(/[^a-zA-Z0-9_-]/g, "_")}`; // 衝突の扱いは openAgentEditor と同じ
  const existing = await WebviewWindow.getByLabel(label);
  if (existing) {
    await existing.setFocus();
    return;
  }
  const w = new WebviewWindow(label, {
    url: `index.html?summary=${encodeURIComponent(agentId)}`,
    title: `サマリ — ${agentId}`,
    width: 720,
    height: 800,
  });
  w.once("tauri://error", (e) => onError(`サマリウインドウを開けませんでした: ${JSON.stringify(e.payload)}`));
}

export default function App() {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [prompt, setPrompt] = useState("");
  // 実行要求から taskStarted 受信まで(SDK セッション作成に数秒かかる)の「起動中」表示。
  // キーは agentId、値は要求時刻(タイムアウト保険の突き合わせ用)。二重実行の防止も兼ねる。
  const [startingAgents, setStartingAgents] = useState<Record<string, number>>({});
  // セッション別のイベント束(docs/roadmap.md v0.5: 並行実行)。キーは sessionId。
  const [sessions, setSessions] = useState<Record<string, SessionState>>({});
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  // 一覧の「未設定」バッジ用。編集自体は設定ウインドウ(AgentEditor.tsx)で行う。
  const [configs, setConfigs] = useState<Record<string, AgentSettings | null>>({});

  const [newAgentId, setNewAgentId] = useState("");
  const [newAgentError, setNewAgentError] = useState<string | null>(null);
  const [runDefinition, setRunDefinition] = useState<{ agentId: string; version: string } | null>(null);

  // 共有設定(docs/roadmap.md v0.2、決定ログ 2026-08-12: 共有フォルダ方式)。
  const [appConfig, setAppConfig] = useState<AppConfigDto | null>(null);
  const [sharedSourceInput, setSharedSourceInput] = useState("");
  const [syncResult, setSyncResult] = useState<SyncSummary | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  // アプリ本体の更新通知(docs/roadmap.md v0.3.0: 検知と通知のみ)。
  const [updateInfo, setUpdateInfo] = useState<UpdateInfoDto | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateSourceInput, setUpdateSourceInput] = useState("");
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null);
  const [openUpdateFolderError, setOpenUpdateFolderError] = useState<string | null>(null);

  // スケジュール管理(docs/roadmap.md v0.4)。
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [scheduleForm, setScheduleForm] = useState<ScheduleFormState>(EMPTY_SCHEDULE_FORM);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [scheduleSaveStatus, setScheduleSaveStatus] = useState<string | null>(null);
  const [queueStatus, setQueueStatus] = useState<QueueStatusDto | null>(null);

  // タスク完了後の追い返信(v1.0 経路B)。タブを切り替えたら前のタブの下書きは持ち越さない。
  const [replyMessage, setReplyMessage] = useState("");
  const [replyError, setReplyError] = useState<string | null>(null);
  // 送信済みの追い返信。taskStarted 受信までの間、チャットに送信済み吹き出し+入力中ドットを
  // 出す(LINE 同様、送信即時に自分の発言が見える)。キーは sessionId。
  const [pendingReplies, setPendingReplies] = useState<Record<string, { at: number; message: string }>>({});

  // 実行履歴ペインの右クリックメニュー操作(コピー・フォルダを開く)のエラー表示用。
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [outputFolderError, setOutputFolderError] = useState<string | null>(null);
  // 監査ログフォルダを開くボタンのエラー表示用(docs/roadmap.md v0.6)。
  const [logsFolderError, setLogsFolderError] = useState<string | null>(null);
  // 経過時間表示の現在時刻(1秒毎に更新。全セッション共通)。
  const [nowTick, setNowTick] = useState(() => Date.now());
  // チャット表示の末尾アンカー。新着メッセージで最下部へスクロールする(LINE 風)。
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // 右クリックメニュー(docs/requirements.md §3.6)。全ペイン共通で1インスタンス。
  const { menu, openMenu } = useContextMenu();

  // ペイン境界のドラッグ幅。WebView の localStorage に保存して次回起動でも維持する。
  const [paneSizes, setPaneSizes] = useState(loadPaneSizes);
  const layoutRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(paneSizes));
    } catch {
      // 保存できなくても動作には影響しない
    }
  }, [paneSizes]);
  function startPaneDrag(key: PaneKey, e: React.PointerEvent<HTMLDivElement>) {
    const layout = layoutRef.current;
    if (!layout) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const r = layout.getBoundingClientRect();
      // layout の padding(10px)+ハンドル幅の半分(5px)を境界の中心とみなす。
      const size =
        key === "l" ? ev.clientX - r.left - 15 : key === "r" ? r.right - ev.clientX - 15 : r.bottom - ev.clientY - 15;
      setPaneSizes((p) => ({ ...p, [key]: Math.max(PANE_MIN, Math.round(size)) }));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }
  /** 境界のダブルクリック/右クリックから呼ぶ「初期の広さに戻す」。 */
  const resetPane = (key: PaneKey) => setPaneSizes((p) => ({ ...p, [key]: PANE_DEFAULT[key] }));
  const resizer = (key: PaneKey, cls: string) => (
    <div
      className={`resizer ${cls}`}
      onPointerDown={(e) => startPaneDrag(key, e)}
      onDoubleClick={() => resetPane(key)}
      onContextMenu={(e) => openMenu(e, [{ label: "↔ 初期の広さに戻す", onClick: () => resetPane(key) }])}
    />
  );

  /** セッションのクレジット取得結果を更新する(取得は非同期なのでセッションが消えていたら捨てる)。 */
  function fetchSessionCredit(sid: string, slot: "before" | "after") {
    invoke<CreditStatus>("get_credit_status")
      .then((status) => {
        if (slot === "after") setCredit(status); // 右上の表示も最新にする
        setSessions((prev) =>
          prev[sid] ? { ...prev, [sid]: { ...prev[sid], credit: { ...prev[sid].credit, [slot]: status } } } : prev,
        );
      })
      .catch((e) =>
        setSessions((prev) =>
          prev[sid] ? { ...prev, [sid]: { ...prev[sid], credit: { ...prev[sid].credit, error: String(e) } } } : prev,
        ),
      );
  }

  // 右上のクレジット表示(保有・使用済み)。Copilot CLI を起動して取るので起動時と手動更新のみ。
  const [credit, setCredit] = useState<CreditStatus | null>(null);
  const [creditError, setCreditError] = useState<string | null>(null);
  const [creditLoading, setCreditLoading] = useState(false);
  async function reloadCredit() {
    setCreditLoading(true);
    try {
      setCredit(await invoke<CreditStatus>("get_credit_status"));
      setCreditError(null);
    } catch (e) {
      setCreditError(String(e));
    } finally {
      setCreditLoading(false);
    }
  }
  useEffect(() => {
    void reloadCredit();
  }, []);

  async function reloadAgents() {
    try {
      const list = await invoke<AgentSummary[]>("list_agents");
      setAgents(list);
      // 削除・ID 変更で選択中の ID が消えることがある。残すと実行時に「見つかりません」になる。
      setSelected((cur) => (cur && list.some((a) => a.id === cur) ? cur : null));
    } catch (e) {
      setError(String(e));
    }
  }

  async function reloadSchedules() {
    try {
      setSchedules(await invoke<Schedule[]>("list_schedules"));
    } catch (e) {
      setScheduleError(String(e));
    }
  }

  async function reloadQueueStatus() {
    try {
      setQueueStatus(await invoke<QueueStatusDto>("get_queue_status"));
    } catch (e) {
      // 待機件数表示はベストエフォート(取得失敗を UI のエラー欄で騒がない)。
      console.error("待機中スケジュール件数の取得に失敗しました:", e);
    }
  }

  useEffect(() => {
    reloadAgents();
    reloadSchedules();
    reloadQueueStatus();
    invoke<HistoryEntry[]>("list_history", { limit: HISTORY_ALL })
      .then(setHistory)
      .catch((e) => setError(String(e)));
    invoke<AppConfigDto>("get_app_config")
      .then((c) => {
        setAppConfig(c);
        setSharedSourceInput(c.sharedAgentsSource ?? "");
        setUpdateSourceInput(c.updateSource ?? "");
      })
      .catch((e) => setError(String(e)));
    // 起動時の更新確認(docs/roadmap.md v0.3.0)。失敗しても静かに(UI には出さず console.error のみ)。
    invoke<UpdateInfoDto | null>("check_for_updates")
      .then(setUpdateInfo)
      .catch((e) => console.error("更新確認に失敗しました:", e));
  }, []);

  // 設定ウインドウでの保存・削除を一覧へ反映する(別 webview なので状態は共有されない)。
  // cleanup は Promise の解決を待ってから解除する(AgentEditor.tsx と同じイディオム)。
  // 解決前に cleanup が走るとリスナーが残留し、StrictMode の二重マウントで
  // 全イベントが二重処理される(プロンプト・承認カードの二重表示の原因)。
  useEffect(() => {
    const unlisten = listen(AGENTS_CHANGED, () => reloadAgents());
    // 見出し生成を待ってから履歴を追記するため、完了イベントより遅れて届く。
    const unlistenHistory = listen("history-changed", () => {
      invoke<HistoryEntry[]>("list_history", { limit: HISTORY_ALL })
        .then(setHistory)
        .catch((e) => setError(String(e)));
    });
    return () => {
      unlisten.then((fn) => fn());
      unlistenHistory.then((fn) => fn());
    };
  }, []);

  // 一覧に出す「未設定」バッジのため、全エージェント分の設定をまとめて取得する
  // (get_agent_config は1件ずつしか取れないため並列 invoke。docs/requirements.md §3.2)。
  useEffect(() => {
    if (agents.length === 0) return;
    Promise.all(
      agents.map((a) =>
        invoke<AgentSettings | null>("get_agent_config", { agentId: a.id }).then(
          (c) => [a.id, c] as const,
        ),
      ),
    )
      .then((pairs) => setConfigs(Object.fromEntries(pairs)))
      .catch((e) => setError(String(e)));
  }, [agents]);

  // タスク実行イベントの購読(docs/architecture.md §4: 単一チャネルを kind で判別)。
  // sessionId ごとにセッションを束ねる(docs/roadmap.md v0.5: 並行実行)。taskStarted は
  // 新しい sessionId で来るため、既存セッションを壊さず新しいタブが増える形になる。
  useEffect(() => {
    const unlisten = listen<AppEvent>(EVENT_CHANNEL, ({ payload: ev }) => {
      const logged: LoggedEvent = { time: new Date().toLocaleTimeString(), event: ev };
      const sid = ev.sessionId;
      // allowRuleAdded 用: このセッションが属するエージェント id(setSessions のアップデータ内
      // でしか prev[sid] を安全に読めない ── このエフェクトは deps [] で購読しているため、
      // クロージャ内の `sessions` はマウント時点のまま古くなる)。
      let allowRuleAgentId: string | null = null;

      setSessions((prev) => {
        const base: SessionState = prev[sid] ?? {
          agentId: "",
          events: [],
          rowStartedAt: {},
          respondedRequestIds: new Set(),
        };
        if (ev.kind === "allowRuleAdded") allowRuleAgentId = base.agentId || null;
        const next: SessionState = { ...base, events: [...base.events, logged] };
        if (ev.kind === "taskStarted") {
          next.agentId = ev.agentId;
          next.rowStartedAt = { main: Date.now() };
        } else if (ev.kind === "subagentStarted") {
          next.rowStartedAt = { ...next.rowStartedAt, [ev.agentId]: Date.now() };
        }
        return { ...prev, [sid]: next };
      });

      if (ev.kind === "allowRuleAdded" && allowRuleAgentId) {
        // 一覧の「未設定」バッジ判定を実態(agents.json への永続化)とずれさせない。
        const targetAgentId = allowRuleAgentId;
        const pattern = ev.pattern;
        setConfigs((prev) => {
          const current = prev[targetAgentId] ?? null;
          const allowedTools = current?.allowedTools ?? [];
          if (allowedTools.includes(pattern)) return prev;
          const updated: AgentSettings = current
            ? { ...current, allowedTools: [...allowedTools, pattern] }
            : {
                inputDir: null,
                outputDir: null,
                workDir: null,
                allowedTools: [pattern],
                deniedTools: [],
                autoApproveWriteInOutputDir: true,
              };
          return { ...prev, [targetAgentId]: updated };
        });
      }

      if (ev.kind === "taskStarted") {
        setActiveSessionId(sid);
        setNowTick(Date.now());
        // 「起動中…」表示と送信済み返信の仮表示を解除する(実イベントに置き換わるため)。
        setStartingAgents((prev) => removeKey(prev, ev.agentId));
        setPendingReplies((prev) => removeKey(prev, sid));
        // スケジュール実行がキューから1件消費されたはずなので待機件数を更新する。
        reloadQueueStatus();
        fetchSessionCredit(sid, "before");
      } else if (ev.kind === "taskCompleted" || ev.kind === "taskFailed" || ev.kind === "taskCancelled") {
        // 履歴ペインをこのタスクの結果で更新する(docs/requirements.md 受け入れ条件10)。
        invoke<HistoryEntry[]>("list_history", { limit: HISTORY_ALL })
          .then(setHistory)
          .catch((e) => setError(String(e)));
        reloadQueueStatus();
        reloadSchedules();
        fetchSessionCredit(sid, "after");
        setSessions((prev) => pruneOldFinishedSessions(prev));
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // アクティブなタブが間引かれて消えた場合、直近のセッションへフォールバックする。
  useEffect(() => {
    if (activeSessionId && !sessions[activeSessionId]) {
      const ids = Object.keys(sessions);
      setActiveSessionId(ids.length > 0 ? ids[ids.length - 1] : null);
    }
  }, [sessions, activeSessionId]);

  // タブを切り替えたら返信欄の下書きを引き継がない(誤送信防止)。
  useEffect(() => {
    setReplyMessage("");
    setReplyError(null);
  }, [activeSessionId]);

  const anyRunning = Object.values(sessions).some(
    (s) => sessionSummary(s.events.map((e) => e.event)).status === "running",
  );

  // 経過時間の表示更新(いずれかのセッションが実行中の間は1秒ごと)。
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [anyRunning]);

  const activeSession = activeSessionId ? sessions[activeSessionId] : undefined;
  const startingSelected = selected != null && startingAgents[selected] != null;
  const pendingReply = activeSessionId ? pendingReplies[activeSessionId] : undefined;

  // タブ切り替え・イベント追加・返信送信のたびにチャット末尾へ。nowTick では発火させない
  // (1秒毎のスクロールはユーザーの読み返しを妨げる)。
  const activeEventCount = activeSession?.events.length ?? 0;
  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeSessionId, activeEventCount, pendingReply?.at]);

  const tree: TreeState = buildTree(
    activeSession ? activeSession.events.map((e) => e.event) : [],
    activeSession ? activeSession.respondedRequestIds : NO_RESPONSES,
  );
  const runningSessionIds = Object.keys(sessions).filter(
    (sid) => sessionSummary(sessions[sid].events.map((e) => e.event)).status === "running",
  );
  // フォルダを開く対象: 一覧で選択中のエージェント、なければ表示中セッション(履歴から開いた会話を含む)のエージェント。
  // どちらも無い(起動直後)ときはボタンを出さない。
  const folderTarget = selected ?? (activeSession?.agentId || null);
  const latestFailure = history.find((h) => h.status === "failed") ?? null;

  /** タスクを起動する(実行ボタンとスケジュール行の「今すぐ実行」で共用)。
   * docs/roadmap.md v0.5: 実行中でも他エージェントの実行は有効(並行実行)。
   * 同一エージェントの二重実行は outputDir が同じになるためバックエンドがエラーを返す。
   * startingAgents ガードは Ctrl+Enter 連打対策(ボタンの disabled だけでは防げない)。 */
  async function startTask(agentId: string, promptText: string) {
    if (!promptText.trim() || startingAgents[agentId] != null) return;
    setRunError(null);
    const at = Date.now();
    setStartingAgents((prev) => ({ ...prev, [agentId]: at }));
    // 保険: taskStarted も TaskFailed も届かないまま(バックエンドがイベントを出せずに
    // 死んだ場合)ボタンが永久に無効化されるのを防ぐ。
    setTimeout(() => {
      setStartingAgents((prev) => (prev[agentId] === at ? removeKey(prev, agentId) : prev));
    }, 60_000);
    try {
      await invoke("start_task", { agentId, prompt: promptText });
    } catch (e) {
      setRunError(String(e));
      setStartingAgents((prev) => removeKey(prev, agentId));
    }
  }

  async function handleRun() {
    if (selected) await startTask(selected, prompt);
  }

  /** セッションを中断する(実行ビューの中断ボタンとタブ/チップの右クリックで共用)。 */
  async function cancelSession(sessionId: string) {
    try {
      await invoke("cancel_task", { sessionId });
    } catch (e) {
      setRunError(String(e));
    }
  }

  /** 終了済みセッションのタブを画面から閉じる(履歴には残る)。 */
  function closeSession(sessionId: string) {
    setSessions((prev) => removeKey(prev, sessionId));
  }

  /** 新規作成はその場で空の定義を作り、あとは設定ウインドウに任せる。 */
  async function handleCreateAgent() {
    const id = newAgentId.trim();
    if (!id) return;
    setNewAgentError(null);
    try {
      await invoke("create_agent_definition", {
        agentId: id,
        name: id,
        description: "",
        tools: null,
        model: null,
        body: "",
      });
      setNewAgentId("");
      await reloadAgents();
      setSelected(id);
      await openAgentEditor(id, setNewAgentError);
    } catch (e) {
      setNewAgentError(String(e));
    }
  }

  function handleNewSchedule() {
    setScheduleForm(EMPTY_SCHEDULE_FORM);
    setScheduleSaveStatus(null);
  }

  function handleEditSchedule(s: Schedule) {
    setScheduleForm({
      id: s.id,
      agentId: s.agentId,
      prompt: s.prompt,
      type: s.recurrence.type,
      time: s.recurrence.time,
      weekday: s.recurrence.type === "weekly" ? s.recurrence.weekday : EMPTY_SCHEDULE_FORM.weekday,
      day: s.recurrence.type === "monthly" ? s.recurrence.day : EMPTY_SCHEDULE_FORM.day,
      enabled: s.enabled,
      lastRunAt: s.lastRunAt,
    });
    setScheduleSaveStatus(null);
  }

  async function handleSaveSchedule() {
    if (!scheduleForm.agentId || !scheduleForm.prompt.trim()) return;
    setScheduleSaveStatus(null);
    const recurrence: Recurrence =
      scheduleForm.type === "daily"
        ? { type: "daily", time: scheduleForm.time }
        : scheduleForm.type === "weekly"
          ? { type: "weekly", weekday: scheduleForm.weekday, time: scheduleForm.time }
          : { type: "monthly", day: scheduleForm.day, time: scheduleForm.time };
    const schedule: Schedule = {
      id: scheduleForm.id ?? crypto.randomUUID(),
      agentId: scheduleForm.agentId,
      prompt: scheduleForm.prompt,
      recurrence,
      enabled: scheduleForm.enabled,
      lastRunAt: scheduleForm.lastRunAt,
    };
    try {
      await invoke("save_schedule", { schedule });
      setScheduleSaveStatus("✅ 保存しました");
      setScheduleForm(EMPTY_SCHEDULE_FORM);
      await reloadSchedules();
    } catch (e) {
      setScheduleSaveStatus(`⚠ 保存に失敗しました: ${e}`);
    }
  }

  async function handleDeleteSchedule(id: string) {
    if (!(await confirm("このスケジュールを削除しますか?", { title: "スケジュールの削除", kind: "warning" }))) return;
    setScheduleError(null);
    try {
      await invoke("delete_schedule", { id });
      if (scheduleForm.id === id) setScheduleForm(EMPTY_SCHEDULE_FORM);
      await reloadSchedules();
    } catch (e) {
      setScheduleError(String(e));
    }
  }

  async function handlePickSharedSource() {
    const dir = await open({ directory: true });
    if (typeof dir === "string") setSharedSourceInput(dir);
  }

  async function handleSaveSharedSource() {
    setSyncError(null);
    try {
      const path = sharedSourceInput.trim() || null;
      await invoke("save_shared_agents_source", { path });
      setAppConfig((c) => (c ? { ...c, sharedAgentsSource: path } : c));
    } catch (e) {
      setSyncError(String(e));
    }
  }

  async function handleSyncSharedAgents() {
    setSyncError(null);
    try {
      const result = await invoke<SyncSummary>("sync_shared_agents_cmd");
      setSyncResult(result);
      await reloadAgents();
    } catch (e) {
      setSyncError(String(e));
    }
  }

  async function handlePickUpdateSource() {
    const dir = await open({ directory: true });
    if (typeof dir === "string") setUpdateSourceInput(dir);
  }

  async function handleSaveUpdateSource() {
    setUpdateCheckError(null);
    try {
      const path = updateSourceInput.trim() || null;
      await invoke("save_update_source", { path });
      setAppConfig((c) => (c ? { ...c, updateSource: path } : c));
    } catch (e) {
      setUpdateCheckError(String(e));
    }
  }

  async function handleCheckForUpdates() {
    setUpdateCheckError(null);
    try {
      const info = await invoke<UpdateInfoDto | null>("check_for_updates");
      setUpdateInfo(info);
      setUpdateDismissed(false);
    } catch (e) {
      setUpdateCheckError(String(e));
    }
  }

  async function handleOpenUpdateFolder() {
    setOpenUpdateFolderError(null);
    try {
      await invoke("open_update_folder");
    } catch (e) {
      setOpenUpdateFolderError(String(e));
    }
  }

  /** 出力フォルダを開く。呼び出し元のペインごとにエラー表示先が違うため onError で受ける。 */
  async function handleOpenOutputFolder(agentId: string, onError: (message: string | null) => void) {
    onError(null);
    try {
      await invoke("open_output_folder", { agentId });
    } catch (e) {
      onError(String(e));
    }
  }

  /** 入力フォルダを開く。既定が無いので未設定はエラー(理由は onError に出る)。 */
  async function handleOpenInputFolder(agentId: string, onError: (message: string | null) => void) {
    onError(null);
    try {
      await invoke("open_input_folder", { agentId });
    } catch (e) {
      onError(String(e));
    }
  }

  /** 作業フォルダを開く(中間ファイル・生成スクリプトの確認用)。
   * 未設定でも既定の場所(data/workspace/<agentId>)が開くのでエラーにはならない。 */
  async function handleOpenWorkFolder(agentId: string, onError: (message: string | null) => void) {
    onError(null);
    try {
      await invoke("open_work_folder", { agentId });
    } catch (e) {
      onError(String(e));
    }
  }

  /** テキストをクリップボードへ(右クリックメニューの「コピー」)。 */
  function copyText(text: string, onError: (message: string | null) => void) {
    onError(null);
    navigator.clipboard.writeText(text).catch((e) => onError(`コピーに失敗しました: ${e}`));
  }

  /** 一覧の右クリックからの削除(個人スコープのみ。AgentEditor の削除と同じコマンド)。 */
  async function handleDeleteAgent(agentId: string) {
    if (!(await confirm(`エージェント定義「${agentId}」を削除しますか?`, { title: "定義の削除", kind: "warning" }))) return;
    setError(null);
    try {
      await invoke("delete_agent_definition", { agentId });
      await reloadAgents();
    } catch (e) {
      setError(String(e));
    }
  }

  /** 一覧の右クリックからの複製(共有スコープのみ。複製後は編集可能な個人版を開く)。 */
  async function handleDuplicateAgent(agentId: string) {
    setError(null);
    try {
      await invoke("duplicate_agent", { agentId });
      await reloadAgents();
      await openAgentEditor(agentId, setError);
    } catch (e) {
      setError(String(e));
    }
  }

  /** スケジュールの有効/無効を切り替える(行の右クリック)。 */
  async function handleToggleSchedule(s: Schedule) {
    setScheduleError(null);
    try {
      await invoke("save_schedule", { schedule: { ...s, enabled: !s.enabled } });
      await reloadSchedules();
    } catch (e) {
      setScheduleError(String(e));
    }
  }

  // ── 右クリックメニューの項目定義(docs/requirements.md §3.6)──

  function agentMenuItems(a: AgentSummary): MenuItem[] {
    return [
      { label: "▶ 実行対象に選択", onClick: () => setSelected(a.id) },
      { label: "⚙ 設定を開く", onClick: () => openAgentEditor(a.id, setError) },
      { label: "📊 サマリを開く", onClick: () => openAgentSummary(a.id, setError) },
      { label: "📂 出力フォルダを開く", onClick: () => handleOpenOutputFolder(a.id, setError) },
      { label: "📥 入力フォルダを開く", onClick: () => handleOpenInputFolder(a.id, setError) },
      { label: "🛠 作業フォルダを開く", onClick: () => handleOpenWorkFolder(a.id, setError) },
      {
        label: "⏰ スケジュールを追加",
        onClick: () => {
          setScheduleForm({ ...EMPTY_SCHEDULE_FORM, agentId: a.id });
          setScheduleSaveStatus(null);
        },
      },
      ...(a.scope === "shared" && !a.shadowed
        ? [{ label: "📄 複製して編集", onClick: () => handleDuplicateAgent(a.id) }]
        : []),
      ...(a.scope === "personal"
        ? ([
            "separator",
            { label: "🗑 削除", danger: true, onClick: () => handleDeleteAgent(a.id) },
          ] satisfies MenuItem[])
        : []),
    ];
  }

  function sessionMenuItems(sid: string): MenuItem[] {
    const running =
      sessionSummary(sessions[sid].events.map((e) => e.event)).status === "running";
    return [
      { label: "このタブを表示", onClick: () => setActiveSessionId(sid) },
      ...(running
        ? [{ label: "⏹ 中断", onClick: () => cancelSession(sid) }]
        : [{ label: "✕ タブを閉じる", onClick: () => closeSession(sid) }]),
    ];
  }

  function historyMenuItems(h: HistoryEntry): MenuItem[] {
    return [
      { label: "💬 会話を開く", onClick: () => openHistorySession(h) },
      { label: "📋 依頼文をコピー", onClick: () => copyText(h.prompt, setHistoryError) },
      ...(h.summary
        ? [{ label: "📋 結果をコピー", onClick: () => copyText(h.summary, setHistoryError) }]
        : []),
      ...(h.definitionVersion
        ? [{ label: "📜 この実行時の定義を見る", onClick: () => setRunDefinition({ agentId: h.agentId, version: h.definitionVersion! }) }]
        : []),
      { label: "📂 出力フォルダを開く", onClick: () => handleOpenOutputFolder(h.agentId, setHistoryError) },
    ];
  }

  function scheduleMenuItems(s: Schedule): MenuItem[] {
    return [
      { label: "✎ 編集", onClick: () => handleEditSchedule(s) },
      { label: s.enabled ? "無効にする" : "有効にする", onClick: () => handleToggleSchedule(s) },
      { label: "▶ 今すぐ実行", onClick: () => startTask(s.agentId, s.prompt) },
      "separator",
      { label: "🗑 削除", danger: true, onClick: () => handleDeleteSchedule(s.id) },
    ];
  }

  function outputFileMenuItems(file: string, agentId: string): MenuItem[] {
    return [
      { label: "📋 パスをコピー", onClick: () => copyText(file, setOutputFolderError) },
      ...(agentId
        ? [{ label: "📂 出力フォルダを開く", onClick: () => handleOpenOutputFolder(agentId, setOutputFolderError) }]
        : []),
    ];
  }

  /** 監査ログフォルダ(data/logs/)を開く(docs/roadmap.md v0.6)。エージェント非依存。 */
  async function handleOpenLogsFolder() {
    setLogsFolderError(null);
    try {
      await invoke("open_logs_folder");
    } catch (e) {
      setLogsFolderError(String(e));
    }
  }

  /** 選択中タブ(activeSessionId)の respondedRequestIds に requestId を積む。 */
  async function respondPermission(requestId: string, decision: PermissionDecision) {
    if (!activeSessionId) return;
    try {
      await invoke("respond_permission", { requestId, decision });
      setSessions((prev) => {
        const s = prev[activeSessionId];
        if (!s) return prev;
        const responded = new Set(s.respondedRequestIds).add(requestId);
        return { ...prev, [activeSessionId]: { ...s, respondedRequestIds: responded } };
      });
    } catch (e) {
      setRunError(String(e));
    }
  }

  /** ask_user への回答(v1.0 経路A)。respondPermission と同じ respondedRequestIds を共有する
   * (request_id の名前空間が異なるため衝突しない)。 */
  async function respondUserInput(requestId: string, answer: string | null) {
    if (!activeSessionId) return;
    try {
      await invoke("respond_user_input", { requestId, answer });
      setSessions((prev) => {
        const s = prev[activeSessionId];
        if (!s) return prev;
        const responded = new Set(s.respondedRequestIds).add(requestId);
        return { ...prev, [activeSessionId]: { ...s, respondedRequestIds: responded } };
      });
    } catch (e) {
      setRunError(String(e));
    }
  }

  /** 実行履歴の1行を実行ビューのタブとして開く(会話のレジューム)。過去のイベントログは
   * 保存していないため、履歴行(依頼文・結果概要)から会話を復元する。続きの依頼は
   * 既存の返信欄 → reply_task(resume)がそのまま使える。 */
  async function openHistorySession(h: HistoryEntry) {
    // 継続依頼(resume)は同じ sessionId で履歴行が実行ごとに増えるため、同一セッションの
    // 全行を集めて古い順に並べ、1つの会話として復元する。
    let runs: HistoryEntry[];
    try {
      runs = (await invoke<HistoryEntry[]>("list_history", { limit: HISTORY_ALL }))
        .filter((r) => r.sessionId === h.sessionId)
        .reverse();
    } catch (e) {
      setHistoryError(String(e));
      return;
    }
    if (runs.length === 0) runs = [h];
    setSessions((prev) => {
      if (prev[h.sessionId]) return prev; // 画面に残っているタブはそのまま使う
      const events = runs.flatMap((r) => {
        const time = new Date(r.startedAt).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo" });
        const started: AppEvent = {
          kind: "taskStarted",
          sessionId: r.sessionId,
          agentId: r.agentId,
          startedAt: r.startedAt,
          prompt: r.prompt,
          model: null,
        };
        const terminal: AppEvent =
          r.status === "completed"
            ? {
                kind: "taskCompleted",
                sessionId: r.sessionId,
                summary: r.summary || "(この実行の結果概要は記録されていません)",
                outputFiles: r.outputFiles,
              }
            : r.status === "failed"
              ? {
                  kind: "taskFailed",
                  sessionId: r.sessionId,
                  error: r.summary || "(エラー内容は記録されていません)",
                }
              : { kind: "taskCancelled", sessionId: r.sessionId };
        return [
          { time, event: started },
          { time, event: terminal },
        ];
      });
      return {
        ...prev,
        [h.sessionId]: {
          agentId: h.agentId,
          events,
          rowStartedAt: {},
          respondedRequestIds: new Set(),
        },
      };
    });
    setActiveSessionId(h.sessionId);
  }

  /** タスク完了後の追い返信(v1.0 経路B)。同じ session_id を resume して続きを実行する。 */
  async function handleReply() {
    if (!activeSessionId || !replyMessage.trim() || pendingReplies[activeSessionId]) return;
    setReplyError(null);
    const sessionId = activeSessionId;
    const message = replyMessage;
    const at = Date.now();
    // LINE 同様、送信した時点で入力欄を空にし、チャットに送信済み表示を出す。
    setPendingReplies((prev) => ({ ...prev, [sessionId]: { at, message } }));
    setReplyMessage("");
    // 保険: handleRun と同じ(イベントが届かないまま送信済み表示が残り続けるのを防ぐ)。
    setTimeout(() => {
      setPendingReplies((prev) => (prev[sessionId]?.at === at ? removeKey(prev, sessionId) : prev));
    }, 60_000);
    const agentId = activeSession?.agentId ?? "";
    try {
      await invoke("reply_task", { sessionId, agentId, message });
    } catch (e) {
      setReplyError(String(e));
      setReplyMessage(message); // 失敗したら下書きへ戻す(入力を失わせない)
      setPendingReplies((prev) => removeKey(prev, sessionId));
    }
  }

  return (
    <>
      {updateInfo && !updateDismissed && (
        <div className={updateInfo.hashOk ? "update-banner" : "update-banner update-banner-danger"}>
          <div className="update-banner-row">
            <span className="update-banner-text">
              新しいバージョン v{updateInfo.version} が利用可能です(現在 v
              {appConfig?.currentVersion ?? "?"})。{updateInfo.notes}
            </span>
            {updateInfo.hashOk ? (
              <button type="button" onClick={handleOpenUpdateFolder}>
                配布フォルダを開く
              </button>
            ) : (
              <span className="update-banner-warning">
                ⚠ 配布物のハッシュが一致しません。適用しないでください
              </span>
            )}
            <button type="button" onClick={() => setUpdateDismissed(true)} aria-label="閉じる">
              ✕
            </button>
          </div>
          {openUpdateFolderError && <p className="error">⚠ {openUpdateFolderError}</p>}
        </div>
      )}
      <div
        className="layout"
        ref={layoutRef}
        style={
          {
            "--pane-l": `${paneSizes.l}px`,
            "--pane-r": `${paneSizes.r}px`,
            "--pane-h": `${paneSizes.h}px`,
          } as React.CSSProperties
        }
      >
      <aside className="pane agents">
        <h2>エージェント</h2>
        {error && <p className="error">⚠ {error}</p>}
        <div className="new-agent-row">
          <input
            type="text"
            placeholder="新規エージェント ID"
            value={newAgentId}
            onChange={(e) => setNewAgentId(e.target.value)}
          />
          <button type="button" onClick={handleCreateAgent} disabled={!newAgentId.trim()}>
            新規作成
          </button>
        </div>
        {newAgentError && <p className="error">⚠ {newAgentError}</p>}
        <DeletedAgents reloadKey={agents.length} onRestored={() => void reloadAgents()} />
        {agents.length === 0 && !error && <p className="muted">定義がありません</p>}
        <ul>
          {agents.map((a) => {
            const c = configs[a.id];
            // 入出力・作業フォルダは未設定でも既定(data/workspace/<agentId>)に落ちるので、
            // 実行前に決めておく必要はない。
            const unset = !c;
            return (
              <li key={`${a.id}:${a.scope}`}>
                <button
                  className={selected === a.id ? "selected" : ""}
                  onClick={() => setSelected(a.id)}
                  onDoubleClick={() => openAgentEditor(a.id, setError)}
                  onContextMenu={(e) => openMenu(e, agentMenuItems(a))}
                >
                  <Avatar name={a.name} />
                  <span className="agent-card-body">
                    <strong>
                      {a.name}
                      <span className={`badge scope-${a.scope}`}>
                        {a.scope === "shared" ? "🌐 共有" : "👤 個人"}
                      </span>
                      {a.version && <span className="badge">v{a.version}</span>}
                      {a.shadowed && <span className="badge">個人版あり</span>}
                      {unset && <span className="badge">⚠ 未設定</span>}
                    </strong>
                    <span className="muted">{a.description}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {selected && (
          <div className="run-controls">
            <button type="button" onClick={() => openAgentEditor(selected, setError)}>
              ⚙ 設定を開く(別ウインドウ)
            </button>
            <button type="button" onClick={() => openAgentSummary(selected, setError)}>
              📊 サマリを開く(別ウインドウ)
            </button>
          </div>
        )}
        {appConfig && appConfig.forcedDeniedTools.length > 0 && (
          <div className="shared-settings">
            <h3>管理者ポリシー</h3>
            <p className="muted">管理者ポリシーで拒否: {appConfig.forcedDeniedTools.join(", ")}(変更不可)</p>
          </div>
        )}
        <div className="shared-settings">
          <h3>共有設定</h3>
          <label>
            共有元フォルダ
            <span
              className="badge help"
              title={
                "チーム共有のエージェント定義(*.agent.md)を置いてあるフォルダ。\n" +
                "ネットワーク共有や OneDrive など、全員が読める場所を指定します。\n\n" +
                "「同期」を押すと直下の *.agent.md がこの PC にコピーされ、一覧に「🌐 共有」として並びます。\n" +
                "同期は全置換です。共有元から消えた定義はこの PC からも消えます。\n" +
                "同じ ID の個人定義があるときは個人側が優先され、共有側は「個人版あり」と表示されます。"
              }
            >
              ?
            </span>
            <div className="folder-row">
              <input
                type="text"
                value={sharedSourceInput}
                onChange={(e) => setSharedSourceInput(e.target.value)}
              />
              <button type="button" onClick={handlePickSharedSource}>
                選択...
              </button>
            </div>
          </label>
          <div className="run-controls">
            <button type="button" onClick={handleSaveSharedSource}>
              保存
            </button>
            <button type="button" onClick={handleSyncSharedAgents} disabled={!appConfig?.sharedAgentsSource}>
              同期
            </button>
          </div>
          {syncError && <p className="error">⚠ {syncError}</p>}
          {syncResult && (
            <p className="muted">
              同期完了({syncResult.syncedAt}): 追加{syncResult.added} / 更新{syncResult.updated} / 削除
              {syncResult.removed}
            </p>
          )}
        </div>
        <div className="shared-settings">
          <h3>更新配布フォルダ</h3>
          <label>
            配布フォルダ(manifest.json を置く場所)
            <span
              className="badge help"
              title={
                "agent-deck 本体の新しいインストーラを置いてあるフォルダ。\n" +
                "ネットワーク共有など、配布担当者が更新版を置ける場所を指定します。\n\n" +
                "直下の manifest.json(version / file / sha256 / notes)を読み、\n" +
                "今使っているバージョンより新しければ画面上部で通知します。\n" +
                "更新の適用は自動ではありません。通知から配布フォルダを開き、インストーラを手動で実行してください。"
              }
            >
              ?
            </span>
            <div className="folder-row">
              <input
                type="text"
                value={updateSourceInput}
                onChange={(e) => setUpdateSourceInput(e.target.value)}
              />
              <button type="button" onClick={handlePickUpdateSource}>
                選択...
              </button>
            </div>
          </label>
          <div className="run-controls">
            <button type="button" onClick={handleSaveUpdateSource}>
              保存
            </button>
            <button type="button" onClick={handleCheckForUpdates} disabled={!appConfig?.updateSource}>
              今すぐ確認
            </button>
          </div>
          {updateCheckError && <p className="error">⚠ {updateCheckError}</p>}
          {!updateInfo && !updateCheckError && (
            <p className="muted">更新はありません(現在 v{appConfig?.currentVersion ?? "?"})</p>
          )}
        </div>
        <div className="shared-settings">
          <h3>スケジュール</h3>
          <p className="muted">スケジュールはアプリ起動中のみ動作します。</p>
          {schedules.length === 0 ? (
            <p className="muted">スケジュールはまだありません</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>エージェント</th>
                  <th>周期</th>
                  <th>状態</th>
                  <th>最終実行</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((s) => (
                  <tr key={s.id} onContextMenu={(e) => openMenu(e, scheduleMenuItems(s))}>
                    <td>{s.agentId}</td>
                    <td>{formatRecurrence(s.recurrence)}</td>
                    <td>{s.enabled ? "有効" : "無効"}</td>
                    <td>{s.lastRunAt ?? "—"}</td>
                    <td>
                      <button type="button" onClick={() => handleEditSchedule(s)}>
                        編集
                      </button>
                      <button type="button" onClick={() => handleDeleteSchedule(s.id)}>
                        削除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted">{scheduleForm.id ? "スケジュールの編集" : "スケジュールの追加"}</p>
          <label>
            エージェント
            <select
              value={scheduleForm.agentId}
              onChange={(e) => setScheduleForm((f) => ({ ...f, agentId: e.target.value }))}
            >
              <option value="">選択してください</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            プロンプト
            <textarea
              className="prompt-input"
              rows={2}
              value={scheduleForm.prompt}
              onChange={(e) => setScheduleForm((f) => ({ ...f, prompt: e.target.value }))}
            />
          </label>
          <label>
            周期
            <select
              value={scheduleForm.type}
              onChange={(e) =>
                setScheduleForm((f) => ({ ...f, type: e.target.value as ScheduleFormState["type"] }))
              }
            >
              <option value="daily">毎日</option>
              <option value="weekly">毎週</option>
              <option value="monthly">毎月</option>
            </select>
          </label>
          {scheduleForm.type === "weekly" && (
            <label>
              曜日
              <select
                value={scheduleForm.weekday}
                onChange={(e) => setScheduleForm((f) => ({ ...f, weekday: Number(e.target.value) }))}
              >
                {WEEKDAY_LABELS.map((label, i) => (
                  <option key={label} value={i}>
                    {label}曜
                  </option>
                ))}
              </select>
            </label>
          )}
          {scheduleForm.type === "monthly" && (
            <label>
              日(29〜31日は月末に丸められます)
              <input
                type="number"
                min={1}
                max={31}
                value={scheduleForm.day}
                onChange={(e) => setScheduleForm((f) => ({ ...f, day: Number(e.target.value) }))}
              />
            </label>
          )}
          <label>
            時刻
            <input
              type="time"
              value={scheduleForm.time}
              onChange={(e) => setScheduleForm((f) => ({ ...f, time: e.target.value }))}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={scheduleForm.enabled}
              onChange={(e) => setScheduleForm((f) => ({ ...f, enabled: e.target.checked }))}
            />
            有効
          </label>
          <div className="run-controls">
            <button
              type="button"
              onClick={handleSaveSchedule}
              disabled={!scheduleForm.agentId || !scheduleForm.prompt.trim()}
            >
              保存
            </button>
            {scheduleForm.id && (
              <button type="button" onClick={handleNewSchedule}>
                新規作成に戻る
              </button>
            )}
          </div>
          {scheduleSaveStatus && <p className="muted">{scheduleSaveStatus}</p>}
          {scheduleError && <p className="error">⚠ {scheduleError}</p>}
        </div>
      </aside>
      {resizer("l", "v rz-l")}
      <main className="pane run">
        {/* 見出し〜セッションタブはチャットをスクロールしても常に見えるよう固定する。 */}
        <div className="run-sticky">
        <h2>
          実行ビュー
          <span
            className={creditError ? "credit credit-error" : "credit"}
            title={creditError ?? (credit?.resetDate ? `クレジットの更新日: ${credit.resetDate.slice(0, 10)}` : "クレジット")}
            onContextMenu={(e) =>
              openMenu(e, [
                { label: "🔄 クレジットを更新", onClick: () => void reloadCredit() },
              ])
            }
          >
            {creditError
              ? "クレジット取得失敗"
              : credit
                ? credit.unlimited
                  ? `クレジット 使用 ${credit.used} / 無制限`
                  : `クレジット 使用 ${credit.used} / 保有 ${credit.entitlement}`
                : creditLoading
                  ? "クレジット取得中…"
                  : ""}
          </span>
        </h2>
        {/* ダッシュボード帯(docs/roadmap.md v0.5): 実行中セッションのチップ・待機キュー・直近の失敗。 */}
        <div className="dashboard-bar">
          <div className="dashboard-chips">
            {runningSessionIds.length === 0 && Object.keys(startingAgents).length === 0 && (
              <span className="muted">実行中のセッションはありません</span>
            )}
            {/* taskStarted 受信前の起動待ち。セッションがまだ無いためタブは出せないが、
                「押した操作が進んでいる」ことをここで見せる。 */}
            {Object.keys(startingAgents).map((aid) => (
              <span key={`starting-${aid}`} className="dashboard-chip starting">
                <Avatar name={aid} status="running" />
                <strong>{aid}</strong>
                <span className="muted">起動中…</span>
              </span>
            ))}
            {runningSessionIds.map((sid) => {
              const s = sessions[sid];
              const t = buildTree(s.events.map((e) => e.event), s.respondedRequestIds);
              const pending =
                (t.main?.pendingPermissions.length ?? 0) +
                t.subagents.reduce((n, r) => n + r.pendingPermissions.length, 0);
              const elapsed = sessionElapsedMs(s.rowStartedAt, nowTick);
              return (
                <button
                  key={sid}
                  type="button"
                  className={sid === activeSessionId ? "dashboard-chip active" : "dashboard-chip"}
                  onClick={() => setActiveSessionId(sid)}
                  onContextMenu={(e) => openMenu(e, sessionMenuItems(sid))}
                >
                  <Avatar name={s.agentId} status="running" />
                  <strong>{s.agentId}</strong>
                  <span className="muted">{elapsed != null ? formatDuration(elapsed) : "—"}</span>
                  {pending > 0 && <span className="badge">⚠ 承認待ち {pending}</span>}
                </button>
              );
            })}
          </div>
          <span className="muted">待機中のスケジュール実行: {queueStatus?.queued ?? 0} 件</span>
          {latestFailure && (
            <span className="dashboard-failure">
              ⚠ 直近の失敗: {latestFailure.agentId}({latestFailure.startedAt})
            </span>
          )}
        </div>
        {selected ? (
          <>
            <p className="muted">{agents.find((a) => a.id === selected)?.description}</p>
            <textarea
              className="prompt-input"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && e.ctrlKey) {
                  e.preventDefault();
                  handleRun();
                }
              }}
              placeholder="依頼内容を入力してください(Ctrl+Enter で実行)"
              rows={3}
            />
            <div className="run-controls">
              <button className="primary" onClick={handleRun} disabled={!prompt.trim() || startingSelected}>
                {startingSelected ? "⏳ 起動中…" : "▶ 実行"}
              </button>
              {startingSelected && (
                <span className="muted">エージェントを起動しています(数秒かかります)</span>
              )}
            </div>
          </>
        ) : (
          <p className="muted">左の一覧からエージェントを選択してください</p>
        )}
        {/* スケジュール行の「今すぐ実行」など、エージェント未選択でも起動失敗が見えるように
            selected の分岐の外に置く。 */}
        {runError && <p className="error">⚠ {runError}</p>}
        {/* セッションタブ(docs/roadmap.md v0.5: 実行中+直近数件のセッション)。各タブは既存の
            buildTree でツリーを描画する(呼び出し側でセッション分割してから渡すだけ)。 */}
        {Object.keys(sessions).length > 0 && (
          <div className="session-tabs">
            {Object.keys(sessions).map((sid) => {
              const summary = sessionSummary(sessions[sid].events.map((e) => e.event));
              return (
                <button
                  key={sid}
                  type="button"
                  className={sid === activeSessionId ? "session-tab active" : "session-tab"}
                  onClick={() => setActiveSessionId(sid)}
                  onContextMenu={(e) => openMenu(e, sessionMenuItems(sid))}
                >
                  {summary.agentId} {STATUS_LABEL[summary.status]}
                  {/* button の入れ子は不正なので span。実行中は中断が先(右クリックメニューと同じ規則) */}
                  {summary.status !== "running" && (
                    <span
                      role="button"
                      className="session-tab-close"
                      title="タブを閉じる"
                      aria-label="タブを閉じる"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeSession(sid);
                      }}
                    >
                      ✕
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        </div>
        {activeSession ? (
          <div className="chat">
            {/* 継続セッションの会話表示(会話のレジューム): 過去のターン(依頼→結果)を
                古い順にチャットとして並べ、その下に現在の実行の発言が続く。 */}
            {tree.turns.length > 0 && (
              <p className="muted chat-notice">🔗 継続した会話です({tree.turns.length + 1} 回目の依頼)</p>
            )}
            {tree.turns.map((t, i) => (
              <Fragment key={i}>
                <UserBubble text={t.prompt ?? "(依頼内容は記録されていません)"} time={bubbleTime(t.startedAt)} />
                <AgentMessage name={activeSession.agentId || "?"} meta={STATUS_LABEL[t.status]}>
                  {t.summary ? <Md text={t.summary} agentId={activeSession.agentId ?? ""} /> : <p>(結果なし)</p>}
                </AgentMessage>
              </Fragment>
            ))}
            {tree.prompt && <UserBubble text={tree.prompt} time={bubbleTime(tree.startedAt)} />}
            {tree.main && (
              <>
                <AgentRowView
                  row={tree.main}
                  agentId={activeSession.agentId ?? ""}
                  elapsedMs={elapsedMsFor(tree.main, activeSession.rowStartedAt, nowTick)}
                  isSub={false}
                  model={tree.model}
                  onRespond={respondPermission}
                  onRespondUserInput={respondUserInput}
                />
                {tree.subagents.map((sub) => (
                  <AgentRowView
                    key={sub.key}
                    row={sub}
                    agentId={activeSession.agentId ?? ""}
                    elapsedMs={elapsedMsFor(sub, activeSession.rowStartedAt, nowTick)}
                    isSub
                    onRespond={respondPermission}
                    onRespondUserInput={respondUserInput}
                  />
                ))}
              </>
            )}
            {tree.taskStatus === "completed" && tree.summary && (
              <AgentMessage name={tree.main?.label ?? activeSession.agentId ?? "?"} meta={STATUS_LABEL.completed}>
                <Md text={tree.summary} agentId={activeSession.agentId ?? ""} />
              </AgentMessage>
            )}
            {/* 送信済みの追い返信(taskStarted 受信までの仮表示)。実イベントが届いたら
                本物のターン表示に置き換わる。 */}
            {pendingReply && (
              <>
                <UserBubble
                  text={pendingReply.message}
                  time={bubbleTime(new Date(pendingReply.at).toISOString())}
                />
                <AgentMessage name={activeSession.agentId || "?"} status="running" meta="起動中">
                  <span className="typing" role="status" aria-label="起動中">
                    <i />
                    <i />
                    <i />
                  </span>
                </AgentMessage>
              </>
            )}
            <div ref={chatEndRef} />
            {tree.taskStatus === "running" && (
              <div className="chat-input-bar">
                <button type="button" onClick={() => activeSessionId && cancelSession(activeSessionId)}>
                  ⏹ 中断
                </button>
              </div>
            )}
            {(tree.taskStatus === "completed" || tree.taskStatus === "failed" || tree.taskStatus === "cancelled") && (
              <>
                <div className="chat-input-bar">
                  <textarea
                    rows={2}
                    value={replyMessage}
                    onChange={(e) => setReplyMessage(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.ctrlKey) {
                        e.preventDefault();
                        handleReply();
                      }
                    }}
                    placeholder="メッセージを入力(Ctrl+Enter で送信)"
                  />
                  <button
                    type="button"
                    className="primary"
                    onClick={handleReply}
                    disabled={!replyMessage.trim() || pendingReply != null}
                  >
                    送信
                  </button>
                </div>
                <p className="muted">これまでの会話は保持したまま、同じセッションの続きとして実行します。</p>
                {replyError && <p className="error">⚠ {replyError}</p>}
              </>
            )}
          </div>
        ) : (
          <p className="muted">実行中・直近のセッションはまだありません</p>
        )}
      </main>
      {resizer("r", "v rz-r")}
      <aside className="pane detail">
        <h2>詳細</h2>
        {tree.usage && (
          <p className="muted">
            トークン使用量: {tree.usage.currentTokens}
            {tree.usage.tokenLimit != null ? ` / ${tree.usage.tokenLimit}` : ""}
          </p>
        )}
        {tree.outputFiles.length > 0 && (
          <div>
            <h3>出力ファイル</h3>
            <ul>
              {tree.outputFiles.map((f) => (
                <li
                  key={f}
                  onContextMenu={(e) => openMenu(e, outputFileMenuItems(f, activeSession?.agentId ?? ""))}
                >
                  {f}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div>
          <p className="muted">フォルダを開く</p>
          <div className="run-controls">
            {folderTarget && (
              <>
                <button type="button" onClick={() => handleOpenInputFolder(folderTarget, setOutputFolderError)}>
                  入力
                </button>
                <button type="button" onClick={() => handleOpenOutputFolder(folderTarget, setOutputFolderError)}>
                  出力
                </button>
                <button type="button" onClick={() => handleOpenWorkFolder(folderTarget, setOutputFolderError)}>
                  作業
                </button>
              </>
            )}
            <button type="button" onClick={handleOpenLogsFolder}>
              監査ログ
            </button>
          </div>
        </div>
        {outputFolderError && <p className="error">⚠ {outputFolderError}</p>}
        {logsFolderError && <p className="error">⚠ {logsFolderError}</p>}
        <h3>ログ({activeSession ? sessionSummary(activeSession.events.map((e) => e.event)).agentId : "—"})</h3>
        {activeSession?.credit && (
          <p className={activeSession.credit.error ? "error" : "muted"}>
            {activeSession.credit.error
              ? `クレジット取得失敗: ${activeSession.credit.error}`
              : activeSession.credit.before && activeSession.credit.after
                ? `クレジット使用: +${activeSession.credit.after.used - activeSession.credit.before.used}(累計 ${activeSession.credit.after.used} / ${activeSession.credit.after.unlimited ? "無制限" : activeSession.credit.after.entitlement})`
                : "クレジット使用: 集計中…"}
          </p>
        )}
        <ul className="event-log">
          {(activeSession?.events ?? []).filter((e) => e.event.kind !== "agentIntent").map((e, i) => (
            <li key={i} className={e.event.kind === "taskFailed" ? "error" : undefined}>
              <span className="muted">{e.time}</span> [{e.event.kind}] {summarize(e.event)}
            </li>
          ))}
        </ul>
        <p className="muted app-version">agent-deck v{appConfig?.currentVersion ?? "?"}</p>
      </aside>
      {resizer("h", "h rz-h")}
      <footer className="pane history">
        <h2>実行履歴</h2>
        {historyError && <p className="error">⚠ {historyError}</p>}
        {history.length === 0 ? (
          <p className="muted">履歴はまだありません</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>開始</th>
                <th>エージェント</th>
                <th>概要</th>
                <th>種別</th>
                <th>状態</th>
                <th>所要</th>
                <th>トークン</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {groupHistory(history).slice(0, 20).map(({ latest: h, runs, topic }) => (
                // 継続依頼(resume)では同じ sessionId の履歴行が実行ごとに増えるため、
                // セッション単位に1行へまとめる。
                <tr key={h.sessionId} onContextMenu={(e) => openMenu(e, historyMenuItems(h))}>
                  <td>
                    {formatJst(h.startedAt)}
                    {runs > 1 && <div className="muted">💬 {runs} 回のやり取り</div>}
                  </td>
                  <td>{h.agentId}</td>
                  <td title={topic}>{topicLabel(topic)}</td>
                  <td>{TRIGGER_LABEL[h.trigger]}</td>
                  <td>
                    {h.status === "completed" ? "✅ 完了" : h.status === "failed" ? "❌ 失敗" : "⏹ 中断"}
                    {/* 完成品か途中で止まったものかを判別できるようにする(docs/architecture.md §8.3)。 */}
                    {h.status !== "completed" && <div className="muted">⚠ 出力は未完成の可能性</div>}
                  </td>
                  <td>{Math.round(h.durationMs / 1000)} 秒</td>
                  <td>{h.totalTokens != null ? h.totalTokens : "—"}</td>
                  <td>
                    <button type="button" onClick={() => openHistorySession(h)}>
                      会話を開く
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </footer>
      </div>
      {menu}
      {runDefinition && <RunDefinitionView {...runDefinition} onClose={() => setRunDefinition(null)} />}
    </>
  );
}
