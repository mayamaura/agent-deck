import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useContextMenu } from "./contextMenu";
import { DiffView, diffText } from "./AgentHistory";
import type { AgentDiffLine, DraftedAgent } from "./types";

interface Proposal {
  proposed: DraftedAgent;
  diff: AgentDiffLine[];
}

/** 既存定義を Copilot に直してもらう(docs/plan-agent-versioning.md R4)。
 * 結果はファイルに書かず変更案として差分を見せ、「採用」を押したときだけ親が保存する。 */
export default function AgentUpdate({
  current,
  model,
  blocked,
  onAdopt,
}: {
  current: { name: string; description: string; tools: string[] | null; body: string };
  model: string | null;
  /** ID 変更が未保存のときの理由(あれば依頼できない) */
  blocked: string | null;
  onAdopt: (p: DraftedAgent, request: string) => Promise<void>;
}) {
  const [request, setRequest] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [proposal, setProposal] = useState<(Proposal & { request: string }) | null>(null);
  const { menu, openMenu } = useContextMenu();

  async function propose() {
    setBusy(true);
    setStatus(null);
    setProposal(null);
    try {
      const p = await invoke<Proposal>("propose_agent_update", { ...current, model, request });
      if (p.diff.length === 0) setStatus("変更案はありませんでした(現在の定義のままで足りるようです)");
      else setProposal({ ...p, request });
    } catch (e) {
      setStatus(`⚠ ${e}`);
    } finally {
      setBusy(false);
    }
  }

  async function adopt() {
    if (!proposal) return;
    try {
      await onAdopt(proposal.proposed, proposal.request);
      setProposal(null);
      setRequest("");
      setStatus("✅ 変更案を採用しました。気に入らなければ「変更履歴」から戻せます");
    } catch (e) {
      setStatus(`⚠ 採用できませんでした: ${e}`);
    }
  }

  return (
    <div className="update-box">
      <label>
        Copilot に直してもらう(どう直したいかを日本語で)
        <textarea
          className="prompt-input"
          rows={2}
          value={request}
          disabled={busy}
          placeholder="例: 集計結果を部署別の表にまとめる手順を追加して"
          onChange={(e) => setRequest(e.target.value)}
        />
      </label>
      <p className="muted hint">変更案が出るだけです。差分を見て「採用」を押すまで保存されません。</p>
      <div className="run-controls">
        <button type="button" onClick={propose} disabled={busy || !request.trim() || blocked !== null}>
          {busy ? "生成中..." : "変更案を作る"}
        </button>
        {blocked && <span className="muted">{blocked}</span>}
      </div>
      {status && <p className="muted">{status}</p>}
      {proposal && (
        <div
          onContextMenu={(e) =>
            openMenu(e, [
              { label: "採用", onClick: () => void adopt() },
              { label: "却下", onClick: () => setProposal(null) },
              { label: "差分をコピー", onClick: () => void navigator.clipboard.writeText(diffText(proposal.diff)) },
            ])
          }
        >
          <DiffView lines={proposal.diff} openMenu={openMenu} />
          <div className="run-controls">
            <button type="button" onClick={() => void adopt()}>採用して保存</button>
            <button type="button" onClick={() => setProposal(null)}>却下</button>
          </div>
        </div>
      )}
      {menu}
    </div>
  );
}
