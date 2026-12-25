// Hides the console window in release builds on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod book_doc;
mod books;
mod chats;
mod files;
mod images;
mod library_doc;
mod pixiv;
mod reddit;
mod settings;
mod sync;
mod sync_remote;
mod sync_run;

use rusqlite::Connection;
use serde_json::{json, Value};
use settings::Settings;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, UriSchemeResponder, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tokio_util::sync::CancellationToken;

struct App {
    // App config folder: settings, the book database and the AI workdir.
    dir: PathBuf,
    home: PathBuf,
    db: Connection,
    settings: Settings,
    // Window label -> the book it shows (None = the library).
    windows: HashMap<String, Option<String>>,
    // Books being replaced by a sync, which can't be opened or deleted meanwhile.
    claimed: HashSet<String>,
    next_window: u32,
    jobs: HashMap<String, CancellationToken>,
    quitting: bool,
}

// Sent to every window when snippets changed, with the label of the window that did it ("" for a sync).
pub const SNIPPETS_CHANGED: &str = "snippets-changed";

type AppState<'a> = State<'a, Mutex<App>>;

impl App {
    fn window_with(&self, id: &str) -> Option<String> {
        self.windows.iter().find(|(_, b)| b.as_deref() == Some(id)).map(|(l, _)| l.clone())
    }

    // Id of the book shown in a window.
    fn book_of(&self, label: &str) -> Result<String, String> {
        self.windows.get(label).cloned().flatten().ok_or_else(|| "Window has no book".into())
    }

    // Points a window at a book (or back at the library).
    fn attach(&mut self, label: &str, id: Option<String>) {
        let old = self.windows.insert(label.to_string(), id.clone()).flatten();
        if let Some(old) = old.filter(|o| Some(o) != id.as_ref()) {
            let _ = books::set_open(&self.db, &old, false);
        }
        if let Some(id) = &id {
            let _ = books::set_open(&self.db, id, true);
        }
    }
}

