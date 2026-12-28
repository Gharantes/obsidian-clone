# Android app: TODO

Branch `android`, nothing pushed. Tested on the emulator only, never on a real phone.
Cost = my guess of token use: S (small), M (medium), L (large).

## Left to do

### Worth doing before you use it

- [x] 1. Commit the latest fixes: save crash, picture picking, app icon, a range-serving test (S)
- [x] 2. Open the desktop app once with a temporary library: its backend was reorganized and I haven't launched it since (S)
- [x] 3. Run all checks one last time: `npm test`, `npm run test:phone`, `npm run typecheck` (S)
- [x] 4. Write in the README how to build and install the phone app, and its limits (S)
- [x] 5. Close what I left running: adb closed. The Gradle still running belongs to another project (S)

### Optional checks

- [ ] 6. Move an image to a folder (dialog opens, move not finished) and "Download…" an image (S)
- [ ] 7. AI panel used by touch: write, insert into a note, history (the streaming underneath works) (M)
- [ ] 8. Generate an image, and add from pixiv and Reddit (M)
- [ ] 9. Rotation, table and list views, text selection, back button in every screen (M)

### Optional extras

- [ ] 10. Release build: smaller app, needs a signing key made by you (M)
- [x] 11. Photo picking that failed once: found and reproduced. When memory runs low, Android forgets a picked photo's time, and the 2024 web view then refuses to read it. The copy made at picking avoids it
- [ ] 12. Run the phone tests in CI (S)

## Your part

- [ ] Turn on USB debugging on the phone and plug it in
- [ ] Install it, from the repo folder:
      `~/Android/Sdk/platform-tools/adb -d install -r android/app/build/outputs/apk/debug/app-debug.apk`
- [ ] On the computer: Settings → Sync → Add a device. Type the address and key on the phone
- [ ] Try it with a book you have a copy of

## Done

- [x] App runs on its own, with the computer off
- [x] Books, notes, typing and renaming; notes survive the app being killed
- [x] Sync both ways, conflict copies, "newer version" bar, sync when leaving the app (local test server)
- [x] Images and videos in notes, Assets grid
- [x] Hold for menus, "Move" items instead of dragging
- [x] Export and import a 240 MB book, video identical afterwards
- [x] Add pictures from the phone's gallery
- [x] AI text: streaming, cancel, errors, model list (fake local server)
- [x] Dark mode, Settings, Snippets and AI panel layouts
- [x] App icon and start screen
- [x] Crash fixed when Android closes the app during a save

## Known limits

- No Claude Code, in-app updates or folder import on the phone
- Big videos use a lot of memory
- Books that aren't synced exist only on the phone: Google backup is off
- One desktop test fails on Linux (`npm's claude.cmd leads to the executable`); it failed before this work too
