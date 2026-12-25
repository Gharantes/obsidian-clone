use crate::files::{bad_name, base_name, err, join_rel, parent_of};
use crate::settings::Image;
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use tokio_util::sync::CancellationToken;

// Images are known by their path in the Assets folders: "Maps/Map.png", or just "Map.png" at the
// top level. Names are unique within a folder only, and notes embed images by path (![[Maps/Map.png]]).

// The Assets hold videos too (MP4, MOV, WebM): they live in the same table and folders as images,
// are embedded the same way, and are served in ranges so they can stream and seek.

// Extension and MIME type of image or video bytes, or None when they're neither. Only the first
// dozen bytes are looked at.
pub fn kind(data: &[u8]) -> Option<(&'static str, &'static str)> {
    match data {
        [0x89, b'P', b'N', b'G', ..] => Some(("png", "image/png")),
        [0xFF, 0xD8, ..] => Some(("jpg", "image/jpeg")),
        [b'G', b'I', b'F', b'8', ..] => Some(("gif", "image/gif")),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some(("webp", "image/webp")),
        // QuickTime is served as MP4, its close cousin: the webviews play H.264 .mov files that way.
        [_, _, _, _, b'f', b't', b'y', b'p', b'q', b't', b' ', b' ', ..] => Some(("mov", "video/mp4")),
        [_, _, _, _, b'f', b't', b'y', b'p', ..] => Some(("mp4", "video/mp4")),
        [0x1A, 0x45, 0xDF, 0xA3, ..] => Some(("webm", "video/webm")),
        _ => None,
    }
}

pub const IMAGE_EXTS: [&str; 5] = ["png", "jpg", "jpeg", "gif", "webp"];
const VIDEO_EXTS: [&str; 4] = ["mp4", "m4v", "mov", "webm"];
// Every extension imported into the Assets, for file dialogs.
pub const EXTS: [&str; 9] = ["png", "jpg", "jpeg", "gif", "webp", "mp4", "m4v", "mov", "webm"];

fn ext_in(name: &str, exts: &[&str]) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| exts.contains(&ext.to_ascii_lowercase().as_str()))
}

// File names imported into the Assets: images and videos.
pub fn is_image_name(name: &str) -> bool {
    ext_in(name, &IMAGE_EXTS) || is_video_name(name)
}

pub fn is_video_name(name: &str) -> bool {
    ext_in(name, &VIDEO_EXTS)
}

// SQLite's limit on a value's size; bigger files can't be stored.
pub const MAX_BYTES: usize = 1_000_000_000;

pub fn get(db: &Connection, book: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
    db.query_row("SELECT data FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, parent_of(path), base_name(path)], |r| r.get(0))
        .optional()
        .map_err(err)
}

// Whether a folder has an image at `path`, without reading its bytes (videos can be big).
pub fn exists(db: &Connection, book: &str, path: &str) -> Result<bool, String> {
    let found = db.query_row("SELECT 1 FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, parent_of(path), base_name(path)], |_| Ok(())).optional().map_err(err)?;
    Ok(found.is_some())
}

// An image or video opened for reading in parts, so a video streams without being read whole.
pub struct Stored<'a> {
    blob: rusqlite::blob::Blob<'a>,
    pub len: u64,
    pub mime: &'static str,
}

pub fn open<'a>(db: &'a Connection, book: &str, path: &str) -> Result<Option<Stored<'a>>, String> {
    let rowid: Option<i64> =
        db.query_row("SELECT rowid FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, parent_of(path), base_name(path)], |r| r.get(0)).optional().map_err(err)?;
    let Some(rowid) = rowid else { return Ok(None) };
    let blob = db.blob_open(rusqlite::MAIN_DB, "images", "data", rowid, true).map_err(err)?;
    let len = blob.len() as u64;
    let mut head = vec![0; blob.len().min(16)];
    blob.read_at_exact(&mut head, 0).map_err(err)?;
    let mime = kind(&head).map_or("application/octet-stream", |k| k.1);
    Ok(Some(Stored { blob, len, mime }))
}

impl Stored<'_> {
    // Bytes start..=end (within the value).
    pub fn read(&self, start: u64, end: u64) -> Result<Vec<u8>, String> {
        let mut buf = vec![0; (end - start + 1) as usize];
        self.blob.read_at_exact(&mut buf, start as usize).map_err(err)?;
        Ok(buf)
    }
}

// The most bytes sent for a range that's open-ended ("bytes=1000-"); players ask for more as they go.
pub const RANGE_CHUNK: u64 = 4 * 1024 * 1024;

// The first and last byte asked for by an HTTP Range header ("bytes=0-99", "bytes=100-",
// "bytes=-500") of a value `len` bytes long; None when it can't be served (or asks for several
// ranges, which players don't).
pub fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    let (from, to) = header.trim().strip_prefix("bytes=")?.split_once('-')?;
    let (from, to) = (from.trim(), to.trim());
    if len == 0 || to.contains(',') {
        return None;
    }
    let (start, end) = if from.is_empty() {
        let n: u64 = to.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = from.parse().ok()?;
        let end = if to.is_empty() { start.saturating_add(RANGE_CHUNK - 1) } else { to.parse().ok()? };
        (start, end.min(len - 1))
    };
    (start <= end && start < len).then_some((start, end))
}

// Thumbnails' short side, in pixels: covers and tiles show images a few hundred pixels across.
const THUMB_SIDE: u32 = 400;
// Images smaller than this are their own thumbnail, which also keeps small GIFs moving.
const THUMB_MIN_BYTES: usize = 256 * 1024;

