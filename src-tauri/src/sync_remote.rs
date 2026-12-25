// The sync service (sync-server/worker.js) as the app talks to it.

use crate::files::err;
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

pub const OFFLINE: &str = "Couldn't reach the sync service. Your changes are safe here and will sync later.";
pub const KEY_REFUSED: &str = "The sync service refused this device's access key. Paste a new one in Settings → Sync.";
const OUTDATED: &str = "The sync service needs an update to keep images by book. Run \"npm run setup\" in the sync-server folder.";
const NOT_THE_SERVICE: &str = "That address doesn't answer like the sync service. Check it in Settings → Sync.";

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
    // The hashes of the blobs a document has. Each document has its own.
    fn blobs(&self, id: &str) -> Result<BTreeSet<String>, String>;
    fn put_blob(&self, id: &str, hash: &str, data: Vec<u8>) -> Result<(), String>;
    fn get_blob(&self, id: &str, hash: &str) -> Result<Vec<u8>, String>;
    // Deletes all of a document's blobs; having none is fine.
    fn delete_blobs(&self, id: &str) -> Result<(), String>;
    // Deletes the blobs from before they were kept by document.
    fn delete_old_blobs(&self) -> Result<(), String>;
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
    // The one asking.
    pub current: bool,
}

// The service over HTTP. Its methods wait for the answer, so they're only for plain threads: on
// one of the async runtime's they'd panic.
pub struct Http {
    client: Client,
    address: Url,
    key: String,
}

impl Http {
    pub fn new(address: &str, key: &str) -> Result<Http, String> {
        let url = Url::parse(address.trim()).ok().filter(|u| u.scheme() == "https" || (u.scheme() == "http" && matches!(u.host_str(), Some("127.0.0.1" | "localhost"))));
        let address = url.ok_or("The address has to start with https://, like https://personal-sync.example.workers.dev")?;
        let key = key.trim();
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("That isn't an access key. Paste the whole key, without spaces.".into());
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(15))
            // Notices a connection that died, long before the limits below.
            .tcp_keepalive(Duration::from_secs(30))
            // Following one could hand the key to another site.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(err)?;
        Ok(Http { client, address, key: key.into() })
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        let mut url = self.address.clone();
        url.set_path(path);
        // The whole exchange, sending included: a 32 MB part gets time to go up a slow connection.
        // (reqwest's read_timeout would also count while sending, and cut that off.)
        let data = path.contains("/blobs/") || path.contains("/docs/");
        self.client.request(method, url).bearer_auth(&self.key).timeout(Duration::from_secs(if data { 30 * 60 } else { 60 }))
    }

    // The answer's status, version and body, when the status is one of `expected`.
    fn send(&self, request: RequestBuilder, expected: &[u16]) -> Result<(StatusCode, Option<String>, Vec<u8>), String> {
        tauri::async_runtime::block_on(async {
            let response: Response = request.send().await.map_err(|_| OFFLINE)?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED {
                return Err(KEY_REFUSED.into());
            }
            if !expected.contains(&status.as_u16()) {
                return Err(if status.is_server_error() { format!("The sync service had a problem ({status}). It will be tried again next time.") } else { NOT_THE_SERVICE.into() });
            }
            // Proxies that compress an answer mark its version as weak (W/).
            let version = response.headers().get("etag").and_then(|v| v.to_str().ok()).map(|v| v.trim_start_matches("W/").trim_matches('"').to_string());
            let body = response.bytes().await.map_err(|_| OFFLINE)?;
            Ok((status, version, body.to_vec()))
        })
    }

    // A request about blobs, which a service from before they were kept by document refuses with a 400.
    fn send_blobs(&self, method: Method, path: &str, expected: &[u16]) -> Result<(StatusCode, Vec<u8>), String> {
        let (status, _, body) = self.send(self.request(method, &format!("/v1/books/blobs{path}")), &[expected, &[400]].concat())?;
        if status == StatusCode::BAD_REQUEST { Err(OUTDATED.into()) } else { Ok((status, body)) }
    }

    pub fn name_device(&self, name: &str) -> Result<(), String> {
        self.send(self.request(Method::PUT, "/v1/devices/me").body(json!({ "name": name }).to_string()), &[204]).map(|_| ())
    }

    pub fn devices(&self) -> Result<Vec<Device>, String> {
        #[derive(Deserialize)]
        struct Answer {
            devices: Vec<Device>,
        }
        Ok(parse::<Answer>(&self.send(self.request(Method::GET, "/v1/devices"), &[200])?.2)?.devices)
    }

    // Lets another device in; returns its key, which can't be read again.
    pub fn add_device(&self) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Answer {
            key: String,
        }
        Ok(parse::<Answer>(&self.send(self.request(Method::POST, "/v1/devices"), &[201])?.2)?.key)
    }

    // One already gone is fine.
    pub fn remove_device(&self, id: &str) -> Result<(), String> {
        self.send(self.request(Method::DELETE, &format!("/v1/devices/{id}")), &[204, 404]).map(|_| ())
    }
}

