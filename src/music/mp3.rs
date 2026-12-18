//! Saving a song as an MP3 file, with no other program.
//!
//! 1. YouTube's player service is asked which files the song is made of, the
//!    way YouTube's own apps ask (same method as DownLite): a visitor token
//!    from `sw.js_data`, then `/youtubei/v1/player` as a client that still
//!    gets plain file addresses. Everything that depends on YouTube is in
//!    `CLIENTS`; when saving stops working, compare it with yt-dlp's
//!    `INNERTUBE_CLIENTS`.
//! 2. The best sound file (M4A/AAC) is downloaded in 2 MiB pieces.
//! 3. Windows' own MP3 encoder (Media Foundation) turns it into an MP3, and
//!    an ID3 tag with the title, the artist and the cover goes in front.

use super::Track;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// An app YouTube's player service answers with plain file addresses.
struct Client {
    name: &'static str,
    number: &'static str,
    version: &'static str,
    agent: &'static str,
    device: &'static [(&'static str, &'static str)],
    sdk: Option<u32>,
}

/// Tried in this order (state of December 2026).
const CLIENTS: &[Client] = &[
    Client {
        name: "VISIONOS",
        number: "101",
        version: "1.02",
        agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        device: &[("deviceMake", "Apple"), ("deviceModel", "RealityDevice17,1"), ("osName", "visionOS"), ("osVersion", "26.5.23O471")],
        sdk: None,
    },
    Client {
        name: "IOS_PRODUCER",
        number: "92",
        version: "0.147.945",
        agent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
        device: &[("deviceMake", "Apple"), ("deviceModel", "iPhone16,2"), ("osName", "iPhone"), ("osVersion", "18.3.2.22D82")],
        sdk: None,
    },
];

/// Each request asks for a piece this long: small requests are served at
/// full speed, one long request is slowed down to the speed of playing.
const PIECE: u64 = 2 * 1024 * 1024;
const HOST: &str = "https://www.youtube.com";

/// MP3 qualities offered, kbit/s.
pub const QUALITIES: [u32; 3] = [128, 192, 320];

struct Sound {
    url: String,
    size: u64,
    agent: &'static str,
}

fn http() -> Result<reqwest::blocking::Client, &'static str> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "network")
}

/// YouTube hands every visitor a token and answers "confirm you are not a
/// bot" to requests without one.
fn visitor(client: &reqwest::blocking::Client) -> Option<String> {
    let text = client.get(format!("{HOST}/sw.js_data")).header("User-Agent", CLIENTS[0].agent).send().ok()?.text().ok()?;
    text.split('"')
        .find(|part| part.len() > 20 && part.starts_with("Cg") && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'%')))
        .map(str::to_owned)
}

/// The best M4A sound file of a song: the original language, not the
/// evened-out ("DRC") one, the highest bitrate.
fn best_sound(answer: &Value) -> Option<(String, u64)> {
    let formats = answer.pointer("/streamingData/adaptiveFormats")?.as_array()?;
    formats
        .iter()
        .filter_map(|format| {
            let mime = format.get("mimeType")?.as_str()?;
            let url = format.get("url")?.as_str()?;
            if !mime.starts_with("audio/mp4") || !url.starts_with("http") || format.get("drmFamilies").is_some() {
                return None;
            }
            let number = |key: &str| format.get(key).and_then(|value| value.as_u64().or_else(|| value.as_str()?.parse().ok()));
            let size = number("contentLength").filter(|size| *size > 0)?;
            let bitrate = number("averageBitrate").or_else(|| number("bitrate")).unwrap_or(0);
            let original = format.pointer("/audioTrack/audioIsDefault").and_then(Value::as_bool).unwrap_or(true);
            let drc = format.get("isDrc").and_then(Value::as_bool).unwrap_or(false);
            Some(((original, !drc, bitrate), url.to_owned(), size))
        })
        .max_by_key(|(rank, _, _)| *rank)
        .map(|(_, url, size)| (url, size))
}