// A copy of image bytes scaled down to THUMB_SIDE on the short side (JPEG, or PNG when it has
// see-through pixels); None when it can't be read or is already that small.
pub fn make_thumb(data: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(data).ok()?;
    let (w, h) = (img.width() as f64, img.height() as f64);
    // The long side stops at 4x, so a very long strip doesn't make a huge thumbnail.
    let scale = (THUMB_SIDE as f64 / w.min(h)).min(4.0 * THUMB_SIDE as f64 / w.max(h));
    if scale >= 1.0 {
        return None;
    }
    let small = img.thumbnail(((w * scale).round() as u32).max(1), ((h * scale).round() as u32).max(1));
    let mut out = std::io::Cursor::new(Vec::new());
    if small.color().has_alpha() && small.to_rgba8().pixels().any(|p| p[3] < 255) {
        small.write_to(&mut out, image::ImageFormat::Png).ok()?;
    } else {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85).encode_image(&small.to_rgb8()).ok()?;
    }
    Some(out.into_inner())
}

// WebP quality of saved pictures, out of 100.
const WEBP_QUALITY: f32 = 90.0;

// A PNG or JPEG as WebP; None when it can't be read or WebP would lose more than a little detail.
fn encode_webp(data: &[u8]) -> Option<Vec<u8>> {
    use image::ImageDecoder;
    let input = std::io::Cursor::new(data);
    let mut decoder: Box<dyn ImageDecoder> = match kind(data)?.0 {
        "png" => {
            let png = image::codecs::png::PngDecoder::new(input).ok()?;
            // Only its first frame would be kept.
            if png.is_apng().ok()? {
                return None;
            }
            Box::new(png)
        }
        "jpg" => Box::new(image::codecs::jpeg::JpegDecoder::new(input).ok()?),
        _ => return None,
    };
    // The WebP has no color profile, so colors would shift unless it's sRGB, the default. Profiles
    // name themselves in ASCII or UTF-16.
    if let Some(profile) = decoder.icc_profile().ok()? {
        if ![&b"sRGB"[..], b"s\0R\0G\0B"].iter().any(|name| profile.windows(name.len()).any(|w| w == *name)) {
            return None;
        }
    }
    // Photos can be stored sideways with a note to turn them, which the WebP doesn't have either.
    let orientation = decoder.orientation().ok()?;
    let mut img = image::DynamicImage::from_decoder(decoder).ok()?;
    img.apply_orientation(orientation);
    let (w, h) = (img.width(), img.height());
    // Fails when a side is over WebP's limit of 16383 pixels.
    let webp = if img.color().has_alpha() {
        webp::Encoder::from_rgba(&img.into_rgba8(), w, h).encode_simple(false, WEBP_QUALITY)
    } else {
        webp::Encoder::from_rgb(&img.into_rgb8(), w, h).encode_simple(false, WEBP_QUALITY)
    };
    Some(webp.ok()?.to_vec())
}

// The name and bytes to save a new file under: a PNG or JPEG becomes a WebP, unless that would be
// no smaller. Anything else stays as it is. Slow for big pictures, so call it without the app locked.
pub fn to_webp<'a>(name: &str, data: &'a [u8]) -> (String, Cow<'a, [u8]>) {
    match encode_webp(data).filter(|webp| webp.len() < data.len()) {
        Some(webp) => {
            let stem = if is_image_name(name) { name.rsplit_once('.').map_or(name, |(stem, _)| stem) } else { name };
            (format!("{stem}.webp"), webp.into())
        }
        None => (name.to_string(), data.into()),
    }
}

// to_webp for downloaded images.
pub fn all_to_webp(files: &[(String, Vec<u8>)]) -> Vec<(String, Vec<u8>)> {
    files.iter().map(|(name, data)| to_webp(name, data)).map(|(name, data)| (name, data.into_owned())).collect()
}

