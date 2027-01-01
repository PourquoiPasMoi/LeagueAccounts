//! Game recorder (Medal-like): captures the League game window with Windows
//! Graphics Capture (or Desktop Duplication) and encodes it with Media
//! Foundation, with game sound and microphone through WASAPI, and key moments
//! from Riot's Live Client Data API. Capture only: the game process is never
//! opened, hooked, read or drawn over.

pub mod audio;
pub mod capture;
pub mod clip;
pub mod defrag;
pub mod encoder;
pub mod gameinfo;
pub mod gate;
pub mod hotkey;
pub mod library;
pub mod metrics;
pub mod moments;
pub mod queues;
pub mod relocate;
pub mod review;
pub mod search;
pub mod session;
pub mod storage;
pub mod transition;

use library::{Entry, RecordingMeta, CLIPS};
use std::collections::HashMap;
use std::path::Path;
use windows::Win32::Media::MediaFoundation::{MFShutdown, MFStartup, MFSTARTUP_FULL, MF_VERSION};
use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

/// Per working thread: WinRT/COM (multithreaded) and Media Foundation.
pub fn startup() -> windows::core::Result<()> {
    // Already initialised on this thread is fine.
    let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
    unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) }
}

pub fn shutdown() {
    let _ = unsafe { MFShutdown() };
}

/// AV1 averaging 60 % of the H.264 bitrate: measured on a real 46-min 1080p60
/// game recorded in H.264 at 10 Mbps (VMAF against that file: AV1 94.6 in
/// fights, 95.9 on calm parts; H.264 at 10 Mbps encoded again: 95.9), about 36 %
/// smaller. See devdocs/07-RECORDER.md.
const AV1_SHARE: f64 = 0.6;

/// What this PC can do with AV1 (checked once).
#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Formats {
    /// The GPU can record in AV1.
    pub av1_encoder: bool,
    /// AV1 recordings can be decoded for Exact and Discord clips.
    pub av1_decoder: bool,
}

pub fn formats() -> Formats {
    static FORMATS: std::sync::OnceLock<Formats> = std::sync::OnceLock::new();
    *FORMATS.get_or_init(|| {
        // Its own thread: Media Foundation is started and stopped there.
        std::thread::spawn(|| {
            if startup().is_err() {
                return Formats::default();
            }
            let formats = Formats {
                av1_encoder: encoder::hardware_encoder(encoder::Codec::Av1),
                av1_decoder: encoder::decoder_available(encoder::Codec::Av1),
            };
            shutdown();
            formats
        })
        .join()
        .unwrap_or_default()
    })
}

/// The recording's picture is AV1 already.
pub fn is_av1(meta: Option<&RecordingMeta>) -> bool {
    meta.is_some_and(|meta| if meta.codec.is_empty() { meta.encoder.contains("AV1") } else { meta.codec == "av1" })
}

/// Encode an H.264 recording again as AV1 to save space. Sound tracks, moments
/// and every companion file stay as they are; only the `.mp4` is replaced,
/// and only when the new one is complete and smaller. Returns the sizes before
/// and after. `progress` (0..1) returns false to stop.
pub fn convert_to_av1(file: &Path, progress: impl FnMut(f64) -> bool) -> Result<(u64, u64), &'static str> {
    let before = std::fs::metadata(file).map_err(|_| "recording_missing")?.len();
    let seconds = clip::duration(file).max(1.0);
    let directory = file.parent().ok_or("recording_missing")?.join(".convert");
    std::fs::create_dir_all(&directory).map_err(|_| "file_write")?;
    let temporary = directory.join(file.file_name().ok_or("recording_missing")?);
    // The same picture: AV1 averaging 60 % of the old bitrate (measured best).
    let bitrate = ((before as f64 * 8.0 / seconds) * AV1_SHARE) as u32;
    let result = clip::convert(file, &temporary, encoder::Codec::Av1, bitrate.max(1_000_000), encoder::Rate::Variable, progress);
    let after = std::fs::metadata(&temporary).map(|metadata| metadata.len()).unwrap_or(0);
    let outcome = match result {
        Err(_) => Err("convert_failed"),
        Ok(()) if after == 0 || after >= before => Err("convert_no_gain"),
        Ok(()) => std::fs::rename(&temporary, file).map_err(|_| "convert_in_use"),
    };
    let _ = std::fs::remove_file(&temporary);
    let _ = std::fs::remove_dir(&directory);
    outcome?;
    // The sound is the same: keep the separate sound files and the waves (they
    // count as outdated when older than the video, which would mean reading
    // the whole recording again).
    let now = std::time::SystemTime::now();
    let mut kept: Vec<std::path::PathBuf> = library::SOURCES.iter().map(|source| library::track_file(file, source)).collect();
    kept.push(library::waves_file(file));
    for companion in kept {
        if let Ok(handle) = std::fs::File::options().write(true).open(&companion) {
            let _ = handle.set_modified(now);
        }
    }
    let mut meta = library::read_meta(file).unwrap_or_default();
    meta.codec = "av1".into();
    meta.encoder = "AV1 (converted)".into();
    let _ = library::write_meta(file, &meta);
    Ok((before, after))
}