fn create_window(app: &AppHandle, book: Option<String>) -> Result<(), String> {
    let label = {
        let state = app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        if book.as_ref().is_some_and(|b| st.claimed.contains(b)) {
            return Err(sync_run::CLAIMED.into());
        }
        st.next_window += 1;
        let label = format!("w{}", st.next_window);
        st.attach(&label, book);
        label
    };
    // Built without holding the lock: window events lock it on the main thread.
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("Obsidian Clone")
        .inner_size(1200.0, 800.0)
        // Tauri's file-drop handler swallows HTML5 drag events on Windows, which breaks dragging
        // notes and images between folders (and images into notes).
        .disable_drag_drop_handler()
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn reload(window: &WebviewWindow) {
    let _ = window.eval("location.reload()");
}

// Opens a book in the calling window (or focuses the window that has it).
fn open_book(app: &AppHandle, window: &WebviewWindow, id: String, new_window: bool) -> Option<String> {
    let other = {
        let state = app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        if let Err(e) = books::title(&st.db, &id) {
            return Some(e);
        }
        if st.claimed.contains(&id) {
            return Some(sync_run::CLAIMED.into());
        }
        let other = st.window_with(&id);
        match &other {
            None if !new_window => st.attach(window.label(), Some(id)),
            None => {
                drop(st);
                return create_window(app, Some(id)).err();
            }
            Some(_) => {}
        }
        other
    };
    match other.and_then(|l| app.get_webview_window(&l)) {
        Some(w) => {
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
        None => reload(window),
    }
    None
}

// --- Books (library page) ---

#[tauri::command]
fn book_list(state: AppState) -> Result<Vec<books::Book>, String> {
    books::list(&state.lock().unwrap().db)
}

#[tauri::command]
fn book_covers() -> Vec<&'static str> {
    books::COVERS.to_vec()
}

#[tauri::command]
async fn book_create(app: AppHandle, window: WebviewWindow, title: String, color: String) -> Option<String> {
    let id = books::create(&app.state::<Mutex<App>>().lock().unwrap().db, &title, Some(&color));
    match id {
        Ok(id) => open_book(&app, &window, id, false),
        Err(e) => Some(e),
    }
}

#[tauri::command]
async fn book_open(app: AppHandle, window: WebviewWindow, id: String, new_window: Option<bool>) -> Option<String> {
    open_book(&app, &window, id, new_window.unwrap_or(false))
}

// Copies a folder (or a .zip with `zip`) into a new book and opens it.
#[tauri::command]
async fn book_import(app: AppHandle, window: WebviewWindow, zip: bool) -> Option<String> {
    let dialog = window.dialog().file().set_parent(&window);
    let path = if zip { dialog.add_filter("Zip", &["zip"]).blocking_pick_file() } else { dialog.blocking_pick_folder() }?.into_path().ok()?;
    let id = {
        let state = app.state::<Mutex<App>>();
        let db = &state.lock().unwrap().db;
        if zip { books::import_zip(db, &path) } else { books::import_folder(db, &path) }
    };
    match id {
        Ok(id) => open_book(&app, &window, id, false),
        Err(e) => Some(e),
    }
}

// Saves a book as a .zip of folders and Markdown notes.
#[tauri::command]
async fn book_export(app: AppHandle, window: WebviewWindow, id: String) -> Option<String> {
    let title = books::title(&app.state::<Mutex<App>>().lock().unwrap().db, &id);
    let title = match title {
        Ok(t) => t,
        Err(e) => return Some(e),
    };
    let file = window.dialog().file().set_parent(&window).set_file_name(format!("{title}.zip")).add_filter("Zip", &["zip"]).blocking_save_file()?.into_path().ok()?;
    books::export_zip(&app.state::<Mutex<App>>().lock().unwrap().db, &id, &file).err()
}

#[tauri::command]
async fn book_close(app: AppHandle, window: WebviewWindow) {
    app.state::<Mutex<App>>().lock().unwrap().attach(window.label(), None);
    reload(&window);
    sync_run::request(&app);
}

// The window's book, or None for the library.
#[tauri::command]
fn book_current(state: AppState, window: WebviewWindow) -> Option<books::Book> {
    let st = state.lock().unwrap();
    books::get(&st.db, &st.book_of(window.label()).ok()?).ok()
}

#[tauri::command]
fn book_rename(state: AppState, id: String, title: String) -> Option<String> {
    books::rename(&state.lock().unwrap().db, &id, &title).err()
}

#[tauri::command]
fn book_color(state: AppState, id: String, color: String) -> Result<(), String> {
    books::set_color(&state.lock().unwrap().db, &id, &color)
}

#[tauri::command]
fn book_summary(state: AppState, id: String, summary: String) -> Result<(), String> {
    books::set_summary(&state.lock().unwrap().db, &id, &summary)
}

#[tauri::command]
fn book_tags(state: AppState, id: String, tags: Vec<books::Tag>) -> Result<(), String> {
    books::set_tags(&state.lock().unwrap().db, &id, &tags)
}

#[tauri::command]
fn book_cover(state: AppState, id: String, name: Option<String>) -> Result<(), String> {
    books::set_cover(&state.lock().unwrap().db, &id, name.as_deref())
}

#[tauri::command]
fn book_reorder(state: AppState, section: Option<String>, ids: Vec<String>) -> Result<(), String> {
    books::reorder(&state.lock().unwrap().db, section.as_deref(), &ids)
}

#[tauri::command]
fn section_list(state: AppState) -> Result<Vec<books::Section>, String> {
    books::sections(&state.lock().unwrap().db)
}

#[tauri::command]
fn section_create(state: AppState, title: String) -> Option<String> {
    books::create_section(&state.lock().unwrap().db, &title).err()
}

#[tauri::command]
fn section_rename(state: AppState, id: String, title: String) -> Option<String> {
    books::rename_section(&state.lock().unwrap().db, &id, &title).err()
}

#[tauri::command]
fn section_fold(state: AppState, id: String, folded: bool) -> Result<(), String> {
    books::fold_section(&state.lock().unwrap().db, &id, folded)
}

#[tauri::command]
fn section_reorder(state: AppState, ids: Vec<String>) -> Result<(), String> {
    books::reorder_sections(&state.lock().unwrap().db, &ids)
}

#[tauri::command]
fn section_remove(state: AppState, id: String) -> Result<(), String> {
    books::remove_section(&state.lock().unwrap().db, &id)
}

#[tauri::command]
fn book_remove(state: AppState, id: String) -> Option<String> {
    let st = state.lock().unwrap();
    if st.window_with(&id).is_some() {
        return Some("Close the book first".into());
    }
    if st.claimed.contains(&id) {
        return Some(sync_run::CLAIMED.into());
    }
    books::remove(&st.db, &id).err()
}

// Marks a book for syncing, or makes it local-only, on every device.
#[tauri::command]
fn book_synced(app: AppHandle, state: AppState, id: String, on: bool) -> Option<String> {
    {
        let st = state.lock().unwrap();
        if st.claimed.contains(&id) {
            return Some(sync_run::CLAIMED.into());
        }
        if let Err(e) = books::set_synced(&st.db, &id, on) {
            return Some(e);
        }
    }
    sync_run::request(&app);
    None
}

// --- Notes and folders inside the window's book, or the snippets ---

fn moved(r: Result<String, String>) -> Value {
    match r {
        Ok(path) => json!({ "path": path }),
        Err(error) => json!({ "error": error }),
    }
}

// Runs `f` on the database with the id of the window's book.
fn in_book<T>(state: &AppState, window: &WebviewWindow, f: impl FnOnce(&Connection, &str) -> T) -> Result<T, String> {
    let st = state.lock().unwrap();
    Ok(f(&st.db, &st.book_of(window.label())?))
}

// Like in_book, but on the snippets when `snippets`. They can be open in several windows.
fn in_notes<T>(state: &AppState, window: &WebviewWindow, snippets: bool, f: impl FnOnce(&Connection, &str) -> T) -> Result<T, String> {
    if snippets { Ok(f(&state.lock().unwrap().db, books::SNIPPETS)) } else { in_book(state, window, f) }
}

// in_notes for changes: the other windows are told when it's the snippets that changed.
fn change_notes<T>(state: &AppState, window: &WebviewWindow, snippets: bool, f: impl FnOnce(&Connection, &str) -> T) -> Result<T, String> {
    if snippets {
        books::ensure_snippets(&state.lock().unwrap().db)?;
    }
    let result = in_notes(state, window, snippets, f);
    if snippets {
        let _ = window.emit(SNIPPETS_CHANGED, window.label());
    }
    result
}

#[tauri::command]
fn fs_list(state: AppState, window: WebviewWindow, snippets: bool) -> Result<Vec<files::Entry>, String> {
    in_notes(&state, &window, snippets, files::list_tree)?
}

#[tauri::command]
fn fs_read(state: AppState, window: WebviewWindow, snippets: bool, path: String) -> Result<String, String> {
    in_notes(&state, &window, snippets, |db, b| files::read(db, b, &path))?
}

#[tauri::command]
fn fs_write(state: AppState, window: WebviewWindow, snippets: bool, path: String, text: String) -> Result<(), String> {
    change_notes(&state, &window, snippets, |db, b| files::write(db, b, &path, &text))?
}

#[tauri::command]
fn fs_rename(state: AppState, window: WebviewWindow, snippets: bool, path: String, name: String) -> Result<Value, String> {
    change_notes(&state, &window, snippets, |db, b| moved(files::rename_entry(db, b, &path, &name)))
}

#[tauri::command]
fn fs_move(state: AppState, window: WebviewWindow, snippets: bool, path: String, dest: String) -> Result<Value, String> {
    change_notes(&state, &window, snippets, |db, b| moved(files::move_entry(db, b, &path, &dest)))
}

#[tauri::command]
fn fs_remove(state: AppState, window: WebviewWindow, snippets: bool, path: String) -> Result<(), String> {
    change_notes(&state, &window, snippets, |db, b| files::remove(db, b, &path))?
}

// Creates a note with its text and any missing folders; resolves to the topmost new path or an error.
#[tauri::command]
fn fs_create_note(state: AppState, window: WebviewWindow, snippets: bool, path: String, text: String) -> Result<Value, String> {
    change_notes(&state, &window, snippets, |db, b| moved(files::create_note(db, b, &path, &text)))
}

#[tauri::command]
fn fs_create(state: AppState, window: WebviewWindow, snippets: bool, folder: bool, parent: Option<String>) -> Result<String, String> {
    change_notes(&state, &window, snippets, |db, b| files::create_entry(db, b, parent.as_deref().unwrap_or(""), folder))?
}

// The window's book's chats; every chat in the library.
#[tauri::command]
fn chat_list(state: AppState, window: WebviewWindow) -> Result<Vec<chats::Chat>, String> {
    let st = state.lock().unwrap();
    chats::list(&st.db, st.book_of(window.label()).ok().as_deref())
}

#[tauri::command]
fn chat_get(state: AppState, id: String) -> Result<Option<Value>, String> {
    chats::get(&state.lock().unwrap().db, &id)
}

// A new chat belongs to the window's book, or to none in the library.
#[tauri::command]
fn chat_save(state: AppState, window: WebviewWindow, id: String, title: String, turns: Value, note: Option<String>) -> Result<(), String> {
    let st = state.lock().unwrap();
    chats::save(&st.db, st.book_of(window.label()).ok().as_deref(), &id, note.as_deref(), &title, &turns)
}

#[tauri::command]
fn chat_remove(state: AppState, id: String) -> Result<(), String> {
    chats::remove(&state.lock().unwrap().db, &id)
}

// --- Settings ---

const MASK: &str = "••••••••";

// The renderer never sees the stored API keys, only whether there are any.
fn public_settings(st: &App) -> Settings {
    let mut s = st.settings.clone();
    let keys = s.ai.apis.values_mut().map(|a| &mut a.api_key).chain([&mut s.image.openai.api_key, &mut s.pixiv.session, &mut s.reddit.session, &mut s.sync.key]);
    for key in keys {
        if !key.is_empty() {
            *key = MASK.into();
        }
    }
    if s.sync.device.is_empty() {
        s.sync.device = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Computer".into());
    }
    s
}

#[tauri::command]
fn settings_get(state: AppState) -> Settings {
    public_settings(&state.lock().unwrap())
}

#[tauri::command]
fn settings_set(state: AppState, s: Settings) -> Settings {
    let mut st = state.lock().unwrap();
    let mut s = s;
    for (id, a) in s.ai.apis.iter_mut().filter(|(_, a)| a.api_key == MASK) {
        a.api_key = st.settings.ai.apis.get(id).map(|o| o.api_key.clone()).unwrap_or_default();
    }
    if s.image.openai.api_key == MASK {
        s.image.openai.api_key = st.settings.image.openai.api_key.clone();
    }
    if s.pixiv.session == MASK {
        s.pixiv.session = st.settings.pixiv.session.clone();
    }
    if s.reddit.session == MASK {
        s.reddit.session = st.settings.reddit.session.clone();
    }
    // Changed only by connecting: the dialog may have been opened before that.
    s.sync = st.settings.sync.clone();
    st.settings = s;
    let _ = settings::save_settings(&st.dir.join("settings.json"), &st.settings);
    public_settings(&st)
}

// --- AI ---

// Streams generated text to the calling window as ai-chunk events; resolves to an error message or null.
#[tauri::command]
async fn ai_generate(app: AppHandle, window: WebviewWindow, id: String, prompt: String, system: String) -> Option<String> {
    let cancel = CancellationToken::new();
    let (ai, home, workdir) = {
        let state = app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        st.jobs.insert(id.clone(), cancel.clone());
        (st.settings.ai.clone(), st.home.clone(), st.dir.join("ai-workdir"))
    };
    let label = window.label().to_string();
    let mut on_text = |t: &str| {
        let _ = app.emit_to(label.as_str(), "ai-chunk", (&id, t));
    };
    let r = ai::generate(&ai, &home, &workdir, &prompt, &system, &mut on_text, &cancel).await;
    app.state::<Mutex<App>>().lock().unwrap().jobs.remove(&id);
    r.err()
}

// --- The window's book's images and their folders ---

#[tauri::command]
fn image_list(state: AppState, window: WebviewWindow) -> Result<images::Listing, String> {
    in_book(&state, &window, images::list)?
}

// Every book's images, for the library's Assets page.
#[tauri::command]
fn image_list_all(state: AppState) -> Result<std::collections::HashMap<String, Vec<(String, String)>>, String> {
    images::list_all(&state.lock().unwrap().db)
}

// Copies image files the user picks (and video files, with `videos`) into a folder; resolves to
// { paths, error }, `error` listing the files that weren't added (null when all were).
#[tauri::command]
async fn image_import(app: AppHandle, window: WebviewWindow, folder: String, videos: Option<bool>) -> Result<Value, String> {
    let dialog = window.dialog().file().set_parent(&window);
    let dialog = if videos.unwrap_or(true) {
        dialog.add_filter("Images and videos", &images::EXTS)
    } else {
        dialog.add_filter("Images", &images::IMAGE_EXTS)
    };
    let picked = dialog.blocking_pick_files().unwrap_or_default();
    let (mut paths, mut errors) = (Vec::new(), Vec::new());
    for file in picked.into_iter().filter_map(|f| f.into_path().ok()) {
        let file_name = file.file_name().map_or(String::new(), |n| n.to_string_lossy().into_owned());
        let added = std::fs::read(&file)
            .map_err(|e| format!("\"{file_name}\": {e}"))
            .and_then(|data| {
                let (name, data) = images::to_webp(&file_name, &data);
                in_book(&app.state::<Mutex<App>>(), &window, |db, b| images::import(db, b, &folder, &name, &data))?
            });
        match added {
            Ok(path) => paths.push(path),
            Err(e) => errors.push(e),
        }
    }
    Ok(json!({ "paths": paths, "error": (!errors.is_empty()).then(|| errors.join("\n")) }))
}

// Adds one file dropped from the system (Explorer, the desktop) into a folder: the body is its raw
// bytes, and the `folder` and `name` headers are percent-encoded. Resolves to its path.
// Off the main thread, which making a WebP would freeze.
#[tauri::command(async)]
fn image_drop(state: AppState, window: WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("Expected the file's bytes".into());
    };
    let header = |key: &str| {
        let v = request.headers().get(key).and_then(|v| v.to_str().ok()).unwrap_or_default();
        percent_encoding::percent_decode_str(v).decode_utf8_lossy().into_owned()
    };
    let (folder, name) = (header("folder"), header("name"));
    let (name, data) = images::to_webp(&name, data);
    in_book(&state, &window, |db, b| images::import(db, b, &folder, &name, &data))?
}