// The bytes to show for an image in a small tile (library covers, the Assets page): a scaled-down
// copy, made and saved in `thumbs` the first time it's asked for. The row follows the image when
// it's moved or renamed and goes when it's deleted (see open_db).
pub fn thumb(db: &Connection, book: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
    let (folder, name) = (parent_of(path), base_name(path));
    let saved: Option<Option<Vec<u8>>> =
        db.query_row("SELECT data FROM thumbs WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, folder, name], |r| r.get(0)).optional().map_err(err)?;
    match saved {
        Some(Some(small)) => return Ok(Some(small)),
        // Too small, or unreadable: shown as it is.
        Some(None) => return get(db, book, path),
        None => {}
    }
    // Videos have no thumbnail: tiles show their first frame (see the renderer's assets.ts).
    if is_video_name(&name) {
        return Ok(None);
    }
    let Some(data) = get(db, book, path)? else { return Ok(None) };
    if data.len() < THUMB_MIN_BYTES {
        return Ok(Some(data));
    }
    let small = make_thumb(&data);
    // Fails only when the image went in the meantime; it's made again next time otherwise.
    let _ = db.execute("INSERT OR REPLACE INTO thumbs (book, folder, name, data) VALUES (?1, ?2, ?3, ?4)", params![book, folder, name, small]);
    Ok(Some(small.unwrap_or(data)))
}

// Adds an image to a folder ("" = top level; made if missing) unless the folder has one with that name.
pub fn add(db: &Connection, book: &str, folder: &str, name: &str, data: &[u8]) -> Result<(), String> {
    add_folder(db, book, folder)?;
    db.execute("INSERT OR IGNORE INTO images (book, name, folder, data) VALUES (?1, ?2, ?3, ?4)", params![book, name, folder, data]).map_err(err)?;
    Ok(())
}

// `name`, or "Map 1.png", "Map 2.png"... when the folder already has an image with it.
fn free_name(db: &Connection, book: &str, folder: &str, name: &str) -> Result<String, String> {
    let (stem, ext) = name.rsplit_once('.').map_or((name, String::new()), |(s, e)| (s, format!(".{e}")));
    let mut candidate = name.to_string();
    for i in 1.. {
        if !exists(db, book, &join_rel(folder, &candidate))? {
            break;
        }
        candidate = format!("{stem} {i}{ext}");
    }
    Ok(candidate)
}

// Adds an image or video file's bytes to a folder under a name free there; returns its path.
pub fn import(db: &Connection, book: &str, folder: &str, file_name: &str, data: &[u8]) -> Result<String, String> {
    let (ext, _) = kind(data).ok_or(format!("\"{file_name}\" is not a PNG, JPEG, GIF or WebP image, or an MP4, MOV or WebM video"))?;
    if data.len() > MAX_BYTES {
        return Err(format!("\"{file_name}\" is bigger than 1 GB"));
    }
    // A name whose extension doesn't match the bytes (a video named .png) gets the right one.
    let video = ext == "mp4" || ext == "mov" || ext == "webm";
    let name = if is_image_name(file_name) && is_video_name(file_name) == video { file_name.to_string() } else { format!("{file_name}.{ext}") };
    if !folder_exists(db, book, folder)? {
        return Err(format!("\"{folder}\" no longer exists"));
    }
    let name = free_name(db, book, folder, &name)?;
    add(db, book, folder, &name, data)?;
    Ok(join_rel(folder, &name))
}

// Adds downloaded images to `folder`/`sub` (made if missing) under their own names, skipping ones
// already there, so importing the same pixiv artwork again doesn't duplicate it, even if it was saved
// before pictures became WebP; returns the images' paths, both new and already present.
pub fn import_into(db: &Connection, book: &str, folder: &str, sub: &str, files: &[(String, Vec<u8>)]) -> Result<Vec<String>, String> {
    if !folder_exists(db, book, folder)? {
        return Err(format!("\"{folder}\" no longer exists"));
    }
    let dest = join_rel(folder, sub);
    add_folder(db, book, &dest)?;
    let mut paths = Vec::new();
    for (name, data) in files {
        let stem = name.rsplit_once('.').map_or(name.as_str(), |(stem, _)| stem);
        let mut here = None;
        for path in std::iter::once(join_rel(&dest, name)).chain(IMAGE_EXTS.iter().map(|ext| join_rel(&dest, &format!("{stem}.{ext}")))) {
            if exists(db, book, &path)? {
                here = Some(path);
                break;
            }
        }
        paths.push(match here {
            Some(path) => path,
            None => import(db, book, &dest, name, data)?,
        });
    }
    Ok(paths)
}

// Image folders only organize images (no notes or sections); every folder's parent has a row too.
pub fn add_folder(db: &Connection, book: &str, path: &str) -> Result<(), String> {
    let mut dir = path;
    while !dir.is_empty() {
        db.execute("INSERT OR IGNORE INTO image_folders (book, path) VALUES (?1, ?2)", params![book, dir]).map_err(err)?;
        dir = parent_of(dir);
    }
    Ok(())
}

fn folder_exists(db: &Connection, book: &str, path: &str) -> Result<bool, String> {
    let found = db.query_row("SELECT 1 FROM image_folders WHERE book = ?1 AND path = ?2", params![book, path], |_| Ok(())).optional().map_err(err)?;
    Ok(path.is_empty() || found.is_some())
}

// SQL matching a folder `?2` and everything under it, in column `col`.
fn under(col: &str) -> String {
    format!("({col} = ?2 OR substr({col}, 1, length(?2) + 1) = ?2 || '/')")
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Listing {
    // Folder paths ("A/B"), sorted.
    pub folders: Vec<String>,
    // (name, folder) of every image, sorted by name.
    pub images: Vec<(String, String)>,
}

pub fn list(db: &Connection, book: &str) -> Result<Listing, String> {
    let mut stmt = db.prepare("SELECT path FROM image_folders WHERE book = ?1 ORDER BY path COLLATE NOCASE").map_err(err)?;
    let folders = stmt.query_map([book], |r| r.get(0)).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    let mut stmt = db.prepare("SELECT name, folder FROM images WHERE book = ?1 ORDER BY name COLLATE NOCASE, folder").map_err(err)?;
    let images = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
    Ok(Listing { folders, images })
}

// Every book's images and videos as (name, folder) pairs by book id, each book's in folder order.
pub fn list_all(db: &Connection) -> Result<HashMap<String, Vec<(String, String)>>, String> {
    let mut stmt = db.prepare("SELECT book, name, folder FROM images ORDER BY folder COLLATE NOCASE, name COLLATE NOCASE").map_err(err)?;
    let rows = stmt.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))).map_err(err)?;
    let mut all: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for row in rows {
        let (book, image) = row.map_err(err)?;
        all.entry(book).or_default().push(image);
    }
    Ok(all)
}

// Points the embeds in a note's text (![[path]] or ![[path|alt]]) at other images: `map` gives an
// embedded path's replacement, if any. None when nothing changed.
pub fn repoint_text(text: &str, map: &dyn Fn(&str) -> Option<String>) -> Option<String> {
    let (mut out, mut rest, mut changed) = (String::new(), text, false);
    while let Some(i) = rest.find("![[") {
        let body = &rest[i + 3..];
        let Some(end) = body.find("]]") else { break };
        let target = &body[..body[..end].find('|').unwrap_or(end)];
        out.push_str(&rest[..i + 3]);
        match map(target) {
            Some(to) => {
                out.push_str(&to);
                changed = true;
            }
            None => out.push_str(target),
        }
        rest = &body[target.len()..];
    }
    out.push_str(rest);
    changed.then_some(out)
}

// Points the book's notes and cover at images' new paths (old path -> new path), after they moved
// or were renamed.
fn repoint(db: &Connection, book: &str, moves: &HashMap<String, String>) -> Result<(), String> {
    if moves.is_empty() {
        return Ok(());
    }
    let map = |p: &str| moves.get(p).cloned();
    let notes: Vec<(String, String)> = {
        let mut stmt = db.prepare("SELECT path, text FROM entries WHERE book = ?1 AND instr(text, '![[') > 0").map_err(err)?;
        let rows = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err)?;
        rows
    };
    for (path, text) in notes {
        if let Some(text) = repoint_text(&text, &map) {
            db.execute("UPDATE entries SET text = ?3 WHERE book = ?1 AND path = ?2", params![book, path, text]).map_err(err)?;
        }
    }
    let cover: Option<String> = db.query_row("SELECT cover FROM books WHERE id = ?1", [book], |r| r.get(0)).optional().map_err(err)?.flatten();
    if let Some(to) = cover.as_deref().and_then(map) {
        db.execute("UPDATE books SET cover = ?2 WHERE id = ?1", params![book, to]).map_err(err)?;
    }
    Ok(())
}

