# AI in the library, and chats in exports

Status: approved on 2026-12-16

## Why

The AI should feel built into the app, not only into an open book.

## What was asked

- The library gets the book's left ribbon, with only the AI and Settings buttons.
- The library shows the AI chats of every book, with the book each is from and its note, if it has one.
- Exporting a book includes its AI chats.
- Chats can also be started in the library, belonging to no book.

## What you see

```
┌──┬──────────────────────────────┬─────────────────────┐
│  │ Library   [Search] [New] [Im]│ ✨ AI  History New ×│
│  │                              │ Make Mira angrier   │
│  │ ┌───┐ ┌───┐                  │ Saga · Ch 2/Arrival │
│  │ │ + │ │ A │                  │ Ideas for a heist   │
│  │ └───┘ └───┘                  │ No book · 2h ago    │
│✨│                              │                     │
│⚙ │                              │ [Ask AI…          ] │
└──┴──────────────────────────────┴─────────────────────┘
```

- **Ribbon:** ✨ and ⚙ at the bottom, as in a book. The ⚙ in the library's header goes away.
- **Panel:** the same AI panel as in a book, on the right. ✨ or Ctrl+J toggles it. It opens on the chat list.
- **List:** newest first. Each row has the title, then book · note · time. Chats without a book say "No book".
- **Click a book's chat:** the book opens with that chat loaded. If the book is already open in another
  window, that window comes forward and loads it, unless the AI is in the middle of a reply there.
- **Click a "No book" chat:** it loads in the library's panel.
- **Send a message in the library:** starts, or continues, a "No book" chat. The AI only answers; it can't change notes.
- **In a book:** History still lists only that book's chats.

## A chat's note

- It is the note that was open when the chat's first message was sent.
- It follows renames and moves. If the note is deleted, the chat shows only its book.
- Existing chats get the first note they changed that still exists, or none.

## Export and import

- The `.zip` gets a hidden `.chats.json` with each chat's title, time, note and messages. Always included.
- Importing a `.zip` or an unzipped folder restores them with new ids, so importing twice makes two independent copies.
- A missing `.chats.json` is fine, and entries in it that aren't valid chats are skipped.
- "No book" chats aren't in any export.

## Approaches

1. **One chats table where the book is optional (chosen).** The table is rebuilt once, as was done for images. One
   list, one set of commands.
2. **A second table for "No book" chats.** No rebuild, but every chat operation then has two versions.
3. **A hidden "Library" book.** No table change, but every place that lists, counts or opens books has to skip it.

The panel is the existing one with a library mode, rather than a second panel that would repeat the chat code.

## How it's built

- `books.rs`: rebuild `chats` with `id` as the key, `book` optional and a new `note`, in one transaction. Export and import `.chats.json`.
- `chats.rs`, `main.rs`: in a library window, list every chat with its book's title, and save without a book.
- `files.rs`: rename, move and delete update the chats' `note`.
- `ai.ts`, `api.ts`, `prompt.ts`: library mode, and a prompt for chats with no book.
- `library.ts`, `book.ts`, `index.html`: the ribbon and panel in the library. The clicked chat is handed to the
  book's window through `localStorage`.
- `README.md`: the AI and export lines.

Tests: the migration keeps existing chats; chats with no book; a note's rename, move and delete; chats surviving
export and import; the no-book prompt.

## Not included

- Moving a "No book" chat into a book, or turning it into one.
- Giving the library's AI the contents or titles of your books.
- Searching chats.
- A choice to leave chats out of an export.
