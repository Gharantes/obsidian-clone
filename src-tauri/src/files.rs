use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use std::cmp::Ordering;

// Folders only organize notes: they carry `children` and have no text of their own.
#[derive(Serialize, Debug, PartialEq)]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<Entry>>,
}

// Case-insensitive name order with numbers compared by value ("note 2" before "note 10").
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars>| {
                    let mut s = String::new();
                    while let Some(c) = it.peek().filter(|c| c.is_ascii_digit()) {
                        s.push(*c);
                        it.next();
                    }
                    s.trim_start_matches('0').to_string()
                };
                let (m, n) = (take(&mut x), take(&mut y));
                let ord = m.len().cmp(&n.len()).then_with(|| m.cmp(&n));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (Some(c), Some(d)) => {
                let ord = c.to_lowercase().cmp(d.to_lowercase());
                if ord != Ordering::Equal {
                    return ord;
                }
                x.next();
                y.next();
            }
        }
    }
}

pub fn base_name(rel: &str) -> &str {
    &rel[rel.rfind('/').map_or(0, |i| i + 1)..]
}

pub fn parent_of(rel: &str) -> &str {
    &rel[..rel.rfind('/').unwrap_or(0)]
}

pub fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_string() } else { format!("{dir}/{name}") }
}

pub fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// Matches an entry (?2) and everything under it, in book ?1.
const SUBTREE: &str = "book = ?1 AND (path = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/')";
// Matches the chats started in those notes.
const CHATS_UNDER: &str = "book = ?1 AND (note = ?2 OR substr(note, 1, length(?2) + 1) = ?2 || '/')";

// Lists a book's entries as a tree; paths are book-relative with '/'.
pub fn list_tree(db: &Connection, book: &str) -> Result<Vec<Entry>, String> {
    let mut stmt = db.prepare("SELECT path, text IS NULL FROM entries WHERE book = ?1").map_err(err)?;
    let rows = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<Vec<_>, _>>().map_err(err)?;
    Ok(tree(&rows, ""))
}

fn tree(rows: &[(String, bool)], dir: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    for (path, folder) in rows.iter().filter(|(p, _)| parent_of(p) == dir) {
        let (path, name) = (path.clone(), base_name(path).to_string());
        let children = folder.then(|| tree(rows, &path));
        entries.push(Entry { path, name, folder: *folder, children });
    }
    entries.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| natural_cmp(&a.name, &b.name)));
    entries
}

// Refuses the book root and paths with empty, "." or ".." parts.
pub fn check(rel: &str) -> Result<(), String> {
    if rel.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return Err(format!("Invalid path: {rel}"));
    }
    Ok(())
}

// Some(true) for a folder, Some(false) for a note, None when missing.
fn kind(db: &Connection, book: &str, rel: &str) -> Result<Option<bool>, String> {
    db.query_row("SELECT text IS NULL FROM entries WHERE book = ?1 AND path = ?2", params![book, rel], |r| r.get(0)).optional().map_err(err)
}

fn exists(db: &Connection, book: &str, rel: &str) -> Result<bool, String> {
    Ok(kind(db, book, rel)?.is_some())
}

fn is_folder(db: &Connection, book: &str, rel: &str) -> Result<bool, String> {
    Ok(rel.is_empty() || kind(db, book, rel)? == Some(true))
}

// Adds a note (or a folder when `text` is None) inside an existing folder.
fn insert(db: &Connection, book: &str, rel: &str, text: Option<&str>) -> Result<(), String> {
    check(rel)?;
    if !is_folder(db, book, parent_of(rel))? {
        return Err(format!("Folder not found: {}", parent_of(rel)));
    }
    db.execute("INSERT INTO entries (book, path, text) VALUES (?1, ?2, ?3)", params![book, rel, text]).map_err(err)?;
    Ok(())
}

// Moves an entry and everything under it; chats started in those notes follow.
fn relocate(db: &Connection, book: &str, from: &str, to: &str) -> Result<(), String> {
    db.execute(&format!("UPDATE entries SET path = ?3 || substr(path, length(?2) + 1) WHERE {SUBTREE}"), params![book, from, to]).map_err(err)?;
    db.execute(&format!("UPDATE chats SET note = ?3 || substr(note, length(?2) + 1) WHERE {CHATS_UNDER}"), params![book, from, to]).map_err(err)?;
    Ok(())
}

pub fn read(db: &Connection, book: &str, rel: &str) -> Result<String, String> {
    db.query_row("SELECT text FROM entries WHERE book = ?1 AND path = ?2 AND text IS NOT NULL", params![book, rel], |r| r.get(0))
        .optional()
        .map_err(err)?
        .ok_or_else(|| format!("Note not found: {rel}"))
}

// Saves a note, creating it if its folder exists.
pub fn write(db: &Connection, book: &str, rel: &str, text: &str) -> Result<(), String> {
    let n = db.execute("UPDATE entries SET text = ?3 WHERE book = ?1 AND path = ?2 AND text IS NOT NULL", params![book, rel, text]).map_err(err)?;
    if n == 0 { insert(db, book, rel, Some(text)) } else { Ok(()) }
}

