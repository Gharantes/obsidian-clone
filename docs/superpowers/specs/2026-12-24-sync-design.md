# Sync, part 1: the service and book sync

Status: approved 2026-12-24. Changed while planning, marked **(planning)** below.

## Why

The owner writes and collects books on one Windows PC and wants to edit the same library on a second computer without
moving files by hand. The same service should later sync habit-rpg, first to that computer and then maybe to a phone.

Points marked **(call)** are the author's decisions, not the owner's; change any of them.

## Order of work

1. **This document:** the sync service, and books syncing through it.
2. habit-rpg on the second computer. Own design, in its repo.
3. habit-rpg on a phone. Own design.

## Goals

- Edit books on either computer; the other catches up.
- Both apps work fully offline and catch up later.
- No edit is ever lost silently.
- An image is sent once, not each time its book changes. The library is about 1.4 GB, nearly all images.
- The service knows nothing about books, so habit-rpg can use it unchanged.

## Non-goals

- Merging two edits of the same book, or live co-editing.
- More than one person per service.
- Encryption against Cloudflare itself. Traffic is encrypted in transit and storage is private to the account.
- Reclaiming space from images removed from a book that's still synced.

## Anti-goals: failure even if sync "works"

- A book changes under someone who is typing in it.
- An interrupted sync leaves half a book.
- An error, an empty response or a wrong address is read as "everything was deleted".
- Development or tests touch the real library. They use temporary databases only.

## Approaches

| | Trade-off |
|---|---|
| Sync folder (Dropbox, Syncthing) | No service to run, but poor on phones, and combining simultaneous habit-rpg changes is harder |
| This PC as the server over a private network | Data stays home, but sync only works while this PC is on |
| **Small online service on Cloudflare (picked)** | Always reachable, one service for both apps; needs an account, and Cloudflare holds the data |

The owner picked Cloudflare because of the phone and because devices needn't be on together. Its R2 storage has 10 GB
free. Supabase's free plan was ruled out: 1 GB, and it pauses after a week unused.

## What the owner sees

