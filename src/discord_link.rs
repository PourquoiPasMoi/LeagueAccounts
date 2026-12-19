//! Connect a Discord channel without copying a webhook address by hand.
//!
//! Discord's own authorization page (OAuth2, scope `webhook.incoming`) opens in
//! the user's browser. The user picks a server and a channel there and presses
//! Authorize; Discord sends the browser back to a small page this app serves on
//! 127.0.0.1, and the app trades the one-time code for the new webhook. The code
//! exchange uses PKCE (S256) with no client secret. Only the webhook is kept:
//! the access and refresh tokens in the same answer are dropped at once.
//!
//! Nothing here reads, stores or uses a Discord login; the app never acts as
//! the user. Codes, tokens and webhook addresses are never logged.

use crate::logging::{self, Event, Reason};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// The public id of the app's Discord application (not a secret).
/// `client_id()` also reads a local override for testing another id.
pub const CLIENT_ID: &str = "1583785820383486048";
/// Local override for testing: this environment variable, or `clientId` in
/// `discord-app.json` in the app folder.
pub const CLIENT_ID_ENV: &str = "LC_DISCORD_CLIENT_ID";
const CLIENT_ID_FILE: &str = "discord-app.json";
/// The return addresses registered with the application: the first free port
/// is used. All of them must be listed in the application's Redirects.
pub const PORTS: [u16; 3] = [53134, 53135, 53136];
pub const CALLBACK_PATH: &str = "/discord";
/// How long the app waits for the browser to come back.
pub const WAIT: Duration = Duration::from_secs(300);
const AUTHORIZE_URL: &str = "https://discord.com/oauth2/authorize";
const TOKEN_URL: &str = "https://discord.com/api/oauth2/token";

/// Where to send the user and where to trade the code. `discord()` is the real
/// service; tests point it at a local fake.
pub struct Config {
    pub client_id: String,
    pub authorize_url: String,
    pub token_url: String,
    pub ports: Vec<u16>,
    pub wait: Duration,
}

impl Config {
    pub fn discord(client_id: String) -> Self {
        Self { client_id, authorize_url: AUTHORIZE_URL.to_owned(), token_url: TOKEN_URL.to_owned(), ports: PORTS.to_vec(), wait: WAIT }
    }
}

/// The page shown in the browser when the user comes back (in the app's language).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PageTexts {
    pub done_title: String,
    pub done_text: String,
    pub failed_title: String,
    pub failed_text: String,
}

/// The webhook Discord made for the chosen channel.
#[derive(Clone, Debug)]
pub struct Connected {
    pub url: String,
    pub name: String,
    pub channel_id: String,
    pub guild_id: String,
}

fn valid_client_id(id: &str) -> bool {
    (15..=25).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// The application id to use, if one is set (override first, then the built-in one).
pub fn client_id() -> Option<String> {
    if let Ok(value) = std::env::var(CLIENT_ID_ENV) {
        let value = value.trim().to_owned();
        if valid_client_id(&value) {
            return Some(value);
        }
    }
    let from_file = crate::utils::app_data_dir()
        .ok()
        .and_then(|directory| std::fs::read(directory.join(CLIENT_ID_FILE)).ok())
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
        .and_then(|value| value.get("clientId").and_then(|id| id.as_str().map(|id| id.trim().to_owned())));
    if let Some(value) = from_file.filter(|value| valid_client_id(value)) {
        return Some(value);
    }
    valid_client_id(CLIENT_ID).then(|| CLIENT_ID.to_owned())
}

// ---------------------------------------------------------------- small helpers

/// Base64 without padding, URL alphabet (RFC 4648 §5), as PKCE wants.
pub fn base64_url(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        let take = chunk.len() + 1;
        for index in 0..take {
            out.push(TABLE[((n >> (18 - 6 * index)) & 63) as usize] as char);
        }
    }
    out
}

fn random_text(bytes: usize) -> Result<String, &'static str> {
    let mut buffer = vec![0u8; bytes];
    crate::backup::random_bytes(&mut buffer).map_err(|_| "discord_connect_failed")?;
    Ok(base64_url(&buffer))
}

/// The PKCE pair: a random verifier and its S256 challenge.
pub fn pkce() -> Result<(String, String), &'static str> {
    let verifier = random_text(64)?;
    let challenge = base64_url(&Sha256::digest(verifier.as_bytes()));
    Ok((verifier, challenge))
}

fn same(left: &str, right: &str) -> bool {
    left.len() == right.len() && left.bytes().zip(right.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}{CALLBACK_PATH}")
}

