mod api;
mod content;
mod filesystem;
mod ipc;
mod web;
mod workspace;

use axum::http::uri::Authority;
use axum_server::tls_rustls::RustlsConfig;
use filesystem::Filesystem;
use std::env;
use std::error::Error;
use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener};
use std::path::PathBuf;
use std::sync::Arc;

struct App {
    origin: String,
    run: PathBuf,
    assets: PathBuf,
    filesystem: Filesystem,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();
    let origin = setting("CURATORIUM_ORIGIN", "https://localhost:8443");
    let authority = origin
        .strip_prefix("https://")
        .filter(|s| !s.contains(['/', '?', '#', '@']))
        .and_then(|s| s.parse::<Authority>().ok())
        .filter(|a| !a.host().is_empty() && (a.as_str() == a.host() || a.port_u16().is_some()))
        .ok_or("CURATORIUM_ORIGIN must be an exact HTTPS origin")?;
    let run = match env::var_os("CURATORIUM_RUN") {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(env::var_os("XDG_RUNTIME_DIR").ok_or("XDG_RUNTIME_DIR is required")?)
            .join("curatorium"),
    };
    let workspace = env::var_os("CURATORIUM_WORKSPACE")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("CURATORIUM_DATA").map(|path| PathBuf::from(path).join("workspace"))
        })
        .unwrap_or_else(|| PathBuf::from("../data/workspace"));
    let app = Arc::new(App {
        origin,
        run,
        assets: PathBuf::from("priv/static"),
        filesystem: Filesystem::new(workspace),
    });

    let bind = setting("CURATORIUM_WEB_BIND", "127.0.0.1");
    let (address, tls) = match setting("CURATORIUM_WEB_MODE", "tls").as_str() {
        "tls" => {
            let ip = bind.parse::<IpAddr>()?;
            let port = authority.port_u16().unwrap_or(443);
            let tls = RustlsConfig::from_pem_file(
                env::var_os("CURATORIUM_TLS_CERT").ok_or("CURATORIUM_TLS_CERT is required")?,
                env::var_os("CURATORIUM_TLS_KEY").ok_or("CURATORIUM_TLS_KEY is required")?,
            )
            .await?;
            (SocketAddr::new(ip, port), Some(tls))
        }
        "proxy" => {
            if bind != "127.0.0.1" {
                return Err("proxy mode requires a loopback-only CURATORIUM_WEB_BIND".into());
            }
            let port = setting("CURATORIUM_WEB_PORT", "8080").parse::<u16>()?;
            if port == 0 || port == 1455 {
                return Err("CURATORIUM_WEB_PORT must be a valid port other than 1455".into());
            }
            (SocketAddr::from((Ipv4Addr::LOCALHOST, port)), None)
        }
        _ => return Err("CURATORIUM_WEB_MODE must be tls or proxy".into()),
    };

    let listener = TcpListener::bind(address)?;
    let callback = TcpListener::bind((Ipv4Addr::LOCALHOST, 1455))?;
    let router = web::router(Arc::clone(&app));
    tokio::select! {
        result = serve(listener, tls, router) => result?,
        result = serve(callback, None, web::callback(app)) => result?,
    }
    Ok(())
}

fn setting(key: &str, fallback: &str) -> String {
    env::var(key).unwrap_or_else(|_| fallback.to_owned())
}

async fn serve(
    listener: TcpListener,
    tls: Option<RustlsConfig>,
    router: axum::Router,
) -> io::Result<()> {
    match tls {
        Some(config) => {
            axum_server::from_tcp_rustls(listener, config)
                .serve(router.into_make_service())
                .await
        }
        None => {
            axum_server::from_tcp(listener)
                .serve(router.into_make_service())
                .await
        }
    }
}

#[cfg(test)]
mod tests;
