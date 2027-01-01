//! Discord webhooks: named channels the player can post clips to. Kept on this
//! PC only (`discord.json` in the app folder). Posting sends the clip and a
//! message to Discord's webhook address, nothing else; mentions are disabled.

use crate::utils::app_data_dir;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Webhook {
    pub id: String,
    pub name: String,
    pub url: String,
    /// Set for channels connected through Discord's own page (`discord_link`):
    /// connecting the same channel again replaces its address.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub channel: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub guild: String,
}

fn file() -> Option<PathBuf> {
    app_data_dir().ok().map(|directory| directory.join("discord.json"))
}

/// The file is encrypted for this Windows user (`protect`). A plain file
/// from an older version is read once and sealed at once.
pub fn load() -> Vec<Webhook> {
    let Some(bytes) = file().and_then(|path| std::fs::read(path).ok()) else {
        return Vec::new();
    };
    match crate::protect::open(&bytes) {
        crate::protect::Opened::Sealed(plain) => serde_json::from_slice(&plain).unwrap_or_default(),
        crate::protect::Opened::Plain => {
            let list: Vec<Webhook> = serde_json::from_slice(&bytes).unwrap_or_default();
            if !list.is_empty() {
                let _ = save(&list);
            }
            list
        }
        crate::protect::Opened::Locked(_) => Vec::new(),
    }
}

fn save(list: &[Webhook]) -> Result<(), &'static str> {
    let path = file().ok_or("file_write")?;
    let body = serde_json::to_vec(list).map_err(|_| "file_write")?;
    let sealed = crate::protect::seal(&body).map_err(|_| "file_write")?;
    std::fs::write(path, sealed).map_err(|_| "file_write")
}

/// Only Discord's own webhook addresses.
pub fn valid_url(url: &str) -> bool {
    let url = url.trim();
    ["https://discord.com/api/webhooks/", "https://discordapp.com/api/webhooks/", "https://ptb.discord.com/api/webhooks/", "https://canary.discord.com/api/webhooks/"]
        .iter()
        .any(|prefix| url.starts_with(prefix) && url.len() > prefix.len() + 10)
        && !url.chars().any(|c| c.is_whitespace() || c == '"' || c == '<' || c == '>')
}

pub fn add(name: &str, url: &str) -> Result<Vec<Webhook>, &'static str> {
    let name = name.trim();
    if name.is_empty() {
        return Err("discord_name_empty");
    }
    if !valid_url(url) {
        return Err("discord_url_invalid");
    }
    let mut list = load();
    list.push(Webhook { id: new_id(), name: name.chars().take(60).collect(), url: url.trim().to_owned(), channel: String::new(), guild: String::new() });
    save(&list)?;
    Ok(list)
}

fn new_id() -> String {
    format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_nanos()))
}

/// Keep a webhook made through Discord's own page. The same channel again =
/// new address, same entry and name. A new one gets `name`, numbered when
/// another entry already has it. Returns the list and the entry's id.
pub fn add_connected(name: &str, url: &str, channel: &str, guild: &str) -> Result<(Vec<Webhook>, String), &'static str> {
    if !valid_url(url) {
        return Err("discord_url_invalid");
    }
    let mut list = load();
    if let Some(existing) = list.iter_mut().find(|webhook| !channel.is_empty() && webhook.channel == channel) {
        existing.url = url.trim().to_owned();
        existing.guild = guild.to_owned();
        let id = existing.id.clone();
        save(&list)?;
        return Ok((list, id));
    }
    let base: String = { let name = name.trim(); if name.is_empty() { "Discord" } else { name } }.chars().take(54).collect();
    let taken = |candidate: &str| list.iter().any(|webhook| webhook.name.eq_ignore_ascii_case(candidate));
    let mut name = base.clone();
    let mut number = 2;
    while taken(&name) {
        name = format!("{base} {number}");
        number += 1;
    }
    let id = new_id();
    list.push(Webhook { id: id.clone(), name, url: url.trim().to_owned(), channel: channel.to_owned(), guild: guild.to_owned() });
    save(&list)?;
    Ok((list, id))
}