/// Seconds kept before and after a highlight moment (a multikill gets more
/// before: the fight starts earlier).
const HIGHLIGHT_LEAD: f64 = 6.0;
const HIGHLIGHT_MULTI_LEAD: f64 = 12.0;
const HIGHLIGHT_TAIL: f64 = 4.0;

/// The parts of a game worth a highlight reel: the player's kills (first
/// blood, multikills), aces and objectives the team took with the player.
/// Deaths and assists are left out. Overlapping or nearly touching parts join.
pub fn highlight_parts(meta: &RecordingMeta) -> Vec<(f64, f64)> {
    let mut parts: Vec<(f64, f64)> = meta
        .moments
        .iter()
        .filter(|moment| match moment.kind.as_str() {
            "kill" | "multikill" | "firstBlood" | "ace" => true,
            "dragon" | "baron" | "herald" | "grubs" | "tower" | "inhibitor" => moment.mine && moment.ally != Some(false),
            _ => false,
        })
        .map(|moment| {
            let lead = if moment.kind == "multikill" { HIGHLIGHT_MULTI_LEAD } else { HIGHLIGHT_LEAD };
            ((moment.time - lead).max(0.0), (moment.time + HIGHLIGHT_TAIL).min(meta.duration.max(moment.time + HIGHLIGHT_TAIL)))
        })
        .collect();
    parts.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut joined: Vec<(f64, f64)> = Vec::new();
    for (start, end) in parts {
        match joined.last_mut() {
            Some(last) if start <= last.1 + 2.0 => last.1 = last.1.max(end),
            _ => joined.push((start, end)),
        }
    }
    joined
}

/// How much of the game is kept around each moment in "key moments only" (seconds).
#[derive(Clone, Copy, Debug)]
pub struct MomentCut {
    pub lead: f64,
    pub tail: f64,
    pub multi_lead: f64,
}

/// The parts a "key moments only" recording keeps: everything the player took
/// part in (kills, multikills, deaths, assists, aces, objectives with the
/// player, bookmarks). Close parts join.
pub fn moment_parts(meta: &RecordingMeta, cut: MomentCut) -> Vec<(f64, f64)> {
    let end_of = |time: f64| if meta.duration > 0.0 { time.min(meta.duration) } else { time };
    let mut parts: Vec<(f64, f64)> = meta
        .moments
        .iter()
        .filter_map(|moment| {
            let (lead, tail) = match moment.kind.as_str() {
                "multikill" => (cut.multi_lead, cut.tail),
                "kill" | "firstBlood" | "ace" | "death" | "assist" => (cut.lead, cut.tail),
                "dragon" | "baron" | "herald" | "grubs" | "tower" | "inhibitor" if moment.mine && moment.ally != Some(false) => (cut.lead, cut.tail),
                "bookmark" => {
                    // "60+10": seconds before and after the key press.
                    let mut numbers = moment.detail.split('+').map(|value| value.trim().parse::<f64>().ok());
                    match (numbers.next().flatten(), numbers.next().flatten()) {
                        (Some(before), Some(after)) => (before, after),
                        _ => (cut.lead, cut.tail),
                    }
                }
                _ => return None,
            };
            Some(((moment.time - lead).max(0.0), end_of(moment.time + tail)))
        })
        .filter(|(start, end)| end > start)
        .collect();
    parts.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut joined: Vec<(f64, f64)> = Vec::new();
    for (start, end) in parts {
        match joined.last_mut() {
            Some(last) if start <= last.1 + 2.0 => last.1 = last.1.max(end),
            _ => joined.push((start, end)),
        }
    }
    joined
}

