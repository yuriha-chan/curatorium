use axum::body::Body;
use axum::response::Response;
use futures_util::StreamExt;
use std::{fs::File, io};
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

pub(crate) fn send(file: File, filename: &str) -> Response {
    let fallback = ascii_fallback(filename);
    let mut encoded = String::new();
    for b in filename.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            encoded.push(char::from(b));
        } else {
            use std::fmt::Write;
            write!(encoded, "%{b:02X}").unwrap();
        }
    }
    Response::builder()
        .header(
            "content-disposition",
            format!("attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"),
        )
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("x-content-type-options", "nosniff")
        .header("content-type", "application/octet-stream")
        .body(Body::from_stream(ReaderStream::new(
            tokio::fs::File::from_std(file),
        )))
        .unwrap()
}

fn ascii_fallback(filename: &str) -> String {
    const MAX_LEN: usize = 100;
    if !filename.is_empty()
        && filename
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return filename[..filename.len().min(MAX_LEN)].to_owned();
    }
    let mut fallback = String::from("download");
    if let Some((_, extension)) = filename.rsplit_once('.') {
        if !extension.is_empty()
            && extension.len() < MAX_LEN - fallback.len()
            && extension.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            fallback.push('.');
            fallback.push_str(extension);
        }
    }
    fallback
}

pub(crate) async fn receive(body: Body, file: File) -> io::Result<()> {
    let mut file = tokio::fs::File::from_std(file);
    let mut chunks = body.into_data_stream();
    while let Some(chunk) = chunks.next().await {
        file.write_all(&chunk.map_err(io::Error::other)?).await?;
    }
    file.flush().await
}
