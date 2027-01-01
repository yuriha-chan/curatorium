use crate::ipc::{self, Target};
use crate::App;
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use cookie::time::{Duration as CookieDuration, OffsetDateTime};
use cookie::{Cookie, SameSite};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::Duration;

const SESSION_COOKIE: &str = "__Host-curatorium-session";
const SUDO_COOKIE: &str = "__Host-curatorium-sudo";
const SSE_KEEPALIVE: Duration = Duration::from_millis(1000);

const AUTH_OPERATIONS: &[(&str, &[&str])] = &[
    ("status", &[]),
    ("logout", &[]),
    ("register_begin", &["password"]),
    ("register_finish", &["id", "credential"]),
    ("login_begin", &[]),
    ("login_finish", &["id", "credential"]),
    ("sudo_begin", &[]),
    ("sudo_finish", &["id", "credential"]),
];

const ADMIN_OPERATIONS: &[(&str, &[&str])] = &[
    ("status", &[]),
    ("proposals", &[]),
    ("audit", &["before", "limit"]),
    ("definition", &["name"]),
    ("proposal", &["id", "commit"]),
    ("task_history", &["name"]),
    ("task_revision", &["name", "revision"]),
    ("rollback_task", &["name", "revision", "expected_epoch"]),
    (
        "propose",
        &["changes", "title", "expected_epoch", "thread", "message"],
    ),
    ("apply_changes", &["changes", "title", "expected_epoch"]),
    (
        "review",
        &[
            "id",
            "commit",
            "language",
            "length",
            "include_related_implementation",
        ],
    ),
    (
        "decide",
        &["id", "commit", "approve", "review_digest", "expected_epoch"],
    ),
    (
        "submit_review",
        &["id", "commit", "expected_epoch", "review"],
    ),
    ("remotes", &[]),
    ("remote_register", &["name", "url", "ref"]),
    ("remote_remove", &["name"]),
    ("remote_fetch", &["name"]),
    ("remote_files", &["name", "path"]),
    ("remote_propose", &["name", "resolutions"]),
    ("merge_proposal", &["id", "commit", "resolutions"]),
    ("thread_comment", &["id", "commit", "body"]),
    ("secret_list", &[]),
    ("secret_set", &["name", "value", "consumers"]),
    ("secret_consumers", &["name", "consumers"]),
    ("secret_delete", &["name"]),
    ("provider_status", &[]),
    ("provider_models", &["provider"]),
    ("provider_select", &["provider", "model"]),
    ("auxiliary_select", &["provider", "model"]),
    ("provider_disconnect", &["provider"]),
    ("oauth_begin", &[]),
    ("oauth_finish", &["callback"]),
    ("go_connect", &["key"]),
    ("go_oauth_begin", &[]),
    ("go_oauth_poll", &["id"]),
    ("go_oauth_cancel", &["id"]),
    ("credential_set", &["endpoint", "model", "token"]),
    ("credential_status", &[]),
    ("credential_delete", &[]),
    ("credential_check", &[]),
];

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/session", get(session))
        .route("/api/events", get(events))
        .route("/api/events/stream", get(events_stream))
        .route("/api/auth", post(auth))
        .route("/api/admin", post(admin))
        .route("/api/chat", post(chat))
}

pub(crate) fn json(value: Value) -> Response {
    let status = match value.get("error") {
        None => 200,
        Some(error) => match error.as_str() {
            Some("session_required" | "sudo_required" | "events_denied") => 403,
            Some("container_unavailable") => 503,
            Some("container_response_timeout") => 504,
            Some(
                "container_send_failed"
                | "container_response_closed"
                | "container_response_invalid"
                | "container_response_failed",
            ) => 502,
            _ => 400,
        },
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(serde_json::to_vec(&value).unwrap()))
        .unwrap()
}

pub(crate) fn exact_origin(headers: &HeaderMap, origin: &str) -> bool {
    let mut values = headers.get_all(header::ORIGIN).iter();
    matches!(
        (values.next(), values.next()),
        (Some(value), None) if value.as_bytes() == origin.as_bytes()
    )
}

pub(crate) fn content_type(headers: &HeaderMap) -> Option<&str> {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let value = values.next()?;
    if values.next().is_some() {
        return None;
    }
    value.to_str().ok()
}

pub(crate) async fn json_payload(body: Body) -> Option<Map<String, Value>> {
    let bytes = axum::body::to_bytes(body, usize::MAX).await.ok()?;
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(payload)) => Some(payload),
        _ => None,
    }
}