/// "Key moments only": replace a finished game recording with only its key
/// moments (stream copy, every sound track kept). The full file stays when
/// nothing would be kept, when the cut fails, or when it is locked. Returns
/// the number of parts kept.
pub fn keep_moments(file: &Path, cut: MomentCut) -> Result<usize, &'static str> {
    let original = library::read_meta(file).ok_or("recording_missing")?;
    if original.kind != "game" || original.locked || !original.segments.is_empty() {
        return Err("not_needed");
    }
    let parts = moment_parts(&original, cut);
    if parts.is_empty() {
        return Err("no_moments");
    }
    let kept: f64 = parts.iter().map(|(start, end)| end - start).sum();
    if original.duration > 0.0 && kept >= original.duration * 0.9 {
        return Err("not_needed");
    }
    let temporary = file.with_extension("moments.part");
    let _ = std::fs::remove_file(&temporary);
    let landed = clip::cut(file, &temporary, &parts, false, &clip::AudioPlan::All).map_err(|_| "clip_failed")?;
    let duration = clip::duration(&temporary);
    if landed.is_empty() || duration <= 0.0 {
        let _ = std::fs::remove_file(&temporary);
        return Err("clip_failed");
    }
    let place = |time: f64| landed.iter().find(|part| time >= part.source_start && time <= part.source_end).map(|part| part.clip_start + time - part.source_start);
    let meta = RecordingMeta {
        duration,
        game_start: original.game_start.or_else(|| library::game_zero(&original)),
        segments: landed
            .iter()
            .map(|part| library::Segment { start: part.clip_start, end: part.clip_start + (part.source_end - part.source_start), from: part.source_start })
            .collect(),
        moments: original.moments.iter().filter_map(|moment| Some(moments::Moment { time: place(moment.time)?, ..moment.clone() })).collect(),
        notes: original.notes.iter().filter_map(|note| Some(library::Note { time: place(note.time)?, text: note.text.clone() })).collect(),
        champ_select: 0.0,
        post_game: 0.0,
        ..original
    };
    // The full game's sound files and levels no longer match: made again.
    for source in library::SOURCES {
        let _ = std::fs::remove_file(library::track_file(file, source));
    }
    let _ = std::fs::remove_file(library::waves_file(file));
    if std::fs::remove_file(file).is_err() {
        let _ = std::fs::remove_file(&temporary);
        return Err("clip_failed");
    }
    std::fs::rename(&temporary, file).map_err(|_| "clip_failed")?;
    let _ = library::write_meta(file, &meta);
    Ok(landed.len())
}

/// Save a highlight reel of a game recording as a clip (Fast: no re-encode).
pub fn save_highlights(root: &Path, relative: &str) -> Result<Entry, &'static str> {
    let file = library::resolve(root, relative).ok_or("recording_missing")?;
    let meta = library::read_meta(&file).ok_or("recording_missing")?;
    let parts = highlight_parts(&meta);
    if parts.is_empty() {
        return Err("no_highlights");
    }
    let base = if meta.title.is_empty() { file.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default() } else { meta.title.clone() };
    let name = format!("{base} highlights");
    let mut entry = save_clip(root, relative, &parts, ClipMode::Fast, Some(&name), None, &HashMap::new(), None)?;
    if let Some(saved) = library::resolve(root, &entry.path) {
        let mut clip_meta = library::read_meta(&saved).unwrap_or_default();
        clip_meta.highlights = true;
        let _ = library::write_meta(&saved, &clip_meta);
        entry.meta = Some(clip_meta);
    }
    Ok(entry)
}