/// The sound file as one of `CLIENTS` (from `skip` on) gives it, and which client that was.
fn sound(client: &reqwest::blocking::Client, video: &str, skip: usize) -> Result<(Sound, usize), &'static str> {
    let visitor = visitor(client);
    let mut last = "music_save_failed";
    for (at, entry) in CLIENTS.iter().enumerate().skip(skip) {
        let mut who = json!({
            "clientName": entry.name, "clientVersion": entry.version, "userAgent": entry.agent,
            "hl": "en", "timeZone": "UTC", "utcOffsetMinutes": 0,
        });
        for (key, value) in entry.device {
            who[*key] = json!(value);
        }
        if let Some(sdk) = entry.sdk {
            who["androidSdkVersion"] = json!(sdk);
        }
        if let Some(visitor) = &visitor {
            who["visitorData"] = json!(visitor);
        }
        let body = json!({
            "context": { "client": who },
            "videoId": video,
            "playbackContext": { "contentPlaybackContext": { "html5Preference": "HTML5_PREF_WANTS" } },
            "contentCheckOk": true,
            "racyCheckOk": true,
        });
        let mut request = client
            .post(format!("{HOST}/youtubei/v1/player?prettyPrint=false"))
            .header("Content-Type", "application/json")
            .header("User-Agent", entry.agent)
            .header("Origin", HOST)
            .header("X-YouTube-Client-Name", entry.number)
            .header("X-YouTube-Client-Version", entry.version)
            .body(body.to_string());
        if let Some(visitor) = &visitor {
            request = request.header("X-Goog-Visitor-Id", visitor);
        }
        let Ok(response) = request.send() else {
            last = "network";
            continue;
        };
        let Some(answer) = response.bytes().ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { continue };
        if answer.pointer("/playabilityStatus/status").and_then(Value::as_str) != Some("OK") {
            last = "music_save_unplayable";
            continue;
        }
        if let Some((url, size)) = best_sound(&answer) {
            return Ok((Sound { url, size, agent: entry.agent }, at));
        }
    }
    Err(last)
}

/// Downloads the sound file in pieces. `progress` gets 0..1.
fn download(client: &reqwest::blocking::Client, sound: &Sound, target: &Path, cancel: &AtomicBool, progress: &dyn Fn(f64)) -> Result<(), &'static str> {
    let mut file = std::fs::File::create(target).map_err(|_| "file_write")?;
    let mut done = 0u64;
    let mut failures = 0;
    while done < sound.size {
        if cancel.load(Ordering::Relaxed) {
            return Err("cancelled");
        }
        let end = (done + PIECE).min(sound.size) - 1;
        let response = client.get(&sound.url).header("User-Agent", sound.agent).header("Range", format!("bytes={done}-{end}")).send().ok();
        // YouTube refuses some files to some clients: ask as the next one.
        if response.as_ref().is_some_and(|response| response.status().as_u16() == 403) {
            return Err("refused");
        }
        let piece = response.filter(|response| response.status().is_success()).and_then(|response| response.bytes().ok());
        match piece {
            Some(bytes) if !bytes.is_empty() => {
                file.write_all(&bytes).map_err(|_| "file_write")?;
                done += bytes.len() as u64;
                failures = 0;
                progress(done as f64 / sound.size as f64);
            }
            _ => {
                failures += 1;
                if failures >= 5 {
                    return Err("network");
                }
                std::thread::sleep(Duration::from_secs(2 * failures));
            }
        }
    }
    file.flush().map_err(|_| "file_write")
}

// ---------------------------------------------------------------- file name and tag

/// "Artist - Title" without the characters Windows refuses in names.
pub fn file_name(track: &Track) -> String {
    let title = track.title.trim();
    let artist = track.artist.trim();
    let base = if artist.is_empty() || title.to_lowercase().contains(&artist.to_lowercase()) { title.to_owned() } else { format!("{artist} - {title}") };
    let clean: String = base
        .chars()
        .map(|character| if matches!(character, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || character.is_control() { ' ' } else { character })
        .collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let clean = clean.trim_end_matches(['.', ' ']);
    let mut name: String = clean.chars().take(150).collect();
    if name.is_empty() {
        name = track.id.clone();
    }
    name
}

/// Text frame, UTF-16 with a byte order mark (any language).
fn text_frame(id: &[u8; 4], text: &str) -> Vec<u8> {
    let mut body = vec![1u8, 0xFF, 0xFE];
    for unit in text.encode_utf16() {
        body.extend_from_slice(&unit.to_le_bytes());
    }
    frame(id, &body)
}

fn frame(id: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 10);
    out.extend_from_slice(id);
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(body);
    out
}