// Downloads a pixiv artwork's images into `folder`/<artwork id>; resolves to { paths, error } like
// image_import, or fails when nothing could be downloaded.
#[tauri::command]
async fn image_import_pixiv(app: AppHandle, window: WebviewWindow, folder: String, link: String) -> Result<Value, String> {
    let id = pixiv::artwork_id(&link).ok_or("That isn't a pixiv artwork link, like https://www.pixiv.net/en/artworks/141886602")?;
    let session = app.state::<Mutex<App>>().lock().unwrap().settings.pixiv.session.clone();
    let art = pixiv::download(&id, &session).await?;
    if art.images.is_empty() {
        return Err(art.failed.join("\n"));
    }
    let files = images::all_to_webp(&art.images);
    let paths = in_book(&app.state::<Mutex<App>>(), &window, |db, b| images::import_into(db, b, &folder, &id, &files))??;
    Ok(json!({ "paths": paths, "error": (!art.failed.is_empty()).then(|| art.failed.join("\n")) }))
}

// Downloads a Reddit post's images into `folder`/<post id>; resolves like image_import_pixiv.
#[tauri::command]
async fn image_import_reddit(app: AppHandle, window: WebviewWindow, folder: String, link: String) -> Result<Value, String> {
    let session = app.state::<Mutex<App>>().lock().unwrap().settings.reddit.session.clone();
    let post = reddit::download(&link, &session).await?;
    if post.images.is_empty() {
        return Err(post.failed.join("\n"));
    }
    let files = images::all_to_webp(&post.images);
    let paths = in_book(&app.state::<Mutex<App>>(), &window, |db, b| images::import_into(db, b, &folder, &post.id, &files))??;
    Ok(json!({ "paths": paths, "error": (!post.failed.is_empty()).then(|| post.failed.join("\n")) }))
}

