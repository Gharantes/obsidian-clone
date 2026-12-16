use crate::books::now_ms;
use crate::files::err;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub id: String,
    pub title: String,
    pub ts: i64,
    // The note that was open when the chat started.
    pub note: Option<String>,
    // None for a chat started in the library.
    pub book: Option<String>,
    pub book_title: Option<String>,
}

// A book's AI chats, or every chat when `book` is None; most recent first.
pub fn list(db: &Connection, book: Option<&str>) -> Result<Vec<Chat>, String> {
    let mut stmt = db
        .prepare(
            "SELECT c.id, c.title, c.ts, c.note, c.book, b.title FROM chats AS c LEFT JOIN books AS b ON b.id = c.book
            WHERE ?1 IS NULL OR c.book = ?1 ORDER BY c.ts DESC",
        )
        .map_err(err)?;
    let row = |r: &rusqlite::Row| Ok(Chat { id: r.get(0)?, title: r.get(1)?, ts: r.get(2)?, note: r.get(3)?, book: r.get(4)?, book_title: r.get(5)? });
    let rows = stmt.query_map([book], row).map_err(err)?.collect::<Result<_, _>>().map_err(err);
    rows
}

// The chat's messages as stored by the renderer.
pub fn get(db: &Connection, id: &str) -> Result<Option<Value>, String> {
    let turns: Option<String> = db.query_row("SELECT turns FROM chats WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(err)?;
    Ok(turns.map(|t| serde_json::from_str(&t).unwrap_or_default()))
}

// Creates a chat, or updates its messages, marking it as the most recent. An existing chat keeps
// its book and note.
pub fn save(db: &Connection, book: Option<&str>, id: &str, note: Option<&str>, title: &str, turns: &Value) -> Result<(), String> {
    db.execute(
        "INSERT INTO chats (id, book, note, title, ts, turns) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, ts = excluded.ts, turns = excluded.turns",
        params![id, book, note, title, now_ms(), turns.to_string()],
    )
    .map_err(err)?;
    Ok(())
}

pub fn remove(db: &Connection, id: &str) -> Result<(), String> {
    db.execute("DELETE FROM chats WHERE id = ?1", [id]).map_err(err)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::test_db;
    use serde_json::json;

    #[test]
    fn chats() {
        let db = &test_db();
        let turns = json!([{ "role": "user", "text": "hi" }]);
        save(db, Some("b"), "c1", None, "First", &turns).unwrap();
        save(db, Some("b"), "c2", None, "Second", &json!([])).unwrap();
        assert_eq!(get(db, "c1").unwrap(), Some(turns));
        assert_eq!(get(db, "nope").unwrap(), None);
        let ids: Vec<_> = list(db, Some("b")).unwrap().into_iter().map(|c| c.id).collect();
        assert!(ids == ["c2", "c1"] || ids == ["c1", "c2"], "same-millisecond saves may tie");
        save(db, Some("b"), "c1", None, "First again", &json!([])).unwrap();
        assert_eq!(list(db, Some("b")).unwrap().len(), 2, "saving again replaces");
        assert_eq!(get(db, "c1").unwrap(), Some(json!([])));
        remove(db, "c1").unwrap();
        assert_eq!(list(db, Some("b")).unwrap().iter().map(|c| c.title.as_str()).collect::<Vec<_>>(), ["Second"]);
        save(db, None, "free", None, "Ideas", &json!([])).unwrap();
        db.execute("DELETE FROM books WHERE id = 'b'", []).unwrap();
        assert_eq!(list(db, None).unwrap().into_iter().map(|c| c.id).collect::<Vec<_>>(), ["free"], "deleting the book deletes its chats only");
    }

    #[test]
    fn chats_without_a_book_and_their_notes() {
        let db = &test_db();
        save(db, None, "free", None, "Ideas", &json!([])).unwrap();
        save(db, Some("b"), "c", Some("Old.md"), "Scene", &json!([])).unwrap();
        save(db, None, "free", None, "Ideas again", &json!([])).unwrap();
        let all = list(db, None).unwrap();
        assert_eq!(all.len(), 2, "saving a chat without a book again replaces it");
        let c = all.iter().find(|c| c.id == "c").unwrap();
        assert_eq!((c.book_title.as_deref(), c.note.as_deref()), (Some("Book"), Some("Old.md")));
        assert_eq!(all.iter().find(|c| c.id == "free").unwrap().book, None);
        assert_eq!(list(db, Some("b")).unwrap().len(), 1, "a book lists only its own");
        save(db, Some("b"), "c", Some("Other.md"), "Scene", &json!([])).unwrap();
        assert_eq!(list(db, Some("b")).unwrap()[0].note.as_deref(), Some("Old.md"), "keeps the note it started in");
    }
}