pub(crate) async fn authenticated(app: &App, headers: &HeaderMap) -> bool {
    let payload = auth_fields(headers, operation("status"));
    let response = ipc::request(Target::Auth, &app.run, &payload).await;
    response.get("ok").and_then(|ok| ok.get("authenticated")) == Some(&Value::Bool(true))
}

async fn session(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let payload = auth_fields(&headers, operation("status"));
    json(ipc::request(Target::Auth, &app.run, &payload).await)
}

async fn events(State(app): State<Arc<App>>, headers: HeaderMap, uri: Uri) -> Response {
    let query = query_params(&uri);
    let Ok(before) = optional_integer(query_value(&query, "before")) else {
        return json(json!({ "error": "invalid_page" }));
    };
    let Ok(limit) = optional_integer(query_value(&query, "limit")) else {
        return json(json!({ "error": "invalid_page" }));
    };
    let mut payload = operation("events_read");
    payload.insert("before".to_owned(), json!(before));
    payload.insert("limit".to_owned(), json!(limit));
    let payload = auth_fields(&headers, payload);
    json(ipc::request(Target::Dialogue, &app.run, &payload).await)
}

async fn events_stream(State(app): State<Arc<App>>, headers: HeaderMap, uri: Uri) -> Response {
    let query = query_params(&uri);
    let cursor = match headers.get("last-event-id") {
        Some(value) => match value.to_str() {
            Ok(text) => text.to_owned(),
            Err(_) => return json(json!({ "error": "invalid_page" })),
        },
        None => query_value(&query, "after").unwrap_or("0").to_owned(),
    };
    let Some(id) = parse_cursor(&cursor) else {
        return json(json!({ "error": "invalid_page" }));
    };
    let Ok(limit) = optional_integer(query_value(&query, "limit")) else {
        return json(json!({ "error": "invalid_page" }));
    };
    let mut payload = operation("events_stream");
    payload.insert("after".to_owned(), json!(id));
    payload.insert("limit".to_owned(), json!(limit));
    let payload = auth_fields(&headers, payload);
    let response = ipc::request(Target::Dialogue, &app.run, &payload).await;
    let rows = match response.get("ok") {
        Some(Value::Array(rows)) => rows.clone(),
        _ => return json(response),
    };
    events_response(&app, payload, rows, json!(id))
}

fn events_response(
    app: &App,
    payload: Map<String, Value>,
    rows: Vec<Value>,
    cursor: Value,
) -> Response {
    let run = app.run.clone();
    let body = async_stream::stream! {
        let mut rows = rows;
        let mut cursor = cursor;
        loop {
            if rows.is_empty() {
                yield chunk(": keepalive\n\n".to_owned());
                tokio::time::sleep(SSE_KEEPALIVE).await;
            } else {
                for row in rows.drain(..) {
                    cursor = row.get("id").cloned().unwrap_or(Value::Null);
                    yield chunk(format!("id: {cursor}\ndata: {row}\n\n"));
                }
            }
            let mut next = payload.clone();
            next.insert("after".to_owned(), cursor.clone());
            let response = ipc::request(Target::Dialogue, &run, &next).await;
            match response.get("ok") {
                Some(Value::Array(more)) => rows = more.clone(),
                _ => {
                    yield chunk(format!("event: denied\ndata: {response}\n\n"));
                    break;
                }
            }
        }
    };
    Response::builder()
        .status(200)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body))
        .unwrap()
}