fn parse<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, String> {
    serde_json::from_slice(body).map_err(|_| NOT_THE_SERVICE.into())
}

impl Remote for Http {
    fn list(&self) -> Result<BTreeMap<String, String>, String> {
        #[derive(Deserialize)]
        struct Answer {
            docs: BTreeMap<String, String>,
        }
        Ok(parse::<Answer>(&self.send(self.request(Method::GET, "/v1/books/docs"), &[200])?.2)?.docs)
    }

    fn get_doc(&self, id: &str) -> Result<Option<(String, Vec<u8>)>, String> {
        match self.send(self.request(Method::GET, &format!("/v1/books/docs/{id}")), &[200, 404])? {
            (StatusCode::OK, Some(version), body) => Ok(Some((version, body))),
            (StatusCode::OK, None, _) => Err(NOT_THE_SERVICE.into()),
            _ => Ok(None),
        }
    }

    fn put_doc(&self, id: &str, body: &[u8], base: Option<&str>) -> Result<Option<String>, String> {
        #[derive(Deserialize)]
        struct Answer {
            version: String,
        }
        let request = self.request(Method::PUT, &format!("/v1/books/docs/{id}")).body(body.to_vec());
        let request = match base {
            Some(version) => request.header("if-match", format!("\"{version}\"")),
            None => request.header("if-none-match", "*"),
        };
        match self.send(request, &[200, 412])? {
            (StatusCode::OK, _, body) => Ok(Some(parse::<Answer>(&body)?.version)),
            _ => Ok(None),
        }
    }

    fn blobs(&self, id: &str) -> Result<BTreeSet<String>, String> {
        #[derive(Deserialize)]
        struct Answer {
            blobs: BTreeSet<String>,
        }
        Ok(parse::<Answer>(&self.send_blobs(Method::GET, &format!("/{id}"), &[200])?.1)?.blobs)
    }

    fn put_blob(&self, id: &str, hash: &str, data: Vec<u8>) -> Result<(), String> {
        self.send(self.request(Method::PUT, &format!("/v1/books/blobs/{id}/{hash}")).body(data), &[204]).map(|_| ())
    }

    fn get_blob(&self, id: &str, hash: &str) -> Result<Vec<u8>, String> {
        match self.send_blobs(Method::GET, &format!("/{id}/{hash}"), &[200, 404])? {
            (StatusCode::OK, body) => Ok(body),
            _ => Err("One of its images is missing from the sync service.".into()),
        }
    }

    fn delete_blobs(&self, id: &str) -> Result<(), String> {
        self.send_blobs(Method::DELETE, &format!("/{id}"), &[204]).map(|_| ())
    }

