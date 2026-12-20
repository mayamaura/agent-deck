//! 個人スコープの定義(*.agent.md)の変更履歴(docs/plan-agent-versioning.md)。
//! 決定(open-questions 決定ログ 2026-12-20): git.exe を呼ぶ / 履歴は data/agent-history.git に
//! 別管理(git-dir)し、個人定義フォルダを work-tree にする / 対象は *.agent.md のみ。
//! 記録の失敗は定義の保存を止めない。理由は list/diff の呼び出しで UI に返る。

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const FILE_GLOB: &str = "*.agent.md";

pub struct History {
    git_dir: PathBuf,
    work_tree: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: String,
    pub short_id: String,
    pub time: String,
    /// 「人」(Copilot による更新は段階 3 で「Copilot」を使う)
    pub author: String,
    pub message: String,
    /// 利用者または Copilot が付けたメモ(git notes)。無ければ空文字
    pub note: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    /// "add" | "del" | "ctx" | "hunk"
    pub kind: String,
    pub text: String,
}

impl History {
    pub fn new(data_dir: &Path, work_tree: &Path) -> Self {
        Self { git_dir: data_dir.join("agent-history.git"), work_tree: work_tree.to_path_buf() }
    }

    fn git(&self, args: &[&str], author: &str) -> Result<(bool, String), String> {
        let mut cmd = Command::new("git");
        cmd.arg("--git-dir").arg(&self.git_dir).arg("--work-tree").arg(&self.work_tree);
        // 利用者の git 設定(改行変換・署名・フック)に左右されないよう固定する
        cmd.args(["-c", "core.quotepath=false", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"]);
        cmd.args(["-c", &format!("user.name={author}"), "-c", "user.email=agent-deck@localhost"]);
        cmd.args(args).current_dir(&self.work_tree);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let out = cmd.output().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "git が見つかりません。変更履歴を使うには Git for Windows のインストールが必要です(定義の編集・実行には影響しません)".to_string()
            } else {
                format!("git を実行できません: {e}")
            }
        })?;
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        if !out.status.success() && out.status.code() != Some(1) {
            return Err(format!("git {} に失敗しました: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim()));
        }
        Ok((out.status.success(), text))
    }

    /// 履歴リポジトリが無ければ作る。
    fn ensure_init(&self) -> Result<(), String> {
        if self.git_dir.join("HEAD").is_file() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.work_tree).map_err(|e| e.to_string())?;
        self.git(&["init", "-q"], "agent-deck")?;
        Ok(())
    }