// Deletes an entry and everything under it.
pub fn remove(db: &Connection, book: &str, rel: &str) -> Result<(), String> {
    check(rel)?;
    db.execute(&format!("DELETE FROM entries WHERE {SUBTREE}"), params![book, rel]).map_err(err)?;
    db.execute(&format!("UPDATE chats SET note = NULL WHERE {CHATS_UNDER}"), params![book, rel]).map_err(err)?;
    Ok(())
}

// First free "base.ext", "base 1.ext", ... (ext "" for folders), as a book-relative path.
pub fn available_path(db: &Connection, book: &str, base: &str, ext: &str) -> Result<String, String> {
    let name = |n: u32| {
        let stem = if n > 0 { format!("{base} {n}") } else { base.to_string() };
        if ext.is_empty() { stem } else { format!("{stem}.{ext}") }
    };
    let mut n = 0;
    while exists(db, book, &name(n))? {
        n += 1;
    }
    Ok(name(n))
}

// Error message for a file or folder name that can't be used, or None.
pub fn bad_name(name: &str) -> Option<String> {
    if name.is_empty() || name.starts_with('.') || name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
        return Some(r#"Names cannot be empty, start with "." or contain \ / : * ? " < > |"#.to_string());
    }
    None
}

// Creates "Untitled" in `parent` ("" = root). Returns the new path.
pub fn create_entry(db: &Connection, book: &str, parent: &str, folder: bool) -> Result<String, String> {
    let path = available_path(db, book, &join_rel(parent, "Untitled"), if folder { "" } else { "md" })?;
    insert(db, book, &path, if folder { None } else { Some("") })?;
    Ok(path)
}

// Creates note `rel` with `text`, adding any missing folders in its path.
// Returns the topmost entry created, so removing it undoes this.
pub fn create_note(db: &Connection, book: &str, rel: &str, text: &str) -> Result<String, String> {
    check(rel)?;
    if !rel.ends_with(".md") {
        return Err(format!("Not a note: {rel}"));
    }
    if let Some(bad) = rel.split('/').find_map(bad_name) {
        return Err(bad);
    }
    let mut top = None;
    let mut dir = String::new();
    for part in parent_of(rel).split('/').filter(|p| !p.is_empty()) {
        dir = join_rel(&dir, part);
        match kind(db, book, &dir)? {
            Some(true) => {}
            Some(false) => return Err(format!("\"{dir}\" is a file, not a folder")),
            None => {
                insert(db, book, &dir, None)?;
                top.get_or_insert(dir.clone());
            }
        }
    }
    if exists(db, book, rel)? {
        return Err(format!("\"{rel}\" already exists"));
    }
    insert(db, book, rel, Some(text))?;
    Ok(top.unwrap_or_else(|| rel.to_string()))
}

// Renames an entry inside its folder; returns the new book-relative path or an error message.
pub fn rename_entry(db: &Connection, book: &str, rel: &str, new_name: &str) -> Result<String, String> {
    let new_name = new_name.trim();
    if let Some(bad) = bad_name(new_name) {
        return Err(bad);
    }
    check(rel)?;
    let path = join_rel(parent_of(rel), new_name);
    if path == rel {
        return Ok(path);
    }
    if exists(db, book, &path)? {
        return Err(format!("\"{new_name}\" already exists"));
    }
    relocate(db, book, rel, &path)?;
    Ok(path)
}