/// An ID3v2.3 tag: title, artist, album (the playlist) and the cover.
fn tag(track: &Track, album: &str, cover: Option<&[u8]>) -> Vec<u8> {
    let mut frames = Vec::new();
    frames.extend(text_frame(b"TIT2", &track.title));
    if !track.artist.is_empty() {
        frames.extend(text_frame(b"TPE1", &track.artist));
    }
    if !album.is_empty() {
        frames.extend(text_frame(b"TALB", album));
    }
    if let Some(picture) = cover {
        let mut body = vec![0u8];
        body.extend_from_slice(b"image/jpeg\0");
        body.push(3); // front cover
        body.push(0); // no description
        body.extend_from_slice(picture);
        frames.extend(frame(b"APIC", &body));
    }
    let size = frames.len() as u32;
    let mut out = b"ID3\x03\x00\x00".to_vec();
    // The tag's size is written in 7-bit bytes.
    out.extend_from_slice(&[(size >> 21) as u8 & 0x7F, (size >> 14) as u8 & 0x7F, (size >> 7) as u8 & 0x7F, size as u8 & 0x7F]);
    out.extend(frames);
    out
}

// ---------------------------------------------------------------- encoding

#[cfg(windows)]
fn encode(source: &Path, target: &Path, kbps: u32, cancel: &AtomicBool, progress: &dyn Fn(f64)) -> Result<(), &'static str> {
    use windows::core::HSTRING;
    use windows::Win32::Media::MediaFoundation::*;

    crate::recorder::startup().map_err(|_| "music_save_failed")?;
    let result = (|| -> windows::core::Result<bool> {
        unsafe {
            let reader = MFCreateSourceReaderFromURL(&HSTRING::from(source.as_os_str()), None::<&IMFAttributes>)?;
            let first = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
            reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
            reader.SetStreamSelection(first, true)?;
            let wanted = MFCreateMediaType()?;
            wanted.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            wanted.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
            wanted.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
            reader.SetCurrentMediaType(first, None, &wanted)?;
            let pcm = reader.GetCurrentMediaType(first)?;
            let rate = pcm.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)?;
            let channels = pcm.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)?.clamp(1, 2);
            let total = reader
                .GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION)
                .map(|value| value.Anonymous.Anonymous.Anonymous.uhVal as f64)
                .unwrap_or(0.0);

            let mp3 = MFCreateMediaType()?;
            mp3.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            mp3.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_MP3)?;
            mp3.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
            mp3.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
            mp3.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, kbps * 1000 / 8)?;
            let writer = MFCreateSinkWriterFromURL(&HSTRING::from(target.as_os_str()), None::<&IMFByteStream>, None::<&IMFAttributes>)?;
            let stream = writer.AddStream(&mp3)?;
            writer.SetInputMediaType(stream, &pcm, None::<&IMFAttributes>)?;
            writer.BeginWriting()?;
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Ok(false);
                }
                let mut flags = 0u32;
                let mut time = 0i64;
                let mut sample = None;
                reader.ReadSample(first, 0, None, Some(&mut flags), Some(&mut time), Some(&mut sample))?;
                if let Some(sample) = sample {
                    writer.WriteSample(stream, &sample)?;
                    if total > 0.0 {
                        progress((time as f64 / total).clamp(0.0, 1.0));
                    }
                }
                if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    break;
                }
            }
            writer.Finalize()?;
            Ok(true)
        }
    })();
    crate::recorder::shutdown();
    match result {
        Ok(true) => Ok(()),
        Ok(false) => Err("cancelled"),
        Err(_) => Err("music_save_failed"),
    }
}

#[cfg(not(windows))]
fn encode(_: &Path, _: &Path, _: u32, _: &AtomicBool, _: &dyn Fn(f64)) -> Result<(), &'static str> {
    Err("music_save_failed")
}

