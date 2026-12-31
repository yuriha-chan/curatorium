use serde_json::{json, Map, Value};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

pub(crate) enum Target {
    Auth,
    Root,
    Dialogue,
}

impl Target {
    fn name(&self) -> &'static str {
        match self {
            Target::Auth => "auth",
            Target::Root => "root",
            Target::Dialogue => "dialogue",
        }
    }

    fn socket(&self, run: &Path) -> PathBuf {
        run.join(match self {
            Target::Auth => "auth/auth.sock",
            Target::Root => "admin/admin.sock",
            Target::Dialogue => "user/user.sock",
        })
    }
}

pub(crate) async fn request(target: Target, run: &Path, payload: &Map<String, Value>) -> Value {
    let op = operation(payload);
    match exchange(&target, run, payload).await {
        Ok(response) => response,
        Err(failure) => json!({ "error": report(&target, &op, failure) }),
    }
}

pub(crate) struct Frames {
    target: Target,
    op: String,
    reader: BufReader<UnixStream>,
    line: Vec<u8>,
    finished: bool,
}

pub(crate) async fn open_stream(
    target: Target,
    run: &Path,
    payload: &Map<String, Value>,
) -> Result<Frames, &'static str> {
    let op = operation(payload);
    let mut socket = UnixStream::connect(target.socket(run))
        .await
        .map_err(|error| report(&target, &op, Failure::io("container_unavailable", &error)))?;
    send(&mut socket, payload)
        .await
        .map_err(|failure| report(&target, &op, failure))?;
    Ok(Frames {
        target,
        op,
        reader: BufReader::new(socket),
        line: Vec::new(),
        finished: false,
    })
}

impl Frames {
    pub(crate) async fn next(&mut self) -> Option<Result<Value, &'static str>> {
        if self.finished {
            return None;
        }
        self.line.clear();
        if let Err(failure) = read_line(&mut self.reader, &mut self.line).await {
            self.finished = true;
            return Some(Err(report(&self.target, &self.op, failure)));
        }
        match serde_json::from_slice::<Value>(&self.line) {
            Ok(Value::Object(frame)) if frame.contains_key("event") => {
                Some(Ok(Value::Object(frame)))
            }
            Ok(Value::Object(frame)) => {
                self.finished = true;
                Some(Ok(
                    json!({ "event": "result", "response": Value::Object(frame) }),
                ))
            }
            _ => {
                self.finished = true;
                Some(Err(report(
                    &self.target,
                    &self.op,
                    Failure::code("container_response_invalid"),
                )))
            }
        }
    }
}

struct Failure {
    code: &'static str,
    detail: String,
}

impl Failure {
    fn code(code: &'static str) -> Self {
        Self {
            code,
            detail: String::new(),
        }
    }

    fn io(code: &'static str, error: &std::io::Error) -> Self {
        Self {
            code,
            detail: error.to_string(),
        }
    }
}

fn report(target: &Target, op: &str, failure: Failure) -> &'static str {
    if failure.detail.is_empty() {
        log::warn!("IPC {}/{op}: {}", target.name(), failure.code);
    } else {
        log::warn!(
            "IPC {}/{op}: {} ({})",
            target.name(),
            failure.code,
            failure.detail
        );
    }
    failure.code
}

fn operation(payload: &Map<String, Value>) -> String {
    payload
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

async fn exchange(
    target: &Target,
    run: &Path,
    payload: &Map<String, Value>,
) -> Result<Value, Failure> {
    let mut socket = UnixStream::connect(target.socket(run))
        .await
        .map_err(|error| Failure::io("container_unavailable", &error))?;
    send(&mut socket, payload).await?;
    let mut reader = BufReader::new(socket);
    let mut line = Vec::new();
    read_line(&mut reader, &mut line).await?;
    match serde_json::from_slice::<Value>(&line) {
        Ok(Value::Object(response)) => Ok(Value::Object(response)),
        _ => Err(Failure::code("container_response_invalid")),
    }
}

async fn send(socket: &mut UnixStream, payload: &Map<String, Value>) -> Result<(), Failure> {
    let mut line =
        serde_json::to_vec(payload).map_err(|_| Failure::code("container_send_failed"))?;
    line.push(b'\n');
    socket
        .write_all(&line)
        .await
        .map_err(|error| Failure::io("container_send_failed", &error))?;
    socket
        .flush()
        .await
        .map_err(|error| Failure::io("container_send_failed", &error))
}

async fn read_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    line: &mut Vec<u8>,
) -> Result<(), Failure> {
    match reader.read_until(b'\n', line).await {
        Ok(0) => Err(Failure::code("container_response_closed")),
        Ok(_) if line.last() != Some(&b'\n') => Err(Failure::code("container_response_closed")),
        Ok(_) => Ok(()),
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe
            ) =>
        {
            Err(Failure::io("container_response_closed", &error))
        }
        Err(error) => Err(Failure::io("container_response_failed", &error)),
    }
}
