import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useContextMenu } from "./contextMenu";

/** 削除したエージェントの一覧と復元(docs/plan-agent-versioning.md R3)。
 * 開いたときだけ git を呼ぶ。復元したら onRestored で親が一覧を取り直す。 */
export default function DeletedAgents({ reloadKey, onRestored }: { reloadKey: number; onRestored: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [ids, setIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const { menu, openMenu } = useContextMenu();

  useEffect(() => {
    if (!open) return;
    invoke<string[]>("list_deleted_agents")
      .then((v) => {
        setIds(v);
        setError(null);
      })
      .catch((e) => setError(String(e)));
  }, [open, reloadKey]);

  async function restore(id: string) {
    try {
      await invoke("restore_deleted_agent", { agentId: id });
      setIds((prev) => prev.filter((x) => x !== id));
      onRestored(id);
    } catch (e) {
      setError(`復元できませんでした: ${e}`);
    }
  }

  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>削除済みを表示</summary>
      {error && <p className="error">⚠ {error}</p>}
      {open && !error && ids.length === 0 && <p className="muted">削除したエージェントはありません</p>}
      <ul>
        {ids.map((id) => (
          <li key={id} onContextMenu={(e) => openMenu(e, [{ label: "復元", onClick: () => void restore(id) }])}>
            {id}{" "}
            <button type="button" onClick={() => void restore(id)}>
              復元
            </button>
          </li>
        ))}
      </ul>
      {menu}
    </details>
  );
}