// Moves an entry into `dest` ("" = root). Returns the new path or an error message.
pub fn move_entry(db: &Connection, book: &str, rel: &str, dest: &str) -> Result<String, String> {
    if dest == rel || dest.starts_with(&format!("{rel}/")) {
        return Err("Cannot move a folder into itself".to_string());
    }
    check(rel)?;
    if !is_folder(db, book, dest)? {
        return Err(format!("Folder not found: {dest}"));
    }
    let path = join_rel(dest, base_name(rel));
    if path == rel {
        return Ok(path);
    }
    if exists(db, book, &path)? {
        return Err(format!("\"{}\" already exists there", base_name(rel)));
    }
    relocate(db, book, rel, &path)?;
    Ok(path)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    // An in-memory database with one empty book "b".
    pub fn test_db() -> Connection {
        let db = crate::books::open_db(std::path::Path::new(":memory:")).unwrap();
        db.execute("INSERT INTO books (id, title, color, ts) VALUES ('b', 'Book', '#000', 0)", []).unwrap();
        db
    }

    fn paths(tree: &[Entry]) -> Vec<&str> {
        tree.iter().map(|e| e.path.as_str()).collect()
    }

    #[test]
    fn book_files() {
        let db = &test_db();
        for d in ["b", "a"] {
            insert(db, "b", d, None).unwrap();
        }
        for f in ["note 10.md", "note 2.md", "a/inner.md"] {
            write(db, "b", f, "").unwrap();
        }
        assert!(write(db, "b", "missing/x.md", "").is_err(), "needs its folder");

        let tree = list_tree(db, "b").unwrap();
        assert_eq!(paths(&tree), ["a", "b", "note 2.md", "note 10.md"], "folders first, numeric order");
        assert_eq!(
            tree[0].children.as_deref().unwrap(),
            [Entry { path: "a/inner.md".into(), name: "inner.md".into(), folder: false, children: None }]
        );

        assert!(check("../escape.md").is_err());
        assert!(check("").is_err());

        write(db, "b", "Untitled.md", "").unwrap();
        assert_eq!(available_path(db, "b", "Untitled", "md").unwrap(), "Untitled 1.md");
        assert_eq!(available_path(db, "b", "a/Untitled", "md").unwrap(), "a/Untitled.md");

        write(db, "b", "a/inner.md", "text").unwrap();
        assert_eq!(rename_entry(db, "b", "a/inner.md", "moved.md"), Ok("a/moved.md".into()));
        assert_eq!(read(db, "b", "a/moved.md").unwrap(), "text");
        assert!(rename_entry(db, "b", "note 2.md", "note 10.md").is_err(), "refuses to overwrite");
        assert!(rename_entry(db, "b", "note 2.md", "../x.md").is_err(), "refuses path separators");
        assert!(rename_entry(db, "b", "note 2.md", "what?.md").is_err(), "refuses characters Windows forbids");

        remove(db, "b", "a").unwrap();
        assert!(read(db, "b", "a/moved.md").is_err(), "removes the folder's contents");
        assert!(exists(db, "b", "note 2.md").unwrap());
    }

    #[test]
    fn folders() {
        let db = &test_db();

        // New folders are empty; notes go inside them.
        assert_eq!(create_entry(db, "b", "", true).unwrap(), "Untitled");
        assert_eq!(create_entry(db, "b", "Untitled", false).unwrap(), "Untitled/Untitled.md");
        let tree = list_tree(db, "b").unwrap();
        assert_eq!(paths(&tree), ["Untitled"]);
        assert_eq!(paths(tree[0].children.as_deref().unwrap()), ["Untitled/Untitled.md"], "a note named like its folder is an ordinary note");

        // Renaming a folder moves its contents and leaves their names alone.
        assert_eq!(rename_entry(db, "b", "Untitled", "Chapter 1"), Ok("Chapter 1".into()));
        assert!(exists(db, "b", "Chapter 1/Untitled.md").unwrap());

        // Moving.
        insert(db, "b", "Chapter 1/Scene", None).unwrap();
        write(db, "b", "Chapter 1/Scene/Scene.md", "text").unwrap();
        assert_eq!(move_entry(db, "b", "Chapter 1/Scene", ""), Ok("Scene".into()));
        assert_eq!(read(db, "b", "Scene/Scene.md").unwrap(), "text");
        assert!(move_entry(db, "b", "Chapter 1", "Chapter 1").is_err(), "not into itself");
        write(db, "b", "Scene.md", "").unwrap();
        assert!(move_entry(db, "b", "Scene.md", "Scene").is_err(), "no overwriting");
        assert!(move_entry(db, "b", "Scene.md", "Nowhere").is_err(), "needs an existing folder");

        // Creating a note makes the folders on its way, and nothing else.
        assert_eq!(create_note(db, "b", "Part 2/Act 1/Arrival.md", "text"), Ok("Part 2".into()));
        assert_eq!(read(db, "b", "Part 2/Act 1/Arrival.md").unwrap(), "text");
        assert!(!exists(db, "b", "Part 2/Part 2.md").unwrap());
        assert_eq!(create_note(db, "b", "Part 2/Ideas.md", ""), Ok("Part 2/Ideas.md".into()));
        assert!(create_note(db, "b", "Part 2/Ideas.md", "").is_err(), "no overwriting");
        assert!(create_note(db, "b", "Part 2/Ideas", "").is_err(), "notes only");
        assert!(create_note(db, "b", "Part 2/Ideas.md/x.md", "").is_err(), "not inside a note");

        // "Chapter 1x" shares a prefix with "Chapter 1" but isn't inside it.
        insert(db, "b", "Chapter 1x", None).unwrap();
        rename_entry(db, "b", "Chapter 1", "Part").unwrap();
        assert!(exists(db, "b", "Chapter 1x").unwrap());
    }

    #[test]
    fn chats_follow_their_note() {
        let db = &test_db();
        create_note(db, "b", "Part 1/Scene.md", "").unwrap();
        create_note(db, "b", "Part 10/Scene.md", "").unwrap();
        for (id, note) in [("one", "Part 1/Scene.md"), ("ten", "Part 10/Scene.md")] {
            crate::chats::save(db, Some("b"), id, Some(note), "", &serde_json::json!([])).unwrap();
        }
        let note = |id: &str| crate::chats::list(db, Some("b")).unwrap().into_iter().find(|c| c.id == id).unwrap().note;
        rename_entry(db, "b", "Part 1", "Act 1").unwrap();
        assert_eq!(note("one").as_deref(), Some("Act 1/Scene.md"));
        assert_eq!(note("ten").as_deref(), Some("Part 10/Scene.md"));
        remove(db, "b", "Act 1").unwrap();
        assert_eq!(note("one"), None);
        assert_eq!(note("ten").as_deref(), Some("Part 10/Scene.md"));
    }
}