    fn delete_old_blobs(&self) -> Result<(), String> {
        self.send_blobs(Method::DELETE, "", &[204]).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread::JoinHandle;

    // A server that gives one answer; joining it returns the request it got.
    fn serve(status: &str, headers: &str, body: &'static str) -> (Http, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let answer = format!("HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n{headers}\r\n{body}", body.len());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                request.extend(&buf[..n]);
                let text = String::from_utf8_lossy(&request).into_owned();
                let Some((head, sent)) = text.split_once("\r\n\r\n") else { continue };
                let length = head.to_lowercase().lines().find_map(|l| l.strip_prefix("content-length: ").map(|n| n.parse::<usize>().unwrap()));
                if sent.len() >= length.unwrap_or(0) {
                    stream.write_all(answer.as_bytes()).unwrap();
                    return text;
                }
            }
        });
        (Http::new(&address, "secret").unwrap(), server)
    }

    #[test]
    fn sends_key_and_condition() {
        let (http, server) = serve("200 OK", "", r#"{"version":"v2"}"#);
        assert_eq!(http.put_doc("one", b"body", Some("v1")).unwrap().as_deref(), Some("v2"));
        let request = server.join().unwrap();
        assert!(request.starts_with("PUT /v1/books/docs/one HTTP/1.1\r\n") && request.ends_with("\r\n\r\nbody"), "{request}");
        assert!(request.contains("authorization: Bearer secret\r\n") && request.contains("if-match: \"v1\"\r\n"), "{request}");
        let (http, server) = serve("200 OK", "", r#"{"version":"v1"}"#);
        http.put_doc("one", b"body", None).unwrap();
        assert!(server.join().unwrap().contains("if-none-match: *\r\n"));
    }

    #[test]
    fn refused_write_is_none() {
        let (http, _server) = serve("412 Precondition Failed", "", "{}");
        assert_eq!(http.put_doc("one", b"body", Some("v1")).unwrap(), None);
    }

    #[test]
    fn reads_a_document_and_its_version() {
        for etag in ["etag: \"v1\"\r\n", "etag: W/\"v1\"\r\n"] {
            let (http, _server) = serve("200 OK", etag, "body");
            assert_eq!(http.get_doc("one").unwrap(), Some(("v1".into(), b"body".to_vec())));
        }
    }

    #[test]
    fn missing_is_not_an_error_only_for_404() {
        let (http, _server) = serve("404 Not Found", "", "{}");
        assert_eq!(http.get_doc("one").unwrap(), None);
        let (http, _server) = serve("500 Internal Server Error", "", "");
        assert!(http.get_doc("one").is_err());
        let (http, _server) = serve("500 Internal Server Error", "", "");
        assert!(http.blobs("one").is_err());
    }

    #[test]
    fn blobs_are_asked_for_by_book() {
        let (http, server) = serve("200 OK", "", r#"{"blobs":["abc"]}"#);
        assert_eq!(http.blobs("one").unwrap(), BTreeSet::from(["abc".to_string()]));
        assert!(server.join().unwrap().starts_with("GET /v1/books/blobs/one HTTP"));
        let (http, server) = serve("204 No Content", "", "");
        http.delete_blobs("one").unwrap();
        assert!(server.join().unwrap().starts_with("DELETE /v1/books/blobs/one HTTP"));
        let (http, server) = serve("204 No Content", "", "");
        http.delete_old_blobs().unwrap();
        assert!(server.join().unwrap().starts_with("DELETE /v1/books/blobs HTTP"));
        let (http, _server) = serve("400 Bad Request", "", "{}");
        assert_eq!(http.blobs("one").unwrap_err(), OUTDATED);
    }

    #[test]
    fn a_web_page_is_not_a_list() {
        let (http, _server) = serve("200 OK", "", "<html>Welcome</html>");
        assert_eq!(http.list().unwrap_err(), NOT_THE_SERVICE);
        let (http, _server) = serve("200 OK", "", "{}");
        assert_eq!(http.list().unwrap_err(), NOT_THE_SERVICE);
        // Followed, a redirect could end anywhere.
        let (http, _server) = serve("302 Found", "location: https://example.com/\r\n", "");
        assert!(http.list().is_err());
        let (http, _server) = serve("200 OK", "", "<html>Welcome</html>");
        assert!(http.name_device("Desktop").is_err(), "connecting notices too");
    }

    #[test]
    fn refused_key() {
        let (http, _server) = serve("401 Unauthorized", "", "{}");
        assert_eq!(http.list().unwrap_err(), KEY_REFUSED);
    }

    #[test]
    fn nothing_listening_is_offline() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(Http::new(&format!("http://127.0.0.1:{port}"), "k").unwrap().list().unwrap_err(), OFFLINE);
    }

    #[test]
    fn addresses() {
        for bad in ["http://example.com", "nonsense", "", "http://127.0.0.1.evil.com", "http://localhost@evil.com"] {
            assert!(Http::new(bad, "k").is_err(), "{bad}");
        }
        for good in ["https://x.workers.dev/", "https://x.workers.dev", "http://127.0.0.1:8787", "http://localhost:8787"] {
            assert!(Http::new(good, "k").is_ok(), "{good}");
        }
        assert!(Http::new("https://x.workers.dev", "bad\nkey").is_err());
    }
}
