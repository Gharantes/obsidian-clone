# AI in the Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show every book's AI chats in the library, allow chats with no book there, and keep chats in exported zips.

**Architecture:** The `chats` table is rebuilt once with `id` as its key, an optional `book` and a new `note`. The library reuses the book's AI panel (`createAi`) in a library mode. A book chat clicked in the library reaches the book's window through `localStorage`.

**Tech Stack:** Tauri 2, Rust with rusqlite (bundled SQLite), TypeScript with no UI framework, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-16-library-ai-design.md`

## Global Constraints

- No new dependencies.
- Code comments: one or two short lines saying what the thing does. No history, reasons or alternatives.
- Commits: plain subject and short body like the repo's. Never add `Co-Authored-By`.
- Branch `library-ai`. Don't push.
- Never run the dev app on the real library: start it with `XDG_CONFIG_HOME` and `XDG_DATA_HOME` pointing at an empty scratch folder.
- Copy: a chat without a book shows `No book`; parts of a row are joined with ` · `.

## Review Focus

1. Updating with chats already saved: all survive, and reopening the database changes nothing (Task 1).
2. Renaming folder `Part 1` when `Part 10` exists: only chats under `Part 1/` follow (Task 1).
3. Continuing a chat after its note was renamed: the saved note stays the renamed one (Task 1).
4. A damaged or hand-edited `.chats.json`: the book still imports, with the valid chats (Task 2).
5. The AI answers a library chat with edit blocks anyway: nothing is changed and no error shows (Task 3, checked in the app).

---

### Task 1: Chats with an optional book and a note

**Files:**
- Modify: `src-tauri/src/books.rs` (`open_db`), `src-tauri/src/chats.rs`, `src-tauri/src/files.rs` (`relocate`, `remove`), `src-tauri/src/main.rs` (`chat_*`)
- Modify: `src/renderer/api.ts` (`chats`), `src/renderer/ai.ts` (`save`, `run`)
- Test: the `tests` modules of `books.rs`, `chats.rs` and `files.rs`

**Interfaces:**
- Produces, in `chats.rs`:
  - `pub struct Chat { id: String, title: String, ts: i64, note: Option<String>, book: Option<String>, book_title: Option<String> }`, serialized in camelCase
  - `list(db, book: Option<&str>) -> Result<Vec<Chat>, String>`; `None` lists every chat, with and without a book, newest first
  - `get(db, id: &str) -> Result<Option<Value>, String>`, `remove(db, id: &str) -> Result<(), String>`
  - `save(db, book: Option<&str>, id: &str, note: Option<&str>, title: &str, turns: &Value) -> Result<(), String>`
- Produces, in `api.ts`:
  - `export type Chat = { id: string; title: string; ts: number; note: string | null; book: string | null; bookTitle: string | null }`
  - `chats.save(id: string, title: string, turns: Turn[], note: string | null)`

- [ ] **Step 1: Write the failing tests**

`chats.rs`: adapt the existing `chats` test to the new signatures and add:

```rust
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
```

`files.rs`:

```rust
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
```

`books.rs`, test `old_chats_get_a_note`: as `folder_notes_become_ordinary_notes` does, open a database file, then drop `chats`
and recreate it with the old columns (`book NOT NULL, id, title, ts, turns, PRIMARY KEY (book, id)`). Insert book `b`, note
`Here.md`, and two chats: `c1` with turns
`[{"role":"user","text":"hi"},{"role":"assistant","text":"ok","notes":["Gone.md","Here.md"]}]`, and `c2` with only a user turn.
Open it twice more, and each time assert that `c1` has note `Here.md`, `c2` has none, and both keep their `ts` and turns.

- [ ] **Step 2: Run them and see them fail**

Run: `npm run test:rust`
Expected: compile errors for the new signatures.

- [ ] **Step 3: Rebuild the table in `open_db`**

The new table, also used in the first `CREATE TABLE` batch:

```sql
CREATE TABLE chats (
    id TEXT PRIMARY KEY, book TEXT REFERENCES books ON DELETE CASCADE, note TEXT, title TEXT NOT NULL, ts INTEGER NOT NULL,
    turns TEXT NOT NULL
)
```

Migrate when `SELECT note FROM chats LIMIT 0` fails, after the images migration, in one transaction, with the same
create, copy, drop and rename steps as `images_by_path`. The copied `note`:

```sql
(SELECT n.value FROM json_each(c.turns) AS t, json_each(c.turns, t.fullkey || '.notes') AS n
 WHERE EXISTS (SELECT 1 FROM entries WHERE book = c.book AND path = n.value) ORDER BY t.id, n.id LIMIT 1)
