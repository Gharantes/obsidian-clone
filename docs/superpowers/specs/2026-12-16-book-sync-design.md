# Syncing books between computers

Status: replaced on 2026-12-24 by [syncing through Cloudflare](2026-12-24-sync-design.md), which keeps its choice of books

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
| Never uploaded | Not there | Upload |
| Local-only copy of the same book | There | Same content: becomes synced. Different: the copy stays local-only as "Title (other version)", and the one from GitHub is added |

The last row happens when a book is synced again after "Stop syncing". If the local-only copy is the one being marked,
different content means "Keep both".

**Keep both:** the version here keeps its place and is uploaded. The one from GitHub is added as a second book named
"Title (other version)", which is synced too, so both computers end up with both.

**What travels:** title, notes, folders, images, videos, cover, summary, tags and AI chats.

**What stays on each computer:** the library section and order, open tabs, and when the book was last opened. Chats
started in the library belong to no book, so they stay too.

**Open books** are skipped, both ways, with a message. Otherwise a download would change notes under the editor.

**Deleting a synced book** removes it from GitHub first, and the confirmation says so. Other computers keep theirs as
local-only.

**Stop syncing and Delete** both check GitHub first:

- If it has a version this computer hasn't downloaded, they stop and say to sync first, so the newest version isn't lost.
- If GitHub can't be used (offline, expired token, missing repo), they offer to do it on this computer only. The book is
  still on GitHub then, so a later Sync can bring it back, and the message says so.
- They still work on a repo that has become public, since they take books off it.

**Changing the repo in Settings** uploads the synced books to the new one at the next Sync. The old repo is left as it is.

## Safety

- The app refuses to upload to or download from a repo that isn't private, checked on every sync.
- A missing repo or release is an error that changes nothing. A book only counts as gone when the rest of the release can
  be read. The exception is a repo this computer never synced with, where the app makes the release.
- A new version is uploaded completely before the old one is removed, and a download replaces a book in one transaction.
  A failure at any point leaves a full copy on both sides.
- Each upload records which version it replaced. A replaced version still on GitHub is left over from an interrupted
  upload and is removed.
- If two computers upload the same book at once, two versions replace the same one. The next sync keeps both: the one
  uploaded first stays the book, on every computer.
- Whether a book is open or was edited is checked again right before a download replaces it.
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
- A chat-only change counts as a change, so a download never overwrites chats.
- A download keeps the notes' text exactly. Today's import can rewrite image embeds, which would make the book look edited.
- "Changed" compares the book's content, not times, since notes have none. It can't depend on the zip's exact bytes, which
  may differ between app versions.
- Exporting a big book shouldn't hold the app's database lock.
- Which token permission is needed, and whether the repo can be empty, aren't in GitHub's docs. Try both on a real
  private repo before writing the Settings hint.

## Checks

- Rust tests for each row of the table above, for an interrupted upload, for two versions on GitHub, for stopping or
  deleting with a newer version on GitHub, for a missing release, and for a book surviving upload and download whole, chats included. They use a stand-in for GitHub, not the network.
- By hand, with a real private repo and two separate libraries.
