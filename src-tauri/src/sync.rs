// Keeps the library in step with the sync service. Each book is a document there; comparing it, and
// the book here, with what this device last synced tells who changed it. The rules are in `decide`
// and `resolve`: nothing is overwritten that wasn't synced first, and only a document that says so
// deletes a book.

use crate::book_doc::{self, Content};
use crate::books;
use crate::files::err;
use crate::library_doc::{self, Library};
use crate::sync_remote::{Remote, KEY_REFUSED, OFFLINE};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::any::Any;
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::Path;

const FORMAT: u32 = 1;
// The id of the arrangement's document; books' ids are 16 hex digits.
const LIBRARY: &str = "library";
// How often a book is decided again when it changes, here or there, during its sync.
const ATTEMPTS: usize = 3;

#[derive(Serialize, Deserialize)]
struct Doc {
    format: u32,
    // The device that wrote it.
    device: String,
    deleted: bool,
    book: Option<Content>,
}

#[derive(Serialize, Deserialize)]
struct LibraryDoc {
    format: u32,
    library: Library,
}

// What a pass needs from the app.
pub trait Host {
    // Claims a book for replacing it: None while it's open in a window, and it can't be opened
    // until the claim is dropped.
    fn claim(&self, book: &str) -> Option<Box<dyn Any>>;
    fn progress(&self, done: usize, total: usize);
    fn cancelled(&self) -> bool;
}

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Full,
    // Changes nothing here, for finishing up as the app quits.
    SendOnly,
}

// A book that's open here and has a newer version on the service.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Waiting {
    pub book: String,
    // The device the newer version is from.
    pub device: String,
    // It was edited here too, so updating will leave two books.
    pub changed: bool,
}

#[derive(Default, Debug)]
pub struct Report {
    pub waiting: Vec<Waiting>,
    // One per book that couldn't be synced.
    pub errors: Vec<String>,
}

// What to do with a book, before looking at its document.
#[derive(Debug, PartialEq)]
enum Step {
    Nothing,
    // It's gone on both sides.
    Forget,
    // Replacing this version (None: there's no document).
    Send(Option<String>),
    SendDeleted(String),
    Fetch,
}

// `local` is the hash of the book here (None: no book), `base` the version and hash last synced
// (an empty hash: deleted) and `remote` the service's version now.
fn decide(local: Option<&str>, base: Option<(&str, &str)>, remote: Option<&str>) -> Step {
    match (remote, base) {
        // A missing document is no reason to delete anything.
        (None, _) if local.is_some() => Step::Send(None),
        (None, _) => Step::Forget,
        (Some(remote), Some((version, hash))) if remote == version => match local {
            Some(local) if local == hash => Step::Nothing,
            Some(_) => Step::Send(Some(remote.into())),
            None if hash.is_empty() => Step::Nothing,
            None => Step::SendDeleted(remote.into()),
        },
        (Some(_), _) => Step::Fetch,
    }
}

// What to do with a book whose document is new to this device.
#[derive(Debug, PartialEq)]
enum Fetched {
    // Both sides are the same: just note it.
    Record,
    DeleteHere,
    Send,
    Receive,
    // Both changed: the book here becomes a copy, then the document is received.
    CopyAndReceive,
}

// `doc` is the hash of the document's book (None: it says the book was deleted).
fn resolve(local: Option<&str>, base: Option<&str>, doc: Option<&str>) -> Fetched {
    let unchanged = local == base;
    match (doc, local) {
        (None, None) => Fetched::Record,
        (None, Some(_)) if unchanged => Fetched::DeleteHere,
        (None, Some(_)) => Fetched::Send,
        (Some(doc), Some(local)) if doc == local => Fetched::Record,
        (Some(_), None) => Fetched::Receive,
        (Some(_), Some(_)) if unchanged => Fetched::Receive,
        (Some(_), Some(_)) => Fetched::CopyAndReceive,
    }
}

fn immediate(db: &Connection) -> Result<Transaction<'_>, String> {
    Transaction::new_unchecked(db, TransactionBehavior::Immediate).map_err(err)
}

pub fn state(db: &Connection, key: &str) -> Result<Option<String>, String> {
    db.query_row("SELECT value FROM sync_state WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(err)
}

pub fn set_state(db: &Connection, key: &str, value: &str) -> Result<(), String> {
    db.execute("INSERT OR REPLACE INTO sync_state (key, value) VALUES (?1, ?2)", [key, value]).map_err(err)?;
    Ok(())
}

// Notes what a book was when this device and the service last agreed, which settles anything sent.
fn record(db: &Connection, book: &str, version: &str, hash: &str) -> Result<(), String> {
    db.execute("INSERT OR REPLACE INTO sync_books (book, version, hash) VALUES (?1, ?2, ?3)", [book, version, hash]).map_err(err)?;
    db.execute("DELETE FROM sync_sending WHERE book = ?1", [book]).map_err(err)?;
    Ok(())
}

fn ids(db: &Connection, sql: &str) -> Result<HashSet<String>, String> {
    let mut stmt = db.prepare(sql).map_err(err)?;
    let ids = stmt.query_map([], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err);
    ids
}

// How a try at syncing a book went.
enum Outcome {
    Done,
    // It changed meanwhile, here or there.
    Again,
}

struct Pass<'a> {
    db: &'a Connection,
    remote: &'a dyn Remote,
    host: &'a dyn Host,
    // Holds downloaded parts until their book is complete, so an interrupted pass can carry on.
    cache: &'a Path,
    device: &'a str,
    mode: Mode,
    part: usize,
    report: Report,
    // Books that weren't here before this pass.
    received: HashSet<String>,
}

