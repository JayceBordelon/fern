//! The projects whose work is compared. A project is a folder with its Git worktrees. Everything
//! recorded for it stays on this machine.
use super::*;
use crate::{
    failures::{git, normalize_remote},
    local::workspace_id,
    memory::Project,
};

/// Older versions ignore these tables, so they need no new schema version.
pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS projects (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL,
    git_remote  TEXT    UNIQUE, -- normalized origin without a login, NULL outside Git
    created_ms  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS project_folders (
    workspace_id TEXT    PRIMARY KEY, -- local::workspace_id of the folder
    project_id   INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    added_ms     INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS project_folders_project ON project_folders (project_id);
";

/// The folder of a project as it is on disk now.
#[derive(Clone, Debug)]
pub(crate) struct Folder {
    /// The `workspace_id` of the main checkout, then of the folder where the work starts.
    ids: [String; 2],
    main: PathBuf,
    name: String,
    remote: Option<String>,
}

impl Folder {
    /// Worktrees and subfolders resolve to their main checkout. Any other folder is its own.
    pub async fn of(cwd: &str) -> Result<Self> {
        let (top, trees, origin) = tokio::join!(
            git(cwd, &["rev-parse", "--show-toplevel"]),
            git(cwd, &["worktree", "list", "--porcelain"]),
            git(cwd, &["remote", "get-url", "origin"]),
        );
        let trees = trees.unwrap_or_default();
        let trees: Vec<_> = trees
            .lines()
            .filter_map(|line| line.strip_prefix("worktree "))
            .collect();
        let main = match &top {
            // In a submodule the list names a folder inside `.git` instead.
            Ok(top) if trees.contains(&top.as_str()) => trees[0],
            Ok(top) => top,
            Err(_) => cwd,
        };
        let main = Path::new(main).canonicalize()?;
        Ok(Self {
            ids: [workspace_id(&main)?, workspace_id(&fs::canonicalize(cwd)?)?],
            name: match main.file_name() {
                Some(name) => name.to_string_lossy().into_owned(),
                None => main.display().to_string(),
            },
            remote: origin.ok().and_then(|url| normalize_remote(&url)),
            main,
        })
    }

    /// The same project for the notes on disk.
    pub(super) fn notes(&self) -> Project {
        let ids = self.ids.each_ref().map(String::as_str);
        Project::new(&self.name, Some(&self.main), &ids)
    }

    #[cfg(test)]
    pub(super) fn fixed(ids: [&str; 2], remote: Option<&str>) -> Self {
        Self {
            ids: ids.map(Into::into),
            main: "/shop".into(),
            name: "shop".into(),
            remote: remote.map(Into::into),
        }
    }
}

/// The project of a folder that has one.
pub(super) fn find(conn: &Connection, folder: &Folder) -> Result<Option<i64>> {
    for id in &folder.ids {
        let sql = "SELECT project_id FROM project_folders WHERE workspace_id = ?1";
        let found = conn.query_row(sql, [id], |row| row.get(0)).optional()?;
        if found.is_some() {
            return Ok(found);
        }
    }
    Ok(None)
}

/// The project of a folder, made when it has none.
pub(super) fn resolve(tx: &Transaction<'_>, folder: &Folder, now: i64) -> Result<i64> {
    let project = match find(tx, folder)? {
        Some(project) => {
            // One from an earlier version has no name yet.
            let sql = "UPDATE projects SET name = ?2 WHERE id = ?1";
            tx.execute(sql, params![project, folder.name])?;
            project
        }
        None => create(tx, &folder.name, now)?,
    };
    // Any folder can claim any remote. So a second one with the same remote stays a project of its own,
    // without the remote, and shares nothing.
    tx.execute(
        "UPDATE OR IGNORE projects SET git_remote = ?2 WHERE id = ?1",
        params![project, folder.remote],
    )?;
    for id in &folder.ids {
        link(tx, id, project, now)?;
    }
    Ok(project)
}

pub(super) fn create(tx: &Transaction<'_>, name: &str, now: i64) -> Result<i64> {
    let sql = "INSERT INTO projects (name, created_ms) VALUES (?1, ?2) RETURNING id";
    Ok(tx.query_row(sql, params![name, now], |row| row.get(0))?)
}

/// Files a folder under a project. A worktree from an earlier version can have one of its own, which
/// becomes part of this one.
pub(super) fn link(tx: &Transaction<'_>, id: &str, project: i64, now: i64) -> Result<()> {
    let sql = "SELECT project_id FROM project_folders WHERE workspace_id = ?1";
    let old: Option<i64> = tx.query_row(sql, [id], |row| row.get(0)).optional()?;
    if old == Some(project) {
        return Ok(());
    }
    tx.execute(
        "INSERT OR REPLACE INTO project_folders (workspace_id, project_id, added_ms) VALUES (?1, ?2, ?3)",
        params![id, project, now],
    )?;
    if let Some(old) = old {
        let left = "SELECT 1 FROM project_folders WHERE project_id = ?1";
        if !tx.prepare(left)?.exists([old])? {
            let sql = "UPDATE task_attempts SET project_id = ?2 WHERE project_id = ?1";
            tx.execute(sql, [old, project])?;
            tx.execute("DELETE FROM projects WHERE id = ?1", [old])?;
        }
    }
    Ok(())
}

/// Drops the projects that nothing is recorded for.
pub(super) fn forget(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM projects WHERE NOT EXISTS (SELECT 1 FROM task_attempts WHERE project_id = projects.id)",
        [],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn worktrees_and_subfolders_belong_to_the_main_checkout() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let at = |name: &str| root.join(name).to_str().unwrap().to_owned();
        for name in ["shop/src", "notes"] {
            fs::create_dir_all(root.join(name))?;
        }
        for args in [
            &["init", "-q"][..],
            &[
                "remote",
                "add",
                "origin",
                "https://me:secret@github.com/acme/shop.git",
            ],
            &["config", "user.name", "Test"],
            &["config", "user.email", "t@example.org"],
            &["commit", "-q", "--allow-empty", "-m", "first"],
            &["worktree", "add", "-q", "../tree"],
        ] {
            git(&at("shop"), args).await?;
        }
        for (start, main, remote) in [
            ("shop", "shop", Some("github.com/acme/shop")),
            ("shop/src", "shop", Some("github.com/acme/shop")),
            ("tree", "shop", Some("github.com/acme/shop")),
            ("notes", "notes", None),
        ] {
            let found = Folder::of(&at(start)).await?;
            let ids = [main, start].map(|name| workspace_id(&root.join(name)).unwrap());
            assert_eq!(found.ids, ids, "{start}");
            assert_eq!(
                (found.name.as_str(), found.remote.as_deref()),
                (main, remote)
            );
        }
        Ok(())
    }
}
