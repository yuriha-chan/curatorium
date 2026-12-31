use super::{json_body, send, Fixture, COOKIE, ORIGIN};
use axum::body::{to_bytes, Body};
use axum::http::{Request, StatusCode};
use axum::response::Response;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tower::ServiceExt;

fn get(path: &str) -> Request<Body> {
    Request::get(path).body(Body::empty()).unwrap()
}

fn post_json(path: &str, payload: &Value) -> Request<Body> {
    Request::post(path)
        .header("origin", ORIGIN)
        .header("content-type", "application/json")
        .header("cookie", COOKIE)
        .body(Body::from(payload.to_string()))
        .unwrap()
}

fn header<'a>(response: &'a Response, name: &str) -> &'a str {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

async fn text_body(response: Response) -> String {
    String::from_utf8(
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

fn style_nonce(policy: &str) -> String {
    policy
        .split("style-src 'self' 'nonce-")
        .nth(1)
        .and_then(|rest| rest.split('\'').next())
        .expect("style nonce in content security policy")
        .to_owned()
}

async fn next_request(
    listener: tokio::net::UnixListener,
) -> (tokio::net::unix::OwnedWriteHalf, Value) {
    let (stream, _) = listener.accept().await.unwrap();
    let (reads, writes) = stream.into_split();
    let mut line = String::new();
    BufReader::new(reads).read_line(&mut line).await.unwrap();
    (writes, serde_json::from_str(&line).unwrap())
}

#[tokio::test]
async fn index_page_authorizes_inline_style_with_a_fresh_nonce() {
    let fixture = Fixture::new();
    let first = send(&fixture, get("/")).await;
    assert_eq!(first.status(), StatusCode::OK);
    let policy = header(&first, "content-security-policy").to_owned();
    let nonce = style_nonce(&policy);
    assert!(!nonce.is_empty());
    assert!(!policy.contains("unsafe-inline"));
    assert!(text_body(first)
        .await
        .contains(&format!("content=\"{nonce}\"")));

    let second = send(&fixture, get("/")).await;
    let second_nonce = style_nonce(header(&second, "content-security-policy"));
    assert_ne!(nonce, second_nonce);
    assert!(!text_body(second).await.contains(&nonce));
}

#[tokio::test]
async fn compiled_assets_are_served_immutable_and_unknown_asset_names_are_rejected() {
    let fixture = Fixture::new();
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("priv/static/assets");
    let name = std::fs::read_dir(directory)
        .unwrap()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().into_string().unwrap())
        .find(|name| name.ends_with(".js"))
        .expect("a compiled script asset");

    let served = send(&fixture, get(&format!("/assets/{name}"))).await;
    assert_eq!(served.status(), StatusCode::OK);
    assert_eq!(header(&served, "content-type"), "text/javascript");
    assert_eq!(
        header(&served, "cache-control"),
        "public, max-age=31536000, immutable"
    );

    let unknown = send(&fixture, get("/assets/invalid.js")).await;
    assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn installation_metadata_and_branding_are_served_with_their_media_types() {
    let fixture = Fixture::new();
    for (path, media_type) in [
        ("/manifest.webmanifest", "application/manifest+json"),
        ("/favicon.svg", "image/svg+xml"),
        ("/icon-512.png", "image/png"),
        ("/loading-128.webp", "image/webp"),
        ("/math.css", "text/css"),
    ] {
        let response = send(&fixture, get(path)).await;
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(header(&response, "content-type"), media_type, "{path}");
    }
}

#[tokio::test]
async fn worker_scripts_are_delivered_under_a_restrictive_content_security_policy() {
    let fixture = Fixture::new();
    let service_worker = send(&fixture, get("/service-worker.js")).await;
    assert_eq!(service_worker.status(), StatusCode::OK);
    assert_eq!(
        header(&service_worker, "content-security-policy"),
        "default-src 'none'"
    );

    let widget_worker = send(&fixture, get("/widget-worker.js")).await;
    assert_eq!(widget_worker.status(), StatusCode::OK);
    assert_eq!(
        header(&widget_worker, "content-security-policy"),
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'"
    );
}

#[tokio::test]
async fn oauth_callback_hands_the_loopback_request_to_the_origin_fragment() {
    let fixture = Fixture::new();
    let response = crate::web::callback(Arc::clone(&fixture.app))
        .oneshot(get("/auth/callback?code=test&state=state"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(header(&response, "cache-control"), "no-store");
    let location = header(&response, "location").to_owned();
    let fragment = location
        .strip_prefix(&format!("{ORIGIN}/#oauth="))
        .expect("callback location on the configured origin");
    let forwarded: String = form_urlencoded::parse(fragment.as_bytes())
        .map(|(value, _)| value.into_owned())
        .collect();
    assert_eq!(
        forwarded,
        "http://127.0.0.1:1455/auth/callback?code=test&state=state"
    );
}

#[tokio::test]
async fn browser_api_requests_from_another_origin_are_rejected() {
    let fixture = Fixture::new();
    let request = Request::post("/api/chat")
        .header("origin", "https://other.example")
        .header("content-type", "application/json")
        .header("cookie", COOKIE)
        .body(Body::from(json!({"op": "models"}).to_string()))
        .unwrap();
    let response = send(&fixture, request).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(response).await,
        json!({"error": "invalid_origin_or_request"})
    );
}

#[tokio::test]
async fn operations_outside_the_allowlist_are_rejected() {
    let fixture = Fixture::new();
    for (path, op) in [("/api/auth", "bootstrap"), ("/api/admin", "connect")] {
        let response = send(&fixture, post_json(path, &json!({"op": op}))).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{path} {op}");
        assert_eq!(
            json_body(response).await,
            json!({"error": "unknown_operation"}),
            "{path} {op}"
        );
    }
}

#[tokio::test]
async fn administrative_forwarding_takes_credentials_from_cookies_and_completes_large_responses() {
    let fixture = Fixture::new();
    let listener = fixture.socket("admin/admin.sock");
    let answer = json!({
        "containers": (1..=100)
            .map(|n| json!({"name": format!("task-{n}"), "config": "x".repeat(20_000)}))
            .collect::<Vec<_>>()
    });
    let served = answer.clone();
    let server = tokio::spawn(async move {
        let (mut writes, forwarded) = next_request(listener).await;
        writes
            .write_all(format!("{served}\n").as_bytes())
            .await
            .unwrap();
        forwarded
    });

    let response = send(
        &fixture,
        post_json(
            "/api/admin",
            &json!({"op": "status", "session": "forged-session", "sudo": "forged-sudo"}),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await, answer);

    let forwarded = server.await.unwrap();
    assert_eq!(forwarded["op"], "status");
    assert_eq!(forwarded["session"], "valid");
    assert!(forwarded["sudo"].is_null());
}

#[tokio::test]
async fn chat_stream_delivers_event_frames_and_a_terminal_result_frame() {
    let fixture = Fixture::new();
    let listener = fixture.socket("user/user.sock");
    let server = tokio::spawn(async move {
        let (mut writes, forwarded) = next_request(listener).await;
        let mut frames = String::new();
        for frame in [
            json!({"event": "delta", "text": "hi"}),
            json!({"ok": {"text": "done"}}),
        ] {
            frames.push_str(&format!("{frame}\n"));
        }
        writes.write_all(frames.as_bytes()).await.unwrap();
        forwarded
    });

    let response = send(
        &fixture,
        post_json(
            "/api/chat",
            &json!({"stream": true, "op": "chat", "text": "hello", "conversation": "c1"}),
        ),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(header(&response, "content-type").starts_with("application/x-ndjson"));
    assert_eq!(header(&response, "x-accel-buffering"), "no");
    let frames: Vec<Value> = text_body(response)
        .await
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        frames.first(),
        Some(&json!({"event": "delta", "text": "hi"}))
    );
    assert_eq!(
        frames.last(),
        Some(&json!({"event": "result", "response": {"ok": {"text": "done"}}}))
    );

    let forwarded = server.await.unwrap();
    assert_eq!(forwarded["op"], "chat");
    assert_eq!(forwarded["text"], "hello");
}