/// Give a saved webhook a new name (the address stays).
pub fn rename(id: &str, name: &str) -> Result<Vec<Webhook>, &'static str> {
    let name = name.trim();
    if name.is_empty() {
        return Err("discord_name_empty");
    }
    let mut list = load();
    let webhook = list.iter_mut().find(|webhook| webhook.id == id).ok_or("discord_webhook_invalid")?;
    webhook.name = name.chars().take(60).collect();
    save(&list)?;
    Ok(list)
}

pub fn remove(id: &str) -> Result<Vec<Webhook>, &'static str> {
    let mut list = load();
    list.retain(|webhook| webhook.id != id);
    save(&list)?;
    Ok(list)
}

/// A file name Discord shows as is (ASCII, no quotes).
fn upload_name(path: &Path) -> String {
    let stem = path.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    let clean: String = stem.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '(' | ')' | '.') { c } else { '_' }).collect();
    let clean = clean.trim().to_owned();
    format!("{}.mp4", if clean.is_empty() { "clip".to_owned() } else { clean })
}

/// The request body: the message as `payload_json`, then the file as `files[0]`.
pub fn multipart(boundary: &str, payload: &str, file_name: &str, content_type: &str, bytes: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(bytes.len() + payload.len() + 512);
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"payload_json\"\r\nContent-Type: application/json\r\n\r\n{payload}\r\n").as_bytes());
    body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"files[0]\"; filename=\"{file_name}\"\r\nContent-Type: {content_type}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// Post the video and a message to one webhook. Error codes: `discord_too_big`
/// (over the server's upload limit), `discord_webhook_invalid` (deleted or
/// wrong address), `discord_failed`.
pub fn post(url: &str, video: &Path, message: &str) -> Result<(), &'static str> {
    if !valid_url(url) {
        return Err("discord_webhook_invalid");
    }
    let bytes = std::fs::read(video).map_err(|_| "recording_missing")?;
    send(&format!("{}?wait=true", url.trim()), message, &upload_name(video), "video/mp4", &bytes)
}

/// Post a PNG or JPEG picture (made by the app) and a message to one webhook.
/// The same error codes as [`post`].
pub fn post_image(url: &str, image: &[u8], message: &str) -> Result<(), &'static str> {
    if !valid_url(url) {
        return Err("discord_webhook_invalid");
    }
    send_image(&format!("{}?wait=true", url.trim()), image, message)
}

/// [`post_image`] without the address check: the test programs post to a
/// server on this PC with it.
pub fn send_image(endpoint: &str, image: &[u8], message: &str) -> Result<(), &'static str> {
    let (name, kind) = if image.starts_with(&[0x89, b'P', b'N', b'G']) {
        ("recap.png", "image/png")
    } else if image.starts_with(&[0xff, 0xd8, 0xff]) {
        ("recap.jpg", "image/jpeg")
    } else {
        return Err("discord_failed");
    };
    send(endpoint, message, name, kind, image)
}

fn send(endpoint: &str, message: &str, file_name: &str, content_type: &str, bytes: &[u8]) -> Result<(), &'static str> {
    let content: String = message.trim().chars().take(2000).collect();
    let payload = serde_json::json!({ "content": content, "allowed_mentions": { "parse": [] } }).to_string();
    let boundary = format!("LeagueCompanion{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_nanos()));
    let body = multipart(&boundary, &payload, file_name, content_type, bytes);
    let client = reqwest::blocking::Client::builder().timeout(Duration::from_secs(300)).build().map_err(|_| "discord_failed")?;
    let response = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, format!("multipart/form-data; boundary={boundary}"))
        .body(body)
        .send()
        .map_err(|_| "discord_failed")?;
    match response.status().as_u16() {
        200..=299 => Ok(()),
        413 => Err("discord_too_big"),
        401 | 403 | 404 => Err("discord_webhook_invalid"),
        _ => Err("discord_failed"),
    }
}