#[tauri::command]
fn image_remove(state: AppState, window: WebviewWindow, path: String) -> Result<Option<String>, String> {
    in_book(&state, &window, |db, b| images::remove(db, b, &path).err())
}

// Moves an image into a folder; resolves to { path } (its new path) or { error }.
#[tauri::command]
fn image_move(state: AppState, window: WebviewWindow, path: String, folder: String) -> Result<Value, String> {
    in_book(&state, &window, |db, b| moved(images::move_to(db, b, &path, &folder)))
}

#[tauri::command]
fn image_folder_create(state: AppState, window: WebviewWindow, parent: String, name: String) -> Result<Value, String> {
    in_book(&state, &window, |db, b| moved(images::create_folder(db, b, &parent, &name)))
}

// Renames and/or moves an image folder to `parent`/`name`.
#[tauri::command]
fn image_folder_move(state: AppState, window: WebviewWindow, path: String, parent: String, name: String) -> Result<Value, String> {
    in_book(&state, &window, |db, b| moved(images::move_folder(db, b, Some(&path), &parent, &name)))
}

// Deletes an image folder and everything in it; resolves to the deleted images' paths.
#[tauri::command]
fn image_folder_remove(state: AppState, window: WebviewWindow, path: String) -> Result<Vec<String>, String> {
    in_book(&state, &window, |db, b| images::remove_folder(db, b, &path))?
}

