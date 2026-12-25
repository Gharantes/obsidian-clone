// When the library syncs (see sync.rs for how): as the app starts, when a book is closed, on
// request, and as the app quits. Passes run on threads of their own with their own database
// connection, one at a time.

use crate::sync::{self, Host, Mode, Report, Waiting};
use crate::sync_remote::{Device, Http};
use crate::{book_doc, books, files, settings, App};
use serde::Serialize;
use serde_json::{json, Value};
use std::any::Any;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

// How long quitting may take to send what's left.
const QUIT_LIMIT: Duration = Duration::from_secs(120);

pub const CLAIMED: &str = "This book is being updated. Try again in a moment.";

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    connected: bool,
    running: bool,
    // Books looked at in the running pass.
    done: usize,
    total: usize,
    // When everything was last in step, in ms.
    last_synced: Option<i64>,
    error: Option<String>,
    waiting: Vec<Waiting>,
}

// Lets one pass run, and one more after it when any were asked for meanwhile.
#[derive(Default)]
struct Gate {
    running: bool,
    again: bool,
}

impl Gate {
    // Whether the caller should run a pass now.
    fn start(&mut self) -> bool {
        self.again = self.running;
        !std::mem::replace(&mut self.running, true)
    }
    // Whether the caller, done with a pass, should run another.
    fn finish(&mut self) -> bool {
        self.running = std::mem::take(&mut self.again);
        self.running
    }
}

#[derive(Default)]
pub struct Syncer {
    gate: Mutex<Gate>,
    // Held during a pass, whoever asked for it.
    pass: Mutex<()>,
    status: Mutex<Status>,
    // The app is quitting: full passes stop.
    quitting: AtomicBool,
    // A window waits for its book: full passes stop, and are run again after.
    updating: AtomicBool,
}

struct AppHost<'a> {
    app: &'a AppHandle,
    // Report on this pass to the windows, and stop it when the app quits.
    full: bool,
    // A book that may be replaced though it's open: its window asked for it.
    allow: Option<&'a str>,
}

struct Claim(AppHandle, String);

impl Drop for Claim {
    fn drop(&mut self) {
        self.0.state::<Mutex<App>>().lock().unwrap().claimed.remove(&self.1);
        // Snippets are replaced even while windows show them, so those read them again.
        if self.1 == books::SNIPPETS {
            let _ = self.0.emit(crate::SNIPPETS_CHANGED, "");
        }
    }
}

impl Host for AppHost<'_> {
    // The app is only locked for a moment, not while the book is written: a window's save holds the
    // app's lock as it waits for the database.
    fn claim(&self, book: &str) -> Option<Box<dyn Any>> {
        let state = self.app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        if self.allow != Some(book) && st.window_with(book).is_some() {
            return None;
        }
        st.claimed.insert(book.into());
        Some(Box::new(Claim(self.app.clone(), book.into())))
    }

    fn progress(&self, done: usize, total: usize) {
        if self.full && self.allow.is_none() {
            update(self.app, |s| (s.done, s.total) = (done, total));
        }
    }

    fn cancelled(&self) -> bool {
        let syncer = self.app.state::<Syncer>();
        self.full && (syncer.quitting.load(Ordering::Relaxed) || (self.allow.is_none() && syncer.updating.load(Ordering::Relaxed)))
    }
}

// Changes the status and tells every window.
fn update(app: &AppHandle, change: impl FnOnce(&mut Status)) {
    let syncer = app.state::<Syncer>();
    let mut status = syncer.status.lock().unwrap();
    change(&mut status);
    let _ = app.emit("sync-status", &*status);
}

fn connection(app: &AppHandle) -> settings::Sync {
    app.state::<Mutex<App>>().lock().unwrap().settings.sync.clone()
}

// Runs one pass, after any that's running; None when it was stopped before the end.
fn pass(app: &AppHandle, mode: Mode, only: Option<&str>) -> Result<Option<Report>, String> {
    let syncer = app.state::<Syncer>();
    let _running = syncer.pass.lock().unwrap();
    let (to, dir) = {
        let state = app.state::<Mutex<App>>();
        let st = state.lock().unwrap();
        (st.settings.sync.clone(), st.dir.clone())
    };
    let host = AppHost { app, full: mode == Mode::Full, allow: only };
    if to.address.is_empty() || host.cancelled() {
        return Ok(None);
    }
    let db = books::open_db(&dir.join("library.db")).map_err(files::err)?;
    let remote = Http::new(&to.address, &to.key)?;
    let report = sync::run(&db, &remote, &host, &dir.join("sync-cache"), &to.address, &to.device, mode, only, book_doc::PART)?;
    if host.cancelled() {
        return Ok(None);
    }
    if only.is_none() && report.errors.is_empty() {
        sync::set_state(&db, "last_synced", &books::now_ms().to_string())?;
    }
    Ok(Some(report))
}

