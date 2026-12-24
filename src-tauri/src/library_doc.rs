// How the library is arranged, as one document for syncing: the sections, and the synced books' order
// and sections. Which books there are, and what's in them, is synced apart from it (see sync.rs).

use crate::books;
use crate::files::err;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Library {
    // Id and title, in order.
    pub sections: Vec<(String, String)>,
    // Id and section (None: the top of the library), in order.
    pub books: Vec<(String, Option<String>)>,
}

pub fn read(db: &Connection) -> Result<Library, String> {
    Ok(Library {
        sections: books::sections(db)?.into_iter().map(|s| (s.id, s.title)).collect(),
        books: books::list(db)?.into_iter().filter(|b| b.synced).map(|b| (b.id, b.section)).collect(),
    })
}

// Puts the books only `other` has into `books`, each after the one it follows there, or first.
fn weave(books: &mut Vec<(String, Option<String>)>, other: &[(String, Option<String>)]) {
    let mut at = 0;
    for b in other {
        match books.iter().position(|o| o.0 == b.0) {
            Some(i) => at = i + 1,
            None => {
                books.insert(at, b.clone());
                at += 1;
            }
        }
    }
}

// Arranges the library this way. Books not here are skipped, local-only ones stay by their neighbours, and sections not in `l` are deleted.
// Runs inside the caller's transaction.
pub fn apply(tx: &Connection, l: &Library) -> Result<(), String> {
    for s in books::sections(tx)? {
        if !l.sections.iter().any(|(id, _)| *id == s.id) {
            books::remove_section(tx, &s.id)?;
        }
    }
    for (i, (id, title)) in l.sections.iter().enumerate() {
        tx.execute("INSERT INTO sections (id, title, pos) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET title = excluded.title, pos = excluded.pos", params![id, title, i as i64]).map_err(err)?;
    }
    let here: Vec<_> = books::list(tx)?.into_iter().map(|b| (b.id, b.section)).collect();
    let mut all = l.books.clone();
    weave(&mut all, &here);
    for (i, (id, section)) in all.iter().enumerate() {
        tx.execute("UPDATE books SET pos = ?2, section = ?3 WHERE id = ?1", params![id, i as i64, section]).map_err(err)?;
    }
    Ok(())
}