// Renames an image within its folder; resolves to { path } (its new path) or { error }.
#[tauri::command]
fn image_rename(state: AppState, window: WebviewWindow, path: String, new_name: String) -> Result<Value, String> {
    in_book(&state, &window, |db, b| moved(images::rename(db, b, &path, &new_name)))
}

// Saves a copy of an image where the user picks; returns an error message, if any.
#[tauri::command]
async fn image_save(app: AppHandle, window: WebviewWindow, path: String) -> Option<String> {
    let data = in_book(&app.state::<Mutex<App>>(), &window, |db, b| images::get(db, b, &path));
    let data = match data {
        Ok(Ok(Some(d))) => d,
        Ok(Ok(None)) => return Some(format!("\"{path}\" no longer exists")),
        Ok(Err(e)) | Err(e) => return Some(e),
    };
    let name = files::base_name(&path);
    let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
    let file = window.dialog().file().set_parent(&window).set_file_name(name).add_filter(if images::is_video_name(name) { "Video" } else { "Image" }, &[ext]).blocking_save_file()?.into_path().ok()?;
    std::fs::write(file, data).err().map(|e| e.to_string())
}

// Generates an image into the top level of a book's images (the window's book when `book` is
// None); resolves to { path } or { error }.
// Cancelled with ai_cancel, like text.
#[tauri::command]
async fn image_generate(app: AppHandle, window: WebviewWindow, id: String, prompt: String, width: u32, height: u32, book: Option<String>) -> Value {
    let cancel = CancellationToken::new();
    let found = {
        let state = app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        st.jobs.insert(id.clone(), cancel.clone());
        book.map_or_else(|| st.book_of(window.label()), Ok).map(|b| (b, st.settings.image.clone()))
    };
    let r = match found {
        Ok((book, cfg)) => images::generate(&cfg, &prompt, width, height, &cancel).await.and_then(|data| {
            let name = format!("AI image {}.{}", books::now_ms(), images::kind(&data).unwrap().0);
            let (name, data) = images::to_webp(&name, &data);
            images::add(&app.state::<Mutex<App>>().lock().unwrap().db, &book, "", &name, &data).map(|_| name)
        }),
        Err(e) => Err(e),
    };
    app.state::<Mutex<App>>().lock().unwrap().jobs.remove(&id);
    match r {
        Ok(path) => json!({ "path": path }),
        Err(error) => json!({ "error": error }),
    }
}

