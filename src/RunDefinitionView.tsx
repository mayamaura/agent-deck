import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useContextMenu } from "./contextMenu";
import { DiffView } from "./AgentHistory";
import type { VersionView } from "./types";

/** 履歴の実行時の定義(docs/plan-agent-versioning.md R5a)。実行開始時の版の全文と、今との差分。 */
export default function RunDefinitionView({ agentId, version, onClose }: { agentId: string; version: string; onClose: () => void }) {
  const [view, setView] = useState<VersionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { menu, openMenu } = useContextMenu();

  useEffect(() => {
    invoke<VersionView>("get_agent_version_view", { agentId, version })
      .then(setView)
      .catch((e) => setError(String(e)));
  }, [agentId, version]);

  return (
    <div className="context-menu-overlay" style={{ background: "rgba(0,0,0,0.4)" }} onClick={onClose}>
      <div className="run-definition-dialog" onClick={(e) => e.stopPropagation()}>
        <h3>{agentId} の、この実行時の定義(版 {version.slice(0, 7)})</h3>
        {error && <p className="error">⚠ {error}</p>}
        {view && (
          <>
            <p className="muted">今の定義との差分({view.diffToCurrent.length === 0 ? "変更なし" : "− が実行時、+ が今"})</p>
            {view.diffToCurrent.length > 0 && <DiffView lines={view.diffToCurrent} openMenu={openMenu} />}
            <details>
              <summary>実行時の定義の全文</summary>
              <pre className="diff-view">{view.text}</pre>
            </details>
          </>
        )}
        <div className="run-controls">
          <button type="button" onClick={onClose}>閉じる</button>
        </div>
        {menu}
      </div>
    </div>
  );
}