// Points embeds and the cover that name an image without its folder (in books made before images
// were known by path, or imported from Obsidian) at the image's path. When several folders have an
// image with that name, the first folder in alphabetical order wins.
pub fn resolve_names(db: &Connection, book: &str) -> Result<(), String> {
    let mut by_name = HashMap::new();
    let mut paths = HashSet::new();
    let mut stmt = db.prepare("SELECT name, folder FROM images WHERE book = ?1 ORDER BY folder DESC").map_err(err)?;
    for row in stmt.query_map([book], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(err)? {
        let (name, folder) = row.map_err(err)?;
        let path = join_rel(&folder, &name);
        paths.insert(path.clone());
        by_name.insert(name, path);
    }
    drop(stmt);
    let moves = by_name.into_iter().filter(|(name, path)| name != path && !paths.contains(name)).collect();
    repoint(db, book, &moves)
}

// Deletes an image, and the book cover if it was that image.
pub fn remove(db: &Connection, book: &str, path: &str) -> Result<(), String> {
    db.execute("DELETE FROM images WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, parent_of(path), base_name(path)]).map_err(err)?;
    db.execute("UPDATE books SET cover = NULL WHERE id = ?1 AND cover = ?2", params![book, path]).map_err(err)?;
    Ok(())
}

// Moves an image into an existing folder ("" = top level), renamed "Map 1.png"... when the folder
// has an image with its name. Points notes and the cover at it; returns its new path.
pub fn move_to(db: &Connection, book: &str, path: &str, folder: &str) -> Result<String, String> {
    if !folder_exists(db, book, folder)? {
        return Err(format!("\"{folder}\" no longer exists"));
    }
    if parent_of(path) == folder {
        return Ok(path.to_string());
    }
    let name = free_name(db, book, folder, base_name(path))?;
    let tx = db.unchecked_transaction().map_err(err)?;
    let n = tx
        .execute("UPDATE images SET folder = ?4, name = ?5 WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, parent_of(path), base_name(path), folder, name])
        .map_err(err)?;
    if n == 0 {
        return Err(format!("\"{path}\" no longer exists"));
    }
    let to = join_rel(folder, &name);
    repoint(&tx, book, &HashMap::from([(path.to_string(), to.clone())]))?;
    tx.commit().map_err(err)?;
    Ok(to)
}

// Makes folder `name` in `parent`; returns its path.
pub fn create_folder(db: &Connection, book: &str, parent: &str, name: &str) -> Result<String, String> {
    move_folder(db, book, None, parent, name)
}

// Moves and/or renames folder `path` (with everything in it) to `parent`/`name`, pointing notes
// and the cover at its images' new paths, or with `path` None makes a new folder there. Returns
// the folder's new path.
pub fn move_folder(db: &Connection, book: &str, path: Option<&str>, parent: &str, name: &str) -> Result<String, String> {
    let name = name.trim();
    if let Some(bad) = bad_name(name) {
        return Err(bad);
    }
    let to = join_rel(parent, name);
    if path == Some(to.as_str()) {
        return Ok(to);
    }
    if path.is_some_and(|p| parent == p || parent.starts_with(&format!("{p}/"))) {
        return Err("A folder can't go inside itself".into());
    }
    if !folder_exists(db, book, parent)? {
        return Err(format!("\"{parent}\" no longer exists"));
    }
    // Case-insensitive, since exported folders land on disk (renaming "maps" to "Maps" is fine).
    let taken = db
        .query_row("SELECT 1 FROM image_folders WHERE book = ?1 AND path = ?2 COLLATE NOCASE AND path != ?3", params![book, to, path.unwrap_or("")], |_| Ok(()))
        .optional()
        .map_err(err)?;
    if taken.is_some() {
        return Err(format!("\"{name}\" already exists"));
    }
    let Some(from) = path else {
        add_folder(db, book, &to)?;
        return Ok(to);
    };
    let tx = db.unchecked_transaction().map_err(err)?;
    let moves: HashMap<String, String> = {
        let mut stmt = tx.prepare(&format!("SELECT folder, name FROM images WHERE book = ?1 AND {}", under("folder"))).map_err(err)?;
        let rows = stmt.query_map(params![book, from], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(err)?;
        rows.map(|r| r.map(|(f, n)| (join_rel(&f, &n), join_rel(&format!("{to}{}", &f[from.len()..]), &n))))
            .collect::<Result<_, _>>()
            .map_err(err)?
    };
    let sql = |table: &str, col: &str| format!("UPDATE {table} SET {col} = ?3 || substr({col}, length(?2) + 1) WHERE book = ?1 AND {}", under(col));
    tx.execute(&sql("image_folders", "path"), params![book, from, to]).map_err(err)?;
    tx.execute(&sql("images", "folder"), params![book, from, to]).map_err(err)?;
    repoint(&tx, book, &moves)?;
    tx.commit().map_err(err)?;
    Ok(to)
}

// Deletes a folder, its subfolders and their images; returns the deleted images' paths.
pub fn remove_folder(db: &Connection, book: &str, path: &str) -> Result<Vec<String>, String> {
    let tx = db.unchecked_transaction().map_err(err)?;
    let paths: Vec<String> = {
        let mut stmt = tx.prepare(&format!("SELECT folder, name FROM images WHERE book = ?1 AND {} ORDER BY folder, name", under("folder"))).map_err(err)?;
        let rows = stmt.query_map(params![book, path], |r| Ok(join_rel(&r.get::<_, String>(0)?, &r.get::<_, String>(1)?))).map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)?
    };
    for p in &paths {
        remove(&tx, book, p)?;
    }
    tx.execute(&format!("DELETE FROM image_folders WHERE book = ?1 AND {}", under("path")), params![book, path]).map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(paths)
}

// Renames an image within its folder, keeping its extension when the new name has none, and
// points the notes that embed it and the book cover at it. Returns its new path.
pub fn rename(db: &Connection, book: &str, path: &str, new_name: &str) -> Result<String, String> {
    let (folder, name) = (parent_of(path), base_name(path));
    let mut new_name = new_name.trim().to_string();
    if let Some(bad) = bad_name(&new_name) {
        return Err(bad);
    }
    if !is_image_name(&new_name) {
        if let Some((_, ext)) = name.rsplit_once('.') {
            new_name = format!("{new_name}.{ext}");
        }
    }
    let to = join_rel(folder, &new_name);
    if new_name == name {
        return Ok(to);
    }
    if exists(db, book, &to)? {
        return Err(format!("\"{new_name}\" already exists in this folder"));
    }
    let tx = db.unchecked_transaction().map_err(err)?;
    if tx.execute("UPDATE images SET name = ?4 WHERE book = ?1 AND folder = ?2 AND name = ?3", params![book, folder, name, new_name]).map_err(err)? == 0 {
        return Err(format!("\"{path}\" no longer exists"));
    }
    repoint(&tx, book, &HashMap::from([(path.to_string(), to.clone())]))?;
    tx.commit().map_err(err)?;
    Ok(to)
}

// (folder, name, bytes) of every image. Only tests read them all at once (export_zip goes row by row).
#[cfg(test)]
pub fn all(db: &Connection, book: &str) -> Result<Vec<(String, String, Vec<u8>)>, String> {
    let mut stmt = db.prepare("SELECT folder, name, data FROM images WHERE book = ?1 ORDER BY folder, name").map_err(err)?;
    let rows = stmt.query_map([book], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(err)?.collect::<Result<_, _>>().map_err(err);
    rows
}

// Sends a request, giving up when cancelled; returns the body of a successful response.
async fn fetch(req: reqwest::RequestBuilder, cancel: &CancellationToken) -> Result<Vec<u8>, String> {
    let stopped = || "Stopped".to_string();
    let req = req.header("user-agent", concat!("obsidian-clone/", env!("CARGO_PKG_VERSION"))).timeout(std::time::Duration::from_secs(180));
    let res = tokio::select! {
        _ = cancel.cancelled() => return Err(stopped()),
        r = req.send() => r.map_err(|e| {
            let why = std::error::Error::source(&e).map_or(e.to_string(), |s| s.to_string());
            format!("Could not reach the image server ({why})")
        })?,
    };
    let status = res.status();
    let body = tokio::select! {
        _ = cancel.cancelled() => return Err(stopped()),
        b = res.bytes() => b.map_err(err)?,
    };
    if !status.is_success() {
        let json: Value = serde_json::from_slice(&body).unwrap_or_default();
        // OpenAI-style {"error": {...}}, or Cloudflare's {"errors": [...]}.
        if let Some(msg) = json["error"]["message"].as_str().or(json["errors"][0]["message"].as_str()) {
            return Err(msg.to_string());
        }
        return Err(format!("{status}: {}", String::from_utf8_lossy(&body).chars().take(500).collect::<String>()));
    }
    Ok(body.to_vec())
}

// Reads `data[0].b64_json` from an OpenAI-style images response.
pub fn parse_b64(body: &[u8]) -> Result<Vec<u8>, String> {
    let json: Value = serde_json::from_slice(body).map_err(|_| "The image server did not return JSON")?;
    if !json["error"].is_null() {
        return Err(json["error"]["message"].as_str().map_or(json["error"].to_string(), String::from));
    }
    let b64 = json["data"][0]["b64_json"].as_str().ok_or("The image server returned no b64_json image")?;
    base64::engine::general_purpose::STANDARD.decode(b64).map_err(err)
}

// Reads `result.image` (base64) from a Workers AI response.
pub fn parse_cloudflare(body: &[u8]) -> Result<Vec<u8>, String> {
    let json: Value = serde_json::from_slice(body).map_err(|_| "Cloudflare did not return JSON")?;
    let b64 = json["result"]["image"].as_str().ok_or("Cloudflare returned no image")?;
    base64::engine::general_purpose::STANDARD.decode(b64).map_err(err)
}

// Generates an image with the configured provider; returns its bytes.
pub async fn generate(cfg: &Image, prompt: &str, width: u32, height: u32, cancel: &CancellationToken) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::new();
    let data = if cfg.provider == "openai" {
        let o = &cfg.openai;
        let mut body = json!({ "prompt": prompt, "n": 1, "size": format!("{width}x{height}"), "response_format": "b64_json" });
        if !o.model.is_empty() {
            body["model"] = json!(o.model);
        }
        let mut req = client
            .post(format!("{}/images/generations", o.base_url.trim_end_matches('/')))
            .header("content-type", "application/json")
            .body(body.to_string());
        if !o.api_key.is_empty() {
            req = req.bearer_auth(&o.api_key);
        }
        parse_b64(&fetch(req, cancel).await?)?
    } else if cfg.provider == "cloudflare" {
        let c = &cfg.cloudflare;
        if c.account_id.is_empty() || c.api_token.is_empty() {
            return Err("Add your Cloudflare account ID and API token in Settings → Images".into());
        }
        // FLUX.2 [klein] takes form fields; sides must be 256-1920.
        let side = |n: u32| n.clamp(256, 1920).to_string();
        let form = reqwest::multipart::Form::new().text("prompt", prompt.to_string()).text("width", side(width)).text("height", side(height));
        let req = client
            .post(format!("https://api.cloudflare.com/client/v4/accounts/{}/ai/run/@cf/black-forest-labs/flux-2-klein-4b", c.account_id))
            .bearer_auth(&c.api_token)
            .multipart(form);
        parse_cloudflare(&fetch(req, cancel).await?)?
    } else {
        // Pollinations' anonymous endpoint; a random seed so the same prompt gives a new picture.
        let mut url = reqwest::Url::parse("https://image.pollinations.ai/prompt/").map_err(err)?;
        url.path_segments_mut().map_err(|_| "bad url")?.pop_if_empty().push(prompt);
        let seed = crate::books::random(1 << 31).to_string();
        url.query_pairs_mut()
            .append_pair("width", &width.to_string())
            .append_pair("height", &height.to_string())
            .append_pair("nologo", "true")
            .append_pair("seed", &seed);
        fetch(client.get(url), cancel).await?
    };
    kind(&data).ok_or("The image server did not return an image")?;
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rename_updates_embeds_and_cover() {
        let db = &crate::files::tests::test_db();
        add(db, "b", "Maps", "Map.png", b"\x89PNG").unwrap();
        add(db, "b", "Maps", "Other.png", b"\x89PNG").unwrap();
        add(db, "b", "", "Map.png", b"\x89PNG").unwrap();
        crate::books::set_cover(db, "b", Some("Maps/Map.png")).unwrap();
        crate::files::write(db, "b", "Note.md", "![[Maps/Map.png]] and ![[Maps/Map.png|alt]], not ![[Map.png]] or ![[Maps/Map.png.png]]").unwrap();

        assert_eq!(rename(db, "b", "Maps/Map.png", "World").unwrap(), "Maps/World.png", "keeps the extension and folder");
        assert_eq!(crate::files::read(db, "b", "Note.md").unwrap(), "![[Maps/World.png]] and ![[Maps/World.png|alt]], not ![[Map.png]] or ![[Maps/Map.png.png]]");
        assert_eq!(crate::books::list(db).unwrap()[0].cover.as_deref(), Some("Maps/World.png"));
        assert!(rename(db, "b", "Maps/World.png", "Other.png").unwrap_err().contains("already exists"));
        assert_eq!(rename(db, "b", "Map.png", "World.png").unwrap(), "World.png", "only the same folder clashes");
        assert!(rename(db, "b", "World.png", "a/b").is_err());
    }

    #[test]
    fn lists_every_books_images() {
        let db = &crate::files::tests::test_db();
        let other = crate::books::create(db, "Other", None).unwrap();
        add(db, "b", "Maps", "a.png", b"\x89PNG").unwrap();
        add(db, "b", "", "z.png", b"\x89PNG").unwrap();
        add(db, &other, "", "Map.png", b"\x89PNG").unwrap();
        let all = list_all(db).unwrap();
        let pair = |n: &str, f: &str| (n.to_string(), f.to_string());
        assert_eq!(all["b"], [pair("z.png", ""), pair("a.png", "Maps")], "the top level first");
        assert_eq!(all[&other], [pair("Map.png", "")]);
    }

    #[test]
    fn folders() {
        let db = &crate::files::tests::test_db();
        let png = b"\x89PNG";
        let folders = |db| list(db, "b").unwrap().folders;
        let images = |db| list(db, "b").unwrap().images.into_iter().map(|(n, f)| join_rel(&f, &n)).collect::<Vec<_>>();

        assert_eq!(import(db, "b", "", "Map.png", png).unwrap(), "Map.png");
        assert_eq!(import(db, "b", "", "Map.png", png).unwrap(), "Map 1.png", "names stay unique in a folder");
        assert_eq!(import(db, "b", "", "photo", png).unwrap(), "photo.png");
        assert!(import(db, "b", "", "notes.png", b"hello").is_err(), "checks the bytes");
        assert!(import(db, "b", "Nope", "x.png", png).is_err());

        assert_eq!(create_folder(db, "b", "", "Maps").unwrap(), "Maps");
        assert_eq!(create_folder(db, "b", "Maps", "Old").unwrap(), "Maps/Old");
        assert!(create_folder(db, "b", "", "maps").unwrap_err().contains("already exists"));
        assert!(create_folder(db, "b", "", "a/b").is_err());
        assert_eq!(import(db, "b", "Maps/Old", "Map.png", png).unwrap(), "Maps/Old/Map.png", "other folders may have the name");
        crate::files::write(db, "b", "Note.md", "![[Map.png]] ![[Maps/Old/Map.png|x]]").unwrap();
        assert_eq!(move_to(db, "b", "Map.png", "Maps/Old").unwrap(), "Maps/Old/Map 1.png", "renamed when the folder has the name");
        assert_eq!(crate::files::read(db, "b", "Note.md").unwrap(), "![[Maps/Old/Map 1.png]] ![[Maps/Old/Map.png|x]]");
        assert!(move_to(db, "b", "Map 1.png", "Nope").is_err());
        assert_eq!(images(db), ["Map 1.png", "Maps/Old/Map 1.png", "Maps/Old/Map.png", "photo.png"]);

        assert!(move_folder(db, "b", Some("Maps"), "Maps/Old", "Maps").is_err(), "not into itself");
        assert_eq!(move_folder(db, "b", Some("Maps/Old"), "", "Archive").unwrap(), "Archive");
        assert_eq!(crate::files::read(db, "b", "Note.md").unwrap(), "![[Archive/Map 1.png]] ![[Archive/Map.png|x]]", "embeds follow the folder");
        assert_eq!(move_folder(db, "b", Some("Maps"), "Archive", "Maps").unwrap(), "Archive/Maps");
        assert_eq!(folders(db), ["Archive", "Archive/Maps"]);
        assert_eq!(images(db), ["Map 1.png", "Archive/Map 1.png", "Archive/Map.png", "photo.png"]);

        crate::books::set_cover(db, "b", Some("Archive/Map.png")).unwrap();
        assert_eq!(remove_folder(db, "b", "Archive").unwrap(), ["Archive/Map 1.png", "Archive/Map.png"]);
        assert!(folders(db).is_empty());
        assert_eq!(crate::books::list(db).unwrap()[0].cover, None, "the cover went with it");
        remove(db, "b", "photo.png").unwrap();
        assert_eq!(images(db), ["Map 1.png"]);
    }

    #[test]
    fn imports_into_a_subfolder_once() {
        let db = &crate::files::tests::test_db();
        let files = [("1_p0.png".to_string(), b"\x89PNG".to_vec()), ("1_p1.jpg".to_string(), b"\xFF\xD8".to_vec())];
        assert_eq!(import_into(db, "b", "", "1", &files).unwrap(), ["1/1_p0.png", "1/1_p1.jpg"]);
        assert_eq!(import_into(db, "b", "", "1", &files).unwrap(), ["1/1_p0.png", "1/1_p1.jpg"], "no duplicates the second time");
        assert_eq!(list(db, "b").unwrap().images.len(), 2);
        create_folder(db, "b", "", "Art").unwrap();
        assert_eq!(import_into(db, "b", "Art", "1", &files[..1]).unwrap(), ["Art/1/1_p0.png"]);
        assert!(import_into(db, "b", "Nope", "1", &files).is_err());
        let webp = [("1_p0.webp".to_string(), b"RIFF1234WEBP".to_vec())];
        assert_eq!(import_into(db, "b", "", "1", &webp).unwrap(), ["1/1_p0.png"], "saved before as a PNG");
    }

    fn encoded(img: impl Into<image::DynamicImage>, format: image::ImageFormat) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        img.into().write_to(&mut out, format).unwrap();
        out.into_inner()
    }

    #[test]
    fn saves_pictures_as_webp_when_smaller() {
        let soft = image::RgbImage::from_fn(200, 100, |x, y| image::Rgb([x as u8, (y * 2) as u8, (x * y / 100) as u8]));
        for (name, format) in [("a.b.png", image::ImageFormat::Png), ("a.b.JPG", image::ImageFormat::Jpeg)] {
            let data = encoded(soft.clone(), format);
            let (saved, webp) = to_webp(name, &data);
            assert_eq!(saved, "a.b.webp");
            assert_eq!(kind(&webp).unwrap().0, "webp");
            assert!(webp.len() < data.len());
            let img = image::load_from_memory(&webp).unwrap();
            assert_eq!((img.width(), img.height()), (200, 100));
        }
        let png = encoded(soft.clone(), image::ImageFormat::Png);
        assert_eq!(to_webp("photo", &png).0, "photo.webp", "a name without an extension");

        let clear = image::RgbaImage::from_fn(200, 100, |x, y| image::Rgba([x as u8, y as u8, 90, if x < 100 { 0 } else { 255 }]));
        let png = encoded(clear, image::ImageFormat::Png);
        let img = image::load_from_memory(&to_webp("a.png", &png).1).unwrap().to_rgba8();
        assert_eq!((img.get_pixel(10, 50)[3], img.get_pixel(190, 50)[3]), (0, 255), "stays see-through");
    }

    #[test]
    fn keeps_originals_webp_would_not_improve() {
        let same = |name: &str, data: &[u8], why: &str| {
            let (saved, bytes) = to_webp(name, data);
            assert_eq!((saved.as_str(), &*bytes), (name, data), "{why}");
        };
        // Noise at a low JPEG quality: at 90, the WebP keeps far more of it.
        let mut seed = 1u32;
        let noise = image::RgbImage::from_fn(100, 100, |_, _| {
            image::Rgb([0; 3].map(|_: u8| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                (seed >> 24) as u8
            }))
        });
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 10).encode_image(&noise).unwrap();
        assert!(encode_webp(&jpeg).unwrap().len() > jpeg.len());
        same("a.jpg", &jpeg, "WebP is bigger");

        let soft = image::RgbImage::from_fn(200, 100, |x, y| image::Rgb([x as u8, y as u8, 90]));
        // An animated PNG's frame count comes right after the 33 bytes of signature and header.
        let mut animated = encoded(soft.clone(), image::ImageFormat::Png);
        animated.splice(33..33, *b"\x00\x00\x00\x08\x61\x63\x54\x4c\x00\x00\x00\x01\x00\x00\x00\x00\xb4\x2d\xe9\xa0");
        same("a.png", &animated, "animated");

        let with_profile = |profile: &[u8]| {
            use image::ImageEncoder;
            let mut out = Vec::new();
            let mut encoder = image::codecs::png::PngEncoder::new(&mut out);
            encoder.set_icc_profile(profile.to_vec()).unwrap();
            encoder.write_image(&soft, 200, 100, image::ExtendedColorType::Rgb8).unwrap();
            out
        };
        same("a.png", &with_profile(b"Display P3"), "its colors would shift");
        assert_eq!(to_webp("a.png", &with_profile(b"s\0R\0G\0B\0")).0, "a.webp");

        same("a.gif", b"GIF89a", "a GIF");
        same("a.mp4", b"\0\0\0\x18ftypisom", "a video");
        same("a.png", b"\x89PNG", "unreadable");
    }

    #[test]
    fn points_names_at_paths() {
        let db = &crate::files::tests::test_db();
        add(db, "b", "Naruto", "page1.PNG", b"\x89PNG").unwrap();
        add(db, "b", "B", "same.png", b"\x89PNG").unwrap();
        add(db, "b", "A", "same.png", b"\x89PNG").unwrap();
        add(db, "b", "", "top.png", b"\x89PNG").unwrap();
        crate::books::set_cover(db, "b", Some("page1.PNG")).unwrap();
        crate::files::write(db, "b", "Note.md", "![[page1.PNG]] ![[page1.PNG|alt]] ![[same.png]] ![[top.png]] ![[gone.png]] ![[unclosed").unwrap();
        resolve_names(db, "b").unwrap();
        assert_eq!(crate::files::read(db, "b", "Note.md").unwrap(), "![[Naruto/page1.PNG]] ![[Naruto/page1.PNG|alt]] ![[A/same.png]] ![[top.png]] ![[gone.png]] ![[unclosed");
        assert_eq!(crate::books::list(db).unwrap()[0].cover.as_deref(), Some("Naruto/page1.PNG"));
    }

    #[test]
    fn migrates_name_keyed_images() {
        let file = std::env::temp_dir().join(format!("images-migrate-{}.db", crate::books::random(1 << 40)));
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch(
                "CREATE TABLE books (id TEXT PRIMARY KEY, title TEXT NOT NULL, color TEXT NOT NULL, ts INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 0, cover TEXT, summary TEXT NOT NULL DEFAULT '');
                CREATE TABLE entries (book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, path TEXT NOT NULL, text TEXT, PRIMARY KEY (book, path));
                CREATE TABLE images (book TEXT NOT NULL REFERENCES books ON DELETE CASCADE, name TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', data BLOB NOT NULL, PRIMARY KEY (book, name));
                INSERT INTO books VALUES ('b', 'Saga', '#fff', 0, 0, 'page1.PNG', '');
                INSERT INTO entries VALUES ('b', 'Note.md', '![[page1.PNG]]');
                INSERT INTO images VALUES ('b', 'page1.PNG', 'Naruto', X'89504E47');",
            )
            .unwrap();
        }
        let db = &crate::books::open_db(&file).unwrap();
        assert_eq!(crate::files::read(db, "b", "Note.md").unwrap(), "![[Naruto/page1.PNG]]");
        assert_eq!(crate::books::list(db).unwrap()[0].cover.as_deref(), Some("Naruto/page1.PNG"));
        add(db, "b", "", "page1.PNG", b"\x89PNG").unwrap();
        assert_eq!(list(db, "b").unwrap().images.len(), 2, "names now repeat across folders");
        drop(crate::books::open_db(&file).unwrap());
        let _ = std::fs::remove_file(&file);
    }

    // A PNG of noise, which doesn't compress, so it's over THUMB_MIN_BYTES.
    fn noise_png(w: u32, h: u32) -> Vec<u8> {
        let mut seed = 1u32;
        let img = image::RgbImage::from_fn(w, h, |_, _| {
            let mut px = [0u8; 3];
            for c in &mut px {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *c = (seed >> 24) as u8;
            }
            image::Rgb(px)
        });
        let mut out = std::io::Cursor::new(Vec::new());
        img.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn thumbnails_follow_their_image() {
        let db = &crate::files::tests::test_db();
        let big = noise_png(600, 1000);
        assert!(big.len() > THUMB_MIN_BYTES);
        add(db, "b", "Art", "Big.png", &big).unwrap();
        add(db, "b", "", "tiny.png", b"\x89PNG").unwrap();
        let thumbs = |db: &Connection| db.query_row("SELECT count(*) FROM thumbs", [], |r| r.get::<_, i64>(0)).unwrap();

        let small = thumb(db, "b", "Art/Big.png").unwrap().unwrap();
        let img = image::load_from_memory(&small).unwrap();
        assert_eq!((img.width(), img.height(), kind(&small).unwrap().0), (400, 667, "jpg"), "short side 400, as JPEG");
        assert_eq!(thumb(db, "b", "Art/Big.png").unwrap().unwrap(), small, "saved and reused");
        assert_eq!(thumb(db, "b", "tiny.png").unwrap().unwrap(), b"\x89PNG", "small images are their own thumbnail");
        assert_eq!(thumb(db, "b", "gone.png").unwrap(), None);
        assert_eq!(thumbs(db), 1);

        rename(db, "b", "Art/Big.png", "Moved").unwrap();
        move_folder(db, "b", Some("Art"), "", "Pictures").unwrap();
        let path: String = db.query_row("SELECT folder || '/' || name FROM thumbs", [], |r| r.get(0)).unwrap();
        assert_eq!(path, "Pictures/Moved.png", "moves with its image");
        remove(db, "b", "Pictures/Moved.png").unwrap();
        assert_eq!(thumbs(db), 0, "deleted with its image");

        assert_eq!(make_thumb(b"not an image"), None);
        assert_eq!(make_thumb(&noise_png(300, 300)), None, "already small");
    }

    #[test]
    fn detects_images_and_reads_b64() {
        assert_eq!(kind(b"\x89PNG\r\n\x1a\n").unwrap().0, "png");
        assert_eq!(kind(b"RIFF1234WEBPVP8 ").unwrap().1, "image/webp");
        assert_eq!(kind(b"<html>"), None);
        assert!(is_image_name("Map.JPG") && !is_image_name("png") && !is_image_name("note.md"));
        assert_eq!(kind(b"\0\0\0\x20ftypisom\0\0"), Some(("mp4", "video/mp4")));
        assert_eq!(kind(b"\0\0\0\x14ftypqt  \0\0"), Some(("mov", "video/mp4")));
        assert_eq!(kind(b"\x1A\x45\xDF\xA3\x9F"), Some(("webm", "video/webm")));
        assert!(is_image_name("Clip.MP4") && is_video_name("clip.webm") && !is_video_name("anim.gif"));
    }

    #[test]
    fn videos_import_and_stream_in_ranges() {
        let db = &crate::files::tests::test_db();
        let mp4 = [&b"\0\0\0\x20ftypisom"[..], &[7; 100]].concat();
        assert_eq!(import(db, "b", "", "Clip.mp4", &mp4).unwrap(), "Clip.mp4");
        assert_eq!(import(db, "b", "", "clip.png", &mp4).unwrap(), "clip.png.mp4", "named after what it is");
        assert_eq!(thumb(db, "b", "Clip.mp4").unwrap(), None, "no thumbnail");
        let v = open(db, "b", "Clip.mp4").unwrap().unwrap();
        assert_eq!((v.len, v.mime), (112, "video/mp4"));
        assert_eq!(v.read(4, 11).unwrap(), b"ftypisom");
        assert!(open(db, "b", "gone.mp4").unwrap().is_none());

        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=900-", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=0-", 100 * RANGE_CHUNK), Some((0, RANGE_CHUNK - 1)), "open ranges come in chunks");
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=500-5000", 1000), Some((500, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);

        let ok = json!({ "data": [{ "b64_json": "iVBORw==" }] }).to_string();
        assert_eq!(parse_b64(ok.as_bytes()).unwrap(), b"\x89PNG");
        let bad = json!({ "error": { "message": "no model loaded" } }).to_string();
        assert_eq!(parse_b64(bad.as_bytes()).unwrap_err(), "no model loaded");

        let cf = json!({ "result": { "image": "iVBORw==" }, "success": true, "errors": [] }).to_string();
        assert_eq!(parse_cloudflare(cf.as_bytes()).unwrap(), b"\x89PNG");
    }
}
