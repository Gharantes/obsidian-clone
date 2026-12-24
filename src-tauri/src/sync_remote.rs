use std::collections::BTreeMap;

pub const OFFLINE: &str = "Couldn't reach the sync service. Your changes are safe here and will sync later.";
pub const KEY_REFUSED: &str = "The sync service refused this device's access key. Paste a new one in Settings → Sync.";

// The sync service, as sync.rs uses it. Not async: a pass holds a database connection throughout,
// which can't move between the runtime's threads.
pub trait Remote {
    // Every document's id and version.
    fn list(&self) -> Result<BTreeMap<String, String>, String>;
    // A document's version and body, or None when there isn't one.
    fn get_doc(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String>;
    // Replaces version `base` (None: there must be no document yet); returns the new version, or
    // None when someone else wrote first.
    fn put_doc(&self, id: &str, body: &[u8], base: Option<&str>) -> Result<Option<String>, String>;
    fn has_blob(&self, hash: &str) -> Result<bool, String>;
    fn put_blob(&self, hash: &str, data: Vec<u8>) -> Result<(), String>;
    fn get_blob(&self, hash: &str) -> Result<Vec<u8>, String>;
}