/// AV1 bitrate for the same picture as H.264 at `bitrate` (constant bitrate).
pub fn av1_bitrate(bitrate: u32) -> u32 {
    (f64::from(bitrate) * AV1_SHARE) as u32
}

/// The video size for a window: the window's own size when it is not taller
/// than `max_height` (0 = no limit), otherwise scaled down to it. Even numbers.
pub fn output_size(window: (u32, u32), max_height: u32) -> (u32, u32) {
    let (width, height) = (window.0.max(2), window.1.max(2));
    let (width, height) = if max_height > 0 && height > max_height {
        ((u64::from(width) * u64::from(max_height) / u64::from(height)) as u32, max_height)
    } else {
        (width, height)
    };
    (width.max(2) & !1, height.max(2) & !1)
}

fn format_time(seconds: f64) -> String {
    let total = seconds.max(0.0) as u64;
    format!("{:02}-{:02}", total / 60, total % 60)
}

/// Save parts of a recording (start, end seconds) as one clip in the account's
/// Clips folder, joined with plain cuts in time order, with the moments inside
/// them. `name` is the clip's file name chosen by the player (a default when
/// empty). Error codes for the interface.
/// Rewrite a fragmented recording as a normal MP4 (stream copy, no quality
/// loss) so it opens and seeks at once. The file keeps its name.
pub fn make_seekable(path: &Path) -> Result<(), &'static str> {
    // In place first: nothing is copied and every sound track is kept.
    if defrag::defragment(path).is_ok() {
        return Ok(());
    }
    let temporary = path.with_extension("seekable.tmp");
    startup().map_err(|_| "recorder_media")?;
    let result = clip::cut(path, &temporary, &[(0.0, 1.0e7)], false, &clip::AudioPlan::Track(0));
    shutdown();
    result.map_err(|_| "clip_failed")?;
    std::fs::rename(&temporary, path).map_err(|_| {
        let _ = std::fs::remove_file(&temporary);
        "file_write"
    })
}

/// How a clip is cut.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClipMode {
    /// Stream copy from keyframes.
    Fast,
    /// Re-encoded, frame-exact.
    Exact,
    /// Re-encoded under Discord's upload limit for normal accounts.
    Discord,
}

/// Discord's limit is 10 MB; 9.5 MB leaves a margin.
pub const DISCORD_BYTES: u64 = 9_500_000;

/// Highest level for one source (500 %).
pub const MAX_GAIN: f32 = 5.0;

/// The sound for a clip: `tracks` is the recording's track list (empty =
/// one mixed track), `wanted` the sources to keep (`None` = everything),
/// `gains` each source's level (missing = 1.0, as recorded).
pub fn audio_plan(tracks: &[String], wanted: Option<&[String]>, gains: &HashMap<String, f32>) -> clip::AudioPlan {
    let sources: Vec<(usize, &String)> = tracks.iter().enumerate().filter(|(_, track)| track.as_str() != "mix").collect();
    if sources.is_empty() {
        // Older recordings: one mixed track that cannot be split.
        return if wanted.is_some_and(<[String]>::is_empty) { clip::AudioPlan::None } else { clip::AudioPlan::Track(0) };
    }
    let gain = |track: &String| gains.get(track).copied().filter(|gain| gain.is_finite()).unwrap_or(1.0).clamp(0.0, MAX_GAIN);
    let chosen: Vec<(usize, f32)> = sources
        .iter()
        .filter(|(_, track)| wanted.is_none_or(|wanted| wanted.contains(track)))
        .map(|(number, track)| (*number, gain(track)))
        .filter(|(_, gain)| *gain > 0.005)
        .collect();
    let unchanged = chosen.iter().all(|(_, gain)| (gain - 1.0).abs() < 0.005);
    match chosen.len() {
        0 => clip::AudioPlan::None,
        count if unchanged && count == sources.len() => clip::AudioPlan::Track(0),
        1 if unchanged => clip::AudioPlan::Track(chosen[0].0),
        _ => clip::AudioPlan::Mix(chosen),
    }
}

