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
        self.git(&["add", "-A", "--", FILE_GLOB], author)?;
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
        let (_, out) = self.git(&["log", "--format=%H%x1f%aI%x1f%an%x1f%s", "--", &file], "agent-deck")?;
        Ok(out
            .lines()
            .filter_map(|l| {
                let p: Vec<&str> = l.split('\x1f').collect();
                (p.len() == 4).then(|| Version {
                    id: p[0].to_string(),
                    short_id: p[0].chars().take(7).collect(),
                    time: p[1].to_string(),
                    author: p[2].to_string(),
                    message: p[3].to_string(),
                })
            })
            .collect())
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
        std::fs::remove_dir_all(&base).ok();
    }
}