// The arrangement to use here, and to send when it isn't `remote`. `base` is what this device last
// synced (None: never), `received` the books that weren't here before this sync, and `gone` the
// deleted ones. When both devices rearranged the library, this one's order wins.
pub fn combine(base: Option<&Library>, local: &Library, remote: &Library, received: &HashSet<String>, gone: &HashSet<String>) -> Library {
    let has = |l: &Library, id: &str| l.books.iter().any(|b| b.0 == id);
    // Books only one of them knows were added or deleted, which isn't rearranging.
    let common = |l: &Library, other: &Library| l.books.iter().filter(|b| has(other, &b.0) && !received.contains(&b.0)).cloned().collect::<Vec<_>>();
    let rearranged = base.is_some_and(|base| base.sections != local.sections || common(base, local) != common(local, base));
    let (start, other) = if rearranged { (local, remote) } else { (remote, local) };

    let mut out = start.clone();
    for s in &other.sections {
        let known = |l: &Library| l.sections.iter().any(|(id, _)| *id == s.0);
        // One the last sync had was deleted on the start's side.
        if !known(start) && !base.is_some_and(known) {
            out.sections.push(s.clone());
        }
    }

    // Received books were only just added at the top here, so their place is the remote one.
    if rearranged {
        out.books.retain(|b| !(received.contains(&b.0) && has(remote, &b.0)));
    }
    weave(&mut out.books, &other.books);

    out.books.retain(|b| !gone.contains(&b.0));
    for (_, section) in &mut out.books {
        if section.as_ref().is_some_and(|s| !out.sections.iter().any(|(id, _)| id == s)) {
            *section = None;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::test_db;

    // "A:1 2, B:3, :4" is sections A and B, with books 1 and 2 in A, 3 in B and 4 in none.
    fn lib(s: &str) -> Library {
        let mut l = Library::default();
        for group in s.split(',').map(str::trim).filter(|g| !g.is_empty()) {
            let (section, books) = group.split_once(':').unwrap();
            if !section.is_empty() {
                l.sections.push((section.into(), section.into()));
            }
            l.books.extend(books.split_whitespace().map(|b| (b.to_string(), (!section.is_empty()).then(|| section.to_string()))));
        }
        l
    }
    fn set(ids: &str) -> HashSet<String> {
        ids.split_whitespace().map(String::from).collect()
    }
    fn combined(base: Option<&str>, local: &str, remote: &str) -> Library {
        combine(base.map(lib).as_ref(), &lib(local), &lib(remote), &set(""), &set(""))
    }

    #[test]
    fn empty_computer_takes_the_arrangement() {
        assert_eq!(combined(None, "", "A:1 2, B:3"), lib("A:1 2, B:3"));
        // The books arrive before the arrangement, at the top of the library.
        assert_eq!(combine(None, &lib(":3 2 1"), &lib("A:1 2, B:3"), &set("1 2 3"), &set("")), lib("A:1 2, B:3"));
    }

    #[test]
    fn first_sync_keeps_both() {
        let l = combined(None, "L:1, :2", "R:3, :4");
        assert_eq!(l.sections.len(), 2);
        assert_eq!(l.books.iter().map(|b| b.0.as_str()).collect::<HashSet<_>>(), HashSet::from(["1", "2", "3", "4"]));
        assert!(l.books.contains(&("1".into(), Some("L".into()))) && l.books.contains(&("3".into(), Some("R".into()))));
    }

    #[test]
    fn one_side_changed() {
        assert_eq!(combined(Some("A:1 2, :3"), "A:1 2, :3", "A:1, :2 3"), lib("A:1, :2 3"));
        assert_eq!(combined(Some("A:1 2, :3"), "A:1, :2 3", "A:1 2, :3"), lib("A:1, :2 3"));
    }

    #[test]
    fn a_new_book_is_not_a_rearrangement() {
        assert_eq!(combined(Some(":1 2 3"), ":new 1 2 3", ":3 2 1"), lib(":new 3 2 1"));
    }

    #[test]
    fn both_changed() {
        let l = combined(Some(":1 2 3"), ":2 1 3", "N:3, :1 2");
        assert_eq!(l.books, lib(":2 1 3").books);
        assert_eq!(l.sections, lib("N:").sections);
    }

    #[test]
    fn deleted_section_stays_deleted() {
        assert_eq!(combined(Some("A:1, B:2"), "B:2, :1", "A:1, B:2"), lib("B:2, :1"));
        assert_eq!(combined(Some("A:1, B:2"), "A:1, B:2", "B:2, :1"), lib("B:2, :1"));
    }

    #[test]
    fn a_book_not_received_yet_keeps_its_place() {
        assert_eq!(combined(Some("A:1 2 3"), "A:1 3", "A:1 2 3"), lib("A:1 2 3"));
        assert_eq!(combined(Some("A:1 2 3"), "A:3 1", "A:1 2 3"), lib("A:3 1 2"), "also when this side rearranged");
        // It arrives in a later sync, at the top.
        assert_eq!(combine(Some(&lib("A:1 2 3")), &lib(":2, A:1 3"), &lib("A:1 2 3"), &set("2"), &set("")), lib("A:1 2 3"));
    }

    #[test]
    fn gone_books_are_dropped() {
        assert_eq!(combine(Some(&lib(":1 2")), &lib(":1"), &lib(":1 2"), &set(""), &set("2")), lib(":1"));
    }

    #[test]
    fn local_only_books_keep_their_place() {
        let db = &test_db();
        books::remove(db, "b").unwrap();
        let mut ids: Vec<String> = ["1", "own", "2", "3"].iter().map(|t| books::create(db, t, None).unwrap()).collect();
        let shelf = books::create_section(db, "Shelf").unwrap();
        books::reorder(db, None, &ids).unwrap();
        for i in [0, 2, 3] {
            books::set_synced(db, &ids[i], true).unwrap();
        }
        let mut l = read(db).unwrap();
        assert_eq!(l.books.iter().map(|b| &b.0).collect::<Vec<_>>(), [&ids[0], &ids[2], &ids[3]]);
        // 3 1 2 there: here, "own" still follows 1.
        l.books.rotate_right(1);
        l.books[0].1 = Some(shelf);
        apply(db, &l).unwrap();
        ids.rotate_right(1);
        assert_eq!(books::list(db).unwrap().into_iter().map(|b| b.id).collect::<Vec<_>>(), ids);
    }

    #[test]
    fn apply_keeps_folded() {
        let db = &test_db();
        books::set_synced(db, "b", true).unwrap();
        let a = books::create_section(db, "A").unwrap();
        let old = books::create_section(db, "Old").unwrap();
        books::fold_section(db, &a, true).unwrap();
        let other = books::create(db, "Other", None).unwrap();
        books::set_synced(db, &other, true).unwrap();
        books::reorder(db, Some(&old), &[other.clone()]).unwrap();
        let l = Library { sections: vec![("n".into(), "New".into()), (a.clone(), "Renamed".into())], books: vec![("b".into(), Some(a)), ("missing".into(), None), (other.clone(), None)] };
        apply(db, &l).unwrap();
        let sections: Vec<_> = books::sections(db).unwrap().into_iter().map(|s| (s.title, s.folded)).collect();
        assert_eq!(sections, [("New".into(), false), ("Renamed".into(), true)]);
        let now = read(db).unwrap();
        assert_eq!((now.sections, now.books), (l.sections, vec![l.books[0].clone(), (other, None)]));
    }
}
