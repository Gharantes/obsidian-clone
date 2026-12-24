// A book as one document, for syncing: everything in it, with images and videos as the hashes of
// their parts, whose bytes travel apart from it.

use crate::books::{self, Tag};
use crate::files::{self, bad_name, err, join_rel};
use crate::images;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

// The size images and videos are split at; the service takes at most 100 MB per request. Changing
// it changes every image's hashes. Functions take it as `part` so tests can use a small one.
pub const PART: usize = 32 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Content {
    pub title: String,
    pub color: String,
    pub cover: Option<String>,
    pub summary: String,
    pub tags: Vec<Tag>,
    // Path and text (None for a folder), by path.
    pub entries: Vec<(String, Option<String>)>,
    // Image folders, by path.
    pub folders: Vec<String>,
    // By folder, then name.
    pub images: Vec<ImageRef>,
    // By id.
    pub chats: Vec<ChatDoc>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ImageRef {
    pub folder: String,
    pub name: String,
    pub size: u64,
    // The SHA-256 of each part, in order.
    pub parts: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ChatDoc {
    pub id: String,
    // The note open when it started.
    pub note: Option<String>,
    pub title: String,
    pub ts: i64,
    // The JSON as stored, so that it comes back exactly the same.
    pub turns: String,
}

pub fn sha256(data: &[u8]) -> String {
    Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
}

// Works out the parts of the book's images that don't have them yet.
fn fill_parts(db: &Connection, book: &str, part: usize) -> Result<(), String> {
    let mut stmt = db
        .prepare("SELECT folder, name FROM images AS i WHERE book = ?1 AND NOT EXISTS (SELECT 1 FROM image_parts AS p WHERE p.book = i.book AND p.folder = i.folder AND p.name = i.name)")
        .map_err(err)?;
    let new: Vec<(String, String)> = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    for (folder, name) in new {
        // Locked from reading to saving, so the hashes can't be saved for another image that took the name.
        let tx = if db.is_autocommit() { Some(Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(err)?) } else { None };
        // Gone meanwhile otherwise.
        if let Some(image) = images::open(db, book, &join_rel(&folder, &name))? {
            let mut parts = Vec::new();
            let mut at = 0;
            while at < image.len {
                let end = (at + part as u64).min(image.len);
                parts.push(sha256(&image.read(at, end - 1)?));
                at = end;
            }
            db.execute("INSERT OR IGNORE INTO image_parts (book, folder, name, parts) VALUES (?1, ?2, ?3, ?4)", params![book, folder, name, serde_json::to_string(&parts).map_err(err)?])
                .map_err(err)?;
        }
        if let Some(tx) = tx {
            tx.commit().map_err(err)?;
        }
    }
    Ok(())
}

// The book's content at one moment, or None when there's no such book.
pub fn read(db: &Connection, book: &str, part: usize) -> Result<Option<Content>, String> {
    loop {
        fill_parts(db, book, part)?;
        let tx = if db.is_autocommit() { Some(db.unchecked_transaction().map_err(err)?) } else { None };
        let content = read_now(db, book)?;
        drop(tx);
        // An image added since fill_parts has no parts yet.
        if let Some(content) = content {
            return Ok(content);
        }
    }
}

// Some(None) when there's no such book; None when an image's parts are still to be worked out.
fn read_now(db: &Connection, book: &str) -> Result<Option<Option<Content>>, String> {
    let row = db
        .query_row("SELECT title, color, cover, summary, tags FROM books WHERE id = ?1", [book], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get::<_, String>(4)?)))
        .optional()
        .map_err(err)?;
    let Some((title, color, cover, summary, tags)) = row else { return Ok(Some(None)) };
    let tags = books::parse_tags(&serde_json::from_str(&tags).unwrap_or_default());

    let mut stmt = db.prepare("SELECT path, text FROM entries WHERE book = ?1 ORDER BY path").map_err(err)?;
    let entries = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    let mut stmt = db.prepare("SELECT path FROM image_folders WHERE book = ?1 ORDER BY path").map_err(err)?;
    let folders = stmt.query_map([book], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    let mut stmt = db.prepare("SELECT id, note, title, ts, turns FROM chats WHERE book = ?1 ORDER BY id").map_err(err)?;
    let chats = stmt.query_map([book], |r| Ok(ChatDoc { id: r.get(0)?, note: r.get(1)?, title: r.get(2)?, ts: r.get(3)?, turns: r.get(4)? })).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;

    let mut stmt = db
        .prepare("SELECT folder, name, length(data), parts FROM images LEFT JOIN image_parts USING (book, folder, name) WHERE book = ?1 ORDER BY folder, name")
        .map_err(err)?;
    let mut rows = stmt.query([book]).map_err(err)?;
    let mut images = Vec::new();
    while let Some(r) = rows.next().map_err(err)? {
        let Some(parts) = r.get::<_, Option<String>>(3).map_err(err)? else { return Ok(None) };
        images.push(ImageRef { folder: r.get(0).map_err(err)?, name: r.get(1).map_err(err)?, size: r.get::<_, i64>(2).map_err(err)? as u64, parts: serde_json::from_str(&parts).map_err(err)? });
    }
    Ok(Some(Some(Content { title, color, cover, summary, tags, entries, folders, images, chats })))
}

pub fn hash(c: &Content) -> String {
    sha256(&serde_json::to_vec(c).expect("content is plain data"))
}

// Refuses content that couldn't have come from a book, before any of it is written.
pub fn validate(c: &Content) -> Result<(), String> {
    if let Some(bad) = bad_name(&c.title) {
        return Err(bad);
    }
    for path in c.entries.iter().map(|(path, _)| path).chain(&c.folders) {
        files::check(path)?;
    }
    for i in &c.images {
        let path = join_rel(&i.folder, &i.name);
        files::check(&path)?;
        let hashes = i.parts.iter().all(|p| p.len() == 64 && p.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        if i.name.contains('/') || !hashes || i.size > images::MAX_BYTES as u64 {
            return Err(format!("Invalid image: {path}"));
        }
    }
    Ok(())
}

// The bytes of a part, if any book here has an image with it.
pub fn local_part(db: &Connection, hash: &str, part: usize) -> Result<Option<Vec<u8>>, String> {
    let found: Option<(String, String, String, String)> = db
        .query_row("SELECT book, folder, name, parts FROM image_parts WHERE instr(parts, ?1) LIMIT 1", [hash], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()
        .map_err(err)?;
    let Some((book, folder, name, parts)) = found else { return Ok(None) };
    let parts: Vec<String> = serde_json::from_str(&parts).map_err(err)?;
    let (Some(i), Some(image)) = (parts.iter().position(|p| p == hash), images::open(db, &book, &join_rel(&folder, &name))?) else { return Ok(None) };
    let start = (i * part) as u64;
    if start >= image.len {
        return Ok(None);
    }
    let data = image.read(start, (start + part as u64).min(image.len) - 1)?;
    // The image may have been replaced between the two reads.
    Ok((sha256(&data) == hash).then_some(data))
}

// Whether the book has the image already, at its path and with its bytes.
fn has_image(db: &Connection, book: &str, i: &ImageRef) -> Result<bool, String> {
    let parts: Option<String> =
        db.query_row("SELECT parts FROM image_parts WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, i.folder, i.name], |r| r.get(0)).optional().map_err(err)?;
    Ok(parts.is_some_and(|p| serde_json::from_str::<Vec<String>>(&p).is_ok_and(|p| p == i.parts)))
}

// The parts `replace` will ask for, each once.
pub fn missing(db: &Connection, book: &str, c: &Content) -> Result<Vec<String>, String> {
    let mut parts = BTreeSet::new();
    for i in &c.images {
        if !has_image(db, book, i)? {
            parts.extend(i.parts.iter().cloned());
        }
    }
    Ok(parts.into_iter().collect())
}

// Makes the book's content exactly `c`, creating the book if it isn't here. Where it is in the
// library and whether it's open aren't content, and stay. Runs inside the caller's transaction.
pub fn replace(tx: &Connection, book: &str, c: &Content, part: &dyn Fn(&str) -> Result<Vec<u8>, String>) -> Result<(), String> {
    tx.execute(
        "INSERT INTO books (id, title, color, ts, pos) VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MIN(pos), 0) - 1 FROM books)) ON CONFLICT (id) DO NOTHING",
        params![book, c.title, c.color, books::now_ms()],
    )
    .map_err(err)?;
    tx.execute(
        "UPDATE books SET title = ?2, color = ?3, cover = ?4, summary = ?5, tags = ?6 WHERE id = ?1",
        params![book, c.title, c.color, c.cover, c.summary, serde_json::to_string(&c.tags).map_err(err)?],
    )
    .map_err(err)?;

    for table in ["entries", "image_folders", "chats"] {
        tx.execute(&format!("DELETE FROM {table} WHERE book = ?1"), [book]).map_err(err)?;
    }
    let mut add = tx.prepare("INSERT INTO entries (book, path, text) VALUES (?1, ?2, ?3)").map_err(err)?;
    for (path, text) in &c.entries {
        add.execute(params![book, path, text]).map_err(err)?;
    }
    let mut add = tx.prepare("INSERT INTO image_folders (book, path) VALUES (?1, ?2)").map_err(err)?;
    for path in &c.folders {
        add.execute(params![book, path]).map_err(err)?;
    }
    let mut add = tx.prepare("INSERT INTO chats (book, id, note, title, ts, turns) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").map_err(err)?;
    for chat in &c.chats {
        add.execute(params![book, chat.id, chat.note, chat.title, chat.ts, chat.turns]).map_err(err)?;
    }

    let mut keep = BTreeSet::new();
    for i in &c.images {
        if has_image(tx, book, i)? {
            keep.insert((i.folder.clone(), i.name.clone()));
        }
    }
    // All the others go first, so an image can take the name another had.
    let mut stmt = tx.prepare("SELECT folder, name FROM images WHERE book = ?1").map_err(err)?;
    let here: Vec<(String, String)> = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    for path in here.iter().filter(|p| !keep.contains(p)) {
        tx.execute("DELETE FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, path.0, path.1]).map_err(err)?;
    }
    for i in c.images.iter().filter(|i| !keep.contains(&(i.folder.clone(), i.name.clone()))) {
        add_image(tx, book, i, part)?;
    }
    Ok(())
}

// Written a part at a time, so a big video is never all in memory.
fn add_image(tx: &Connection, book: &str, i: &ImageRef, part: &dyn Fn(&str) -> Result<Vec<u8>, String>) -> Result<(), String> {
    let wrong = || format!("\"{}\" didn't arrive complete", i.name);
    tx.execute("INSERT INTO images (book, folder, name, data) VALUES (?1, ?2, ?3, zeroblob(?4))", params![book, i.folder, i.name, i.size as i64]).map_err(err)?;
    let mut blob = tx.blob_open(rusqlite::MAIN_DB, "images", "data", tx.last_insert_rowid(), false).map_err(err)?;
    let mut at = 0;
    for p in &i.parts {
        let data = part(p)?;
        if at + data.len() > blob.len() {
            return Err(wrong());
        }
        blob.write_all_at(&data, at).map_err(err)?;
        at += data.len();
    }
    if at != blob.len() {
        return Err(wrong());
    }
    drop(blob);
    tx.execute("INSERT INTO image_parts (book, folder, name, parts) VALUES (?1, ?2, ?3, ?4)", params![book, i.folder, i.name, serde_json::to_string(&i.parts).map_err(err)?]).map_err(err)?;
    Ok(())
}

// Duplicates a book under another title, beside the original's section; returns the copy's id.
// Runs inside the caller's transaction.
pub fn copy(tx: &Connection, book: &str, title: &str) -> Result<String, String> {
    let id = books::create(tx, title, None)?;
    tx.execute(
        "UPDATE books SET (color, cover, summary, tags, section, synced) = (SELECT color, cover, summary, tags, section, synced FROM books WHERE id = ?2) WHERE id = ?1",
        [&id, book],
    )
    .map_err(err)?;
    // In this order, since the parts refer to the images.
    for (table, columns) in [("entries", "path, text"), ("image_folders", "path"), ("images", "folder, name, data"), ("image_parts", "folder, name, parts")] {
        tx.execute(&format!("INSERT INTO {table} (book, {columns}) SELECT ?1, {columns} FROM {table} WHERE book = ?2"), [&id, book]).map_err(err)?;
    }
    // A chat's id is unique across the library.
    tx.execute("INSERT INTO chats (id, book, note, title, ts, turns) SELECT lower(hex(randomblob(16))), ?1, note, title, ts, turns FROM chats WHERE book = ?2", [&id, book]).map_err(err)?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chats;
    use crate::files::tests::test_db;
    use serde_json::json;

    const P: usize = 4;

    // Book "b" with some of everything.
    fn full_db() -> Connection {
        let db = test_db();
        files::create_note(&db, "b", "Part 1/One.md", "first").unwrap();
        files::create_note(&db, "b", "Two.md", "![[Maps/a.png]]").unwrap();
        files::create_entry(&db, "b", "", true).unwrap();
        books::set_tags(&db, "b", &[Tag { name: "Hero".into(), color: "#30a46c".into() }]).unwrap();
        images::add(&db, "b", "Maps", "a.png", b"0123456789").unwrap();
        images::add_folder(&db, "b", "Empty").unwrap();
        books::set_cover(&db, "b", Some("Maps/a.png")).unwrap();
        chats::save(&db, Some("b"), "c1", Some("Two.md"), "Chat", &json!([{ "role": "user", "text": "hi" }])).unwrap();
        db
    }

    fn content(db: &Connection) -> Content {
        read(db, "b", P).unwrap().unwrap()
    }

    // Serves parts of these files.
    fn parts_of<'a>(files: &'a [&'a [u8]]) -> impl Fn(&str) -> Result<Vec<u8>, String> + 'a {
        |hash| files.iter().flat_map(|f| f.chunks(P)).find(|c| sha256(c) == hash).map(|c| c.to_vec()).ok_or("no such part".into())
    }

    #[test]
    fn round_trip() {
        let (from, to) = (full_db(), test_db());
        let c = content(&from);
        assert_eq!(c.images[0].parts.len(), 3);
        assert_eq!(c.entries.len(), 4);
        validate(&c).unwrap();
        assert_eq!(missing(&to, "b", &c).unwrap().len(), 3);
        replace(&to, "b", &c, &parts_of(&[b"0123456789"])).unwrap();
        assert_eq!(content(&to), c);
        assert_eq!(hash(&content(&to)), hash(&c));
        assert_eq!(images::get(&to, "b", "Maps/a.png").unwrap().unwrap(), b"0123456789");
        books::remove(&to, "b").unwrap();
        replace(&to, "b", &c, &parts_of(&[b"0123456789"])).unwrap();
        assert_eq!(content(&to), c, "a book that isn't here is made");
        assert_eq!(chats::list(&to, Some("b")).unwrap()[0].note.as_deref(), Some("Two.md"));
        assert_eq!(read(&to, "nope", P).unwrap(), None);
        assert_eq!(local_part(&to, &sha256(b"89"), P).unwrap().unwrap(), b"89");
        assert_eq!(local_part(&to, &sha256(b"xx"), P).unwrap(), None);
    }

    #[test]
    fn opening_is_not_a_change() {
        let db = &full_db();
        let before = hash(&content(db));
        books::set_open(db, "b", true).unwrap();
        let section = books::create_section(db, "Shelf").unwrap();
        books::reorder(db, Some(&section), &["b".into()]).unwrap();
        assert_eq!(hash(&content(db)), before);
        let mut seen = vec![before];
        books::rename(db, "b", "Other").unwrap();
        seen.push(hash(&content(db)));
        files::write(db, "b", "Two.md", "changed").unwrap();
        seen.push(hash(&content(db)));
        chats::save(db, Some("b"), "c2", None, "New", &json!([])).unwrap();
        seen.push(hash(&content(db)));
        assert_eq!(seen.iter().collect::<BTreeSet<_>>().len(), 4);
    }

    #[test]
    fn swapped_names() {
        let db = &test_db();
        images::add(db, "b", "", "a.png", b"aaaaaa").unwrap();
        images::add(db, "b", "", "b.png", b"bbbbbb").unwrap();
        for name in ["a.png", "b.png"] {
            images::thumb(db, "b", name).unwrap();
        }
        let mut c = content(db);
        c.images[0].name = "b.png".into();
        c.images[1].name = "a.png".into();
        c.images.reverse();
        replace(db, "b", &c, &parts_of(&[b"aaaaaa", b"bbbbbb"])).unwrap();
        assert_eq!(images::get(db, "b", "a.png").unwrap().unwrap(), b"bbbbbb");
        assert_eq!(images::get(db, "b", "b.png").unwrap().unwrap(), b"aaaaaa");
        assert_eq!(db.query_row("SELECT count(*) FROM thumbs", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(content(db), c);
    }

    #[test]
    fn readded_name() {
        let db = &full_db();
        let before = content(db);
        images::remove(db, "b", "Maps/a.png").unwrap();
        images::add(db, "b", "Maps", "a.png", b"other").unwrap();
        assert_ne!(content(db).images[0].parts, before.images[0].parts);
    }

    #[test]
    fn unchanged_images_are_kept() {
        let db = &full_db();
        let mut c = content(db);
        c.summary = "New".into();
        assert!(missing(db, "b", &c).unwrap().is_empty());
        replace(db, "b", &c, &|_| panic!("asked for a part it has")).unwrap();
        assert_eq!(content(db), c);
    }

    #[test]
    fn bad_documents_are_refused() {
        let good = content(&full_db());
        let bad = |change: &dyn Fn(&mut Content)| {
            let mut c = good.clone();
            change(&mut c);
            assert!(validate(&c).is_err());
        };
        bad(&|c| c.title = "a/b".into());
        bad(&|c| c.entries[0].0 = "../x".into());
        bad(&|c| c.folders[0] = "a//b".into());
        bad(&|c| c.images[0].folder = "a//b".into());
        bad(&|c| c.images[0].name = "x/y.png".into());
        bad(&|c| c.images[0].parts[0] = "../../secret".into());
        bad(&|c| c.images[0].size = 1_000_000_001);
    }

    #[test]
    fn short_parts_fail() {
        let c = content(&full_db());
        for size in [9, 11] {
            let mut c = c.clone();
            c.images[0].size = size;
            assert!(replace(&test_db(), "b", &c, &parts_of(&[b"0123456789"])).is_err());
        }
    }

    #[test]
    fn copy_has_everything() {
        let db = &full_db();
        let before = content(db);
        let id = copy(db, "b", "Book (from Desktop)").unwrap();
        let mut c = read(db, &id, P).unwrap().unwrap();
        assert_eq!(c.title, "Book (from Desktop)");
        c.title = before.title.clone();
        assert_ne!(c.chats[0].id, before.chats[0].id, "ids are unique across the library");
        c.chats[0].id = before.chats[0].id.clone();
        assert_eq!(c, before);
        assert_eq!(images::get(db, &id, "Maps/a.png").unwrap().unwrap(), b"0123456789");
        assert_eq!(content(db), before);
    }
}