// Starts a pass, or makes the running one be followed by another. Does nothing when not connected.
pub fn request(app: &AppHandle) {
    if connection(app).address.is_empty() || !app.state::<Syncer>().gate.lock().unwrap().start() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || loop {
        update(&app, |s| (s.connected, s.running, s.done, s.total) = (true, true, 0, 0));
        let result = pass(&app, Mode::Full, None);
        update(&app, |s| {
            s.running = false;
            match result {
                // What was known stays.
                Ok(None) => {}
                Ok(Some(report)) => {
                    s.waiting = report.waiting;
                    s.error = (!report.errors.is_empty()).then(|| report.errors.join("\n"));
                    if s.error.is_none() {
                        s.last_synced = Some(books::now_ms());
                    }
                }
                Err(e) => s.error = Some(e),
            }
        });
        if !app.state::<Syncer>().gate.lock().unwrap().finish() {
            return;
        }
    });
}

// Whether to hold off quitting: true the first time when there's a service to send to. The app then
// exits by itself, once what's left is sent or time is up.
pub fn finish_before_quitting(app: &AppHandle) -> bool {
    if connection(app).address.is_empty() || app.state::<Syncer>().quitting.swap(true, Ordering::Relaxed) {
        return false;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let (done, wait) = mpsc::channel();
        let sender = app.clone();
        std::thread::spawn(move || {
            // Whatever goes wrong, the next start tries again.
            let _ = pass(&sender, Mode::SendOnly, None);
            let _ = done.send(());
        });
        let _ = wait.recv_timeout(QUIT_LIMIT);
        app.exit(0);
    });
    true
}

// The service's calls wait for their answer, which the async runtime's own threads can't.
async fn on_thread<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(files::err)?
}

#[tauri::command]
pub fn sync_status(app: AppHandle) -> Status {
    let mut status = app.state::<Syncer>().status.lock().unwrap().clone();
    let state = app.state::<Mutex<App>>();
    let st = state.lock().unwrap();
    status.connected = !st.settings.sync.address.is_empty();
    if status.last_synced.is_none() {
        status.last_synced = sync::state(&st.db, "last_synced").ok().flatten().and_then(|s| s.parse().ok());
    }
    status
}

#[tauri::command]
pub fn sync_now(app: AppHandle) {
    request(&app);
}

// Connects to a service once it accepts the key; resolves to an error message, or null.
#[tauri::command]
pub async fn sync_connect(app: AppHandle, address: String, key: String, device: String) -> Option<String> {
    let to = settings::Sync { address: address.trim().trim_end_matches('/').into(), key: key.trim().into(), device: device.trim().into() };
    // The name goes into the titles of copies.
    if let Some(bad) = files::bad_name(&to.device) {
        return Some(bad);
    }
    if to.device.chars().count() > 40 {
        return Some("Use a device name of up to 40 characters".into());
    }
    let try_it = to.clone();
    if let Err(e) = on_thread(move || Http::new(&try_it.address, &try_it.key)?.name_device(&try_it.device)).await {
        return Some(e);
    }
    {
        let state = app.state::<Mutex<App>>();
        let mut st = state.lock().unwrap();
        st.settings.sync = to;
        if let Err(e) = settings::save_settings(&st.dir.join("settings.json"), &st.settings) {
            return Some(e.to_string());
        }
    }
    update(&app, |s| *s = Status { connected: true, running: s.running, ..Status::default() });
    request(&app);
    None
}

async fn service<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(Http) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let to = connection(app);
    on_thread(move || f(Http::new(&to.address, &to.key)?)).await
}

#[tauri::command]
pub async fn sync_devices(app: AppHandle) -> Result<Vec<Device>, String> {
    service(&app, |s| s.devices()).await
}

// Lets another device in; resolves to the { address, key } to paste there.
#[tauri::command]
pub async fn sync_add_device(app: AppHandle) -> Result<Value, String> {
    let key = service(&app, |s| s.add_device()).await?;
    Ok(json!({ "address": connection(&app).address, "key": key }))
}

#[tauri::command]
pub async fn sync_remove_device(app: AppHandle, id: String) -> Option<String> {
    service(&app, move |s| s.remove_device(&id)).await.err()
}

// Brings the window's book up to date though it's open, then reloads the window; resolves to an
// error message, or null. The window saves its edits first, and lets nothing be typed meanwhile.
#[tauri::command]
pub async fn sync_update_book(app: AppHandle, window: WebviewWindow) -> Option<String> {
    let book = match app.state::<Mutex<App>>().lock().unwrap().book_of(window.label()) {
        Ok(book) => book,
        Err(e) => return Some(e),
    };
    let (handle, id) = (app.clone(), book.clone());
    let updating = &app.state::<Syncer>().updating;
    updating.store(true, Ordering::Relaxed);
    let result = on_thread(move || pass(&handle, Mode::Full, Some(&id))).await;
    updating.store(false, Ordering::Relaxed);
    // For the copy, if there is one, and what was stopped.
    request(&app);
    match result {
        Ok(Some(report)) if report.errors.is_empty() => {}
        Ok(Some(report)) => return Some(report.errors.join("\n")),
        Ok(None) => return Some("The update was stopped. Try again.".into()),
        Err(e) => return Some(e),
    }
    update(&app, |s| s.waiting.retain(|w| w.book != book));
    crate::reload(&window);
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_pass_at_a_time() {
        let mut gate = Gate::default();
        assert!(gate.start());
        assert!(!gate.start(), "one is running");
        assert!(!gate.start());
        assert!(gate.finish(), "both requests made meanwhile lead to one more pass");
        assert!(!gate.finish());
        assert!(gate.start());
    }
}
