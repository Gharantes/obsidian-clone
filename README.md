# obsidian-clone

A clone of [Obsidian](https://obsidian.md), the Markdown knowledge base app, shaped around writing books.

- **Library**: the main page is a grid of books; the buttons in its header switch it to a table or a list. Create a book (title + cover color), or *Import…* a folder or `.zip`
  of Markdown notes. Books live in one SQLite database (`library.db` in the app's config folder), not in folders.
  The **Assets** button in its ribbon shows every book's images and videos on one page.
- **Books**: notes are organized in folders, which only group notes: click one to expand or collapse it. Right-click
  a folder → *New note* / *New folder* to add inside it; drag items to move them. Right-click a book → *Export as .zip* (or use Settings → *Export*) to get it as folders of `.md` files.
- **Snippets**: notes that belong to no book, for text you reuse. Write them from the library's **Snippets** button, or from the same
  button in any book; there, right-click one → *Copy text*, or *Insert into note* to put it at the cursor of the note you were in.
- **Tabs**: open as many notes as you like, or none. Ctrl+click or middle-click a note to open it in a new tab;
  **Ctrl+T** new tab, **Ctrl+W** close, **Ctrl+Tab** next. Drag tabs to reorder; they reopen with the book.
- **AI writing**: in a note press **Ctrl+J** (or the ✨ AI button) to open the AI chat sidebar. Ask for anything —
  write something new, change or cut what's there, answer a question — and it edits the note itself, highlighting
  what it wrote, with **Undo** on its message. Chats are saved with the book; **History** reopens one to carry on
  where you left off. The AI sees the book outline, the notes the chat points at and the current note.
  The ✨ button in the library lists every book's chats, and starts chats that belong to no book.
- **AI images**: press **Generate image…** in the AI chat sidebar, describe it (or have the text AI write the prompt from your idea),
  then **Save**, **Retry** or **Discard** the result. Saving adds it at the note's cursor as `![[name.webp]]`.
  In a book's **Assets** panel, right-click → *Generate image…* to add one there; a book's cover is set on its **Details** page. Free by default (Pollinations, no key); see
  [FREE_AI_OPTIONS.md](FREE_AI_OPTIONS.md#images-covers-and-pictures-in-notes). Exported zips keep images in `attachments/` and the book's AI chats
  in a hidden `.chats.json`, and importing one brings both back.
- **Smaller pictures**: PNGs and JPEGs you add are saved as WebP at quality 90, or as they were when that isn't smaller.

## AI providers

- **Claude Code** (default): uses your Claude subscription through `claude -p`, no API key. Install Claude Code and run
  `claude` once to log in. The app finds it on PATH, in `~/.local/bin`, or bundled with the VS Code extension.
- **OpenAI-compatible APIs**: Gemini, xAI Grok, Groq, OpenRouter, Ollama, LM Studio… each has its own section in
  Settings for its API key (or server URL). See [FREE_AI_OPTIONS.md](FREE_AI_OPTIONS.md).

Pick the provider and model in the AI sidebar; Settings only holds how to reach each one.

With [app-launcher](https://github.com/Gharantes/app-launcher) on the computer, these settings are shared with its other apps:
changing one here changes it there too. A change made in the launcher shows up the next time this app starts.

## Sync

The books you choose can stay the same on all your computers, through a small service on your own Cloudflare account. See
[sync-server/README.md](sync-server/README.md) to set it up, then connect each computer in **Settings → Sync**. With app-launcher, Habit RPG uses the same connection.

- Books stay on this computer until you right-click one and choose *Sync this book*; ⟳ marks it. *Stop syncing* leaves
  every computer with its own copy and deletes the book, images included, from your Cloudflare storage.
- Snippets always sync. When two computers changed them, the changes are merged; a snippet changed on both is kept twice,
  one as "Name (from Laptop)". Update the app on every computer first: older versions show the snippets as a book.
- Chats started in the library, which have no book, don't sync. Section names do, for every section.
- Everything in a synced book syncs, along with the library's sections and order. Settings, API keys and logins don't.
- It syncs when the app starts, when you close a book, when you press *Sync now*, and as you quit: the app may keep
  running unseen for up to two minutes to finish sending.
- An open book isn't changed under you: it offers an **Update** button when another computer has a newer version.
- When a book was changed on two computers, both versions are kept, one as "Title (from Laptop)".
- Deleting a book deletes it on the other computers and your Cloudflare storage too, unless it was changed there.
- Books copied to another computer as a .zip count as different books, so they'll appear twice.

## Android

The phone app keeps its own library and works with your computers off. It's the same UI and backend as the desktop app, wrapped by
[Capacitor](https://capacitorjs.com). It isn't in the releases, so build it yourself.

You need JDK 21, the Android SDK with platform 37 (Android Studio installs it), and `ANDROID_HOME` set to the SDK's folder.
On Windows, use `gradlew.bat` instead of `./gradlew`.

```sh
npm install
npm run build:phone                  # the page and backend, copied into android/
cd android && ./gradlew assembleDebug
```

To install it, send `android/app/build/outputs/apk/debug/app-debug.apk` to the phone (Google Drive, or a USB cable in file transfer mode) and open it
there. When Android blocks it, allow installing from that source. Installing a newer one the same way updates the app, and keeps its
books when both were built on the same computer.

To get your books on it, mark them with *Sync this book* on the computer, then use **Settings → Sync → Add a device** there and type the address and key
on the phone. Without sync, import a `.zip` of a book.

- Needs Android 8 or newer, and Android System WebView 126 or newer (update it in the Play Store).
- Hold an item for its menu, which has *Move* items in place of dragging.
- Books you don't sync exist only on the phone, and uninstalling the app deletes them: it's left out of Google's backup.
- There's no Claude Code (use one of the APIs), importing of folders, opening a book in a second window, or in-app updates.
- Big videos use a lot of memory.

## Develop

Built with [Electron](https://www.electronjs.org): the UI is in `src/renderer`, the backend in `src/main`. Needs Node 24 or newer.

```sh
npm install
npm run dev        # run the app; it restarts when the backend changes
npm run build      # an installer for this system, in release/
npm test
npm run test:phone # the backend tests, on what the phone app runs on
npm run typecheck
```

The app being developed opens your real library. To use another one, set `OBSIDIAN_CLONE_DIR` to an empty folder first,
e.g. `$env:OBSIDIAN_CLONE_DIR = "$env:TEMP\books-dev"` in PowerShell.

To publish a version (installers + in-app updates via **Settings → About → Check for updates**), see
[RELEASE.md](RELEASE.md).
