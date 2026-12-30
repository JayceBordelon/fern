//! Notes of earlier versions, which were rows in `fern.db`. Each becomes a file once. The rows stay as a
//! backup that nothing reads again, so a file the user deletes later does not come back.
use super::{Note, Project, files, files::Folder};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

const PENDING: &str = "memory_notes WHERE id NOT IN (SELECT note_id FROM memory_moved)";

/// What is known about a workspace that only has an ID in the notes.
pub(crate) struct Place {
    pub id: String,
    /// The folder, if something else recorded it and it is still there.
    pub path: Option<PathBuf>,
    pub name: Option<String>,
}

/// The workspaces of the notes that are not files yet, or None when every note is one.
pub(crate) fn pending(db: &Connection) -> Result<Option<Vec<Place>>> {
    if !db.table_exists(None, "memory_notes")? {
        return Ok(None);
    }
    let sql = format!("SELECT DISTINCT workspace_id FROM {PENDING}");
    let mut stmt = db.prepare(&sql)?;
    let ids = stmt.query_map([], |row| row.get(0))?;
    let ids = ids.collect::<rusqlite::Result<BTreeSet<String>>>()?;
    if ids.is_empty() {
        return Ok(None);
    }
    let mut stmt = db.prepare(
        "SELECT cwd FROM tasks WHERE cwd IS NOT NULL
         UNION SELECT json_extract(state, '$.workspace') AS cwd FROM sessions WHERE cwd IS NOT NULL",
    )?;
    let folders = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut paths = BTreeMap::new();
    for folder in folders {
        let folder = PathBuf::from(folder?);
        if let Ok(id) = crate::local::workspace_id(&folder) {
            paths.insert(id, folder);
        }
    }
    let mut places = Vec::new();
    for id in ids.into_iter().filter(|id| !id.is_empty()) {
        let sql = "SELECT p.name FROM projects p JOIN project_folders f ON f.project_id = p.id
             WHERE f.workspace_id = ?1";
        let name = db.query_row(sql, [&id], |row| row.get(0)).optional()?;
        places.push(Place {
            path: paths.remove(&id),
            id,
            name,
        });
    }
    Ok(Some(places))
}

/// Writes the files one by one and records each, so this can stop anywhere and go on later.
pub(crate) fn apply(
    db: &Connection,
    root: &Path,
    projects: &BTreeMap<String, Project>,
) -> Result<()> {
    let folder = Folder::create(root)?;
    folder.lock()?;
    let (mut notes, _) = folder.read(None);
    let sql = format!(
        "SELECT id, workspace_id, stage, text, always, enabled, learned, at_ms, edited_ms,
             (SELECT CASE WHEN min(helpful) = max(helpful) THEN max(helpful) END
              FROM memory_ratings WHERE note_id = memory_notes.id)
         FROM {PENDING} ORDER BY id"
    );
    let mut stmt = db.prepare(&sql)?;
    let rows = stmt.query_map([], |row| {
        let mut note = Note::new(row.get(7)?);
        note.id = row.get(0)?;
        let workspace: String = row.get(1)?;
        note.everywhere = workspace.is_empty();
        note.stage = row.get(2)?;
        note.text = row.get(3)?;
        note.always = row.get(4)?;
        note.enabled = row.get(5)?;
        note.learned = row.get(6)?;
        note.edited = row.get(8)?;
        // Workspaces that disagree leave no rating for all of them.
        note.helpful = row.get(9)?;
        Ok((workspace, note))
    })?;
    // All rows come first, because each one that is done leaves the query.
    for (workspace, mut note) in rows.collect::<rusqlite::Result<Vec<_>>>()? {
        let row = note.id;
        let project = projects.get(&workspace).cloned();
        let project = project.unwrap_or_else(|| Project::new("folder", None, &[&workspace]));
        let same = |file: &Note| {
            let home = file.place.project.as_deref();
            file.at == note.at
                && (file.id == row || file.text == note.text)
                && file.everywhere == note.everywhere
                && home.is_none_or(|home| project.holds(home))
        };
        if !notes.iter().any(same) {
            if notes.iter().any(|file| file.id == row) {
                note.id = files::next_id(&notes, note.at);
            }
            folder.save(&mut note, &project)?;
            notes.push(note);
        }
        db.execute(
            "INSERT OR IGNORE INTO memory_moved (note_id) VALUES (?1)",
            params![row],
        )?;
    }
    Ok(())
}

/// Deletes the backup too, for a user who deletes every note of a project, or of all without one.
pub(super) fn forget(db: &Connection, project: Option<&Project>) -> Result<()> {
    if !db.table_exists(None, "memory_notes")? {
        return Ok(());
    }
    match project {
        None => {
            db.execute("DELETE FROM memory_notes", [])?;
        }
        Some(project) => {
            for key in project.keys() {
                let sql = "DELETE FROM memory_notes WHERE substr(workspace_id, 4, 8) = ?1";
                db.execute(sql, [key])?;
            }
        }
    }
    let sql = "DELETE FROM memory_ratings WHERE note_id NOT IN (SELECT id FROM memory_notes)";
    db.execute(sql, [])?;
    Ok(())
}
