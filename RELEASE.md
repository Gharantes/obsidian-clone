# How to release

```sh
npm run release
```

This opens a page in the browser. Type the new version, choose Linux, Windows or both, and press **Release**.
Closing the page stops the tool; a build that already started on GitHub continues.

The page only allows a release from `main`, with no uncommitted changes, nothing missing from GitHub, and a version
higher than every released one.

## What it does

1. Sets the version in `package.json` and `package-lock.json`. Commits it as `Version x.y.z` and pushes `main`.
2. Starts the [release.yml](.github/workflows/release.yml) workflow, which runs the typecheck and tests and builds the
   installers: an `.AppImage` for Linux and an `.exe` for Windows.
3. If everything passed, the workflow creates the `vx.y.z` tag and the GitHub release.

To test the update, open an older installed version and click **Settings → About → Check for updates**.

## Update files

Each release has one update file per system, `latest-linux.yml` and `latest.yml` (Windows). The app reads the one for
its system from the latest release, and checks the installer it downloads against the hash in it. A release for only one
system copies the other system's file from the release before it, so never delete these files from the latest release.

## Coming from 0.0.10 or older

Those versions were made with Tauri and can't update to this one: their **Check for updates** fails. On each computer,
once: quit the app, uninstall it, then install the new version from the release page. Books and settings stay, as they're in
`%APPDATA%\obsidian-clone` (`~/.config/obsidian-clone` on Linux). Open tabs and panel sizes start afresh.

## Prerequisites (once)

- The repository must stay public: the app downloads its update file from the latest release without logging in.
- `git` and the GitHub CLI (`gh`) installed, with `gh` logged in (`gh auth login`).

The installers aren't signed, so Windows may warn about an unknown publisher the first time.

## If something goes wrong

- **The build failed**: no tag or release was created. Fix it on `main` and release the same version again.
- **The app doesn't find the update**: check that the latest release has the update file for that system and that it
  shows the new version.

## Local build (without publishing)

```sh
npm run build
```

The installer ends up in `release/`.