async fn auth(State(app): State<Arc<App>>, headers: HeaderMap, body: Body) -> Response {
    let payload = match post_payload(&app, &headers, body).await {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    let Some(op) = payload.get("op") else {
        return json(json!({ "error": "invalid_request" }));
    };
    let Some((op, keys)) = op
        .as_str()
        .and_then(|op| lookup_operation(AUTH_OPERATIONS, op).map(|keys| (op, keys)))
    else {
        return json(json!({ "error": "unknown_operation" }));
    };
    let request = auth_fields(&headers, take_operation(&payload, keys));
    let response = ipc::request(Target::Auth, &app.run, &request).await;
    auth_response(op, response)
}

async fn admin(State(app): State<Arc<App>>, headers: HeaderMap, body: Body) -> Response {
    let payload = match post_payload(&app, &headers, body).await {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    let Some(op) = payload.get("op") else {
        return json(json!({ "error": "invalid_request" }));
    };
    let Some(keys) = op
        .as_str()
        .and_then(|op| lookup_operation(ADMIN_OPERATIONS, op))
    else {
        return json(json!({ "error": "unknown_operation" }));
    };
    let request = auth_fields(&headers, take_operation(&payload, keys));
    json(ipc::request(Target::Root, &app.run, &request).await)
}

async fn chat(State(app): State<Arc<App>>, headers: HeaderMap, body: Body) -> Response {
    let payload = match post_payload(&app, &headers, body).await {
        Ok(payload) => payload,
        Err(response) => return response,
    };
    let op = payload.get("op").and_then(Value::as_str);
    if op == Some("distribution_merge_create")
        && matches!(payload.get("name"), Some(Value::String(_)))
        && matches!(payload.get("commit"), Some(Value::String(_)))
    {
        let request = auth_fields(&headers, take_operation(&payload, &["name", "commit"]));
        return json(ipc::request(Target::Dialogue, &app.run, &request).await);
    }
    if let Some(keys) = op.and_then(chat_operation) {
        let request = auth_fields(&headers, take_operation(&payload, keys));
        return json(ipc::request(Target::Dialogue, &app.run, &request).await);
    }
    if payload.get("stream") == Some(&Value::Bool(true)) {
        let mut request = take(
            &payload,
            &[
                "text",
                "selection",
                "effort",
                "request_id",
                "stream",
                "conversation",
                "after_message",
            ],
        );
        let stream_op = match op {
            Some("watch") => "watch",
            _ => "chat",
        };
        request.insert("op".to_owned(), Value::String(stream_op.to_owned()));
        return chat_stream(&app, auth_fields(&headers, request));
    }
    let mut request = take(
        &payload,
        &["text", "selection", "effort", "request_id", "conversation"],
    );
    request.insert("op".to_owned(), Value::String("chat".to_owned()));
    let request = auth_fields(&headers, request);
    json(ipc::request(Target::Dialogue, &app.run, &request).await)
}

fn chat_stream(app: &App, request: Map<String, Value>) -> Response {
    let run = app.run.clone();
    let body = async_stream::stream! {
        match ipc::open_stream(Target::Dialogue, &run, &request).await {
            Ok(mut frames) => {
                while let Some(frame) = frames.next().await {
                    match frame {
                        Ok(frame) => yield chunk(format!("{frame}\n")),
                        Err(code) => {
                            yield chunk(format!("{}\n", error_frame(code)));
                            break;
                        }
                    }
                }
            }
            Err(code) => yield chunk(format!("{}\n", error_frame(code))),
        }
    };
    Response::builder()
        .status(200)
        .header(header::CONTENT_TYPE, "application/x-ndjson; charset=utf-8")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body))
        .unwrap()
}

fn error_frame(code: &str) -> Value {
    json!({ "event": "result", "response": { "error": code } })
}

fn chunk(text: String) -> Result<Bytes, std::io::Error> {
    Ok(Bytes::from(text))
}

fn chat_operation(op: &str) -> Option<&'static [&'static str]> {
    match op {
        "models" | "projects" | "conversations" => Some(&[]),
        "cancel" => Some(&["request_id", "conversation"]),
        "project_create" => Some(&["name", "title"]),
        "conversation_create" => Some(&["project", "title", "task"]),
        "conversation_rename" => Some(&["conversation", "title"]),
        "conversation_settings" => Some(&["conversation", "selection", "effort"]),
        "history" | "retry_create" | "conversation_delete" => Some(&["conversation"]),
        "fork" => Some(&["conversation", "message", "title"]),
        "steer" => Some(&["conversation", "text"]),
        "answer" => Some(&["conversation", "text", "question_id"]),
        _ => None,
    }
}

fn lookup_operation(
    table: &'static [(&'static str, &'static [&'static str])],
    op: &str,
) -> Option<&'static [&'static str]> {
    table
        .iter()
        .find(|(name, _)| *name == op)
        .map(|(_, keys)| *keys)
}

fn take(payload: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    let mut taken = Map::new();
    for key in keys {
        if let Some(value) = payload.get(*key) {
            taken.insert((*key).to_owned(), value.clone());
        }
    }
    taken
}

fn take_operation(payload: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    let mut taken = take(payload, &["op"]);
    taken.extend(take(payload, keys));
    taken
}

fn operation(op: &str) -> Map<String, Value> {
    let mut payload = Map::new();
    payload.insert("op".to_owned(), Value::String(op.to_owned()));
    payload
}