// Syncs every book and then the library's arrangement, or just the book `only`. `cache` is a folder
// for downloads and `part` is book_doc::PART. Fails when nothing can be synced at all.
#[allow(clippy::too_many_arguments)]
pub fn run(db: &Connection, remote: &dyn Remote, host: &dyn Host, cache: &Path, address: &str, device: &str, mode: Mode, only: Option<&str>, part: usize) -> Result<Report, String> {
    // What was synced with one service says nothing about another.
    if state(db, "address")?.as_deref() != Some(address) {
        let tx = immediate(db)?;
        tx.execute_batch("DELETE FROM sync_books; DELETE FROM sync_parts; DELETE FROM sync_sending; DELETE FROM sync_state;").map_err(err)?;
        set_state(&tx, "address", address)?;
        tx.commit().map_err(err)?;
    }
    let versions = remote.list()?;
    // A service without documents may have been emptied, images included.
    if versions.is_empty() {
        db.execute("DELETE FROM sync_parts", []).map_err(err)?;
    }
    let mut all: BTreeSet<String> = versions.keys().cloned().collect();
    all.extend(ids(db, "SELECT id FROM books UNION SELECT book FROM sync_books")?);
    // An id is also part of the address the book's images are shown from.
    all.retain(|id| id != LIBRARY && !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') && only.is_none_or(|o| o == id));

    let mut pass = Pass { db, remote, host, cache, device, mode, part, report: Report::default(), received: HashSet::new() };
    for (i, id) in all.iter().enumerate() {
        if host.cancelled() {
            return Ok(pass.report);
        }
        host.progress(i, all.len());
        if let Err(e) = pass.sync_book(id, versions.get(id).cloned()) {
            pass.failed(books::title(db, id).ok(), e)?;
        }
    }
    if only.is_none() && !host.cancelled() {
        if let Err(e) = pass.sync_library() {
            pass.failed(None, e)?;
        }
    }
    host.progress(all.len(), all.len());
    Ok(pass.report)
}

impl Pass<'_> {
    // Notes an error and lets the pass go on, unless everything after it would fail the same way.
    fn failed(&mut self, title: Option<String>, e: String) -> Result<(), String> {
        if e == OFFLINE || e == KEY_REFUSED {
            return Err(e);
        }
        // Stopping interrupts a book; that isn't a problem with it.
        if !self.host.cancelled() {
            // Some errors name the book themselves.
            let title = title.map(|t| format!("\"{t}\"")).filter(|t| !e.starts_with(t));
            self.report.errors.push(title.map_or(e.clone(), |t| format!("{t}: {e}")));
        }
        Ok(())
    }

    fn sync_book(&mut self, id: &str, mut version: Option<String>) -> Result<(), String> {
        for attempt in 0..ATTEMPTS {
            if attempt > 0 {
                version = self.remote.get_doc(id)?.map(|(version, _)| version);
            }
            if let Outcome::Done = self.try_book(id, version.as_deref())? {
                return Ok(());
            }
        }
        Err("It kept changing while it synced. It will be tried again next time.".into())
    }

    fn try_book(&mut self, id: &str, version: Option<&str>) -> Result<Outcome, String> {
        let content = book_doc::read(self.db, id, self.part)?;
        let local = content.as_ref().map(book_doc::hash);
        let base: Option<(String, String)> =
            self.db.query_row("SELECT version, hash FROM sync_books WHERE book = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(err)?;
        match decide(local.as_deref(), base.as_ref().map(|(v, h)| (v.as_str(), h.as_str())), version) {
            Step::Nothing => return Ok(Outcome::Done),
            Step::Forget => {
                self.db.execute("DELETE FROM sync_books WHERE book = ?1", [id]).map_err(err)?;
                return Ok(Outcome::Done);
            }
            Step::Send(over) => return self.send(id, content, over.as_deref()),
            Step::SendDeleted(over) => return self.send(id, None, Some(&over)),
            Step::Fetch => {}
        }

        let Some((version, body)) = self.remote.get_doc(id)? else { return Ok(Outcome::Again) };
        let doc = parse_doc(id, &body)?;
        let theirs = doc.book.as_ref().map(book_doc::hash);
        // It's what this device sent last, though the answer didn't arrive: nobody else's change.
        let sent: Option<String> = self.db.query_row("SELECT hash FROM sync_sending WHERE book = ?1", [id], |r| r.get(0)).optional().map_err(err)?;
        if sent.as_deref() == Some(theirs.as_deref().unwrap_or("")) {
            record(self.db, id, &version, theirs.as_deref().unwrap_or(""))?;
            return Ok(Outcome::Again);
        }
        let known = base.as_ref().map(|(_, h)| h.as_str()).filter(|h| !h.is_empty());
        let what = resolve(local.as_deref(), known, theirs.as_deref());
        match what {
            Fetched::Record => {
                record(self.db, id, &version, theirs.as_deref().unwrap_or(""))?;
                Ok(Outcome::Done)
            }
            Fetched::Send => self.send(id, content, Some(&version)),
            _ if self.mode == Mode::SendOnly => Ok(Outcome::Done),
            Fetched::DeleteHere => {
                // Open: it's deleted by the sync after it's closed.
                let Some(_claim) = self.host.claim(id) else { return Ok(Outcome::Done) };
                let tx = immediate(self.db)?;
                if self.hash_now(&tx, id)? != local {
                    return Ok(Outcome::Again);
                }
                books::remove(&tx, id)?;
                record(&tx, id, &version, "")?;
                self.check_running()?;
                tx.commit().map_err(err)?;
                Ok(Outcome::Done)
            }
            Fetched::Receive | Fetched::CopyAndReceive => {
                let theirs = doc.book.expect("a deleted book isn't received");
                self.receive(id, &theirs, &version, &doc.device, local, what == Fetched::CopyAndReceive)
            }
        }
    }

    fn hash_now(&self, tx: &Connection, id: &str) -> Result<Option<String>, String> {
        Ok(book_doc::read(tx, id, self.part)?.as_ref().map(book_doc::hash))
    }

    // Sends the book (None: that it was deleted), its parts first so that a document never names
    // parts the service doesn't have.
    fn send(&self, id: &str, content: Option<Content>, over: Option<&str>) -> Result<Outcome, String> {
        for part in content.iter().flat_map(|c| &c.images).flat_map(|i| &i.parts) {
            let known: Option<i64> = self.db.query_row("SELECT 1 FROM sync_parts WHERE hash = ?1", [part], |r| r.get(0)).optional().map_err(err)?;
            if known.is_some() {
                continue;
            }
            self.check_running()?;
            if !self.remote.has_blob(part)? {
                let Some(data) = book_doc::local_part(self.db, part, self.part)? else { return Ok(Outcome::Again) };
                self.remote.put_blob(part, data)?;
            }
            self.db.execute("INSERT OR IGNORE INTO sync_parts (hash) VALUES (?1)", [part]).map_err(err)?;
        }
        let hash = content.as_ref().map(book_doc::hash).unwrap_or_default();
        let doc = Doc { format: FORMAT, device: self.device.into(), deleted: content.is_none(), book: content };
        self.db.execute("INSERT OR REPLACE INTO sync_sending (book, hash) VALUES (?1, ?2)", [id, &hash]).map_err(err)?;
        match self.remote.put_doc(id, &serde_json::to_vec(&doc).map_err(err)?, over)? {
            Some(version) => {
                record(self.db, id, &version, &hash)?;
                Ok(Outcome::Done)
            }
            None => {
                self.db.execute("DELETE FROM sync_sending WHERE book = ?1", [id]).map_err(err)?;
                Ok(Outcome::Again)
            }
        }
    }

    // Once the app quits, another copy of it may have been started and be showing the book, which
    // this one's claims don't cover: nothing may be changed here anymore.
    fn check_running(&self) -> Result<(), String> {
        if self.host.cancelled() { Err("Stopped".into()) } else { Ok(()) }
    }

    // Replaces the book here, which was `local` when that was decided, by `theirs`; with `copy`,
    // what it was is kept as another book.
    fn receive(&mut self, id: &str, theirs: &Content, version: &str, from: &str, local: Option<String>, copy: bool) -> Result<Outcome, String> {
        let waiting = Waiting { book: id.into(), device: from.into(), changed: copy };
        // Don't download for a book that's open; it's claimed only once everything is here.
        if self.host.claim(id).is_none() {
            self.report.waiting.push(waiting);
            return Ok(Outcome::Done);
        }
        fs::create_dir_all(self.cache).map_err(err)?;
        let parts = book_doc::missing(self.db, id, theirs)?;
        for part in &parts {
            self.fetch_part(part)?;
        }

        let Some(_claim) = self.host.claim(id) else {
            self.report.waiting.push(waiting);
            return Ok(Outcome::Done);
        };
        let tx = immediate(self.db)?;
        if self.hash_now(&tx, id)? != local {
            return Ok(Outcome::Again);
        }
        if copy {
            book_doc::copy(&tx, id, &format!("{} (from {})", books::title(&tx, id)?, self.device))?;
        }
        book_doc::replace(&tx, id, theirs, &|part| fs::read(self.cache.join(part)).map_err(err))?;
        let hash = book_doc::hash(theirs);
        if self.hash_now(&tx, id)?.as_ref() != Some(&hash) {
            return Err("It didn't arrive intact, so it was left as it was.".into());
        }
        record(&tx, id, version, &hash)?;
        for part in theirs.images.iter().flat_map(|i| &i.parts) {
            tx.execute("INSERT OR IGNORE INTO sync_parts (hash) VALUES (?1)", [part]).map_err(err)?;
        }
        // Last, as writing a big book takes a while.
        self.check_running()?;
        tx.commit().map_err(err)?;
        if local.is_none() {
            self.received.insert(id.into());
        }
        for part in &parts {
            let _ = fs::remove_file(self.cache.join(part));
        }
        Ok(Outcome::Done)
    }

    // Puts a part in the cache, from an image here if one has it.
    fn fetch_part(&self, hash: &str) -> Result<(), String> {
        let file = self.cache.join(hash);
        if fs::read(&file).is_ok_and(|data| book_doc::sha256(&data) == hash) {
            return Ok(());
        }
        self.check_running()?;
        let data = match book_doc::local_part(self.db, hash, self.part)? {
            Some(data) => data,
            None => self.remote.get_blob(hash)?,
        };
        if book_doc::sha256(&data) != hash {
            return Err("An image arrived damaged. It will be tried again next time.".into());
        }
        fs::write(&file, data).map_err(err)
    }

    fn sync_library(&self) -> Result<(), String> {
        for _ in 0..ATTEMPTS {
            let remote = match self.remote.get_doc(LIBRARY)? {
                Some((version, body)) => {
                    check_format("The library's arrangement", &body)?;
                    Some((version, serde_json::from_slice::<LibraryDoc>(&body).map_err(err)?.library))
                }
                None => None,
            };
            let tx = immediate(self.db)?;
            let local = library_doc::read(&tx)?;
            let base: Option<Library> = state(&tx, LIBRARY)?.and_then(|s| serde_json::from_str(&s).ok());
            let gone = ids(&tx, "SELECT book FROM sync_books WHERE hash = ''")?;
            let empty = Library::default();
            let theirs = remote.as_ref().map(|(_, l)| l);
            // Without a document there is nothing to compare the last sync with.
            let base = base.filter(|_| theirs.is_some());
            let new = library_doc::combine(base.as_ref(), &local, theirs.unwrap_or(&empty), &self.received, &gone);
            let synced = |db: &Connection| set_state(db, LIBRARY, &serde_json::to_string(&new).map_err(err)?);
            if self.mode == Mode::Full {
                library_doc::apply(&tx, &new)?;
                if theirs == Some(&new) {
                    synced(&tx)?;
                }
                self.check_running()?;
            }
            tx.commit().map_err(err)?;
            if theirs == Some(&new) {
                return Ok(());
            }
            let body = serde_json::to_vec(&LibraryDoc { format: FORMAT, library: new.clone() }).map_err(err)?;
            if self.remote.put_doc(LIBRARY, &body, remote.as_ref().map(|(v, _)| v.as_str()))?.is_some() {
                // When only sending, `new` wasn't applied here, so it isn't what this device has.
                return if self.mode == Mode::Full { synced(self.db) } else { Ok(()) };
            }
        }
        Err("The library's arrangement kept changing while it synced. It will be tried again next time.".into())
    }
}

// Refuses documents this version may not understand. `name` is used when they don't have a title.
fn check_format(name: &str, body: &[u8]) -> Result<(), String> {
    let json: serde_json::Value = serde_json::from_slice(body).map_err(err)?;
    match json["format"].as_u64() {
        Some(f) if f == FORMAT as u64 => Ok(()),
        Some(f) if f > FORMAT as u64 => {
            let name = json["book"]["title"].as_str().unwrap_or(name);
            Err(format!("\"{name}\" was saved by a newer version of the app. Update the app to sync it."))
        }
        _ => Err(format!("\"{name}\" isn't something this app saved.")),
    }
}

fn parse_doc(id: &str, body: &[u8]) -> Result<Doc, String> {
    check_format(id, body)?;
    let doc: Doc = serde_json::from_slice(body).map_err(err)?;
    if doc.deleted != doc.book.is_none() {
        return Err(format!("\"{id}\" isn't something this app saved."));
    }
    if let Some(book) = &doc.book {
        book_doc::validate(book)?;
    }
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{files, images};
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    const P: usize = 4;

    #[derive(Default)]
    struct FakeRemote {
        docs: RefCell<BTreeMap<String, (String, Vec<u8>)>>,
        blobs: RefCell<BTreeMap<String, Vec<u8>>>,
        versions: Cell<u32>,
        puts: Cell<usize>,
        gets: Cell<usize>,
        writes: Cell<usize>,
        // Fails put_blob or get_blob once this many have worked.
        put_limit: Cell<Option<usize>>,
        get_limit: Cell<Option<usize>>,
        list_fails: Cell<bool>,
        // The next put_doc works, but its answer doesn't arrive.
        lose_answer: Cell<bool>,
        // Another device's document, which gets in just before the next put_doc.
        race: RefCell<Option<(String, serde_json::Value)>>,
    }

    impl Remote for FakeRemote {
        fn list(&self) -> Result<BTreeMap<String, String>, String> {
            if self.list_fails.get() {
                return Err(OFFLINE.into());
            }
            Ok(self.docs.borrow().iter().map(|(id, (v, _))| (id.clone(), v.clone())).collect())
        }
        fn get_doc(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String> {
            Ok(self.docs.borrow().get(id).cloned())
        }
        fn put_doc(&self, id: &str, body: &[u8], base: Option<&str>) -> Result<Option<String>, String> {
            if let Some((id, body)) = self.race.take() {
                self.set_doc(&id, "raced", body);
            }
            if self.docs.borrow().get(id).map(|d| d.0.as_str()) != base {
                return Ok(None);
            }
            self.writes.set(self.writes.get() + 1);
            self.versions.set(self.versions.get() + 1);
            let version = format!("v{}", self.versions.get());
            self.docs.borrow_mut().insert(id.into(), (version.clone(), body.to_vec()));
            if self.lose_answer.take() {
                return Err(OFFLINE.into());
            }
            Ok(Some(version))
        }
        fn has_blob(&self, hash: &str) -> Result<bool, String> {
            Ok(self.blobs.borrow().contains_key(hash))
        }
        fn put_blob(&self, hash: &str, data: Vec<u8>) -> Result<(), String> {
            if self.put_limit.get() == Some(self.puts.get()) {
                return Err("broken".into());
            }
            self.puts.set(self.puts.get() + 1);
            self.blobs.borrow_mut().insert(hash.into(), data);
            Ok(())
        }
        fn get_blob(&self, hash: &str) -> Result<Vec<u8>, String> {
            if self.get_limit.get() == Some(self.gets.get()) {
                return Err("broken".into());
            }
            self.gets.set(self.gets.get() + 1);
            self.blobs.borrow().get(hash).cloned().ok_or("no such blob".into())
        }
    }

    impl FakeRemote {
        fn calls(&self) -> (usize, usize, usize) {
            (self.writes.get(), self.puts.get(), self.gets.get())
        }
        fn deleted(&self, id: &str) -> bool {
            serde_json::from_slice::<Doc>(&self.docs.borrow()[id].1).unwrap().deleted
        }
        fn set_doc(&self, id: &str, version: &str, body: serde_json::Value) {
            self.docs.borrow_mut().insert(id.into(), (version.into(), body.to_string().into_bytes()));
        }
    }

    // A computer: its library and which books are open.
    struct Device {
        name: &'static str,
        db: Connection,
        open: RefCell<HashSet<String>>,
        // Renames the next book claimed, as if from the library: that's after it was compared, and
        // before anything is downloaded.
        rename: Cell<Option<&'static str>>,
        // The app quits when a book is next claimed for the `n`th time.
        quit_at_claim: Cell<Option<usize>>,
        quit: Cell<bool>,
        cache: PathBuf,
    }

    impl Host for Device {
        fn claim(&self, book: &str) -> Option<Box<dyn Any>> {
            match self.quit_at_claim.get() {
                Some(1) => self.quit.set(true),
                Some(n) => self.quit_at_claim.set(Some(n - 1)),
                None => {}
            }
            if let Some(title) = self.rename.take() {
                books::rename(&self.db, book, title).unwrap();
            }
            (!self.open.borrow().contains(book)).then(|| Box::new(()) as Box<dyn Any>)
        }
        fn progress(&self, _: usize, _: usize) {}
        fn cancelled(&self) -> bool {
            self.quit.get()
        }
    }

    impl Drop for Device {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.cache);
        }
    }

    impl Device {
        fn new(name: &'static str) -> Device {
            let db = books::open_db(Path::new(":memory:")).unwrap();
            let cache = std::env::temp_dir().join(format!("sync-{:016x}", books::random(u64::MAX)));
            Device { name, db, open: RefCell::default(), rename: Cell::default(), quit_at_claim: Cell::default(), quit: Cell::default(), cache }
        }
        fn try_sync(&self, remote: &FakeRemote, address: &str, mode: Mode, only: Option<&str>) -> Result<Report, String> {
            run(&self.db, remote, self, &self.cache, address, self.name, mode, only, P)
        }
        fn sync(&self, remote: &FakeRemote) -> Report {
            let r = self.try_sync(remote, "one", Mode::Full, None).unwrap();
            assert!(r.errors.is_empty(), "{:?}", r.errors);
            r
        }
        // A book with a note and an image; its id.
        fn add(&self, title: &str) -> String {
            let id = books::create(&self.db, title, None).unwrap();
            files::create_note(&self.db, &id, "Note.md", "start").unwrap();
            images::add(&self.db, &id, "", "a.png", title.as_bytes()).unwrap();
            id
        }
        fn write(&self, id: &str, text: &str) {
            files::write(&self.db, id, "Note.md", text).unwrap();
        }
        fn text(&self, id: &str) -> Option<String> {
            files::read(&self.db, id, "Note.md").ok()
        }
        fn hash(&self, id: &str) -> Option<String> {
            book_doc::read(&self.db, id, P).unwrap().as_ref().map(book_doc::hash)
        }
        // Every book's title and note.
        fn all(&self) -> Vec<(String, String)> {
            let mut all: Vec<_> = books::list(&self.db).unwrap().into_iter().map(|b| (b.title, self.text(&b.id).unwrap())).collect();
            all.sort();
            all
        }
    }

    // Two devices holding the same synced book.
    fn pair(remote: &FakeRemote) -> (Device, Device, String) {
        let (a, b) = (Device::new("A"), Device::new("B"));
        let id = a.add("Book");
        a.sync(remote);
        b.sync(remote);
        assert_eq!(b.text(&id).as_deref(), Some("start"));
        (a, b, id)
    }
    fn is(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(t, n)| (t.to_string(), n.to_string())).collect()
    }

    // --- The first table: what the version alone tells ---

    #[test]
    fn a_new_book_is_sent() {
        let (remote, a) = (FakeRemote::default(), Device::new("A"));
        let id = a.add("Book");
        a.sync(&remote);
        assert!(!remote.deleted(&id));
        assert_eq!(remote.blobs.borrow().len(), 1);
    }

    #[test]
    fn a_missing_document_deletes_nothing() {
        let remote = FakeRemote::default();
        let (a, _, id) = pair(&remote);
        remote.docs.borrow_mut().clear();
        remote.blobs.borrow_mut().clear();
        a.sync(&remote);
        assert!(a.text(&id).is_some());
        assert!(remote.docs.borrow().contains_key(&id), "it is sent again");
        assert_eq!(remote.blobs.borrow().len(), 1, "with its image");
    }

    #[test]
    fn a_book_missing_on_both_sides_is_forgotten() {
        let remote = FakeRemote::default();
        let (a, _, id) = pair(&remote);
        remote.docs.borrow_mut().clear();
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        assert!(!remote.docs.borrow().contains_key(&id));
        assert!(ids(&a.db, "SELECT book FROM sync_books").unwrap().is_empty());
    }

    #[test]
    fn second_pass_does_nothing() {
        let remote = FakeRemote::default();
        let (a, b, _) = pair(&remote);
        let before = remote.calls();
        a.sync(&remote);
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(remote.calls(), before);
    }

    #[test]
    fn changes_travel_both_ways() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "from a");
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(b.text(&id).as_deref(), Some("from a"));
        b.write(&id, "from b");
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(a.all(), is(&[("Book", "from b")]));
        assert_eq!(remote.puts.get(), 1, "the image went once");
    }

    #[test]
    fn deleting_travels() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        assert!(remote.deleted(&id));
        b.sync(&remote);
        assert!(b.all().is_empty());
        let before = remote.calls();
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(remote.calls(), before, "and stays deleted");
    }

    // --- The second table: the document is new to this device ---

    #[test]
    fn deleted_there_and_never_here_is_noted() {
        let remote = FakeRemote::default();
        let (a, _, id) = pair(&remote);
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        let c = Device::new("C");
        c.sync(&remote);
        assert!(c.all().is_empty());
        assert!(ids(&c.db, "SELECT book FROM sync_books WHERE hash = ''").unwrap().contains(&id));
    }

    #[test]
    fn deleted_there_but_changed_here_is_sent_again() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        b.write(&id, "more");
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(a.all(), is(&[("Book", "more")]));
        assert_eq!(b.all(), a.all());
    }

    #[test]
    fn deleted_here_but_changed_there_comes_back() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "more");
        a.sync(&remote);
        books::remove(&b.db, &id).unwrap();
        b.sync(&remote);
        assert_eq!(b.all(), is(&[("Book", "more")]));
    }

    #[test]
    fn the_same_change_on_both_is_one_book() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "same");
        b.write(&id, "same");
        a.sync(&remote);
        let before = remote.writes.get();
        b.sync(&remote);
        assert_eq!(b.all(), is(&[("Book", "same")]));
        assert_eq!(remote.writes.get(), before);
    }

    #[test]
    fn changed_on_both_keeps_both() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "from a");
        b.write(&id, "from b");
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(b.text(&id).as_deref(), Some("from a"));
        assert_eq!(b.all(), is(&[("Book", "from a"), ("Book (from B)", "from b")]));
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(a.all(), b.all());
        for book in books::list(&a.db).unwrap() {
            assert_eq!(a.hash(&book.id), b.hash(&book.id));
        }
    }

    // --- Whole libraries ---

    #[test]
    fn empty_computer_receives_everything() {
        let (remote, a, b) = (FakeRemote::default(), Device::new("A"), Device::new("B"));
        let ids: Vec<_> = ["One", "Two", "Three"].map(|t| a.add(t)).into();
        let shelf = books::create_section(&a.db, "Shelf").unwrap();
        books::reorder(&a.db, Some(&shelf), &ids[..2]).unwrap();
        let before = library_doc::read(&a.db).unwrap();
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(library_doc::read(&b.db).unwrap(), before);
        a.sync(&remote);
        assert_eq!(library_doc::read(&a.db).unwrap(), before);
        assert_eq!(a.all(), b.all());
        assert_eq!(a.all().len(), 3);
        for id in &ids {
            assert_eq!(a.hash(id), b.hash(id));
        }
        assert_eq!(images::get(&b.db, &ids[0], "a.png").unwrap().unwrap(), b"One");
        assert_eq!(fs::read_dir(&b.cache).unwrap().count(), 0, "downloads are cleared");
    }

    #[test]
    fn two_libraries_are_joined() {
        let (remote, a, b) = (FakeRemote::default(), Device::new("A"), Device::new("B"));
        a.add("From a");
        b.add("From b");
        a.sync(&remote);
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(a.all(), is(&[("From a", "start"), ("From b", "start")]));
        assert_eq!(a.all(), b.all());
        assert_eq!(library_doc::read(&a.db).unwrap(), library_doc::read(&b.db).unwrap());
    }

    #[test]
    fn rearranging_travels() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        let shelf = books::create_section(&a.db, "Shelf").unwrap();
        books::reorder(&a.db, Some(&shelf), &[id]).unwrap();
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(library_doc::read(&b.db).unwrap(), library_doc::read(&a.db).unwrap());
        books::remove_section(&b.db, &shelf).unwrap();
        b.sync(&remote);
        a.sync(&remote);
        assert!(books::sections(&a.db).unwrap().is_empty());
    }

    // --- Interruptions and changes meanwhile ---

    #[test]
    fn interrupted_send_resumes() {
        let (remote, a) = (FakeRemote::default(), Device::new("A"));
        let id = books::create(&a.db, "Book", None).unwrap();
        for n in ["1", "2", "3", "4", "5"] {
            images::add(&a.db, &id, "", &format!("{n}.png"), n.as_bytes()).unwrap();
        }
        remote.put_limit.set(Some(2));
        let r = a.try_sync(&remote, "one", Mode::Full, None).unwrap();
        assert_eq!(r.errors, ["\"Book\": broken"]);
        assert!(!remote.docs.borrow().contains_key(&id));
        remote.put_limit.set(None);
        a.sync(&remote);
        assert_eq!(remote.puts.get(), 5, "the first two weren't sent again");
        assert!(remote.docs.borrow().contains_key(&id));
    }

    #[test]
    fn interrupted_receive_changes_nothing() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        images::add(&a.db, &id, "", "b.png", b"12345678abcd").unwrap();
        a.write(&id, "more");
        a.sync(&remote);
        let before = b.hash(&id);
        remote.gets.set(0);
        remote.get_limit.set(Some(1));
        assert_eq!(b.try_sync(&remote, "one", Mode::Full, None).unwrap().errors.len(), 1);
        assert_eq!(b.hash(&id), before);
        remote.get_limit.set(None);
        b.sync(&remote);
        assert_eq!(remote.gets.get(), 3, "the first part wasn't fetched again");
        assert_eq!(b.hash(&id), a.hash(&id));
    }

    #[test]
    fn edited_while_downloading() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        images::add(&a.db, &id, "", "b.png", b"new").unwrap();
        a.sync(&remote);
        b.rename.set(Some("Renamed"));
        b.sync(&remote);
        assert_eq!(b.all(), is(&[("Book", "start"), ("Renamed (from B)", "start")]));
        assert!(images::get(&b.db, &id, "b.png").unwrap().is_some());
    }

    #[test]
    fn refused_write_is_decided_again() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "from a");
        // What `a` sends, put in place just before `b` writes.
        let theirs = Doc { format: FORMAT, device: "A".into(), deleted: false, book: book_doc::read(&a.db, &id, P).unwrap() };
        remote.race.replace(Some((id.clone(), serde_json::to_value(&theirs).unwrap())));
        b.write(&id, "from b");
        b.sync(&remote);
        assert_eq!(b.all(), is(&[("Book", "from a"), ("Book (from B)", "from b")]));
    }

    #[test]
    fn open_book_waits() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        images::add(&a.db, &id, "", "b.png", b"new").unwrap();
        a.write(&id, "from a");
        a.sync(&remote);
        b.open.borrow_mut().insert(id.clone());
        let gets = remote.gets.get();
        let r = b.sync(&remote);
        assert_eq!(r.waiting, [Waiting { book: id.clone(), device: "A".into(), changed: false }]);
        assert_eq!((b.text(&id).as_deref(), remote.gets.get()), (Some("start"), gets));
        b.write(&id, "from b");
        assert!(b.sync(&remote).waiting[0].changed);
        b.write(&id, "start");
        b.open.borrow_mut().clear();
        assert!(b.sync(&remote).waiting.is_empty());
        assert_eq!(b.all(), is(&[("Book", "from a")]));
    }

    #[test]
    fn an_open_book_is_sent() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.open.borrow_mut().insert(id.clone());
        a.write(&id, "typing");
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(b.text(&id).as_deref(), Some("typing"));
    }

    #[test]
    fn a_book_deleted_there_stays_while_open() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        b.open.borrow_mut().insert(id.clone());
        b.sync(&remote);
        assert!(b.text(&id).is_some());
        b.open.borrow_mut().clear();
        b.sync(&remote);
        assert!(b.text(&id).is_none());
    }

    #[test]
    fn quitting_only_sends() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        let other = a.add("Other");
        a.write(&id, "from a");
        a.sync(&remote);
        let new = b.add("New");
        let before = library_doc::read(&b.db).unwrap();
        b.try_sync(&remote, "one", Mode::SendOnly, None).unwrap();
        assert_eq!(b.text(&id).as_deref(), Some("start"));
        assert_eq!(b.text(&other), None);
        assert_eq!(library_doc::read(&b.db).unwrap(), before);
        assert!(remote.docs.borrow().contains_key(&new));
        b.sync(&remote);
        a.sync(&remote);
        assert_eq!(a.all(), is(&[("Book", "from a"), ("New", "start"), ("Other", "start")]));
        assert_eq!(a.all(), b.all());
    }

    #[test]
    fn only_one_book() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        let other = a.add("Other");
        a.write(&id, "from a");
        a.sync(&remote);
        let before = remote.calls();
        b.add("Unsent");
        b.try_sync(&remote, "one", Mode::Full, Some(&id)).unwrap();
        assert_eq!(b.text(&id).as_deref(), Some("from a"));
        assert_eq!(b.text(&other), None);
        assert_eq!(remote.calls(), before);
    }

    #[test]
    fn quitting_stops_a_book_about_to_be_replaced() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "from a");
        a.sync(&remote);
        // The second claim is the one after downloading.
        b.quit_at_claim.set(Some(2));
        b.try_sync(&remote, "one", Mode::Full, None).unwrap();
        assert_eq!(b.text(&id).as_deref(), Some("start"), "the app may be open again by now, showing it");
        b.quit_at_claim.set(None);
        b.quit.set(false);
        b.sync(&remote);
        assert_eq!(b.text(&id).as_deref(), Some("from a"));
    }

    #[test]
    fn quitting_stops_a_book_about_to_be_deleted() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        b.quit_at_claim.set(Some(1));
        b.try_sync(&remote, "one", Mode::Full, None).unwrap();
        assert!(b.text(&id).is_some());
    }

    #[test]
    fn a_lost_answer_is_not_a_conflict() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "one");
        remote.lose_answer.set(true);
        assert_eq!(a.try_sync(&remote, "one", Mode::Full, None).unwrap_err(), OFFLINE);
        a.write(&id, "one two");
        a.sync(&remote);
        b.sync(&remote);
        assert_eq!(a.all(), is(&[("Book", "one two")]));
        assert_eq!(b.all(), a.all());
        // Deleting after one, too.
        a.write(&id, "three");
        remote.lose_answer.set(true);
        a.try_sync(&remote, "one", Mode::Full, None).unwrap_err();
        books::remove(&a.db, &id).unwrap();
        a.sync(&remote);
        assert!(remote.deleted(&id));
    }

    #[test]
    fn someone_elses_change_after_a_lost_answer_is_a_conflict() {
        let remote = FakeRemote::default();
        let (a, b, id) = pair(&remote);
        a.write(&id, "one");
        remote.lose_answer.set(true);
        a.try_sync(&remote, "one", Mode::Full, None).unwrap_err();
        b.sync(&remote);
        b.write(&id, "from b");
        b.sync(&remote);
        a.write(&id, "one two");
        a.sync(&remote);
        assert_eq!(a.all(), is(&[("Book", "from b"), ("Book (from A)", "one two")]));
    }

    // --- Things that must stop it ---

    #[test]
    fn newer_format_is_left_alone() {
        let remote = FakeRemote::default();
        let (_, b, id) = pair(&remote);
        remote.set_doc(&id, "x", serde_json::json!({ "format": 2, "book": { "title": "Book" } }));
        b.write(&id, "mine");
        let r = b.try_sync(&remote, "one", Mode::Full, None).unwrap();
        assert_eq!(r.errors, ["\"Book\" was saved by a newer version of the app. Update the app to sync it."]);
        assert_eq!(remote.docs.borrow()[&id].0, "x");
        assert_eq!(b.all(), is(&[("Book", "mine")]));
    }

    #[test]
    fn one_bad_book_does_not_stop_the_rest() {
        let remote = FakeRemote::default();
        let (a, b, _) = pair(&remote);
        remote.set_doc("0bad", "x", serde_json::json!({ "format": 1, "device": "A", "deleted": false, "book": null }));
        a.add("Other");
        assert_eq!(a.try_sync(&remote, "one", Mode::Full, None).unwrap().errors.len(), 1);
        assert_eq!(b.try_sync(&remote, "one", Mode::Full, None).unwrap().errors.len(), 1);
        assert_eq!(b.all().len(), 2);
    }

    #[test]
    fn a_damaged_image_is_refused() {
        let (remote, a, b) = (FakeRemote::default(), Device::new("A"), Device::new("B"));
        a.add("Book");
        a.sync(&remote);
        remote.blobs.borrow_mut().values_mut().for_each(|v| *v = b"evil".to_vec());
        assert_eq!(b.try_sync(&remote, "one", Mode::Full, None).unwrap().errors.len(), 1);
        assert!(b.all().is_empty());
    }

    #[test]
    fn failed_list_changes_nothing() {
        let remote = FakeRemote::default();
        let (a, _, id) = pair(&remote);
        remote.list_fails.set(true);
        a.write(&id, "more");
        assert_eq!(a.try_sync(&remote, "one", Mode::Full, None).unwrap_err(), OFFLINE);
        assert_eq!(a.all(), is(&[("Book", "more")]));
        remote.list_fails.set(false);
        a.sync(&remote);
        assert!(!remote.deleted(&id));
    }

    #[test]
    fn another_address_starts_over() {
        let (remote, other) = (FakeRemote::default(), FakeRemote::default());
        let (a, _, id) = pair(&remote);
        a.try_sync(&other, "two", Mode::Full, None).unwrap();
        assert!(a.text(&id).is_some());
        assert!(!other.deleted(&id));
        assert_eq!(other.blobs.borrow().len(), 1);
    }
}
