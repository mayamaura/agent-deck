import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import AgentHistory from "./AgentHistory";
import AgentUpdate from "./AgentUpdate";
import type { AgentDefinitionDto, AgentSettings, DraftedAgent, ModelCatalog, ModelOption } from "./types";
import {
  AGENT_TOOL_OPTIONS,
  PERMISSION_TOOL_OPTIONS,
  composeAgentTools,
  composePermissionTools,
  decomposeAgentTools,
  decomposePermissionTools,
} from "./toolCatalog";
import type { AgentToolsFormState, PermissionToolsFormState } from "./toolCatalog";

/** 設定ウインドウでの保存・削除をメインウインドウへ知らせるイベント名。
 * メイン側は一覧と「未設定」バッジを取り直す。 */
export const AGENTS_CHANGED = "agents-changed";

/** 設定フォームの編集用の状態。許可/拒否ツールはチェック集合+その他テキストで持ち、
 * 保存時に toolCatalog の compose 関数で配列へ結合する(スペルミス防止。ユーザー要望)。 */
interface ConfigFormState {
  inputDir: string;
  outputDir: string;
  workDir: string;
  allowedTools: PermissionToolsFormState;
  deniedTools: PermissionToolsFormState;
  autoApprove: boolean;
}

const EMPTY_FORM: ConfigFormState = {
  inputDir: "",
  outputDir: "",
  workDir: "",
  allowedTools: { checked: [], other: "" },
  deniedTools: { checked: [], other: "" },
  autoApprove: true,
};

/** エージェント定義エディタ(個人スコープ)の編集用状態(docs/roadmap.md v0.2)。
 * tools はチェック集合+その他テキスト+全ツール/選択の切り替えで持つ(スペルミス防止。ユーザー要望)。 */
interface DefinitionFormState {
  /** エージェント ID(= 定義ファイル名)。保存時に変更されていればリネームしてから保存する。 */
  id: string;
  name: string;
  description: string;
  model: string;
  tools: AgentToolsFormState;
  body: string;
}

const EMPTY_DEF_FORM: DefinitionFormState = {
  id: "",
  name: "",
  description: "",
  model: "",
  tools: { mode: "all", checked: [], other: "" },
  body: "",
};

/** モデル選択欄の表示。倍率はプレミアムリクエストの消費量(0 は無料枠)。 */
function modelLabel(m: ModelOption): string {
  const cost = m.multiplier == null ? "" : m.multiplier === 0 ? " — 無料枠" : ` — プレミアム ×${m.multiplier}`;
  return `${m.name}(${m.id})${cost}`;
}

/** 入出力設定の許可/拒否ツール入力欄。基本形はチェックボックス(スペルミス防止。ユーザー要望)、
 * 括弧付きパターン等は「高度なパターン」欄に手入力する。 */
function PermissionToolsField({
  label,
  description,
  advancedHint,
  state,
  onChange,
  showNotes,
  afterOptions,
}: {
  label: string;
  /** ラベル直下に出す説明(この欄が何をするものかの一文)。 */
  description?: string;
  advancedHint: string;
  state: PermissionToolsFormState;
  onChange: (next: PermissionToolsFormState) => void;
  showNotes?: boolean;
  /** チェックボックス群の直後(高度なパターン欄の前)に挿し込む追加行。
   * 自動承認ツール側で「出力フォルダのみの書き込み自動承認」を write の直下に
   * 連続配置するために使う(ユーザー要望: 書き込み系の設定を離さない)。 */
  afterOptions?: ReactNode;
}) {
  return (
    <div className="tools-field">
      <span className="tools-field-label">{label}</span>
      {description && <p className="muted hint">{description}</p>}
      {PERMISSION_TOOL_OPTIONS.map((opt) => (
        <div key={opt.value}>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={state.checked.includes(opt.value)}
              onChange={(e) =>
                onChange({
                  ...state,
                  checked: e.target.checked
                    ? [...state.checked, opt.value]
                    : state.checked.filter((v) => v !== opt.value),
                })
              }
            />
            {opt.label}({opt.value})
          </label>
          {showNotes && opt.note && <p className="muted hint">{opt.note}</p>}
        </div>
      ))}
      {afterOptions}
      <label>
        高度なパターン(手入力・カンマ区切り。例: {advancedHint})
        <input type="text" value={state.other} onChange={(e) => onChange({ ...state, other: e.target.value })} />
      </label>
    </div>
  );
}