#[tauri::command]
fn ai_cancel(state: AppState, id: String) {
    if let Some(job) = state.lock().unwrap().jobs.get(&id) {
        job.cancel();
    }
}

#[tauri::command]
async fn ai_detect_claude(app: AppHandle) -> Option<String> {
    let home = app.state::<Mutex<App>>().lock().unwrap().home.clone();
    ai::find_claude("", &home).await.map(|p| p.to_string_lossy().into_owned())
}

// The models a provider's saved server offers; empty when it can't be reached.
#[tauri::command]
async fn ai_models(app: AppHandle, provider: String) -> Vec<String> {
    let cfg = app.state::<Mutex<App>>().lock().unwrap().settings.ai.apis.get(&provider).cloned();
    match cfg {
        Some(cfg) if !cfg.base_url.is_empty() => ai::list_models(&cfg).await.unwrap_or_default(),
        _ => Vec::new(),
    }
}

// Sends a tiny prompt to a provider (the selected one when None) with the saved settings;
// resolves to { text } or { error }.
#[tauri::command]
async fn ai_test(app: AppHandle, system: String, provider: Option<String>) -> Value {
    let (mut ai, home, workdir) = {
        let state = app.state::<Mutex<App>>();
        let st = state.lock().unwrap();
        (st.settings.ai.clone(), st.home.clone(), st.dir.join("ai-workdir"))
    };
    if let Some(p) = provider {
        ai.provider = p;
    }
    let mut text = String::new();
    let mut on_text = |t: &str| text.push_str(t);
    let prompt = "Reply with exactly: Hello from your AI provider!";
    match ai::generate(&ai, &home, &workdir, prompt, &system, &mut on_text, &CancellationToken::new()).await {
        Ok(()) => json!({ "text": text }),
        Err(error) => json!({ "error": error }),
    }
}

