use crate::{web, App, Filesystem};
use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use std::fs;
use std::io::{self, Cursor, Read};
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use tower::ServiceExt;

mod browser;

const ORIGIN: &str = "https://curatorium.example";
const COOKIE: &str = "__Host-curatorium-session=valid";

struct Fixture {
    app: Arc<App>,
    root: PathBuf,
    _temp: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        fs::create_dir(&root).unwrap();
        Self {
            app: Arc::new(App {
                origin: ORIGIN.to_owned(),
                run: temp.path().join("run"),
                assets: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("priv/static"),
                filesystem: Filesystem::new(root.clone()),
            }),
            root,
            _temp: temp,
        }
    }

    fn socket(&self, name: &str) -> UnixListener {
        let path = self.app.run.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        UnixListener::bind(path).unwrap()
    }

    fn serve_auth(&self) {
        let listener = self.socket("auth/auth.sock");
        tokio::spawn(async move {
            while let Ok((sock, _)) = listener.accept().await {
                let mut sock = BufReader::new(sock);
                let mut line = String::new();
                sock.read_line(&mut line).await.unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["op"], "status");
                let answer = json!({"ok": {"authenticated": request["session"] == "valid"}});
                sock.get_mut()
                    .write_all(format!("{answer}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
    }
}

async fn send(fixture: &Fixture, request: Request<Body>) -> Response {
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        web::router(fixture.app.clone()).oneshot(request),
    )
    .await
    .unwrap()
    .unwrap()
}

async fn json_body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap()
}

fn workspace_get(path: &str) -> Request<Body> {
    Request::get(path)
        .header("cookie", COOKIE)
        .body(Body::empty())
        .unwrap()
}

#[tokio::test]
async fn shared_files_require_a_session_and_changes_require_the_exact_origin() {
    let fixture = Fixture::new();
    fixture.serve_auth();
    let listed = send(
        &fixture,
        Request::get("/api/workspace/list")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(listed.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        json_body(listed).await,
        json!({"error": "session_required"})
    );

    let rejected = Request::put("/api/workspace/file?path=upload")
        .header("cookie", COOKIE)
        .header("content-type", "application/octet-stream")
        .header("origin", "https://other.example")
        .body(Body::from("must not be written"))
        .unwrap();
    let response = send(&fixture, rejected).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(response).await,
        json!({"error": "invalid_origin_or_request"})
    );
    assert!(!fixture.root.join("upload").exists());
}

#[tokio::test]
async fn uploads_replace_the_file_only_after_the_whole_body_is_received() {
    let fixture = Fixture::new();
    fixture.serve_auth();
    fs::create_dir(fixture.root.join("notes")).unwrap();
    let path = fixture.root.join("notes/a.txt");
    fs::write(&path, b"original").unwrap();
    let upload = |body| {
        Request::put("/api/workspace/file?path=notes/a.txt")
            .header("cookie", COOKIE)
            .header("origin", ORIGIN)
            .header("content-type", "application/octet-stream")
            .body(body)
            .unwrap()
    };
    let interrupted = async_stream::stream! {
        yield Ok::<_, io::Error>(axum::body::Bytes::from_static(b"partial"));
        yield Err(io::ErrorKind::UnexpectedEof.into());
    };
    let response = send(&fixture, upload(Body::from_stream(interrupted))).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(fs::read(&path).unwrap(), b"original");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
    let response = send(&fixture, upload(Body::from("replacement"))).await;
    assert_eq!(json_body(response).await, json!({"ok": true}));
    assert_eq!(fs::read(path).unwrap(), b"replacement");
}

#[tokio::test]
async fn downloads_are_inert_attachments_and_cannot_follow_a_link_outside_the_workspace() {
    let fixture = Fixture::new();
    fixture.serve_auth();
    fs::write(
        fixture.root.join("page.html"),
        "<script>untrusted()</script>",
    )
    .unwrap();
    let outside = fixture.root.with_file_name("outside");
    fs::write(&outside, "outside").unwrap();
    symlink(outside, fixture.root.join("escape")).unwrap();
    let response = send(
        &fixture,
        workspace_get("/api/workspace/file?path=page.html"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["content-security-policy"],
        "default-src 'none'; sandbox"
    );
    assert_eq!(
        response.headers()["content-type"],
        "application/octet-stream"
    );
    assert_eq!(response.headers()["x-content-type-options"], "nosniff");
    assert!(response.headers()["content-disposition"]
        .to_str()
        .unwrap()
        .starts_with("attachment;"));
    assert_eq!(
        to_bytes(response.into_body(), usize::MAX).await.unwrap(),
        "<script>untrusted()</script>"
    );
    let response = send(&fixture, workspace_get("/api/workspace/file?path=escape")).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(response).await,
        json!({"error": "workspace_operation_failed"})
    );
    let response = send(&fixture, workspace_get("/api/workspace/list?path=../")).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn downloads_offer_an_ascii_fallback_with_the_extension_and_keep_the_original_name() {
    let fixture = Fixture::new();
    fixture.serve_auth();
    fs::write(fixture.root.join("報告1版.txt"), "hello").unwrap();
    let response = send(
        &fixture,
        workspace_get("/api/workspace/file?path=%E5%A0%B1%E5%91%8A1%E7%89%88.txt"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["content-disposition"],
        "attachment; filename=\"download.txt\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A1%E7%89%88.txt"
    );
}

#[tokio::test]
async fn shared_file_changes_are_reflected_in_listing_and_archive_downloads() {
    let fixture = Fixture::new();
    fixture.serve_auth();
    fs::create_dir(fixture.root.join("notes")).unwrap();
    fs::write(fixture.root.join("notes/a.txt"), "hello").unwrap();
    for (action, payload) in [
        ("copy", json!({"path": "notes/a.txt", "to": "notes/b.txt"})),
        ("move", json!({"path": "notes/b.txt", "to": "notes/c.txt"})),
        ("delete", json!({"path": "notes/a.txt"})),
    ] {
        let request = Request::post(format!("/api/workspace/{action}"))
            .header("cookie", COOKIE)
            .header("content-type", "application/json")
            .header("origin", ORIGIN)
            .body(Body::from(payload.to_string()))
            .unwrap();
        assert_eq!(
            json_body(send(&fixture, request).await).await,
            json!({"ok": true})
        );
    }
    let listed =
        json_body(send(&fixture, workspace_get("/api/workspace/list?path=notes")).await).await;
    let entries = listed["ok"].as_array().unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0]["name"], "c.txt");
    assert_eq!(entries[0]["size"], 5);
    let response = send(&fixture, workspace_get("/api/workspace/zip?path=notes")).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers()["content-disposition"]
        .to_str()
        .unwrap()
        .contains("filename=\"notes.zip\""));
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut text = String::new();
    archive
        .by_name("c.txt")
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, "hello");
}