fn auth_fields(headers: &HeaderMap, mut payload: Map<String, Value>) -> Map<String, Value> {
    payload.insert(
        "session".to_owned(),
        request_cookie(headers, SESSION_COOKIE)
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    payload.insert(
        "sudo".to_owned(),
        request_cookie(headers, SUDO_COOKIE)
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    payload
}

fn request_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut found = None;
    for value in headers.get_all(header::COOKIE) {
        let Ok(text) = value.to_str() else {
            continue;
        };
        for parsed in Cookie::split_parse_encoded(text) {
            let Ok(cookie) = parsed else {
                continue;
            };
            if cookie.name() == name {
                found = Some(cookie.value().to_owned());
            }
        }
    }
    found
}

fn auth_response(op: &str, response: Value) -> Response {
    if op == "logout" && response.get("ok") == Some(&Value::Bool(true)) {
        let response = json(json!({ "ok": true }));
        return with_cookies(
            response,
            &[
                clearing_cookie(SESSION_COOKIE),
                clearing_cookie(SUDO_COOKIE),
            ],
        );
    }
    if let Some(session) = response.pointer("/ok/session").and_then(Value::as_str) {
        let age = response.pointer("/ok/expires_in").and_then(Value::as_i64);
        let response = json(json!({ "ok": { "authenticated": true } }));
        return with_cookies(
            response,
            &[
                session_cookie(SESSION_COOKIE, session, age),
                clearing_cookie(SUDO_COOKIE),
            ],
        );
    }
    if let (Some(token), Some(seconds)) = (
        response.pointer("/ok/sudo_token").and_then(Value::as_str),
        response.pointer("/ok/expires_in").and_then(Value::as_i64),
    ) {
        let response = json(json!({ "ok": { "sudo": true, "expires_in": seconds } }));
        return with_cookies(
            response,
            &[session_cookie(SUDO_COOKIE, token, Some(seconds))],
        );
    }
    json(response)
}

fn with_cookies(mut response: Response, cookies: &[Cookie<'static>]) -> Response {
    for cookie in cookies {
        match HeaderValue::from_str(&cookie.encoded().to_string()) {
            Ok(value) => {
                response.headers_mut().append(header::SET_COOKIE, value);
            }
            Err(_) => {
                log::warn!("web client refused an unrepresentable cookie header");
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
    }
    response
}

fn session_cookie(name: &str, value: &str, max_age: Option<i64>) -> Cookie<'static> {
    let mut builder = Cookie::build((name.to_owned(), value.to_owned()))
        .path("/")
        .http_only(true)
        .secure(true)
        .same_site(SameSite::Strict);
    if let Some(age) = max_age {
        let duration = CookieDuration::seconds(age);
        builder = builder.max_age(duration);
        if let Some(expires) = OffsetDateTime::now_utc().checked_add(duration) {
            builder = builder.expires(expires);
        }
    }
    builder.build()
}

fn clearing_cookie(name: &str) -> Cookie<'static> {
    Cookie::build((name.to_owned(), String::new()))
        .path("/")
        .http_only(true)
        .secure(true)
        .same_site(SameSite::Strict)
        .max_age(CookieDuration::ZERO)
        .expires(OffsetDateTime::UNIX_EPOCH)
        .build()
}

async fn post_payload(
    app: &App,
    headers: &HeaderMap,
    body: Body,
) -> Result<Map<String, Value>, Response> {
    let refused = || json(json!({ "error": "invalid_origin_or_request" }));
    if !exact_origin(headers, &app.origin) {
        return Err(refused());
    }
    match content_type(headers) {
        Some(value) if value == "application/json" || value.starts_with("application/json;") => {}
        _ => return Err(refused()),
    }
    match json_payload(body).await {
        Some(payload) => Ok(payload),
        None => Err(refused()),
    }
}

fn query_params(uri: &Uri) -> Vec<(String, String)> {
    match uri.query() {
        Some(query) => {
            serde_urlencoded::from_str::<Vec<(String, String)>>(query).unwrap_or_default()
        }
        None => Vec::new(),
    }
}

fn query_value<'a>(query: &'a [(String, String)], name: &str) -> Option<&'a str> {
    query
        .iter()
        .rev()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn optional_integer(value: Option<&str>) -> Result<Option<serde_json::Number>, ()> {
    let Some(text) = value else { return Ok(None) };
    let digits = text.strip_prefix(['-', '+']).unwrap_or(text);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(());
    }
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Ok(Some(0.into()));
    }
    let number = if text.starts_with('-') {
        format!("-{digits}")
    } else {
        digits.to_owned()
    };
    number.parse().map(Some).map_err(|_| ())
}

fn parse_cursor(text: &str) -> Option<i64> {
    text.parse::<i64>().ok().filter(|id| *id >= 0)
}