// A request for an image or video: its "<book id>/<path>", whether it's for the thumbnail, its
// Range header if any, and where the answer goes.
type ImageJob = (String, bool, Option<String>, UriSchemeResponder);

// The response to an image or video request: the thumbnail, the whole file, or the part a Range
// header asks for (videos stream that way, read from the database in parts).
fn image_response(db: &rusqlite::Connection, path: &str, thumb: bool, range: Option<&str>) -> Option<tauri::http::Response<Vec<u8>>> {
    let (book, name) = path.split_once('/')?;
    let res = tauri::http::Response::builder();
    if thumb {
        if let Some(data) = images::thumb(db, book, name).ok().flatten() {
            return res.header("content-type", images::kind(&data).map_or("application/octet-stream", |k| k.1)).body(data).ok();
        }
    }
    let stored = images::open(db, book, name).ok().flatten()?;
    let res = res.header("content-type", stored.mime).header("accept-ranges", "bytes");
    let Some(range) = range else {
        let all = if stored.len == 0 { Vec::new() } else { stored.read(0, stored.len - 1).ok()? };
        return res.body(all).ok();
    };
    match images::parse_range(range, stored.len) {
        Some((start, end)) => res
            .status(206)
            .header("content-range", format!("bytes {start}-{end}/{}", stored.len))
            .body(stored.read(start, end).ok()?)
            .ok(),
        None => res.status(416).header("content-range", format!("bytes */{}", stored.len)).body(Vec::new()).ok(),
    }
}

// Answers image requests on its own thread and database connection, so big images neither hold up
// the window (the protocol handler runs on its thread) nor wait on the app's lock.
fn serve_images(file: &Path, jobs: Arc<Mutex<mpsc::Receiver<ImageJob>>>) {
    let db = books::open_db(file).ok();
    loop {
        let Ok((path, thumb, range, responder)) = jobs.lock().unwrap().recv() else { return };
        let res = db.as_ref().and_then(|db| image_response(db, &path, thumb, range.as_deref()));
        responder.respond(res.unwrap_or_else(|| tauri::http::Response::builder().status(404).body(Vec::new()).unwrap()));
    }
}