```

- [ ] **Step 4: Implement the `chats.rs` signatures above**

`save` is `INSERT … ON CONFLICT (id) DO UPDATE` setting only `title`, `ts` and `turns`, so `book` and `note` stay.
`list` is a `LEFT JOIN` with `books`.

- [ ] **Step 5: Make `relocate` and `remove` in `files.rs` update `chats.note`**

Same matching as `SUBTREE`, on the `note` column. `remove` sets it to `NULL`.

- [ ] **Step 6: Update the commands and the renderer**

- `main.rs`: the `chat_*` commands use the window's book if it has one (`book_of(label).ok()`), instead of `in_book`. `chat_save` gets `note: Option<String>`.
- `ai.ts`: `save` takes the `path` that `run` read when the message was sent, and passes it as `note`.

- [ ] **Step 7: Run every check**

Run: `npm run test:rust && npm run typecheck && npm test`
Expected: all pass.

- [ ] **Step 8: Commit**: "Let AI chats have a note, and no book"

---

### Task 2: Chats in exports

**Files:**
- Modify: `src-tauri/src/chats.rs`, `src-tauri/src/books.rs` (`import`, `import_folder`, `import_zip`, `export_zip`)
- Test: the `tests` module of `books.rs`

**Interfaces:**
- Consumes: Task 1's `chats` table, `list`, `get` and `save`
- Produces: `chats::export(db, book: &str) -> Result<String, String>` and `chats::import(db, book: &str, json: &str) -> Result<(), String>`

- [ ] **Step 1: Write the failing tests** in `books.rs`

```rust
#[test]
fn chats_are_exported() {
    let db = &test_db();
    let turns = serde_json::json!([{ "role": "user", "text": "hi" }, { "role": "assistant", "text": "ok", "notes": ["A.md"] }]);
    files::write(db, "b", "A.md", "").unwrap();
    chats::save(db, Some("b"), "c", Some("A.md"), "Hi", &turns).unwrap();
    chats::save(db, None, "free", None, "Ideas", &turns).unwrap();
    let zip = temp_dir().join("Book.zip");
    export_zip(db, "b", &zip).unwrap();
    let was = chats::list(db, Some("b")).unwrap().remove(0);
    for _ in 0..2 {
        let copy = import_zip(db, &zip).unwrap();
        let got = chats::list(db, Some(&copy)).unwrap();
        assert_eq!(got.len(), 1, "only the book's chats");
        assert_eq!((&got[0].title, got[0].ts, &got[0].note), (&was.title, was.ts, &was.note));
        assert_ne!(got[0].id, was.id);
        assert_eq!(chats::get(db, &got[0].id).unwrap(), Some(turns.clone()));
    }
    assert_eq!(chats::list(db, Some("b")).unwrap().len(), 1, "the original keeps its chat");
}