/// Each sound source of a recording as its own audio-only MP4 (label and path
/// relative to the root), copied out of the recording the first time. Empty
/// when the recording has only one track.
pub fn sound_tracks(root: &Path, relative: &str) -> Result<Vec<(String, String)>, &'static str> {
    let source = library::resolve(root, relative).ok_or("recording_missing")?;
    let meta = library::read_meta(&source).unwrap_or_default();
    if meta.audio_tracks.len() < 2 {
        return Ok(Vec::new());
    }
    let folder = relative.rsplit_once('/').map_or("", |(folder, _)| folder);
    let stem = source.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    let mut wanted = Vec::new();
    let mut result = Vec::new();
    for (number, label) in meta.audio_tracks.iter().enumerate() {
        if !library::SOURCES.contains(&label.as_str()) {
            continue;
        }
        let file = library::track_file(&source, label);
        let fresh = std::fs::metadata(&file).ok().zip(std::fs::metadata(&source).ok()).is_some_and(|(track, video)| {
            track.len() > 0 && track.modified().ok() >= video.modified().ok()
        });
        if !fresh {
            wanted.push((number, file));
        }
        result.push((label.clone(), format!("{folder}/{}/{stem}.{label}.mp4", library::TRACKS)));
    }
    if !wanted.is_empty() {
        // One copy at a time (the player and the end of a recording may ask together).
        static SPLITTING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = SPLITTING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        wanted.retain(|(_, file)| std::fs::metadata(file).map_or(true, |track| track.len() == 0 || track.modified().ok() < std::fs::metadata(&source).and_then(|video| video.modified()).ok()));
        if wanted.is_empty() {
            return Ok(result);
        }
        let directory = source.parent().ok_or("recording_missing")?.join(library::TRACKS);
        std::fs::create_dir_all(&directory).map_err(|_| "file_write")?;
        startup().map_err(|_| "recorder_media")?;
        let extracted = clip::extract_tracks(&source, &wanted);
        shutdown();
        extracted.map_err(|_| "clip_failed")?;
    }
    Ok(result)
}

/// Sound levels for the player: one row per source (game, mic, Discord) when
/// they were recorded apart, else one for the recording's sound.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Waves {
    /// Values a second.
    pub rate: u32,
    /// "game", "mic", "discord", "pc", or "" for a mixed track.
    pub labels: Vec<String>,
    pub levels: Vec<Vec<u8>>,
}

pub const WAVES_PER_SECOND: u32 = 10;

/// The recording's sound levels, worked out once (a few seconds) and kept in
/// `.tracks/<name>.waves.json`.
pub fn waves(root: &Path, relative: &str) -> Result<Waves, &'static str> {
    let source = library::resolve(root, relative).ok_or("recording_missing")?;
    let cache = library::waves_file(&source);
    let fresh = std::fs::metadata(&cache).ok().zip(std::fs::metadata(&source).ok()).is_some_and(|(cached, video)| cached.modified().ok() >= video.modified().ok());
    if fresh {
        if let Some(waves) = std::fs::read(&cache).ok().and_then(|bytes| serde_json::from_slice::<Waves>(&bytes).ok()) {
            return Ok(waves);
        }
    }
    let meta = library::read_meta(&source).unwrap_or_default();
    let separate = meta.audio_tracks.len() >= 2;
    let files: Vec<(String, std::path::PathBuf)> = if separate {
        sound_tracks(root, relative)?.into_iter().filter_map(|(label, path)| Some((label, library::resolve(root, &path)?))).collect()
    } else {
        vec![(meta.audio_tracks.first().cloned().unwrap_or_default(), source.clone())]
    };
    // One thread per sound: each is decoded on its own core.
    let results: Vec<(String, Option<Vec<u8>>)> = std::thread::scope(|scope| {
        let jobs: Vec<_> = files
            .into_iter()
            .map(|(label, file)| {
                scope.spawn(move || {
                    if startup().is_err() {
                        return (label, None);
                    }
                    let levels = clip::peaks(&file, WAVES_PER_SECOND).ok().and_then(|mut levels| (!levels.is_empty()).then(|| levels.swap_remove(0)));
                    shutdown();
                    (label, levels)
                })
            })
            .collect();
        jobs.into_iter().filter_map(|job| job.join().ok()).collect()
    });
    let mut waves = Waves { rate: WAVES_PER_SECOND, labels: Vec::new(), levels: Vec::new() };
    for (label, levels) in results {
        if let Some(levels) = levels {
            waves.labels.push(label);
            waves.levels.push(levels);
        }
    }
    if let Some(directory) = cache.parent() {
        let _ = std::fs::create_dir_all(directory);
    }
    if waves.levels.is_empty() {
        // Nothing readable (no sound, or the file is still being written): not kept.
        return Err("recording_no_sound");
    }
    let _ = serde_json::to_vec(&waves).map(|bytes| std::fs::write(&cache, bytes));
    Ok(waves)
}