    /// 作業フォルダの *.agent.md の現状を 1 版として記録する(変更が無ければ何もしない)。
    /// 初回は既存ファイルが「初期状態」の版になる。
    pub fn record(&self, author: &str, message: &str) -> Result<(), String> {
        self.ensure_init()?;
        // 追跡済みの変更・削除は -u、新規は存在するファイルを名前で渡す
        // (glob の pathspec は、該当ファイルが 1 つも無いと git add が失敗するため使わない)
        self.git(&["add", "-u"], author)?;
        let names: Vec<String> = std::fs::read_dir(&self.work_tree)
            .map_err(|e| format!("{} を読めません: {e}", self.work_tree.display()))?
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.ends_with(".agent.md"))
            .collect();
        if !names.is_empty() {
            let mut args = vec!["add", "--"];
            args.extend(names.iter().map(String::as_str));
            self.git(&args, author)?;
        }
        let (clean, _) = self.git(&["diff", "--cached", "--quiet"], author)?;
        if clean {
            return Ok(());
        }
        self.git(&["commit", "-q", "-m", message], author)?;
        Ok(())
    }

    /// 外部で変えられた分を先に記録してから呼ぶ(保存前の状態を失わないため)。
    pub fn list(&self, agent_id: &str) -> Result<Vec<Version>, String> {
        self.record("人", "(アプリ外での変更)")?;
        let file = format!("{agent_id}.agent.md");
        let (_, out) = self.git(&["log", "--format=%H%x1f%aI%x1f%an%x1f%s%x1f%N%x1e", "--", &file], "agent-deck")?;
        Ok(out
            .split('\x1e')
            .filter_map(|rec| {
                let p: Vec<&str> = rec.trim_start_matches('\n').split('\x1f').collect();
                (p.len() == 5).then(|| Version {
                    id: p[0].to_string(),
                    short_id: p[0].chars().take(7).collect(),
                    time: p[1].to_string(),
                    author: p[2].to_string(),
                    message: p[3].to_string(),
                    note: p[4].trim().to_string(),
                })
            })
            .collect())
    }

    /// 版のメモを付ける(空なら外す)。コミット自体は書き換えない(git notes)。
    pub fn set_note(&self, version: &str, note: &str) -> Result<(), String> {
        check_rev(version)?;
        if note.trim().is_empty() {
            self.git(&["notes", "remove", "--ignore-missing", version], "人")?;
        } else {
            self.git(&["notes", "add", "-f", "-m", note.trim(), version], "人")?;
        }
        Ok(())
    }

    /// そのエージェントの今の版(最新コミット)。履歴が無ければ None。
    /// 実行履歴に「どの版の定義で動いたか」を残すために、実行開始時に呼ぶ。
    pub fn current_version(&self, agent_id: &str) -> Result<Option<String>, String> {
        self.record("人", "(アプリ外での変更)")?;
        let (_, out) = self.git(&["log", "-1", "--format=%H", "--", &format!("{agent_id}.agent.md")], "agent-deck")?;
        Ok(Some(out.trim().to_string()).filter(|h| !h.is_empty()))
    }

    /// 指定の版の定義ファイルの全文。
    pub fn show_at(&self, agent_id: &str, version: &str) -> Result<String, String> {
        check_rev(version)?;
        Ok(self.git(&["show", &format!("{version}:{agent_id}.agent.md")], "agent-deck")?.1)
    }

    /// 指定の版と、今のファイルとの差分(今が無ければ全行削除に見える)。
    pub fn diff_to_current(&self, agent_id: &str, version: &str) -> Result<Vec<DiffLine>, String> {
        let before = self.show_at(agent_id, version)?;
        let after = std::fs::read_to_string(self.work_tree.join(format!("{agent_id}.agent.md"))).unwrap_or_default();
        self.diff_text(&before, &after)
    }

    /// 指定の版の内容で作業フォルダのファイルを書き戻し、「戻した」ことを新しい版として記録する
    /// (履歴は消さない。戻したこと自体も後から戻せる)。
    pub fn restore(&self, agent_id: &str, version: &str) -> Result<(), String> {
        check_rev(version)?;
        // 書き戻しで消えるアプリ外の変更を先に記録する
        self.record("人", "(アプリ外での変更)")?;
        let file = format!("{agent_id}.agent.md");
        let (_, content) = self.git(&["show", &format!("{version}:{file}")], "agent-deck")?;
        let short: String = version.chars().take(7).collect();
        std::fs::write(self.work_tree.join(&file), content)
            .map_err(|e| format!("{file} を書き戻せません: {e}"))?;
        self.record("人", &format!("{agent_id} を版 {short} に戻す"))
    }

    /// 履歴にあるが作業フォルダに無い(削除された)エージェント ID。
    pub fn deleted(&self) -> Result<Vec<String>, String> {
        self.record("人", "(アプリ外での変更)")?;
        let (head_ok, _) = self.git(&["rev-parse", "--verify", "-q", "HEAD"], "agent-deck")?;
        if !head_ok {
            return Ok(Vec::new());
        }
        let (_, out) = self.git(&["log", "--format=", "--name-only", "--diff-filter=AM", "--", FILE_GLOB], "agent-deck")?;
        let mut ids: Vec<String> = out
            .lines()
            .filter_map(|l| l.strip_suffix(".agent.md"))
            .filter(|id| !self.work_tree.join(format!("{id}.agent.md")).exists())
            .map(String::from)
            .collect();
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    /// 削除されたエージェントを、消される直前の内容で復元する。
    pub fn restore_deleted(&self, agent_id: &str) -> Result<(), String> {
        let file = format!("{agent_id}.agent.md");
        if self.work_tree.join(&file).exists() {
            return Err(format!("{agent_id} は既に存在します"));
        }
        self.record("人", "(アプリ外での変更)")?;
        let (_, hash) = self.git(&["log", "-1", "--format=%H", "--diff-filter=D", "--", &file], "agent-deck")?;
        let hash = hash.trim();
        if hash.is_empty() {
            return Err(format!("{agent_id} の削除履歴が見つかりません"));
        }
        // 削除コミットの親 = 最後に存在した版
        self.restore(agent_id, &self.git(&["rev-parse", &format!("{hash}^")], "agent-deck")?.1.trim().to_string())
    }

    /// 2 つのテキストの差分(保存前の変更案の表示用。履歴には何も記録しない)。
    pub fn diff_text(&self, before: &str, after: &str) -> Result<Vec<DiffLine>, String> {
        self.ensure_init()?;
        let dir = self.git_dir.join("tmp-diff");
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let (a, b) = (dir.join("before.md"), dir.join("after.md"));
        std::fs::write(&a, before).map_err(|e| e.to_string())?;
        std::fs::write(&b, after).map_err(|e| e.to_string())?;
        let (a, b) = (a.to_string_lossy().into_owned(), b.to_string_lossy().into_owned());
        let (_, out) = self.git(&["diff", "--no-index", "--no-color", "-U3", &a, &b], "agent-deck")?;
        Ok(parse_diff(&out))
    }

    /// `to` の版と `from`(省略時は直前の版。無ければ空)の差分。
    pub fn diff(&self, agent_id: &str, to: &str, from: Option<&str>) -> Result<Vec<DiffLine>, String> {
        check_rev(to)?;
        let file = format!("{agent_id}.agent.md");
        let base = match from {
            Some(f) => {
                check_rev(f)?;
                f.to_string()
            }
            None => {
                // 親が無い(最初の版)なら空ツリーとの差分になる
                let (ok, out) = self.git(&["rev-parse", "--verify", "-q", &format!("{to}^")], "agent-deck")?;
                if ok { out.trim().to_string() } else { EMPTY_TREE.to_string() }
            }
        };
        let (_, out) = self.git(&["diff", "--no-color", "-U3", &base, to, "--", &file], "agent-deck")?;
        Ok(parse_diff(&out))
    }
}

