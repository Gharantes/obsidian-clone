# Syncing books between computers

Status: waiting for approval

## Why

Books live in one computer's `library.db`, with no way to have them on another computer. There is no server to use.

## What was asked

- Sync only the books marked for it. Books are local-only by default.
- A synced book takes its AI chats along.
- When a book was edited on two computers before syncing, keep both versions.
- Keep the books in a private GitHub repo, as release attachments.

Everything below that isn't in this list is a proposal.

## Approaches

| | Trade-off |
|---|---|
| **Release attachments in a private repo (picked)** | Up to 2 GiB per book and no limit on the total. Only the latest version is kept. |
| Files committed to a private repo | Old versions stay, but 100 MiB per file, and the repo grows with each upload. |
| A folder synced by Dropbox or similar | Least code and no token, but that program must run on every computer. |

Picked for its size limit, since books can hold videos.

A password-protected GitHub Pages site was ruled out: its files can be downloaded without the password, and it can't
receive uploads.

## What you see

```
Library   [Search] [New section] [Import…] [Sync]
Synced: 1 uploaded, 2 downloaded. "Saga" is open; close it to sync it.

┌───┐ ┌───┐
│ A │ │ B │
└───┘ └───┘
Saga             Notes
12 notes · ⟳     3 notes · 2h ago
```

- **Settings → Sync:** the repo (`owner/name`) and a GitHub token, with a hint on how to make both.
- **Right-click a book → Sync this book:** marks it and uploads it. If the upload fails, it stays marked and the next Sync
  tries again.
- **Right-click a synced book → Stop syncing:** removes it from GitHub. Every computer keeps its copy, as a local-only book.
- **Sync button:** shown once Settings has a repo and a token. Uploads and downloads every synced book, then says what it did.
- **⟳ on a book's card:** the book is synced.
- Sync only runs on a click, never in the background.

## What a sync does

For each synced book, compared with the last time this computer synced it:

| Here | On GitHub | Result |
|---|---|---|
| Same | Same | Nothing |
| Changed | Same | Upload |
| Same | Changed | Download, replacing the book here |
| Changed | Changed | Keep both |
| Not here | There | Download as a new book, at the top of the library |
| Any | Gone | Becomes a local-only book; nothing is deleted |

**Keep both:** the version here keeps its place and is uploaded. The one from GitHub is added as a second book named
"Title (other version)", which is synced too, so both computers end up with both.

**What travels:** title, notes, folders, images, videos, cover, summary, tags and AI chats.

**What stays on each computer:** the library section and order, open tabs, and when the book was last opened. Chats
started in the library belong to no book, so they stay too.

**Open books** are skipped, both ways, with a message. Otherwise a download would change notes under the editor.

**Deleting a synced book** removes it from GitHub first, and the confirmation says so. Other computers keep theirs as
local-only. If GitHub can't be reached, the book isn't deleted.

## Safety

- The app refuses a repo that isn't private, checked on every sync.
- A new version is uploaded completely before the old one is removed, and a download replaces a book in one transaction.
  A failure at any point leaves a full copy on both sides.
- If two computers upload the same book at once, GitHub ends up with two versions of it. The next sync keeps both.
- One book failing doesn't stop the others; each failure is reported with the book's title.
- A book over 2 GiB fails with a message that says why.
- The token is stored unencrypted in the app's settings file, like the API keys, and is sent only to GitHub.
  Whoever has it can read the synced books.

## Not included

- Merging two versions of a book, or older versions of a book.
- Syncing on a timer or on close.
- Syncing settings, sections or library chats.
- Keeping a synced book off one particular computer.
- Matching books already copied by hand with a `.zip`: they count as different books.

## Left to the builder

- The zip is the one `export_zip` makes. It lacks the title, which has to be added for sync.
- A synced book has the same id on every computer. Imports make a new id today.
- "Changed" compares the book's content, not times, since notes have none. It can't depend on the zip's exact bytes, which
  may differ between app versions.
- Exporting a big book shouldn't hold the app's database lock.
- Which token permission is needed, and whether the repo can be empty, aren't in GitHub's docs. Try both on a real
  private repo before writing the Settings hint.

## Checks

- Rust tests for each row of the table above, for an interrupted upload, for two versions on GitHub, and for a book
  surviving upload and download whole, chats included. They use a stand-in for GitHub, not the network.
- By hand, with a real private repo and two separate libraries.