**Settings → Sync**, not connected:

    Address      [ https://....workers.dev ]
    Access key   [ ••••••••                ]
    This device  [ Desktop                 ]
    [ Connect ]

Connected:

    Last synced 14:02                 [ Sync now ]
    Devices
      Desktop (this one)
      Laptop                          [ Remove ]
    [ Add a device ]   shows an address and a new key, once, to paste there

The library shows a small status: "Syncing 12 of 48", "Synced" or the error. Errors stay until a sync succeeds.

**When it syncs:** when the app starts, when a book is closed, and on *Sync now*. On quit, the windows close at once
and the app stays in the background for up to two minutes to finish sending **(call)**. Without that, closing the app
from inside a book would leave its last edits on that computer. Whatever remains goes at the next start. While
quitting it only sends, so it can't change a book under a copy of the app started meanwhile **(planning)**.

**Open books:** a book open in a window is never replaced. The app reopens the last book at startup, so waiting for it
to be closed could mean never updating. Such a book shows a bar **(call)**: "A newer version from Laptop is
available. [Update]".

## Only marked books

Added on 2026-12-24 at the owner's request, from the [16 December design](2026-12-16-book-sync-design.md), which this one
replaces.

- Books are local-only until marked: right-click → **Sync this book**. ⟳ on the card shows it. Books received from
  another device are marked.
- **Stop syncing** applies everywhere: the document is replaced by one that says so, and each device keeps its copy as a
  local-only book. Its images are deleted from the service, as they are when it's deleted. If the service has a newer version, this device receives it first, so the newest one isn't lost.
- Syncing a stopped book again: a device with the same content just marks it. One with other content keeps its own as a
  local-only copy and receives the synced one.
- Deleting a synced book deletes it everywhere; deleting a local-only one affects nothing else, even when it was only
  just stopped.
- Local-only books aren't named in the arrangement. Section names are, all of them.
- Chats that belong to no book don't sync.

## Rules for each synced book

"Changed" means changed since this device last synced that book.

| Here | On the service | Result |
|---|---|---|
| unchanged | unchanged | nothing |
| changed or new | unchanged or absent | send |
| unchanged or absent | changed or new | receive |
| changed | changed, same content | mark as synced |
| changed | changed, different content | the service's version keeps the book; this device's becomes a new book, "Title (from Desktop)" |
| deleted | unchanged | delete everywhere |
| deleted | changed | the book comes back |
| unchanged | deleted | delete here, once it isn't open |
| changed | deleted | keep it and send it again |

- A book's content is its title, color, cover, summary, tags, notes, folders, images, videos and AI chats.
  Opening a book or having it open is not a change.
- Section names, section order, book order and which section each book is in sync as one small item. **(planning)** A
  book's section was first part of its content, but then moving a book on both devices would have made a second copy. If both devices rearranged the library, the
  last to sync wins **(call)**: only the arrangement is at stake, never a book.
- Folded sections, settings, API keys and logins stay on each device.
- Books already copied to the other computer by .zip count as different books, so both copies appear.
- The delete confirmation says that the book is also deleted on the other devices.

## The service

A Cloudflare Worker with one private R2 bucket, in `sync-server/` in this repo **(call)**. It stores two kinds of
thing, separately for each app:

- **Documents:** small JSON with a version. A write names the version it replaces and is refused if that is no longer
  current. This is what prevents one device from overwriting another; R2 does the check atomically.
- **Blobs:** immutable bytes named by their SHA-256, which the service verifies on upload. Each belongs to one document,
  so they can be deleted with it; the same image in two books is stored twice. They were first shared by all documents:
  each app moves those once, then deletes them.

| Request | Does |
|---|---|
| `GET /v1/{app}/docs` | lists every document's id and version, across all pages |
| `GET`, `PUT /v1/{app}/docs/{id}` | reads or conditionally writes one |
| `GET`, `DELETE /v1/{app}/blobs/{id}` | lists or deletes a document's blobs |
| `GET`, `PUT /v1/{app}/blobs/{id}/{sha256}` | reads or writes bytes |
| `DELETE /v1/{app}/blobs` | deletes the blobs from when documents shared them |
| `GET`, `POST /v1/devices`, `DELETE /v1/devices/{id}` | lists, adds or revokes devices |
| `PUT /v1/devices/me` | names the calling device **(planning)** |

Every request needs a device's access key: a long random value of which the service keeps only the hash. Removing a
device stops its key; books already on that device stay there. App names, ids and hashes are validated before they
become storage paths. Any device can add or remove others, since there is one owner.

A setup script creates the bucket, deploys the service and prints the address and first key. The owner logs in to
Cloudflare themselves. This repository is public, so no address, key or account id is committed.

## In the app

- Each book is one document, with a format number. An app that meets a newer format leaves that book alone and asks to
  be updated.
- Notes and chats are inside the document. Images and videos are blobs in parts of 32 MB **(call)**, because
  Cloudflare limits a request to 100 MB on its free plan and the app accepts files up to 1 GB.
- The database gains the part hashes of each image, computed once because an image's bytes never change, and a table
  with each book's last synced version and content hash.
- **Sending:** blobs first, then the document, so a document never names missing bytes. If the document is refused,
  apply the table above again.
- **Receiving:** download and verify all blobs into a temporary folder. Then, in one transaction, check that the book
  is still unchanged and not open, and replace it. If either check fails, nothing is written.
- Received data is checked before it is written: paths, names, sizes and hashes. **(planning)** Media types are not
  checked, because imports accept files by extension and a book holding an odd one must still sync.
- A book is deleted here only when its document explicitly says it was deleted. A missing document or a failed request
  never deletes anything.
- Sync runs in the background on its own database connection, one at a time. A failing book doesn't stop the others.
- The access key is stored and masked in Settings the way the other keys are.

## Tests

- Rust: every row of the rules table, with two temporary databases and a fake service. Also an interrupted send and
  receive, a refused write, a book opened or edited mid-download, and a file over 32 MB.
- Service: missing and revoked keys, stale writes, wrong hashes, invalid paths, and lists longer than one page.
- By hand before release: two copies of the app with separate temporary libraries against a real test deployment.

## What the owner needs to do

- Create a Cloudflare account and turn on R2, which may ask for a payment card.
- Run the setup script once.
- Install the new version on both computers and paste the address and key.
- Leave the app open for the first sync, which sends about 1.4 GB.

## What habit-rpg will need from this

Nothing beyond documents, blobs and device keys. Its save is one document and its pictures are blobs. Re-applying
offline actions, syncing before a new day starts and leaving out its Claude key belong in its own design. A phone web
page will also need the service to allow that page's address.

## Left to the builder

Module layout, exact JSON fields, retry timing, status wording, and the choice of hashing crate (`sha2` is already in
the lockfile as an indirect dependency).