/// 版 ID は 16 進のみ許す(git のオプション注入を防ぐ)。
fn check_rev(rev: &str) -> Result<(), String> {
    if !rev.is_empty() && rev.len() <= 64 && rev.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(format!("不正な版 ID です: {rev}"))
    }
}

/// unified diff から最初の @@ より前のヘッダを捨て、行種別に分ける。
fn parse_diff(text: &str) -> Vec<DiffLine> {
    let mut lines = Vec::new();
    let mut in_body = false;
    for l in text.lines() {
        if l.starts_with("@@") {
            in_body = true;
            lines.push(DiffLine { kind: "hunk".into(), text: l.to_string() });
        } else if in_body {
            let (kind, rest) = match l.chars().next() {
                Some('+') => ("add", &l[1..]),
                Some('-') => ("del", &l[1..]),
                Some('\\') => continue, // "\ No newline at end of file"
                Some(' ') => ("ctx", &l[1..]),
                _ => ("ctx", l),
            };
            lines.push(DiffLine { kind: kind.into(), text: rest.to_string() });
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_diff_skips_header_and_classifies() {
        let d = "diff --git a/x b/x\nindex 1..2\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
        let k: Vec<_> = parse_diff(d).into_iter().map(|l| (l.kind, l.text)).collect();
        assert_eq!(k[0].0, "hunk");
        assert_eq!(&k[1..], &[("ctx".into(), "a".into()), ("del".into(), "b".into()), ("add".into(), "c".into())]);
    }

    #[test]
    fn rev_rejects_options() {
        assert!(check_rev("--output=x").is_err());
        assert!(check_rev("abc123").is_ok());
    }

    /// 実 git が必要(未導入環境ではスキップ)。記録 → 一覧 → 差分の往復。
    #[test]
    fn record_list_diff_roundtrip() {
        if Command::new("git").arg("--version").output().is_err() {
            return;
        }
        let base = std::env::temp_dir().join("agent_deck_test_versions");
        let _ = std::fs::remove_dir_all(&base);
        let (data, work) = (base.join("data"), base.join("agents"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let h = History::new(&data, &work);
        std::fs::write(work.join("a.agent.md"), "one\n").unwrap();
        h.record("人", "初期").unwrap();
        std::fs::write(work.join("a.agent.md"), "one\ntwo\n").unwrap();
        h.record("人", "追記").unwrap();
        h.record("人", "変更なし").unwrap(); // 空コミットを作らない
        let vs = h.list("a").unwrap();
        assert_eq!(vs.len(), 2);
        assert_eq!(vs[0].message, "追記");
        let d = h.diff("a", &vs[0].id, None).unwrap();
        assert!(d.iter().any(|l| l.kind == "add" && l.text == "two"));
        let first = h.diff("a", &vs[1].id, None).unwrap(); // 最初の版 = 全行追加
        assert!(first.iter().all(|l| l.kind != "del"));
        assert!(!work.join(".git").exists()); // 定義フォルダを汚さない
        // 元に戻す: 初期の版へ。履歴は消えず、戻したことが新しい版になる
        h.restore("a", &vs[1].id).unwrap();
        assert_eq!(std::fs::read_to_string(work.join("a.agent.md")).unwrap(), "one\n");
        assert_eq!(h.list("a").unwrap().len(), 3);
        // メモ・実行時の版
        h.set_note(&vs[0].id, "手順を追記").unwrap();
        let note_of = |id: &str| h.list("a").unwrap().into_iter().find(|v| v.id == id).unwrap().note;
        assert_eq!(note_of(&vs[0].id), "手順を追記");
        h.set_note(&vs[0].id, "").unwrap();
        assert_eq!(note_of(&vs[0].id), "");
        assert_eq!(h.current_version("a").unwrap(), Some(h.list("a").unwrap()[0].id.clone()));
        assert_eq!(h.show_at("a", &vs[1].id).unwrap(), "one\n");
        assert!(h.diff_to_current("a", &vs[0].id).unwrap().iter().any(|l| l.kind == "del" && l.text == "two"));
        // 保存前の変更案の差分(履歴には記録しない)
        let n = h.list("a").unwrap().len();
        let d = h.diff_text("x\ny\n", "x\nz\n").unwrap();
        assert!(d.iter().any(|l| l.kind == "del" && l.text == "y") && d.iter().any(|l| l.kind == "add" && l.text == "z"));
        assert_eq!(h.list("a").unwrap().len(), n);
        // 削除 → 復元
        std::fs::remove_file(work.join("a.agent.md")).unwrap();
        assert_eq!(h.deleted().unwrap(), vec!["a".to_string()]);
        h.restore_deleted("a").unwrap();
        assert_eq!(std::fs::read_to_string(work.join("a.agent.md")).unwrap(), "one\n");
        assert!(h.deleted().unwrap().is_empty());
        std::fs::remove_dir_all(&base).ok();
    }
}
