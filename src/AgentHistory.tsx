import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { useContextMenu } from "./contextMenu";
import type { AgentDiffLine, AgentVersion } from "./types";

const MARK: Record<AgentDiffLine["kind"], string> = { add: "+", del: "−", ctx: " ", hunk: "@" };

/** 個人定義の変更履歴(docs/plan-agent-versioning.md 段階1: 一覧と差分の表示のみ)。
 * 開いたときに取得する(git を呼ぶので、閉じている間は何もしない)。 */
export default function AgentHistory({
  agentId,
  reloadKey,
  dirty,
  onRestored,
}: {
  agentId: string;
  reloadKey: string | null;
  /** フォームに未保存の編集があるか(戻すと失われるので確認に使う) */
  dirty: boolean;
  /** 戻した後に、親がフォームと一覧を取り直す */
  onRestored: () => void;
}) {
  const [status, setStatus] = useState<string | null>(null);
  const [tick, setTick] = useState(0); // 戻した後に一覧を取り直す
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<AgentVersion[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [base, setBase] = useState<string | null>(null); // null = 直前の版との比較
  const [diff, setDiff] = useState<AgentDiffLine[]>([]);
  const { menu, openMenu } = useContextMenu();
  const [noteDraft, setNoteDraft] = useState("");
  const [summarizing, setSummarizing] = useState(false);
  const noteRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    invoke<AgentVersion[]>("list_agent_versions", { agentId })
      .then((vs) => {
        setVersions(vs);
        setError(null);
        setSelected(vs[0]?.id ?? null);
        setBase(null);
      })
      .catch((e) => setError(String(e)));
  }, [open, agentId, reloadKey, tick]);

  useEffect(() => {
    if (!selected) {
      setDiff([]);
      return;
    }
    invoke<AgentDiffLine[]>("get_agent_diff", { agentId, version: selected, from: base })
      .then(setDiff)
      .catch((e) => setError(String(e)));
  }, [agentId, selected, base]);

  // 選んだ版のメモを入力欄へ(版を選び直したとき)
  useEffect(() => {
    setNoteDraft(versions.find((v) => v.id === selected)?.note ?? "");
  }, [selected, versions]);

  async function saveNote() {
    if (!selected) return;
    try {
      await invoke("set_agent_version_note", { version: selected, note: noteDraft });
      setStatus("✅ メモを保存しました");
      setTick((t) => t + 1);
    } catch (e) {
      setStatus(`⚠ メモを保存できませんでした: ${e}`);
    }
  }

  // Copilot に変更内容を要約させてメモにする。押したときだけ呼ぶ(自動では呼ばない)。
  async function summarize(id: string) {
    setSummarizing(true);
    try {
      const text = await invoke<string>("summarize_agent_version", { agentId, version: id });
      setNoteDraft(text);
      setStatus("✅ 変更内容の要約をメモに保存しました");
      setTick((t) => t + 1);
    } catch (e) {
      setStatus(`⚠ 要約を作れませんでした: ${e}`);
    } finally {
      setSummarizing(false);
    }
  }

  async function restore(v: AgentVersion) {
    const warn = dirty ? "\n\n保存していない編集は失われます。" : "";
    if (!(await confirm(`この版(${v.shortId})の内容に戻します。戻したことも新しい版として残り、あとからまた戻せます。${warn}`, { title: "この版に戻す", kind: "warning" }))) return;
    try {
      await invoke("restore_agent_version", { agentId, version: v.id });
      setStatus(`✅ 版 ${v.shortId} に戻しました`);
      setTick((t) => t + 1);
      onRestored();
    } catch (e) {
      setStatus(`⚠ 戻せませんでした: ${e}`);
    }
  }

  const label = (v: AgentVersion) => `${v.shortId}  ${new Date(v.time).toLocaleString("ja-JP")}  ${v.author}  ${v.message}`;

  return (
    <details className="definition-editor" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>変更履歴</summary>
      {error && <p className="error">⚠ {error}</p>}
      {open && !error && versions.length === 0 && <p className="muted">まだ履歴がありません。</p>}
      <ul className="history-list">
        {versions.map((v, i) => (
          <li
            key={v.id}
            className={v.id === selected ? "selected" : ""}
            onClick={() => {
              setSelected(v.id);
              setBase(null);
            }}
            onContextMenu={(e) =>
              openMenu(e, [
                { label: "差分を見る", onClick: () => { setSelected(v.id); setBase(null); } },
                ...(selected && selected !== v.id
                  ? [{ label: "選んだ版と比較", onClick: () => { setBase(v.id); } }]
                  : []),
                { label: "メモを編集", onClick: () => { setSelected(v.id); setBase(null); setTimeout(() => noteRef.current?.focus(), 0); } },
                { label: "Copilot で変更内容を要約", onClick: () => void summarize(v.id) },
                { label: "差分をコピー", onClick: () => void navigator.clipboard.writeText(diffText(diff)) },
                ...(i > 0 ? ["separator" as const, { label: "この版に戻す", onClick: () => void restore(v) }] : []),
              ])
            }
          >
            {label(v)}
            {v.note && <span className="muted">  — {v.note}</span>}
          </li>
        ))}
      </ul>
      {selected && (
        <div className="run-controls">
          <input
            ref={noteRef}
            type="text"
            placeholder="この版のメモ(任意)"
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
          />
          <button type="button" onClick={() => void saveNote()}>メモを保存</button>
          <button type="button" disabled={summarizing} onClick={() => void summarize(selected)}>
            {summarizing ? "要約中..." : "Copilot で要約"}
          </button>
        </div>
      )}
      {status && <p className="muted">{status}</p>}
      {selected && versions[0]?.id !== selected && (
        <div className="run-controls">
          <button type="button" onClick={() => void restore(versions.find((v) => v.id === selected)!)}>
            この版に戻す
          </button>
        </div>
      )}
      {selected && <DiffView lines={diff} openMenu={openMenu} />}
      {menu}
    </details>
  );
}

export function diffText(lines: AgentDiffLine[]): string {
  return lines.map((l) => (l.kind === "hunk" ? l.text : `${MARK[l.kind]} ${l.text}`)).join("\n");
}

/** 差分の表示(履歴と Copilot の変更案で共用)。右クリックで「差分をコピー」。 */
export function DiffView({ lines, openMenu }: { lines: AgentDiffLine[]; openMenu: ReturnType<typeof useContextMenu>["openMenu"] }) {
  return (
    <pre className="diff-view" onContextMenu={(e) => openMenu(e, [{ label: "差分をコピー", onClick: () => void navigator.clipboard.writeText(diffText(lines)) }])}>
      {lines.length === 0 ? "(差分なし)" : lines.map((l, i) => (
        <div key={i} className={`diff-${l.kind}`}>{MARK[l.kind]} {l.text}</div>
      ))}
    </pre>
  );
}