#[test]
fn damaged_chats_are_skipped() {
    let db = &test_db();
    let dir = temp_dir();
    let chats_in = |json: &str| {
        fs::write(dir.join(".chats.json"), json).unwrap();
        chats::list(db, Some(&import_folder(db, &dir).unwrap())).unwrap().len()
    };
    assert_eq!(chats_in("not json"), 0);
    assert_eq!(chats_in(r#"[{"title":"Good","ts":1,"note":null,"turns":[{"role":"user","text":"hi"}]},{"title":"No turns","ts":1},{"title":"Bad","ts":1,"turns":[{"role":"robot"}]}]"#), 1);
}
```

- [ ] **Step 2: Run them and see them fail**

Run: `npm run test:rust`
Expected: both fail, finding 0 chats where 1 is expected.

- [ ] **Step 3: Implement**

- `.chats.json` is a list of `{ title, ts, note, turns }`.
- `chats::import` reads each entry on its own into a typed struct (turn roles only `user` or `assistant`), skips those that don't fit, keeps `ts`, and gives each a new id made as `books::create` does.
- `books::import` gets a `chats: &str` parameter and calls `chats::import` inside its transaction. `import_folder` and `import_zip` pass the file's text, or `""` when there is none.

- [ ] **Step 4: Run the tests**

Run: `npm run test:rust`
Expected: all pass.

- [ ] **Step 5: Update `README.md`**: the sentence on exported zips says they keep the book's AI chats too.

- [ ] **Step 6: Commit**: "Keep a book's AI chats in its exported zip"

---

### Task 3: The AI panel in the library

**Files:**
- Modify: `src/renderer/prompt.ts`, `src/renderer/api.ts` (`generate`), `src/renderer/ai.ts`, `src/renderer/library.ts`, `src/renderer/book.ts`, `src/renderer/index.html`, `README.md`
- Test: `src/renderer/prompt.test.ts`

**Interfaces:**
- Consumes: Task 1's `Chat` type and `chats` calls
- Produces:
  - `prompt.ts`: `LIBRARY_SYSTEM: string`; `PromptInput.book: string | null`; `chatPlace(c: { bookTitle: string | null; note: string | null }): string`
  - `ai.ts`: `Hooks.library?: { openChat(book: string, id: string): void }`; `createAi(...).open(id: string): Promise<void>`; `aiButton(ai): HTMLButtonElement`; `handChat(book: string, id: string): void`; `takeChat(book: string): string | null`

- [ ] **Step 1: Write the failing tests** in `prompt.test.ts`

```ts
test('a chat with no book', () => {
  const p = buildPrompt({ instruction: 'and the twist?', history: [{ role: 'user', text: 'heist ideas' }], path: null, doc: '', from: 0, to: 0, book: null, outline: '', notes: [] })
  assert.equal(p, 'Chat so far:\nUser: heist ideas\n\nUser: and the twist?')
})

test('where a chat is from', () => {
  assert.equal(chatPlace({ bookTitle: 'Saga', note: 'Ch 2/Arrival.md' }), 'Saga · Ch 2/Arrival')
  assert.equal(chatPlace({ bookTitle: 'Saga', note: null }), 'Saga')
  assert.equal(chatPlace({ bookTitle: null, note: null }), 'No book')
})
```

- [ ] **Step 2: Run them and see them fail**

Run: `npm test`
Expected: `chatPlace` isn't exported.

- [ ] **Step 3: Implement `prompt.ts` and `api.ts`**

With no book, `buildPrompt` leaves out the book, outline and open-note parts, and `generate` skips the tree and notes and sends:

```ts
export const LIBRARY_SYSTEM = `You are a writing assistant inside an app where people write books. The user is in their library with no book open. Answer them and help with ideas, plans and drafts.

You can't see or change their books here. If they ask for that, tell them to open the book and ask there. Answer in plain text, in the user's language, without tags.`
```

Run: `npm test`
Expected: all pass.

- [ ] **Step 4: Give `createAi` its library mode**

When `o.library` is set:

- `show()` also opens the chat list, unless a reply is running.
- Each row's small text is `${chatPlace(c)} · ${ago(c.ts)}`. A row with a book calls `o.library.openChat`; others load in the panel. Neither does anything while a reply is running.
- Edit blocks in a reply are dropped before pictures are drawn or notes are changed.
- Empty chat text: `Ask for anything, like "give me five ideas for a heist novel". To change a book's notes, open the book and ask there.`
- Input placeholder: `Ask AI anything…`

In both modes, `open(id)` shows the panel and loads that chat, unless a reply is running or the chat no longer exists.

- [ ] **Step 5: Share the button and hand over chats**

- `aiButton` is the ✨ button from `showBook`, with its icon, its toggle and the observer that lights it. `book.ts` uses it too.
- `handChat` stores `{ book, id }` in `localStorage` under `open-chat`. `takeChat` returns the id and removes the entry only if it's for that book.
- `showBook` calls `takeChat` when it starts and on every `storage` event, and passes the result to `ai.open`.

- [ ] **Step 6: Add the ribbon and panel to the library**

- `showLibrary` makes the app root `library-view` (a flex row): `aside.ribbon`, the scrolling `div.library`, then the AI panel. The scroll and drag code uses `div.library`, which takes the remaining width.
- The ribbon has `aiButton` and the ⚙ button. The header's ⚙ goes.
- Ctrl/Cmd+J toggles the panel, as in a book.
- `openChat` calls `handChat`, then `api.books.open`. If that returns an error, it removes the entry and shows the error above the shelves.
- `README.md`: the AI writing item says the library's ✨ lists every book's chats and can start ones with no book.

- [ ] **Step 7: Run every check**

Run: `npm run typecheck && npm test && npm run test:rust && npm run web:build`
Expected: all pass.

- [ ] **Step 8: Check it in the app**, on an empty scratch library (see Global Constraints)

- The ribbon shows ✨ and ⚙ at the bottom, and the header has no ⚙.
- Dragging books and sections still works, including scrolling near the top and bottom edges.
- A chat made in a note shows as `book · note · time`. Clicking it opens the book with the chat loaded.
- With that book open in a second window, clicking the chat brings that window forward and loads it there. If the `storage` event doesn't arrive, call `takeChat` on the window's `focus` event as well.
- A chat started in the library shows `No book`, and continues after the app restarts.
- Asking the library's AI to "create a note called Test" changes nothing and shows no error.

Report anything that couldn't be checked, including Windows.

- [ ] **Step 9: Commit**: "Show every book's AI chats in the library"
