use crate::{api, content, App};
use axum::extract::{Request, State};
use axum::http::Request as HttpRequest;
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/workspace/list", get(read))
        .route("/api/workspace/stat", get(read))
        .route("/api/workspace/file", get(read).put(upload))
        .route("/api/workspace/zip", get(read))
        .route("/api/workspace/delete", post(change))
        .route("/api/workspace/copy", post(change))
        .route("/api/workspace/move", post(change))
}

async fn read(State(app): State<Arc<App>>, request: Request) -> Response {
    if !api::authenticated(&app, request.headers()).await {
        return error("session_required");
    }
    let Some(path) = query_path(&request) else {
        return error("workspace_operation_failed");
    };
    let operation = match request.uri().path() {
        "/api/workspace/list" => return metadata(app, path, true).await,
        "/api/workspace/stat" => return metadata(app, path, false).await,
        "/api/workspace/file" => false,
        "/api/workspace/zip" => true,
        _ => unreachable!("workspace route"),
    };
    match tokio::task::spawn_blocking(move || {
        if operation {
            app.filesystem.open_zip(&path)
        } else {
            app.filesystem.open_read(&path)
        }
    })
    .await
    {
        Ok(Ok((name, file))) => content::send(file, &name),
        _ => error("workspace_operation_failed"),
    }
}

async fn metadata(app: Arc<App>, path: String, list: bool) -> Response {
    match tokio::task::spawn_blocking(move || {
        if list {
            app.filesystem.list(&path)
        } else {
            app.filesystem.stat(&path)
        }
    })
    .await
    {
        Ok(Ok(value)) => api::json(json!({"ok": value})),
        _ => error("workspace_operation_failed"),
    }
}

async fn upload(State(app): State<Arc<App>>, request: Request) -> Response {
    if !api::exact_origin(request.headers(), &app.origin)
        || !api::content_type(request.headers())
            .is_some_and(|s| s.starts_with("application/octet-stream"))
    {
        return error("invalid_origin_or_request");
    }
    if !api::authenticated(&app, request.headers()).await {
        return error("session_required");
    }
    let Some(path) = query_path(&request) else {
        return error("workspace_operation_failed");
    };
    let Ok(Ok((file, pending))) =
        tokio::task::spawn_blocking(move || app.filesystem.open_write(&path)).await
    else {
        return error("workspace_operation_failed");
    };
    if content::receive(request.into_body(), file).await.is_err() {
        return error("workspace_operation_failed");
    }
    match tokio::task::spawn_blocking(move || pending.commit()).await {
        Ok(Ok(())) => api::json(json!({"ok": true})),
        _ => error("workspace_operation_failed"),
    }
}

async fn change(State(app): State<Arc<App>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if !api::exact_origin(&parts.headers, &app.origin)
        || !api::content_type(&parts.headers)
            .is_some_and(|s| s == "application/json" || s.starts_with("application/json;"))
    {
        return error("invalid_origin_or_request");
    }
    let Some(payload) = api::json_payload(body).await else {
        return error("invalid_origin_or_request");
    };
    if !api::authenticated(&app, &parts.headers).await {
        return error("session_required");
    }
    let Some(path) = payload
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return error("workspace_operation_failed");
    };
    let target = payload.get("to").and_then(Value::as_str).map(str::to_owned);
    match tokio::task::spawn_blocking(move || match (parts.uri.path(), target.as_deref()) {
        ("/api/workspace/delete", _) => app.filesystem.delete(&path),
        ("/api/workspace/copy", Some(target)) => app.filesystem.copy(&path, target),
        ("/api/workspace/move", Some(target)) => app.filesystem.move_entry(&path, target),
        _ => Err(std::io::ErrorKind::InvalidInput.into()),
    })
    .await
    {
        Ok(Ok(())) => api::json(json!({"ok": true})),
        _ => error("workspace_operation_failed"),
    }
}

fn query_path<T>(request: &HttpRequest<T>) -> Option<String> {
    let mut query =
        serde_urlencoded::from_str::<HashMap<String, String>>(request.uri().query().unwrap_or(""))
            .ok()?;
    if query.keys().any(|key| key.starts_with("path[")) {
        return None;
    }
    Some(query.remove("path").unwrap_or_default())
}

fn error(code: &str) -> Response {
    api::json(json!({"error": code}))
}