/// Discord's page with everything it needs. Only `webhook.incoming` is asked for.
pub fn authorize_url(config: &Config, port: u16, state: &str, challenge: &str) -> String {
    let encode = |value: &str| urlencoding::encode(value).into_owned();
    format!(
        "{}?response_type=code&client_id={}&scope=webhook.incoming&state={}&redirect_uri={}&code_challenge={}&code_challenge_method=S256&prompt=consent",
        config.authorize_url,
        encode(&config.client_id),
        encode(state),
        encode(&redirect_uri(port)),
        encode(challenge),
    )
}

fn query_pairs(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let (key, value) = part.split_once('=').unwrap_or((part, ""));
            let decode = |text: &str| urlencoding::decode(&text.replace('+', " ")).map(|text| text.into_owned()).unwrap_or_default();
            (decode(key), decode(value))
        })
        .collect()
}

/// The request line's target (`/discord?code=…`), read from at most 8 KB of headers.
fn read_target(stream: &mut TcpStream) -> Option<String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buffer = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while buffer.len() < 8192 && !buffer.windows(4).any(|window| window == b"\r\n\r\n") {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(count) => buffer.extend_from_slice(&chunk[..count]),
        }
    }
    let text = String::from_utf8_lossy(&buffer);
    let line = text.lines().next()?;
    let mut parts = line.split(' ');
    (parts.next()? == "GET").then_some(())?;
    parts.next().map(str::to_owned)
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
    let _ = stream.flush();
}

/// The small "you can close this tab" page, in the app's dark look.
fn page(title: &str, text: &str, ok: bool) -> String {
    let title = html_escape::encode_text(title);
    let text = html_escape::encode_text(text);
    let accent = if ok { "#0a84ff" } else { "#ff453a" };
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>League Companion</title><style>\
html,body{{margin:0;height:100%;background:#0b0b0d;color:#f2f2f5;font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}}\
main{{min-height:100%;display:grid;place-items:center;padding:24px;box-sizing:border-box}}\
section{{max-width:420px;padding:28px 30px;background:#16161a;border:1px solid #26262c;border-radius:6px;border-top:2px solid {accent}}}\
h1{{margin:0 0 8px;font-size:19px;font-weight:600}}p{{margin:0;color:#a1a1aa}}small{{display:block;margin-top:18px;color:#6b6b74;font-size:12px}}\
</style></head><body><main><section><h1>{title}</h1><p>{text}</p><small>League Companion</small></section></main></body></html>"
    )
}

#[derive(Deserialize)]
struct TokenAnswer {
    webhook: Option<WebhookAnswer>,
}

#[derive(Deserialize)]
struct WebhookAnswer {
    #[serde(default)]
    id: String,
    #[serde(default)]
    token: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    channel_id: Option<String>,
    #[serde(default)]
    guild_id: Option<String>,
}

fn http_reason(status: u16) -> Reason {
    match status {
        401 => Reason::HttpUnauthorized,
        403 => Reason::HttpForbidden,
        404 => Reason::HttpNotFound,
        429 => Reason::HttpRateLimited,
        500..=599 => Reason::HttpServer,
        _ => Reason::HttpOther,
    }
}

/// Trade the one-time code for the webhook (PKCE, `none` client authentication).
fn exchange(config: &Config, code: &str, port: u16, verifier: &str) -> Result<Connected, &'static str> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "discord_connect_failed")?;
    let redirect = redirect_uri(port);
    let response = client
        .post(&config.token_url)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect.as_str()),
            ("client_id", config.client_id.as_str()),
            ("code_verifier", verifier),
        ])
        .send()
        .map_err(|error| {
            logging::record(Event::DiscordConnectFailed, Reason::from_request(&error));
            "discord_connect_failed"
        })?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        logging::record(Event::DiscordConnectFailed, http_reason(status));
        return Err("discord_connect_failed");
    }
    let answer: TokenAnswer = response.bytes().ok().and_then(|body| serde_json::from_slice(&body).ok()).ok_or_else(|| {
        logging::record(Event::DiscordConnectFailed, Reason::ResponseBody);
        "discord_connect_failed"
    })?;
    // The access/refresh tokens in `answer` are not read: dropped here.
    let webhook = answer.webhook.ok_or_else(|| {
        logging::record(Event::DiscordConnectFailed, Reason::ResponseBody);
        "discord_connect_failed"
    })?;
    let url = if !webhook.url.is_empty() {
        webhook.url.trim().to_owned()
    } else if !webhook.id.is_empty() && !webhook.token.is_empty() {
        format!("https://discord.com/api/webhooks/{}/{}", webhook.id, webhook.token)
    } else {
        String::new()
    };
    if !crate::discord::valid_url(&url) {
        logging::record(Event::DiscordConnectFailed, Reason::InvalidData);
        return Err("discord_connect_failed");
    }
    Ok(Connected {
        url,
        name: webhook.name.unwrap_or_default().trim().to_owned(),
        channel_id: webhook.channel_id.unwrap_or_default(),
        guild_id: webhook.guild_id.unwrap_or_default(),
    })
}