/// Give a recording a name of the player's: the file is renamed (with its
/// moments, details and sound files) and the name is shown in the app.
/// Returns the new relative path.
pub fn rename_recording(root: &Path, relative: &str, name: &str) -> Result<String, &'static str> {
    let name = name.trim();
    if name.is_empty() {
        return Err("rename_empty");
    }
    let source = library::resolve(root, relative).ok_or("recording_missing")?;
    let target = library::rename(&source, name).map_err(|_| "file_write")?;
    let mut meta = library::read_meta(&target).unwrap_or_default();
    meta.title = name.chars().take(120).collect();
    library::write_meta(&target, &meta).map_err(|_| "file_write")?;
    let folder = relative.rsplit_once('/').map_or("", |(folder, _)| folder);
    let file = target.file_name().map(|file| file.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(format!("{folder}/{file}"))
}

/// `sounds`: the audio sources to keep in the clip (`None` = all of them);
/// `gains`: their levels (the player's volume per source); `crop`: only that
/// part of the picture (re-encoded, also in Fast mode).
#[allow(clippy::too_many_arguments)]
pub fn save_clip(
    root: &Path,
    relative: &str,
    parts: &[(f64, f64)],
    mode: ClipMode,
    name: Option<&str>,
    sounds: Option<&[String]>,
    gains: &HashMap<String, f32>,
    crop: Option<clip::Crop>,
) -> Result<Entry, &'static str> {
    let crop = crop.filter(|crop| !crop.is_whole());
    let source = library::resolve(root, relative).ok_or("recording_missing")?;
    let mut parts: Vec<(f64, f64)> = parts.iter().copied().filter(|(start, end)| start.is_finite() && end.is_finite() && *end > *start + 0.5).map(|(start, end)| (start.max(0.0), end)).collect();
    parts.sort_by(|a, b| a.0.total_cmp(&b.0));
    // Overlapping parts would repeat footage: join them.
    let mut joined: Vec<(f64, f64)> = Vec::new();
    for (start, end) in parts {
        match joined.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => joined.push((start, end)),
        }
    }
    if joined.is_empty() {
        return Err("clip_range");
    }
    let first = joined[0].0;
    let account_dir = source.parent().and_then(Path::parent).ok_or("recording_missing")?;
    let account = account_dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let clips = account_dir.join(CLIPS);
    std::fs::create_dir_all(&clips).map_err(|_| "file_write")?;
    let stem = source.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    let wanted = name.map(str::trim).filter(|name| !name.is_empty()).map(str::to_owned).unwrap_or_else(|| format!("{stem} clip {}", format_time(first)));
    let target = library::unique_file(&clips, &library::safe_name(&wanted));
    let original = library::read_meta(&source).unwrap_or_default();
    let plan = audio_plan(&original.audio_tracks, sounds, gains);
    // What the clip's single sound track holds, for its moments file.
    let kept: Vec<String> = match &plan {
        clip::AudioPlan::None => Vec::new(),
        clip::AudioPlan::Track(number) => match original.audio_tracks.get(*number).map(String::as_str) {
            Some("mix") | None => original.audio_source.split('+').filter(|label| !label.is_empty()).map(str::to_owned).collect(),
            Some(label) => vec![label.to_owned()],
        },
        clip::AudioPlan::Mix(numbers) => numbers.iter().filter_map(|(number, _)| original.audio_tracks.get(*number).cloned()).collect(),
        clip::AudioPlan::All => original.audio_tracks.clone(),
    };
    startup().map_err(|_| "recorder_media")?;
    let cut = match (mode, crop) {
        (ClipMode::Discord, crop) => clip::cut_for_size_cropped(&source, &target, &joined, DISCORD_BYTES, crop, &plan),
        (_, Some(crop)) => clip::cut_cropped(&source, &target, &joined, crop, &plan),
        (ClipMode::Fast, None) => clip::cut(&source, &target, &joined, false, &plan),
        (ClipMode::Exact, None) => clip::cut(&source, &target, &joined, true, &plan),
    };
    let duration = if cut.is_ok() { clip::duration(&target) } else { 0.0 };
    shutdown();
    let landed = cut.map_err(|_| "clip_failed")?;
    let clip_start = landed.first().map_or(first, |part| part.source_start);
    let total = landed.last().map_or(0.0, |part| part.clip_start + (part.source_end - part.source_start));
    // Several parts, or parts of a recording that already has some: where
    // each piece was in the full recording (game time, HUD, stats).
    let segments: Vec<library::Segment> = if landed.len() > 1 || !original.segments.is_empty() {
        landed
            .iter()
            .flat_map(|part| {
                library::full_pieces(&original, part.source_start, part.source_end)
                    .into_iter()
                    .map(move |(start, end, from)| library::Segment { start: part.clip_start + start - part.source_start, end: part.clip_start + end - part.source_start, from })
            })
            .collect()
    } else {
        Vec::new()
    };
    let game_start = if segments.is_empty() { original.game_start.map(|offset| offset - clip_start) } else { original.game_start.or_else(|| library::game_zero(&original)) };
    let meta = RecordingMeta {
        kind: "clip".into(),
        account: account.clone(),
        duration: if duration > 0.0 { duration } else { total },
        game_start,
        segments,
        moments: original
            .moments
            .iter()
            .filter_map(|moment| {
                let part = landed.iter().find(|part| moment.time >= part.source_start && moment.time <= part.source_end)?;
                Some(moments::Moment { time: part.clip_start + moment.time - part.source_start, ..moment.clone() })
            })
            .collect(),
        source: format!("{stem}.mp4"),
        clip_start,
        discord: mode == ClipMode::Discord,
        // A new file: not posted anywhere yet.
        posts: Vec::new(),
        notes: original
            .notes
            .iter()
            .filter_map(|note| {
                let part = landed.iter().find(|part| note.time >= part.source_start && note.time <= part.source_end)?;
                Some(library::Note { time: part.clip_start + note.time - part.source_start, text: note.text.clone() })
            })
            .collect(),
        audio: !kept.is_empty(),
        audio_source: kept.join("+"),
        // One track in a clip.
        audio_tracks: Vec::new(),
        started_at: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64),
        // Fast keeps the source's picture; Exact and Discord write H.264.
        codec: if mode == ClipMode::Fast && crop.is_none() { original.codec.clone() } else { "h264".into() },
        champ_select: 0.0,
        post_game: 0.0,
        locked: false,
        ..original
    };
    let _ = library::write_meta(&target, &meta);
    let name = target.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(Entry {
        path: format!("{account}/{CLIPS}/{name}.mp4"),
        name,
        account,
        kind: "clip".into(),
        size: std::fs::metadata(&target).map(|metadata| metadata.len()).unwrap_or(0),
        modified: meta.started_at,
        meta: Some(meta),
    })
}