/** 未保存判定用の比較。チェック集合は順序が変わっても同じ扱いにする
 * (付け外しの順序ゆらぎで「保存していません」が誤爆するのを防ぐ)。 */
export function sameForm(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => JSON.stringify(v, (_, x) => (Array.isArray(x) ? [...x].sort() : x));
  return norm(a) === norm(b);
}

/**
 * エージェント 1 件の設定ウインドウ(定義 + 入出力設定)。メインウインドウとは別プロセスの
 * webview なので状態は共有しない。保存のたびに AGENTS_CHANGED を emit してメイン側に再取得させる。
 */
export default function AgentEditor({ agentId }: { agentId: string }) {
  // 編集中の実 ID。保存時のリネームで変わるので、prop ではなくこちらを全操作の対象にする。
  // ponytail: ウインドウのラベルは開いた時の ID のまま(Tauri は付け替えられない)。
  // リネーム後にメイン一覧から同じエージェントを開くと 2 枚目が開くが、単一ユーザーの
  // デスクトップアプリなので放置する。困るようならリネーム時にウインドウを閉じる。
  const [id, setId] = useState(agentId);
  const [definition, setDefinition] = useState<AgentDefinitionDto | null>(null);
  const [definitionError, setDefinitionError] = useState<string | null>(null);
  const [defForm, setDefForm] = useState<DefinitionFormState>(EMPTY_DEF_FORM);
  const [defSaveStatus, setDefSaveStatus] = useState<string | null>(null);

  const [form, setForm] = useState<ConfigFormState>(EMPTY_FORM);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);

  // 保存済みの内容。読み込み時と保存成功時に現在のフォームで更新し、差があれば未保存とみなす。
  // 各 onChange にフラグ立てを仕込むより、比較 1 本の方が付け忘れが起きない。
  const [savedDefForm, setSavedDefForm] = useState<DefinitionFormState>(EMPTY_DEF_FORM);
  const [savedForm, setSavedForm] = useState<ConfigFormState>(EMPTY_FORM);
  const defDirty = !sameForm(defForm, savedDefForm);
  const configDirty = !sameForm(form, savedForm);
  const dirty = defDirty || configDirty;

  // 定義の下書きを Copilot に書かせる(docs/roadmap.md v1.1)。生成結果はフォームに
  // 流し込むだけで、ファイルに書くのは利用者が「保存」を押したとき。
  const [draftRequest, setDraftRequest] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [draftStatus, setDraftStatus] = useState<string | null>(null);

  // モデルの選択肢。契約プランで使えるものを Copilot から都度取得する(アプリ側に
  // モデル名を持たないので、プランの違いも将来のモデル追加もそのまま反映される)。
  // 取得は Copilot CLI の起動を伴うので数秒かかる。届くまでは「取得中」表示。
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  function loadDefinition(d: AgentDefinitionDto) {
    setDefinition(d);
    const loaded: DefinitionFormState = {
      id: d.id,
      name: d.name,
      description: d.description,
      model: d.model ?? "",
      tools: decomposeAgentTools(d.tools),
      body: d.body,
    };
    setDefForm(loaded);
    setSavedDefForm(loaded);
  }

  useEffect(() => {
    document.title = `エージェント設定 — ${id}`;
  }, [id]);

  useEffect(() => {
    invoke<AgentDefinitionDto>("get_agent_definition", { agentId })
      .then(loadDefinition)
      .catch((e) => setDefinitionError(String(e)));
    invoke<AgentSettings | null>("get_agent_config", { agentId })
      .then((c) => {
        const loaded: ConfigFormState = {
          inputDir: c?.inputDir ?? "",
          outputDir: c?.outputDir ?? "",
          workDir: c?.workDir ?? "",
          allowedTools: decomposePermissionTools(c?.allowedTools ?? []),
          deniedTools: decomposePermissionTools(c?.deniedTools ?? []),
          autoApprove: c?.autoApproveWriteInOutputDir ?? true,
        };
        setForm(loaded);
        setSavedForm(loaded);
      })
      .catch((e) => setDefinitionError(String(e)));
  }, [agentId]);

  // 未保存のまま閉じようとしたら確認する。onCloseRequested のコールバックは登録時の
  // クロージャを握るので、最新の状態は ref 経由で読む(登録し直すと解除と競合する)。
  const dirtyRef = useRef(false);
  const skipCloseGuardRef = useRef(false);
  dirtyRef.current = dirty;

  useEffect(() => {
    const unlisten = getCurrentWebviewWindow().onCloseRequested(async (event) => {
      if (skipCloseGuardRef.current || !dirtyRef.current) return;
      // Tauri 側が handler を await するので非同期ダイアログでよい(@tauri-apps/api の
      // onCloseRequested 実装)。window.confirm は閉じる処理の最中だと表示されない。
      const ok = await confirm("保存していない変更があります。破棄して閉じますか?", {
        title: "未保存の変更",
        kind: "warning",
      });
      if (!ok) event.preventDefault();
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  useEffect(() => {
    invoke<ModelCatalog>("list_models")
      .then(setCatalog)
      .catch((e) => setCatalogError(String(e)));
  }, []);

  async function handlePickFolder(target: "inputDir" | "outputDir" | "workDir") {
    const dir = await open({ directory: true });
    if (typeof dir === "string") setForm((f) => ({ ...f, [target]: dir }));
  }

  async function handleSaveConfig() {
    const settings: AgentSettings = {
      inputDir: form.inputDir.trim() || null,
      outputDir: form.outputDir.trim() || null,
      workDir: form.workDir.trim() || null,
      allowedTools: composePermissionTools(form.allowedTools),
      deniedTools: composePermissionTools(form.deniedTools),
      autoApproveWriteInOutputDir: form.autoApprove,
    };
    try {
      await invoke("save_agent_config", { agentId: id, settings });
      setSavedForm(form);
      setSaveStatus("✅ 保存しました");
      await emit(AGENTS_CHANGED);
    } catch (e) {
      setSaveStatus(`⚠ 保存に失敗しました: ${e}`);
    }
  }

  async function handleSaveDefinition() {
    setDefSaveStatus(null);
    try {
      // ID(= ファイル名)が変わっていれば先にリネームする。入出力設定・スケジュール・
      // 既定の作業フォルダは Rust 側が一緒に付け替える。
      const nextId = defForm.id.trim();
      if (nextId !== id) {
        await invoke("rename_agent_definition", { agentId: id, newId: nextId });
        setId(nextId);
        await emit(AGENTS_CHANGED);
      }
      await invoke("save_agent_definition", {
        agentId: nextId,
        name: defForm.name,
        description: defForm.description,
        tools: composeAgentTools(defForm.tools),
        model: defForm.model.trim() || null,
        body: defForm.body,
      });
      setSavedDefForm({ ...defForm, id: nextId });
      setDefSaveStatus("✅ 保存しました");
      await emit(AGENTS_CHANGED);
    } catch (e) {
      setDefSaveStatus(`⚠ 保存に失敗しました: ${e}`);
    }
  }

  /** Copilot の変更案を採用する。未保存の編集があれば先に 1 版として退避する(R5d)。 */
  async function adoptProposal(p: DraftedAgent, request: string) {
    const fields = (f: { name: string; description: string; tools: string[] | null; body: string }) => ({
      agentId: id,
      name: f.name,
      description: f.description,
      tools: f.tools,
      model: defForm.model.trim() || null,
      body: f.body,
    });
    if (defDirty) {
      await invoke("save_agent_definition", {
        ...fields({ name: defForm.name, description: defForm.description, tools: composeAgentTools(defForm.tools), body: defForm.body }),
        note: "(Copilot 更新前の編集を退避)",
      });
    }
    await invoke("save_agent_definition", { ...fields(p), by: "copilot", note: `Copilot による更新: ${request.slice(0, 40)}` });
    const next = { ...defForm, name: p.name, description: p.description, tools: decomposeAgentTools(p.tools), body: p.body };
    setDefForm(next);
    setSavedDefForm(next);
    setDefSaveStatus("✅ Copilot の変更案を採用しました");
    await emit(AGENTS_CHANGED);
  }

  async function handleDraft() {
    const request = draftRequest.trim();
    if (!request) return;
    // 生成は name/description/tools/body をまとめて置き換える。書きかけがあれば確認する
    // (保存前なのでファイルは無事だが、編集中の文章が消えるのは驚きになる)。
    const hasEdits = Boolean(defForm.name || defForm.description || defForm.body);
    if (hasEdits && !(await confirm("名前・説明・ツール・本文を下書きで置き換えます。よろしいですか?", { title: "下書きで置き換え", kind: "warning" }))) {
      return;
    }
    setDrafting(true);
    setDraftStatus(null);
    try {
      const drafted = await invoke<DraftedAgent>("draft_agent_definition", { request });
      setDefForm((f) => ({
        ...f,
        name: drafted.name,
        description: drafted.description,
        tools: decomposeAgentTools(drafted.tools),
        body: drafted.body,
      }));
      setDraftStatus("✅ 下書きを反映しました。内容を確認して「保存」を押してください");
    } catch (e) {
      setDraftStatus(`⚠ 下書きの生成に失敗しました: ${e}`);
    } finally {
      setDrafting(false);
    }
  }

  async function handleDeleteDefinition() {
    if (!(await confirm(`エージェント定義「${id}」を削除しますか?`, { title: "定義の削除", kind: "warning" }))) return;
    try {
      await invoke("delete_agent_definition", { agentId: id });
      await emit(AGENTS_CHANGED);
      // 対象が消えたウインドウを残しても操作できないので閉じる。
      // 定義ごと消したので、編集中だった内容の破棄確認はもう意味がない。
      skipCloseGuardRef.current = true;
      await getCurrentWebviewWindow().close();
    } catch (e) {
      setDefinitionError(String(e));
    }
  }

  async function handleDuplicateAgent() {
    setDefinitionError(null);
    try {
      await invoke("duplicate_agent", { agentId: id });
      await emit(AGENTS_CHANGED);
      // 複製後は個人優先で解決され直すため、編集可能な個人版を再取得する。
      loadDefinition(await invoke<AgentDefinitionDto>("get_agent_definition", { agentId: id }));
    } catch (e) {
      setDefinitionError(String(e));
    }
  }

  return (
    <div className="editor-window">
      <h2>{id}</h2>
      {definitionError && <p className="error">⚠ {definitionError}</p>}
      {definition && (
        <div className="definition-editor">
          <h3>定義({definition.scope === "shared" ? "共有・読み取り専用" : "個人"})</h3>
          {definition.scope === "shared" ? (
            <>
              <p className="muted">name: {definition.name}</p>
              <p className="muted">description: {definition.description}</p>
              <p className="muted">model: {definition.model ?? "(未指定)"}</p>
              <p className="muted">tools: {definition.tools ? definition.tools.join(", ") : "(全ツール)"}</p>
              <pre className="definition-body">{definition.body}</pre>
              <div className="run-controls">
                <button type="button" onClick={handleDuplicateAgent}>
                  複製して編集
                </button>
              </div>
            </>
          ) : (
            <>
              <AgentUpdate
                current={{ name: defForm.name, description: defForm.description, tools: composeAgentTools(defForm.tools), body: defForm.body }}
                model={defForm.model.trim() || null}
                blocked={defForm.id.trim() !== id ? "ID の変更を先に保存してください" : null}
                onAdopt={adoptProposal}
              />
              <label>
                Copilot に下書きしてもらう(やりたいことを日本語で)
                <textarea
                  className="prompt-input"
                  rows={3}
                  value={draftRequest}
                  disabled={drafting}
                  placeholder="例: 部署別のアンケート結果 CSV を集計して、傾向をまとめたレポートを作りたい"
                  onChange={(e) => setDraftRequest(e.target.value)}
                />
              </label>
              <p className="muted hint">
                下書きが下の各欄に入るだけです。「保存」を押すまでファイルには書き込まれません。
                ツールは必要なものだけに絞られるので、足りなければ自分で追加してください。
              </p>
              <div className="run-controls">
                <button type="button" onClick={handleDraft} disabled={drafting || !draftRequest.trim()}>
                  {drafting ? "生成中..." : "下書きしてもらう"}
                </button>
              </div>
              {draftStatus && <p className="muted">{draftStatus}</p>}
              <label>
                ID(定義ファイル名。保存時に変更されます)
                <input
                  type="text"
                  value={defForm.id}
                  onChange={(e) => setDefForm((f) => ({ ...f, id: e.target.value }))}
                />
              </label>
              <p className="muted hint">
                入出力設定・スケジュール・作業フォルダも一緒に移ります。履歴は旧 ID のまま残ります。
                実行中は変更できません。
              </p>
              <label>
                名前
                <input
                  type="text"
                  value={defForm.name}
                  onChange={(e) => setDefForm((f) => ({ ...f, name: e.target.value }))}
                />
              </label>
              <label>
                説明
                <input
                  type="text"
                  value={defForm.description}
                  onChange={(e) => setDefForm((f) => ({ ...f, description: e.target.value }))}
                />
              </label>
              <label>
                モデル(未選択でアプリ既定)
                {catalog ? (
                  <select
                    value={defForm.model}
                    onChange={(e) => setDefForm((f) => ({ ...f, model: e.target.value }))}
                  >
                    <option value="">(アプリ既定)</option>
                    {/* 一覧に無い設定値(プラン変更・モデル廃止など)も選択を保ったまま見せる */}
                    {defForm.model && !catalog.models.some((m) => m.id === defForm.model) && (
                      <option value={defForm.model}>{defForm.model}(現在の設定・今は選べません)</option>
                    )}
                    {catalog.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {modelLabel(m)}
                      </option>
                    ))}
                  </select>
                ) : (
                  // 取得中は待たせず手入力も許す。失敗時はここが唯一の入力手段になる。
                  <input
                    type="text"
                    value={defForm.model}
                    placeholder={catalogError ? "モデル ID を入力" : "モデル一覧を取得中…"}
                    onChange={(e) => setDefForm((f) => ({ ...f, model: e.target.value }))}
                  />
                )}
              </label>
              {catalog && (
                <p className="muted hint">
                  {catalog.plan ? `契約プラン: ${catalog.plan}。` : ""}
                  ログイン中のアカウントで使えるモデルを Copilot から取得しています。
                </p>
              )}
              {catalogError && (
                <p className="muted hint">⚠ モデル一覧を取得できませんでした({catalogError})</p>
              )}
              <div className="tools-field">
                <span className="tools-field-label">ツール</span>
                <label className="radio-row">
                  <input
                    type="radio"
                    name="def-tools-mode"
                    checked={defForm.tools.mode === "all"}
                    onChange={() => setDefForm((f) => ({ ...f, tools: { ...f.tools, mode: "all" } }))}
                  />
                  全ツール(既定)
                </label>
                <label className="radio-row">
                  <input
                    type="radio"
                    name="def-tools-mode"
                    checked={defForm.tools.mode === "selected"}
                    onChange={() => setDefForm((f) => ({ ...f, tools: { ...f.tools, mode: "selected" } }))}
                  />
                  選択したツールのみ
                </label>
                {defForm.tools.mode === "selected" && (
                  <>
                    {AGENT_TOOL_OPTIONS.map((opt) => (
                      <label key={opt.value} className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={defForm.tools.checked.includes(opt.value)}
                          onChange={(e) =>
                            setDefForm((f) => ({
                              ...f,
                              tools: {
                                ...f.tools,
                                checked: e.target.checked
                                  ? [...f.tools.checked, opt.value]
                                  : f.tools.checked.filter((v) => v !== opt.value),
                              },
                            }))
                          }
                        />
                        {opt.label}({opt.value})
                      </label>
                    ))}
                    <label>
                      その他(手入力・カンマ区切り。認識できない名前は Copilot 側で無視されます)
                      <input
                        type="text"
                        value={defForm.tools.other}
                        onChange={(e) =>
                          setDefForm((f) => ({ ...f, tools: { ...f.tools, other: e.target.value } }))
                        }
                      />
                    </label>
                  </>
                )}
              </div>
              <label>
                本文(Instructions)
                <textarea
                  className="prompt-input"
                  rows={8}
                  value={defForm.body}
                  onChange={(e) => setDefForm((f) => ({ ...f, body: e.target.value }))}
                />
              </label>
              <div className="run-controls">
                <button type="button" onClick={handleSaveDefinition}>
                  定義を保存
                </button>
                {defDirty && <span className="badge">● 未保存</span>}
                <button type="button" onClick={handleDeleteDefinition}>
                  定義を削除
                </button>
              </div>
              {defSaveStatus && <p className="muted">{defSaveStatus}</p>}
            </>
          )}
        </div>
      )}
      {definition?.scope === "personal" && <AgentHistory
          agentId={id}
          reloadKey={defSaveStatus}
          dirty={defDirty}
          onRestored={() => {
            invoke<AgentDefinitionDto>("get_agent_definition", { agentId: id })
              .then(loadDefinition)
              .catch((e) => setDefinitionError(String(e)));
            void emit(AGENTS_CHANGED);
          }}
        />}
      <div className="config-form">
        <h3>入出力設定</h3>
        <label>
          入力フォルダ
          <div className="folder-row">
            <input
              type="text"
              value={form.inputDir}
              onChange={(e) => setForm((f) => ({ ...f, inputDir: e.target.value }))}
              placeholder="未設定なら data/workspace/<エージェントID>"
            />
            <button type="button" onClick={() => handlePickFolder("inputDir")}>
              選択...
            </button>
          </div>
        </label>
        <label>
          出力フォルダ
          <div className="folder-row">
            <input
              type="text"
              value={form.outputDir}
              onChange={(e) => setForm((f) => ({ ...f, outputDir: e.target.value }))}
              placeholder="未設定なら data/workspace/<エージェントID>"
            />
            <button type="button" onClick={() => handlePickFolder("outputDir")}>
              選択...
            </button>
          </div>
        </label>
        <label>
          作業フォルダ
          <div className="folder-row">
            <input
              type="text"
              value={form.workDir}
              onChange={(e) => setForm((f) => ({ ...f, workDir: e.target.value }))}
              placeholder="未設定なら data/workspace/<エージェントID>"
            />
            <button type="button" onClick={() => handlePickFolder("workDir")}>
              選択...
            </button>
          </div>
        </label>
        <p className="muted">
          作業フォルダはエージェントの作業机です。中間ファイルや、集計のために書いたスクリプトはここに置かれます。
          出力フォルダと同じく、配下への書き込みは承認なしで進みます。
          出力・作業フォルダはどちらも未設定なら data/workspace/&lt;エージェントID&gt; が使われ、この場合は同じ 1
          つのフォルダに成果物も中間ファイルもまとまります。
        </p>
        <PermissionToolsField
          label="自動承認ツール(確認なしで実行を許可)"
          description="チェックした種類の操作は、承認ダイアログを出さずに実行されます。実行中のダイアログで「常に許可」を選ぶと、ここに自動で追加されます。"
          advancedHint="shell(python:*)"
          state={form.allowedTools}
          onChange={(next) => setForm((f) => ({ ...f, allowedTools: next }))}
          showNotes
          afterOptions={
            <div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={form.autoApprove}
                  onChange={(e) => setForm((f) => ({ ...f, autoApprove: e.target.checked }))}
                />
                ファイル書き込み(出力フォルダの中のみ)
              </label>
              <p className="muted hint">
                推奨・既定オン。出力フォルダの外への書き込みは確認ダイアログが出ます。
              </p>
            </div>
          }
        />
        <PermissionToolsField
          label="拒否ツール(常にブロック)"
          description="チェックした種類の操作は確認なしで拒否されます。自動承認より優先されます。"
          advancedHint="shell(rm)"
          state={form.deniedTools}
          onChange={(next) => setForm((f) => ({ ...f, deniedTools: next }))}
        />
        <div className="run-controls">
          <button type="button" onClick={handleSaveConfig}>
            入出力設定を保存
          </button>
          {configDirty && <span className="badge">● 未保存</span>}
        </div>
        {saveStatus && <p className="muted">{saveStatus}</p>}
      </div>
    </div>
  );
}