/// Bind the first free registered port on 127.0.0.1 only.
fn listen(ports: &[u16]) -> Result<(TcpListener, u16), &'static str> {
    for &port in ports {
        if let Ok(listener) = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)) {
            if listener.set_nonblocking(true).is_ok() {
                return Ok((listener, port));
            }
        }
    }
    Err("discord_port_busy")
}

/// The whole connection: listen, open Discord's page with `open`, wait for the
/// browser to come back (until `cancel`, or `config.wait`), check `state`,
/// trade the code. Single use: the listener closes when this returns.
/// Errors: `discord_not_set_up`, `discord_port_busy`, `discord_browser`,
/// `discord_connect_cancelled`, `discord_connect_timeout`,
/// `discord_connect_denied`, `discord_connect_failed`.
pub fn connect(config: &Config, texts: &PageTexts, cancel: &AtomicBool, open: &dyn Fn(&str) -> bool) -> Result<Connected, &'static str> {
    if !valid_client_id(&config.client_id) {
        return Err("discord_not_set_up");
    }
    let (listener, port) = listen(&config.ports).inspect_err(|_| logging::record(Event::DiscordConnectFailed, Reason::AlreadyExists))?;
    let state = random_text(24)?;
    let (verifier, challenge) = pkce()?;
    logging::record(Event::DiscordConnectStarted, Reason::None);
    if !open(&authorize_url(config, port, &state, &challenge)) {
        logging::record(Event::DiscordConnectFailed, Reason::OpenClient);
        return Err("discord_browser");
    }
    let failed = |stream: &mut TcpStream| respond(stream, "200 OK", &page(&texts.failed_title, &texts.failed_text, false));
    let deadline = Instant::now() + config.wait;
    loop {
        if cancel.load(Ordering::SeqCst) {
            logging::record(Event::DiscordConnectFailed, Reason::Cancelled);
            return Err("discord_connect_cancelled");
        }
        if Instant::now() >= deadline {
            logging::record(Event::DiscordConnectFailed, Reason::Timeout);
            return Err("discord_connect_timeout");
        }
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
        };
        let _ = stream.set_nonblocking(false);
        let Some(target) = read_target(&mut stream) else {
            continue;
        };
        let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
        if path != CALLBACK_PATH {
            // Favicon and anything else: not ours, keep waiting.
            respond(&mut stream, "404 Not Found", "");
            continue;
        }
        let pairs = query_pairs(query);
        let get = |name: &str| pairs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str());
        // A return without our state is not from this attempt: refuse it and stop.
        if !get("state").is_some_and(|value| same(value, &state)) {
            failed(&mut stream);
            logging::record(Event::DiscordConnectFailed, Reason::AuthRejected);
            return Err("discord_connect_failed");
        }
        if let Some(error) = get("error") {
            failed(&mut stream);
            let denied = error == "access_denied";
            logging::record(Event::DiscordConnectFailed, if denied { Reason::Cancelled } else { Reason::AuthRejected });
            return Err(if denied { "discord_connect_denied" } else { "discord_connect_failed" });
        }
        let Some(code) = get("code").filter(|code| !code.is_empty() && code.len() < 512) else {
            failed(&mut stream);
            logging::record(Event::DiscordConnectFailed, Reason::InvalidData);
            return Err("discord_connect_failed");
        };
        let result = exchange(config, code, port, &verifier);
        match &result {
            Ok(_) => {
                respond(&mut stream, "200 OK", &page(&texts.done_title, &texts.done_text, true));
                logging::record(Event::DiscordConnected, Reason::Done);
            }
            Err(_) => failed(&mut stream),
        }
        return result;
    }
}

/// Open an address in the default browser. `rundll32 url.dll` keeps a query
/// string intact (explorer.exe turns such an address into a folder).
#[cfg(windows)]
pub fn open_in_browser(url: &str) -> bool {
    use std::os::windows::process::CommandExt;
    if !(url.starts_with("https://") || url.starts_with("http://127.0.0.1")) {
        return false;
    }
    std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(url)
        .creation_flags(0x0800_0000)
        .spawn()
        .is_ok()
}

#[cfg(not(windows))]
pub fn open_in_browser(_url: &str) -> bool {
    false
}