fn main() {
    let (image_jobs, image_queue) = mpsc::channel::<ImageJob>();
    let image_queue = Arc::new(Mutex::new(image_queue));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            book_list, book_covers, book_create, book_open, book_import, book_export, book_close, book_current, book_rename, book_color, book_summary, book_tags, book_cover, book_reorder, book_remove, book_synced, section_list, section_create, section_rename, section_fold, section_reorder, section_remove,
            fs_list, fs_read, fs_write, fs_rename, fs_move, fs_remove, fs_create, fs_create_note,
            chat_list, chat_get, chat_save, chat_remove,
            settings_get, settings_set,
            ai_generate, ai_cancel, ai_detect_claude, ai_models, ai_test, image_list, image_list_all, image_import, image_drop, image_import_pixiv, image_import_reddit, image_remove, image_move, image_folder_create, image_folder_move, image_folder_remove, image_rename, image_save,
            image_generate,
            sync_run::sync_status, sync_run::sync_now, sync_run::sync_connect, sync_run::sync_devices, sync_run::sync_add_device, sync_run::sync_remove_device, sync_run::sync_update_book
        ])
        // Serves book images at img://localhost/<book id>%2F<image path>, and their thumbnails with
        // ?thumb (see api.images in the renderer); serve_images answers.
        .register_asynchronous_uri_scheme_protocol("img", move |_ctx, req, responder| {
            let path = percent_encoding::percent_decode_str(req.uri().path().trim_start_matches('/')).decode_utf8_lossy().into_owned();
            let range = req.headers().get("range").and_then(|v| v.to_str().ok()).map(String::from);
            let _ = image_jobs.send((path, req.uri().query() == Some("thumb"), range, responder));
        })
        .setup(move |app| {
            let paths = app.path();
            let home = paths.home_dir()?;
            // OBSIDIAN_CLONE_DIR keeps development and tests away from the real library.
            let dir = match std::env::var_os("OBSIDIAN_CLONE_DIR") {
                Some(dir) => PathBuf::from(dir),
                None => paths.config_dir()?.join("obsidian-clone"),
            };
            std::fs::create_dir_all(&dir)?;
            let file = dir.join("library.db");
            let db = books::open_db(&file)?;
            // A few, since making a thumbnail decodes the whole image, which takes memory.
            let workers = std::thread::available_parallelism().map_or(2, |n| n.get() / 2).clamp(2, 4);
            for _ in 0..workers {
                let (file, queue) = (file.clone(), image_queue.clone());
                std::thread::spawn(move || serve_images(&file, queue));
            }
            let reopen = books::open_ids(&db)?;
            let settings = settings::load_settings(&dir.join("settings.json"));
            app.manage(Mutex::new(App { dir, home, db, settings, windows: HashMap::new(), claimed: HashSet::new(), next_window: 0, jobs: HashMap::new(), quitting: false }));
            app.manage(sync_run::Syncer::default());
            if reopen.is_empty() {
                create_window(app.handle(), None)?;
            }
            for id in reopen {
                create_window(app.handle(), Some(id))?;
            }
            // After the windows, so the books they show count as open.
            sync_run::request(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                let state = window.state::<Mutex<App>>();
                let mut st = state.lock().unwrap();
                let Some(book) = st.windows.remove(window.label()) else { return };
                // Keep the flag on quit or when the last window closes, so the next launch reopens it.
                if let Some(id) = book.filter(|_| !st.quitting && !st.windows.is_empty()) {
                    let _ = books::set_open(&st.db, &id, false);
                    drop(st);
                    sync_run::request(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the app");
    app.run(|app, event| {
        if let RunEvent::ExitRequested { code, api, .. } = event {
            app.state::<Mutex<App>>().lock().unwrap().quitting = true;
            // Without a code it's the last window closing; a restart for an update isn't held up.
            if code.is_none() && sync_run::finish_before_quitting(app) {
                api.prevent_exit();
            }
        }
    });
}
