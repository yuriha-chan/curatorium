use crate::{api, workspace, App};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Router;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::path::Path;
use std::sync::Arc;
use tokio_util::io::ReaderStream;

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

pub(crate) fn router(app: Arc<App>) -> Router {
    Router::new()
        .merge(api::router())
        .merge(workspace::router())
        .fallback(static_asset)
        .method_not_allowed_fallback(not_found)
        .layer(middleware::from_fn(security_headers))
        .with_state(app)
}

pub(crate) fn callback(app: Arc<App>) -> Router {
    Router::new().fallback(oauth_callback).with_state(app)
}

async fn oauth_callback(State(app): State<Arc<App>>, request: Request) -> Response {
    if request.method() != Method::GET || request.uri().path() != "/auth/callback" {
        return not_found().await;
    }
    let Some(query) = request.uri().query().filter(|q| !q.is_empty()) else {
        return not_found().await;
    };
    let callback = format!("http://127.0.0.1:1455/auth/callback?{query}");
    let oauth = form_urlencoded::byte_serialize(callback.as_bytes()).collect::<String>();
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, format!("{}/#oauth={oauth}", app.origin))
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .body(Body::empty())
        .unwrap()
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = if request.method() == Method::HEAD {
        not_found().await
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    for (name, value) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::X_FRAME_OPTIONS, "DENY"),
        (header::CONTENT_SECURITY_POLICY, CSP),
    ] {
        headers
            .entry(name)
            .or_insert(HeaderValue::from_static(value));
    }
    response
}

async fn static_asset(State(app): State<Arc<App>>, request: Request) -> Response {
    if request.method() != Method::GET {
        return not_found().await;
    }
    let path = request.uri().path();
    if path == "/" {
        return index(&app.assets).await;
    }
    let (content_type, policy, immutable) = match path {
        "/service-worker.js" => (
            "text/javascript; charset=utf-8",
            Some("default-src 'none'"),
            false,
        ),
        "/widget-worker.js" => (
            "text/javascript; charset=utf-8",
            Some("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'"),
            false,
        ),
        "/manifest.webmanifest" => ("application/manifest+json", None, false),
        "/app.js" => ("text/javascript", None, false),
        "/style.css" | "/math.css" => ("text/css", None, false),
        "/favicon.svg" | "/icons/app.svg" => ("image/svg+xml", None, false),
        "/icon-192.png"
        | "/icon-512.png"
        | "/favicon-32.png"
        | "/apple-touch-icon.png"
        | "/icons/traced-64.png"
        | "/icons/traced-128.png"
        | "/icons/traced-192.png"
        | "/icons/traced-512.png"
        | "/icons/traced-1024.png" => ("image/png", None, false),
        "/loading-128.webp" | "/loading-256.webp" => ("image/webp", None, false),
        _ => match path.strip_prefix("/assets/").and_then(asset_type) {
            Some(content_type) => (content_type, None, true),
            None => return not_found().await,
        },
    };
    let Ok(file) = tokio::fs::File::open(app.assets.join(&path[1..])).await else {
        return not_found().await;
    };
    let Ok(metadata) = file.metadata().await else {
        return not_found().await;
    };
    if !metadata.is_file() {
        return not_found().await;
    }
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, metadata.len());
    if let Some(policy) = policy {
        response = response.header(header::CONTENT_SECURITY_POLICY, policy);
    }
    if immutable {
        response = response.header(header::CACHE_CONTROL, "public, max-age=31536000, immutable");
    }
    response
        .body(Body::from_stream(ReaderStream::new(file)))
        .unwrap()
}

fn asset_type(name: &str) -> Option<&'static str> {
    let (stem, extension) = name.rsplit_once('.')?;
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    match extension {
        "js" => Some("text/javascript"),
        "css" => Some("text/css"),
        "woff2" => Some("font/woff2"),
        "woff" => Some("font/woff"),
        "ttf" => Some("font/ttf"),
        _ => None,
    }
}

async fn index(assets: &Path) -> Response {
    let mut nonce = [0; 24];
    match tokio::fs::read_to_string(assets.join("index.html")).await {
        Ok(html) if getrandom::fill(&mut nonce).is_ok() => {
            let nonce = STANDARD.encode(nonce);
            Response::builder()
                .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                .header(
                    header::CONTENT_SECURITY_POLICY,
                    CSP.replace(
                        "style-src 'self'",
                        &format!("style-src 'self' 'nonce-{nonce}'"),
                    ),
                )
                .body(Body::from(html.replace("__CSP_NONCE__", &nonce)))
                .unwrap()
        }
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Page unavailable").into_response(),
    }
}

async fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "Not found").into_response()
}