/// The downloaded sound as a plain (not fragmented) M4A; false = keep the original.
fn plain_copy(source: &Path, target: &Path) -> bool {
    let Ok(mut input) = std::fs::File::open(source).map(std::io::BufReader::new) else { return false };
    let Ok(file) = std::fs::File::create(target) else { return false };
    let mut out = std::io::BufWriter::new(file);
    let done = super::mux::mux(std::slice::from_mut(&mut input), &mut out).is_ok();
    drop(out);
    if !done {
        let _ = std::fs::remove_file(target);
    }
    done
}

/// The work folder for downloads and unfinished MP3s.
fn work_dir() -> Result<PathBuf, &'static str> {
    let directory = std::env::temp_dir().join("LeagueCompanion-music");
    std::fs::create_dir_all(&directory).map_err(|_| "file_write")?;
    Ok(directory)
}

/// Saves `track` as `<folder>\<Artist - Title>.mp3`. An existing file is
/// kept and returned as it is. `progress` gets (step, share): step 0 =
/// download, 1 = making the MP3.
pub fn save(track: &Track, album: &str, folder: &Path, kbps: u32, cancel: &AtomicBool, progress: &dyn Fn(u8, f64)) -> Result<PathBuf, &'static str> {
    if !super::valid_id(&track.id) {
        return Err("music_link_invalid");
    }
    let kbps = if QUALITIES.contains(&kbps) { kbps } else { 192 };
    std::fs::create_dir_all(folder).map_err(|_| "file_write")?;
    let target = folder.join(format!("{}.mp3", file_name(track)));
    if target.is_file() {
        return Ok(target);
    }
    let work = work_dir()?;
    let source = work.join(format!("{}.m4a", track.id));
    let encoded = work.join(format!("{}.{kbps}.mp3", track.id));
    let plain = work.join(format!("{}.plain.m4a", track.id));
    let finish = || {
        let _ = std::fs::remove_file(&source);
        let _ = std::fs::remove_file(&plain);
        let _ = std::fs::remove_file(&encoded);
    };
    let result = (|| {
        let client = http()?;
        let mut skip = 0;
        loop {
            let (sound, at) = sound(&client, &track.id, skip)?;
            match download(&client, &sound, &source, cancel, &|share| progress(0, share)) {
                Err("refused") if at + 1 < CLIENTS.len() => skip = at + 1,
                Err("refused") => return Err("music_save_unplayable"),
                other => break other?,
            }
        }
        // YouTube's file is fragmented; Windows' reader stops at once on some
        // of them, never on a plain M4A.
        let input = if plain_copy(&source, &plain) { &plain } else { &source };
        encode(input, &encoded, kbps, cancel, &|share| progress(1, share))?;
        let cover = super::thumb(&track.id, "hi");
        let part = folder.join(format!("{}.mp3.part", file_name(track)));
        let written = (|| -> std::io::Result<()> {
            let mut out = std::io::BufWriter::new(std::fs::File::create(&part)?);
            out.write_all(&tag(track, album, cover.as_deref()))?;
            let mut input = std::fs::File::open(&encoded)?;
            let mut buffer = vec![0u8; 256 * 1024];
            loop {
                let read = input.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                out.write_all(&buffer[..read])?;
            }
            out.flush()?;
            drop(out);
            std::fs::rename(&part, &target)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&part);
            return Err("file_write");
        }
        Ok(target.clone())
    })();
    finish();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_safe() {
        let track = Track { id: "abcdefghijk".into(), title: "Song: A/B?".into(), artist: "Band".into(), duration: 0 };
        assert_eq!(file_name(&track), "Band - Song A B");
        let track = Track { id: "abcdefghijk".into(), title: "Band - Song".into(), artist: "Band".into(), duration: 0 };
        assert_eq!(file_name(&track), "Band - Song");
    }

    #[test]
    fn tag_size_is_synchsafe() {
        let track = Track { id: "abcdefghijk".into(), title: "x".into(), artist: String::new(), duration: 0 };
        let bytes = tag(&track, "", Some(&[0u8; 300]));
        let size = (bytes[6] as usize) << 21 | (bytes[7] as usize) << 14 | (bytes[8] as usize) << 7 | bytes[9] as usize;
        assert_eq!(size + 10, bytes.len());
    }
}
