# How to release

```sh
npm run release
```

This opens a page in the browser. Type the new version, choose Linux, Windows or both, and press **Release**.
Closing the page stops the tool; a build that already started on GitHub continues.

The page only allows a release from `main`, with no uncommitted changes, nothing missing from GitHub, and a version
higher than every released one.

## What it does

1. Sets the version in `package.json`, `package-lock.json` and, in `src-tauri/`, `tauri.conf.json`, `Cargo.toml` and
   `Cargo.lock`. Commits it as `Version x.y.z` and pushes `main`.
2. Starts the [release.yml](.github/workflows/release.yml) workflow, which runs the typecheck and tests and builds the
   signed installers: an `.AppImage` for Linux, an `.exe` and an `.msi` for Windows.
3. If everything passed, the workflow creates the `vx.y.z` tag and the GitHub release.

To test the update, open an older installed version and click **Settings → About → Check for updates**.

## Update files

Each release has one update file per system, `latest-linux.json` and `latest-windows.json`. The app reads the one for
its system from the latest release. A release for only one system copies the other system's file from the release
before it, so never delete these files from the latest release.

`latest.json` is a copy of the Windows file, for installed versions up to 0.0.8. Linux versions up to 0.0.4 read it
too and can't update from it: download the new AppImage by hand once.

## Prerequisites (once)

- A `TAURI_SIGNING_PRIVATE_KEY` secret in the repository (Settings → Secrets and variables → Actions) holding the
  contents of `~/.tauri/obsidian-clone.key`:

  ```sh
  gh secret set TAURI_SIGNING_PRIVATE_KEY < ~/.tauri/obsidian-clone.key
  ```

- The key has no password (the workflow passes an empty `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).
- The matching public key is in `plugins.updater.pubkey` in [tauri.conf.json](src-tauri/tauri.conf.json). If you
  change the key, change both; installed copies of an older version won't accept updates signed with the new one.
- The repository must stay public: the app downloads its update file from the latest release without logging in.
- `git` and the GitHub CLI (`gh`) installed, with `gh` logged in (`gh auth login`).

## If something goes wrong

- **The build failed**: no tag or release was created. Fix it on `main` and release the same version again.
- **The app doesn't find the update**: check that the latest release has the update file for that system and that it
  shows the new version.
- **The build is slow**: [warm-cache.yml](.github/workflows/warm-cache.yml) saves the Rust build cache on `main`
  whenever `src-tauri/` or `package-lock.json` change. Check that the last **Warm build cache** run passed, or start
  one from the Actions tab.

## Local build (without publishing)

```sh
export TAURI_SIGNING_PRIVATE_KEY="$(cat ~/.tauri/obsidian-clone.key)"
npm run build
```

The installers end up in `src-tauri/target/release/bundle/`.
