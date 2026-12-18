//! Cutting parts of a recording into a new MP4 with Media Foundation.
//! Video: Fast is a stream copy (each part starts at the keyframe at or before
//! its start; recordings have a keyframe every second); Exact decodes and
//! re-encodes (on the GPU when possible) for a frame-exact start. Sound: the
//! recording's first audio track as it is, none, or only some of its sources
//! (game, mic, Discord) mixed into one track.

use super::capture::Gpu;
use super::encoder::{rate_parameters, video_output_type, Codec, Rate, AUDIO_CHANNELS, AUDIO_RATE};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::time::{Duration, Instant};
use windows::core::{Interface, Result, GUID, HSTRING};
use windows::Win32::Foundation::E_FAIL;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
use windows::Win32::System::Variant::VT_I8;

fn fail() -> windows::core::Error {
    windows::core::Error::from(E_FAIL)
}

fn attributes(size: u32) -> Result<IMFAttributes> {
    let mut attributes = None;
    unsafe { MFCreateAttributes(&mut attributes, size)? };
    attributes.ok_or_else(fail)
}

fn position(seconds: f64) -> PROPVARIANT {
    position_units((seconds.max(0.0) * 10_000_000.0) as i64)
}

/// A seek position in 100 ns units (exact: no rounding through seconds).
fn position_units(units: i64) -> PROPVARIANT {
    PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_I8,
                wReserved1: 0,
                wReserved2: 0,
                wReserved3: 0,
                Anonymous: PROPVARIANT_0_0_0 { hVal: units.max(0) },
            }),
        },
    }
}

/// Duration of an MP4 in seconds (0 when unknown).
pub fn duration(path: &Path) -> f64 {
    unsafe {
        let Ok(reader) = MFCreateSourceReaderFromURL(&HSTRING::from(path.as_os_str()), None::<&IMFAttributes>) else { return 0.0 };
        let Ok(value) = reader.GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION) else { return 0.0 };
        value.Anonymous.Anonymous.Anonymous.uhVal as f64 / 10_000_000.0
    }
}

/// Which sound goes into the clip (audio tracks counted from 0 in the file).
#[derive(Clone, Debug, PartialEq)]
pub enum AudioPlan {
    None,
    /// One track as it is (track 0 is the mix of everything, or the only source).
    Track(usize),
    /// These tracks mixed into one, each at its own level (1.0 = as recorded).
    Mix(Vec<(usize, f32)>),
    /// Every track kept as its own track, in the same order.
    All,
}

/// Where a part landed, in seconds: start and end in the source, start in the clip.
#[derive(Clone, Copy, Debug)]
pub struct Part {
    pub source_start: f64,
    pub source_end: f64,
    pub clip_start: f64,
}

/// Smaller output for sharing: lower bitrate, and a lower resolution and frame
/// rate when the bitrate gets low.
#[derive(Clone, Copy, Debug)]
struct Shrink {
    video_bitrate: u32,
    /// Largest height (the width follows the picture's shape).
    height: u32,
    /// Frames per second cap (0 = keep).
    fps: u32,
}

/// The part of the picture kept, as fractions of the width and height (0..1).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Crop {
    /// The whole picture: nothing to cut away.
    pub fn is_whole(self) -> bool {
        self.x <= 0.001 && self.y <= 0.001 && self.width >= 0.999 && self.height >= 0.999
    }

    /// An even pixel rectangle inside a `width`×`height` picture.
    fn pixels(self, width: u32, height: u32) -> Rect {
        let even = |value: f64| ((value.max(0.0).round() as u32) / 2) * 2;
        let (full_width, full_height) = (width & !1, height & !1);
        // Multiples of 16: the encoder pads other sizes with rows of its own.
        let w = (even(self.width.clamp(0.02, 1.0) * f64::from(width)).min(full_width) & !15).max(16);
        let h = (even(self.height.clamp(0.02, 1.0) * f64::from(height)).min(full_height) & !15).max(16);
        let left = even(self.x.clamp(0.0, 1.0) * f64::from(width)).min(full_width - w);
        let top = even(self.y.clamp(0.0, 1.0) * f64::from(height)).min(full_height - h);
        Rect { left, top, width: w, height: h, source_width: width, plane: height }
    }
}

/// A crop in pixels of the decoded picture. `plane`: rows of the luma plane in
/// a decoded frame (1088 for 1080p from some decoders).
#[derive(Clone, Copy, Debug)]
struct Rect {
    left: u32,
    top: u32,
    width: u32,
    height: u32,
    source_width: u32,
    plane: u32,
}

#[derive(Clone, Copy, Debug)]
enum Video {
    Copy,
    Encode { hardware: bool, shrink: Option<Shrink>, crop: Option<Crop> },
}

/// AAC 160 kbps normally, 96 kbps for shared clips.
const AUDIO_BYTES: u32 = 20_000;
const SHARE_AUDIO_BYTES: u32 = 12_000;
const UNITS: f64 = 10_000_000.0;

/// A cut that reads and writes nothing for this long is given up. (A clip
/// re-encoded on the GPU froze for good when a game started beside it and
/// left a file without its index: v5.14.0.)
const STALL: Duration = Duration::from_secs(45);

thread_local! {
    /// The time of this thread's last sample, watched by `guarded`.
    static BEAT: RefCell<Option<Arc<AtomicU64>>> = const { RefCell::new(None) };
}

fn clock_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// Called for every sample: the cut on this thread is still moving.
fn beat() {
    BEAT.with(|slot| {
        if let Some(shared) = slot.borrow().as_ref() {
            shared.store(clock_ms(), Ordering::Relaxed);
        }
    });
}

/// Unfinished files end in `.part`: the library never lists them and
/// `library::sweep` removes the ones a stopped app left behind.
fn temporary_for(target: &Path) -> PathBuf {
    static NUMBER: AtomicU32 = AtomicU32::new(0);
    let name = target.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    target.with_file_name(format!("{name}.{}.part", NUMBER.fetch_add(1, Ordering::Relaxed)))
}

/// One cut on its own thread, written beside `target` under a temporary name
/// and renamed only when it is complete, so a half-written file never shows as
/// a clip. A cut that stops moving is left behind (a thread stuck inside the
/// encoder cannot be stopped; it keeps its file until the app closes) and
/// reported as failed, so the caller can try another way.
fn guarded(source: &Path, target: &Path, parts: &[(f64, f64)], video: Video, audio: &AudioPlan) -> Result<Vec<Part>> {
    let temporary = temporary_for(target);
    let shared = Arc::new(AtomicU64::new(clock_ms()));
    let (send, receive) = mpsc::channel();
    let worker = {
        let (source, temporary, parts, audio, shared) = (source.to_path_buf(), temporary.clone(), parts.to_vec(), audio.clone(), shared.clone());
        move || {
            BEAT.with(|slot| *slot.borrow_mut() = Some(shared));
            let result = super::startup().and_then(|()| {
                let result = transcode(&source, &temporary, &parts, video, &audio);
                super::shutdown();
                result
            });
            // Nobody waits any more (given up as frozen): the file is not wanted.
            if send.send(result).is_err() {
                let _ = std::fs::remove_file(&temporary);
            }
        }
    };
    std::thread::Builder::new().name("clip".into()).spawn(worker).map_err(|_| fail())?;
    loop {
        match receive.recv_timeout(Duration::from_secs(1)) {
            Ok(Ok(landed)) => {
                return match std::fs::rename(&temporary, target) {
                    Ok(()) => Ok(landed),
                    Err(_) => {
                        let _ = std::fs::remove_file(&temporary);
                        Err(fail())
                    }
                };
            }
            Ok(Err(error)) => {
                let _ = std::fs::remove_file(&temporary);
                return Err(error);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if clock_ms().saturating_sub(shared.load(Ordering::Relaxed)) > STALL.as_millis() as u64 {
                    crate::logging::record(crate::logging::Event::ClipFailed, crate::logging::Reason::Timeout);
                    return Err(fail());
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let _ = std::fs::remove_file(&temporary);
                return Err(fail());
            }
        }
    }
}

/// Cut the `parts` (start, end seconds, in order) of `source` and join them
/// with plain cuts into `target`. Returns where each part really landed (a
/// fast cut starts on the keyframe at or before the chosen start).
pub fn cut(source: &Path, target: &Path, parts: &[(f64, f64)], exact: bool, audio: &AudioPlan) -> Result<Vec<Part>> {
    let result = if exact {
        guarded(source, target, parts, Video::Encode { hardware: true, shrink: None, crop: None }, audio)
            .or_else(|_| guarded(source, target, parts, Video::Encode { hardware: false, shrink: None, crop: None }, audio))
    } else {
        guarded(source, target, parts, Video::Copy, audio)
    };
    if result.is_err() {
        let _ = std::fs::remove_file(target);
    }
    result
}

/// An exact cut showing only the `crop` part of the picture (re-encoded).
pub fn cut_cropped(source: &Path, target: &Path, parts: &[(f64, f64)], crop: Crop, audio: &AudioPlan) -> Result<Vec<Part>> {
    let crop = Some(crop);
    let result = guarded(source, target, parts, Video::Encode { hardware: true, shrink: None, crop }, audio)
        .or_else(|_| guarded(source, target, parts, Video::Encode { hardware: false, shrink: None, crop }, audio));
    if result.is_err() {
        let _ = std::fs::remove_file(target);
    }
    result
}

fn shrink_for(bits_per_second: f64) -> Shrink {
    let video = (bits_per_second - f64::from(SHARE_AUDIO_BYTES * 8)).max(150_000.0) as u32;
    let (height, fps) = match video {
        v if v >= 4_500_000 => (1080, 0),
        v if v >= 2_200_000 => (720, 0),
        v if v >= 1_200_000 => (720, 30),
        v if v >= 600_000 => (480, 30),
        _ => (360, 30),
    };
    Shrink { video_bitrate: video, height, fps }
}

/// Like `cut` with an exact cut, re-encoded so the file stays under
/// `max_bytes` (Discord's upload limit for normal accounts). The bitrate comes
/// from the clip's length; if the result is still too big it is tried again
/// with less.
pub fn cut_for_size(source: &Path, target: &Path, parts: &[(f64, f64)], max_bytes: u64, audio: &AudioPlan) -> Result<Vec<Part>> {
    cut_for_size_cropped(source, target, parts, max_bytes, None, audio)
}

/// `cut_for_size` showing only the `crop` part of the picture.
pub fn cut_for_size_cropped(source: &Path, target: &Path, parts: &[(f64, f64)], max_bytes: u64, crop: Option<Crop>, audio: &AudioPlan) -> Result<Vec<Part>> {
    let length: f64 = parts.iter().map(|(start, end)| (end - start).max(0.0)).sum::<f64>().max(1.0);
    // Room for the MP4 index and the encoder overshooting its target.
    let mut budget = max_bytes as f64 * 8.0 * 0.9 / length;
    let mut last = Err(fail());
    for _ in 0..3 {
        let shrink = Some(shrink_for(budget));
        last = guarded(source, target, parts, Video::Encode { hardware: true, shrink, crop }, audio)
            .or_else(|_| guarded(source, target, parts, Video::Encode { hardware: false, shrink, crop }, audio));
        match &last {
            Ok(_) if std::fs::metadata(target).is_ok_and(|metadata| metadata.len() <= max_bytes) => return last,
            Ok(_) => {
                let size = std::fs::metadata(target).map(|metadata| metadata.len()).unwrap_or(max_bytes * 2) as f64;
                budget *= (max_bytes as f64 / size).min(0.8);
            }
            Err(_) => break,
        }
    }
    let _ = std::fs::remove_file(target);
    last.and(Err(fail()))
}

fn mp4_writer(target: &Path, manager: Option<&IMFDXGIDeviceManager>) -> Result<IMFSinkWriter> {
    let _ = std::fs::remove_file(target);
    let options = attributes(4)?;
    unsafe {
        options.SetGUID(&MF_TRANSCODE_CONTAINERTYPE, &MFTranscodeContainerType_MPEG4)?;
        // Throttling makes WriteSample wait for the other streams to catch up.
        // Samples come from one reader on this thread: when the GPU is busy the
        // picture falls behind, the sound write waits for it, and the picture
        // can never be read again (a conversion froze this way while a game
        // was being recorded). The decoder's own surface pool limits memory.
        options.SetUINT32(&MF_SINK_WRITER_DISABLE_THROTTLING, 1)?;
        if let Some(manager) = manager {
            options.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
            options.SetUnknown(&MF_SINK_WRITER_D3D_MANAGER, manager)?;
        }
        MFCreateSinkWriterFromURL(&HSTRING::from(target.as_os_str()), None::<&IMFByteStream>, &options)
    }
}

fn pack(high: u32, low: u32) -> u64 {
    (u64::from(high) << 32) | u64::from(low)
}

/// 16-bit stereo PCM at 48 kHz (the recordings' sound, decoded).
fn pcm_type() -> Result<IMFMediaType> {
    unsafe {
        let pcm = MFCreateMediaType()?;
        pcm.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        pcm.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        pcm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, AUDIO_RATE)?;
        pcm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, AUDIO_CHANNELS)?;
        pcm.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, AUDIO_CHANNELS * 2)?;
        pcm.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, AUDIO_RATE * AUDIO_CHANNELS * 2)?;
        Ok(pcm)
    }
}

fn aac_type(bytes_per_second: u32) -> Result<IMFMediaType> {
    unsafe {
        let aac = MFCreateMediaType()?;
        aac.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        aac.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC)?;
        aac.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        aac.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, AUDIO_RATE)?;
        aac.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, AUDIO_CHANNELS)?;
        aac.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, bytes_per_second)?;
        Ok(aac)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Video,
    /// Written to the clip (copied or re-encoded).
    Audio,
    /// Decoded and added into the mixed track (slot number).
    MixIn(usize),
}

struct Track {
    reader: u32,
    writer: Option<u32>,
    role: Role,
    done: bool,
}

/// The file's video stream and its audio streams in order.
/// A stream number in the file and its native media type.
type Stream = (u32, IMFMediaType);

/// The video stream and the audio streams in file order. Media Foundation's
/// MP4 reader lists a file's tracks in reverse (the video, first in our files,
/// comes last): then the audio list is turned around so track 0 is the file's
/// first audio track (the mix).
fn streams(reader: &IMFSourceReader) -> (Option<Stream>, Vec<Stream>) {
    let mut video = None;
    let mut audio = Vec::new();
    for index in 0..16u32 {
        let Ok(native) = (unsafe { reader.GetNativeMediaType(index, 0) }) else { break };
        let Ok(major) = (unsafe { native.GetMajorType() }) else { continue };
        if major == MFMediaType_Video && video.is_none() {
            video = Some((index, native));
        } else if major == MFMediaType_Audio {
            audio.push((index, native));
        }
    }
    let video_last = video.as_ref().is_some_and(|(video, _)| audio.iter().all(|(index, _)| index < video));
    if video_last {
        audio.reverse();
    }
    (video, audio)
}

/// Adds decoded tracks sample by sample on the clip's timeline and hands out
/// the part every track has reached.
struct Mixer {
    /// Interleaved sums, starting at frame `emitted`.
    sums: VecDeque<i32>,
    emitted: i64,
    /// Frame each slot has written up to.
    filled: Vec<i64>,
    /// Level of each slot (1.0 = as recorded).
    gains: Vec<f32>,
}

/// Loud sums (levels above 100 %) are bent smoothly under the maximum instead
/// of being cut flat, which would crackle.
fn soft_limit(value: i32) -> i16 {
    const KNEE: i32 = 24_576;
    const ROOM: f32 = (32_767 - KNEE) as f32;
    let size = value.abs();
    if size <= KNEE {
        return value as i16;
    }
    let over = (size - KNEE) as f32;
    let bent = KNEE + (over * ROOM / (over + ROOM)) as i32;
    (bent.min(32_767) * value.signum()) as i16
}

impl Mixer {
    fn new(gains: Vec<f32>) -> Self {
        Self { sums: VecDeque::new(), emitted: 0, filled: vec![0; gains.len()], gains }
    }

    fn add(&mut self, slot: usize, frame: i64, samples: &[i16]) {
        let gain = self.gains.get(slot).copied().unwrap_or(1.0);
        let channels = AUDIO_CHANNELS as i64;
        let skip = (self.emitted - frame).max(0);
        let samples = samples.get((skip * channels) as usize..).unwrap_or_default();
        let frame = frame.max(self.emitted);
        let start = ((frame - self.emitted) * channels) as usize;
        let needed = start + samples.len();
        if self.sums.len() < needed {
            self.sums.resize(needed, 0);
        }
        for (index, value) in samples.iter().enumerate() {
            self.sums[start + index] += (f32::from(*value) * gain) as i32;
        }
        self.filled[slot] = self.filled[slot].max(frame + samples.len() as i64 / channels);
    }

    /// Everything all tracks reached (or, at the end of a part, everything).
    fn take(&mut self, all: bool) -> Option<(Vec<i16>, i64)> {
        let upto = if all { self.filled.iter().copied().max() } else { self.filled.iter().copied().min() }.unwrap_or(0);
        if upto <= self.emitted {
            return None;
        }
        let count = (((upto - self.emitted) * AUDIO_CHANNELS as i64) as usize).min(self.sums.len());
        let samples: Vec<i16> = self.sums.drain(..count).map(soft_limit).collect();
        let frame = self.emitted;
        self.emitted = upto;
        if all {
            self.sums.clear();
            self.filled.fill(upto);
        }
        Some((samples, frame))
    }

    /// The next part starts at `frame` (after the previous one ends).
    fn restart(&mut self, frame: i64) {
        self.sums.clear();
        self.emitted = frame.max(self.emitted);
        self.filled.fill(self.emitted);
    }
}

unsafe fn write_pcm(writer: &IMFSinkWriter, stream: u32, samples: &[i16], frame: i64) -> Result<()> {
    if samples.is_empty() {
        return Ok(());
    }
    let bytes = std::mem::size_of_val(samples);
    unsafe {
        let buffer = MFCreateMemoryBuffer(bytes as u32)?;
        let mut target = std::ptr::null_mut();
        buffer.Lock(&mut target, None, None)?;
        std::ptr::copy_nonoverlapping(samples.as_ptr() as *const u8, target, bytes);
        buffer.Unlock()?;
        buffer.SetCurrentLength(bytes as u32)?;
        let sample = MFCreateSample()?;
        sample.AddBuffer(&buffer)?;
        sample.SetSampleTime(frame * 10_000_000 / i64::from(AUDIO_RATE))?;
        sample.SetSampleDuration((samples.len() as i64 / i64::from(AUDIO_CHANNELS)) * 10_000_000 / i64::from(AUDIO_RATE))?;
        writer.WriteSample(stream, &sample)
    }
}

/// The 16-bit samples of a decoded sample.
unsafe fn pcm_of(sample: &IMFSample) -> Result<Vec<i16>> {
    unsafe {
        let buffer = sample.ConvertToContiguousBuffer()?;
        let mut data = std::ptr::null_mut();
        let mut length = 0u32;
        buffer.Lock(&mut data, None, Some(&mut length))?;
        let samples = std::slice::from_raw_parts(data as *const i16, length as usize / 2).to_vec();
        buffer.Unlock()?;
        Ok(samples)
    }
}

/// Every chosen track selected again for the next part.
unsafe fn select_all(reader: &IMFSourceReader, tracks: &mut [Track]) -> Result<()> {
    for track in tracks.iter_mut() {
        track.done = false;
        unsafe { reader.SetStreamSelection(track.reader, true)? };
    }
    Ok(())
}

/// The time of the keyframe at or before `start` (100 ns units), read from the
/// video stream alone. None when the file has no video or no keyframe after it.
unsafe fn keyframe_at(reader: &IMFSourceReader, tracks: &[Track], start: f64) -> Result<Option<i64>> {
    let Some(video) = tracks.iter().find(|track| track.role == Role::Video).map(|track| track.reader) else { return Ok(None) };
    unsafe {
        for track in tracks {
            reader.SetStreamSelection(track.reader, track.reader == video)?;
        }
        reader.SetCurrentPosition(&GUID::zeroed(), &position(start))?;
        for _ in 0..600 {
            beat();
            let mut flags = 0u32;
            let mut time = 0i64;
            let mut sample = None;
            reader.ReadSample(video, 0, None, Some(&mut flags), Some(&mut time), Some(&mut sample))?;
            if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                break;
            }
            if let Some(sample) = sample {
                if sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) != 0 {
                    return Ok(Some(time));
                }
            }
        }
    }
    Ok(None)
}

/// Read samples until every track is past the end. `handle` marks a track
/// done when it is past the end.
unsafe fn pump(reader: &IMFSourceReader, tracks: &mut [Track], mut handle: impl FnMut(&mut Track, &IMFSample, i64) -> Result<()>) -> Result<()> {
    while tracks.iter().any(|track| !track.done) {
        beat();
        let mut index = 0u32;
        let mut flags = 0u32;
        let mut time = 0i64;
        let mut sample = None;
        unsafe { reader.ReadSample(MF_SOURCE_READER_ANY_STREAM.0 as u32, 0, Some(&mut index), Some(&mut flags), Some(&mut time), Some(&mut sample))? };
        let Some(track) = tracks.iter_mut().find(|track| track.reader == index) else { continue };
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            track.done = true;
        }
        if let Some(sample) = sample {
            if !track.done {
                handle(track, &sample, time)?;
            }
        }
        if track.done {
            unsafe {
                let _ = reader.SetStreamSelection(index, false);
            }
        }
    }
    Ok(())
}

/// Set up the video stream: copied as it is, or decoded and encoded again
/// (smaller for sharing).
unsafe fn add_video(reader: &IMFSourceReader, writer: &IMFSinkWriter, index: u32, native: &IMFMediaType, video: Video) -> Result<(u32, Option<Rect>)> {
    unsafe {
        let Video::Encode { shrink, crop, .. } = video else {
            reader.SetCurrentMediaType(index, None, native)?;
            let stream = writer.AddStream(native)?;
            writer.SetInputMediaType(stream, native, None::<&IMFAttributes>)?;
            return Ok((stream, None));
        };
        let mut size = native.GetUINT64(&MF_MT_FRAME_SIZE)?;
        let mut rate = native.GetUINT64(&MF_MT_FRAME_RATE).unwrap_or(pack(30, 1));
        let mut bitrate = native.GetUINT32(&MF_MT_AVG_BITRATE).unwrap_or(8_000_000).max(1_000_000);
        let decoded = MFCreateMediaType()?;
        decoded.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        decoded.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        if let Some(shrink) = shrink {
            bitrate = shrink.video_bitrate;
            let (width, height) = ((size >> 32) as u32, size as u32);
            if height > shrink.height {
                let scaled = ((u64::from(width) * u64::from(shrink.height) / u64::from(height.max(1))) as u32) & !1;
                size = pack(scaled.max(2), shrink.height);
            }
            let (numerator, denominator) = ((rate >> 32) as u32, (rate as u32).max(1));
            if shrink.fps > 0 && numerator / denominator > shrink.fps {
                rate = pack(shrink.fps, 1);
            }
            decoded.SetUINT64(&MF_MT_FRAME_SIZE, size)?;
            decoded.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
            decoded.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
            decoded.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
            if reader.SetCurrentMediaType(index, None, &decoded).is_err() {
                // No frame rate change available: keep the source's.
                rate = native.GetUINT64(&MF_MT_FRAME_RATE).unwrap_or(pack(30, 1));
                decoded.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
                reader.SetCurrentMediaType(index, None, &decoded)?;
            }
        } else {
            reader.SetCurrentMediaType(index, None, &decoded)?;
        }
        // Cropped: the encoder gets frames of the kept part only.
        let rect = crop.filter(|crop| !crop.is_whole()).map(|crop| {
            let (width, height) = ((size >> 32) as u32, size as u32);
            let mut rect = crop.pixels(width, height);
            let decoded_size = reader.GetCurrentMediaType(index).and_then(|current| current.GetUINT64(&MF_MT_FRAME_SIZE)).unwrap_or(size);
            rect.source_width = ((decoded_size >> 32) as u32).max(width);
            rect.plane = (decoded_size as u32).max(height);
            rect
        });
        if let Some(rect) = rect {
            let (width, height) = ((size >> 32) as u32, size as u32);
            size = pack(rect.width, rect.height);
            if shrink.is_none() {
                let share = f64::from(rect.width * rect.height) / f64::from((width * height).max(1));
                bitrate = ((f64::from(bitrate) * share * 1.3) as u32).max(2_000_000);
            }
        }
        let output = MFCreateMediaType()?;
        output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        output.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
        output.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
        output.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        output.SetUINT64(&MF_MT_FRAME_SIZE, size)?;
        output.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
        output.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
        output.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32)?;
        let stream = writer.AddStream(&output)?;
        let input = match rect {
            Some(rect) => {
                let input = MFCreateMediaType()?;
                input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                input.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
                input.SetUINT64(&MF_MT_FRAME_SIZE, size)?;
                input.SetUINT64(&MF_MT_FRAME_RATE, rate)?;
                input.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, pack(1, 1))?;
                input.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                input.SetUINT32(&MF_MT_DEFAULT_STRIDE, rect.width)?;
                input.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
                input
            }
            None => reader.GetCurrentMediaType(index)?,
        };
        if shrink.is_some() {
            // Constant bitrate keeps the size predictable.
            let parameters = attributes(1)?;
            parameters.SetUINT32(&CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR.0 as u32)?;
            if writer.SetInputMediaType(stream, &input, &parameters).is_err() {
                writer.SetInputMediaType(stream, &input, None::<&IMFAttributes>)?;
            }
        } else {
            writer.SetInputMediaType(stream, &input, None::<&IMFAttributes>)?;
        }
        Ok((stream, rect))
    }
}

/// A new frame holding only `rect` of the decoded NV12 `sample` (copied on the CPU).
unsafe fn crop_sample(sample: &IMFSample, rect: Rect) -> Result<IMFSample> {
    unsafe {
        let buffer = if sample.GetBufferCount()? == 1 { sample.GetBufferByIndex(0)? } else { sample.ConvertToContiguousBuffer()? };
        // A frame on the GPU: its rows are the texture's.
        let plane = buffer
            .cast::<IMFDXGIBuffer>()
            .ok()
            .and_then(|dxgi| {
                use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
                let mut raw = std::ptr::null_mut();
                dxgi.GetResource(&ID3D11Texture2D::IID, &mut raw).ok()?;
                (!raw.is_null()).then(|| ID3D11Texture2D::from_raw(raw))
            })
            .map(|texture| {
                let mut desc = Default::default();
                texture.GetDesc(&mut desc);
                desc.Height
            })
            .unwrap_or(rect.plane)
            .max(rect.top + rect.height);
        let two_d = buffer.cast::<IMF2DBuffer>().ok();
        let mut data = std::ptr::null_mut();
        let pitch: isize = match &two_d {
            Some(two_d) => {
                let mut pitch = 0i32;
                two_d.Lock2D(&mut data, &mut pitch)?;
                pitch as isize
            }
            None => {
                buffer.Lock(&mut data, None, None)?;
                rect.source_width as isize
            }
        };
        let length = rect.width * rect.height * 3 / 2;
        let copied = (|| -> Result<IMFMediaBuffer> {
            let out = MFCreateMemoryBuffer(length)?;
            let mut target = std::ptr::null_mut();
            out.Lock(&mut target, None, None)?;
            let width = rect.width as usize;
            for row in 0..rect.height as usize {
                let from = data.offset((rect.top as usize + row) as isize * pitch + rect.left as isize);
                std::ptr::copy_nonoverlapping(from, target.add(row * width), width);
            }
            let chroma = data.offset(pitch * plane as isize);
            let chroma_target = target.add(width * rect.height as usize);
            for row in 0..(rect.height / 2) as usize {
                let from = chroma.offset((rect.top as usize / 2 + row) as isize * pitch + rect.left as isize);
                std::ptr::copy_nonoverlapping(from, chroma_target.add(row * width), width);
            }
            out.Unlock()?;
            out.SetCurrentLength(length)?;
            Ok(out)
        })();
        match &two_d {
            Some(two_d) => two_d.Unlock2D()?,
            None => buffer.Unlock()?,
        }
        let next = MFCreateSample()?;
        next.AddBuffer(&copied?)?;
        next.SetSampleTime(sample.GetSampleTime()?)?;
        if let Ok(duration) = sample.GetSampleDuration() {
            next.SetSampleDuration(duration)?;
        }
        Ok(next)
    }
}

fn transcode(source: &Path, target: &Path, parts: &[(f64, f64)], video: Video, audio: &AudioPlan) -> Result<Vec<Part>> {
    let hardware = matches!(video, Video::Encode { hardware: true, .. });
    let shrink = matches!(video, Video::Encode { shrink: Some(_), .. });
    let audio_bytes = if shrink { SHARE_AUDIO_BYTES } else { AUDIO_BYTES };
    // Without the hardware encoder the picture is still decoded on the GPU when
    // there is one: AV1 recordings have no other decoder.
    let gpu = match Gpu::new() {
        _ if matches!(video, Video::Copy) => None,
        Ok(gpu) => Some(gpu),
        Err(error) if hardware => return Err(error),
        Err(_) => None,
    };
    unsafe {
        let manager = match &gpu {
            Some(gpu) => {
                let mut token = 0;
                let mut manager = None;
                MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
                let manager = manager.ok_or_else(fail)?;
                manager.ResetDevice(&gpu.device, token)?;
                Some(manager)
            }
            None => None,
        };
        let options = attributes(3)?;
        if let Some(manager) = &manager {
            options.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
            options.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, manager)?;
        }
        if shrink {
            // Lets the reader scale the picture and change the frame rate.
            options.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)?;
        }
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(source.as_os_str()), &options)?;
        let writer = mp4_writer(target, manager.as_ref().filter(|_| hardware))?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        let (video_stream, audio_streams) = streams(&reader);
        let (video_index, video_native) = video_stream.ok_or_else(fail)?;
        let mut tracks = Vec::new();
        reader.SetStreamSelection(video_index, true)?;
        let (stream, rect) = add_video(&reader, &writer, video_index, &video_native, video)?;
        tracks.push(Track { reader: video_index, writer: Some(stream), role: Role::Video, done: false });

        let mut mix_stream = None;
        let mut mixer = None;
        match audio {
            AudioPlan::None => {}
            AudioPlan::Track(number) => {
                if let Some((index, native)) = audio_streams.get(*number) {
                    reader.SetStreamSelection(*index, true)?;
                    let stream = if matches!(video, Video::Copy) {
                        reader.SetCurrentMediaType(*index, None, native)?;
                        let stream = writer.AddStream(native)?;
                        writer.SetInputMediaType(stream, native, None::<&IMFAttributes>)?;
                        stream
                    } else {
                        reader.SetCurrentMediaType(*index, None, &pcm_type()?)?;
                        let stream = writer.AddStream(&aac_type(audio_bytes)?)?;
                        writer.SetInputMediaType(stream, &reader.GetCurrentMediaType(*index)?, None::<&IMFAttributes>)?;
                        stream
                    };
                    tracks.push(Track { reader: *index, writer: Some(stream), role: Role::Audio, done: false });
                }
            }
            AudioPlan::All => {
                for (index, native) in &audio_streams {
                    reader.SetStreamSelection(*index, true)?;
                    let stream = if matches!(video, Video::Copy) {
                        reader.SetCurrentMediaType(*index, None, native)?;
                        let stream = writer.AddStream(native)?;
                        writer.SetInputMediaType(stream, native, None::<&IMFAttributes>)?;
                        stream
                    } else {
                        reader.SetCurrentMediaType(*index, None, &pcm_type()?)?;
                        let stream = writer.AddStream(&aac_type(audio_bytes)?)?;
                        writer.SetInputMediaType(stream, &reader.GetCurrentMediaType(*index)?, None::<&IMFAttributes>)?;
                        stream
                    };
                    tracks.push(Track { reader: *index, writer: Some(stream), role: Role::Audio, done: false });
                }
            }
            AudioPlan::Mix(numbers) => {
                let chosen: Vec<(&(u32, IMFMediaType), f32)> = numbers.iter().filter_map(|(number, gain)| Some((audio_streams.get(*number)?, *gain))).collect();
                if !chosen.is_empty() {
                    let stream = writer.AddStream(&aac_type(audio_bytes)?)?;
                    writer.SetInputMediaType(stream, &pcm_type()?, None::<&IMFAttributes>)?;
                    for (slot, ((index, _), _)) in chosen.iter().enumerate() {
                        reader.SetStreamSelection(*index, true)?;
                        reader.SetCurrentMediaType(*index, None, &pcm_type()?)?;
                        tracks.push(Track { reader: *index, writer: None, role: Role::MixIn(slot), done: false });
                    }
                    mix_stream = Some(stream);
                    mixer = Some(Mixer::new(chosen.iter().map(|(_, gain)| *gain).collect()));
                }
            }
        }
        writer.BeginWriting()?;

        let copy = matches!(video, Video::Copy);
        let mut offset = 0i64;
        let mut landed = Vec::new();
        for &(start, end) in parts {
            // A fast cut starts on the keyframe at or before `start`. Find it
            // first and seek there, so the sound starts at the same moment as
            // the picture: seeking to `start` gives sound from `start` but the
            // picture from the earlier keyframe, and players close that gap,
            // which put the sound up to a second ahead at every part.
            let keyframe = if copy { keyframe_at(&reader, &tracks, start)? } else { None };
            select_all(&reader, &mut tracks)?;
            let seek_to = keyframe.map_or_else(|| position(start), position_units);
            reader.SetCurrentPosition(&GUID::zeroed(), &seek_to)?;
            let start = (start * UNITS) as i64;
            let end = (end * UNITS) as i64;
            if let Some(mixer) = mixer.as_mut() {
                mixer.restart(offset * i64::from(AUDIO_RATE) / 10_000_000);
            }
            // A fast cut starts on the first keyframe; an exact one on `start`.
            let mut base: Option<i64> = if copy { keyframe } else { Some(start) };
            let mut length = 0i64;
            // Sound is written back to back from the part's start: players play
            // sound samples one after another and ignore small holes in their
            // times, so every hole between parts would move the sound ahead.
            let mut sound_at: HashMap<u32, i64> = HashMap::new();
            let mut sound_length = 0i64;
            let mut last_picture = 0i64;
            pump(&reader, &mut tracks, |track, sample, time| {
                if track.role == Role::Video && base.is_none() {
                    if sample.GetUINT32(&MFSampleExtension_CleanPoint).unwrap_or(0) == 0 {
                        return Ok(());
                    }
                    base = Some(time);
                }
                let Some(base) = base.filter(|base| time >= *base) else { return Ok(()) };
                if time > end {
                    track.done = true;
                    return Ok(());
                }
                let relative = time - base;
                let span = sample.GetSampleDuration().unwrap_or(0);
                length = length.max(relative + span);
                match track.role {
                    Role::Audio => {
                        let stream = track.writer.ok_or_else(fail)?;
                        let at = sound_at.entry(stream).or_insert(offset);
                        let span = if span > 0 { span } else { 1024 * 10_000_000 / i64::from(AUDIO_RATE) };
                        sample.SetSampleTime(*at)?;
                        writer.WriteSample(stream, sample)?;
                        *at += span;
                        sound_length = sound_length.max(*at - offset);
                    }
                    Role::Video => {
                        last_picture = last_picture.max(relative);
                        let cropped;
                        let sample = match rect {
                            Some(rect) => {
                                cropped = crop_sample(sample, rect)?;
                                &cropped
                            }
                            _ => sample,
                        };
                        sample.SetSampleTime(offset + relative)?;
                        writer.WriteSample(track.writer.ok_or_else(fail)?, sample)?;
                    }
                    Role::MixIn(slot) => {
                        let (Some(mixer), Some(stream)) = (mixer.as_mut(), mix_stream) else { return Ok(()) };
                        let frame = (offset + relative) * i64::from(AUDIO_RATE) / 10_000_000;
                        mixer.add(slot, frame, &pcm_of(sample)?);
                        while let Some((samples, frame)) = mixer.take(false) {
                            write_pcm(&writer, stream, &samples, frame)?;
                        }
                    }
                }
                Ok(())
            })?;
            if let (Some(mixer), Some(stream)) = (mixer.as_mut(), mix_stream) {
                if let Some((samples, frame)) = mixer.take(true) {
                    write_pcm(&writer, stream, &samples, frame)?;
                }
            }
            // The next part starts where this part's sound ends (never on or
            // before this part's last picture).
            if let Some(mixer) = mixer.as_ref().filter(|_| sound_length == 0) {
                sound_length = (mixer.emitted * 10_000_000 / i64::from(AUDIO_RATE) - offset).max(0);
            }
            if sound_length > 0 {
                length = sound_length.max(last_picture + 1);
            }
            if let Some(base) = base.filter(|_| length > 0) {
                landed.push(Part { source_start: base as f64 / UNITS, source_end: (base + length) as f64 / UNITS, clip_start: offset as f64 / UNITS });
                offset += length;
            }
        }
        if landed.is_empty() {
            return Err(fail());
        }
        writer.Finalize()?;
        Ok(landed)
    }
}

/// Encode the whole picture of `source` again into `target` (e.g. H.264 to
/// AV1, to save space) on the GPU, keeping every sound track exactly as it is
/// and in the same order. `progress` gets the done fraction about once a
/// second and returns false to stop (the target is then removed).
pub fn convert(source: &Path, target: &Path, codec: Codec, bitrate: u32, rate: Rate, mut progress: impl FnMut(f64) -> bool) -> Result<()> {
    let total = duration(source).max(1.0);
    let result = convert_inner(source, target, codec, bitrate, rate, total, &mut progress);
    let complete = result.is_ok() && (duration(target) - total).abs() < 2.0;
    if !complete {
        let _ = std::fs::remove_file(target);
        return result.and(Err(fail()));
    }
    Ok(())
}

fn convert_inner(source: &Path, target: &Path, codec: Codec, bitrate: u32, rate: Rate, total: f64, progress: &mut dyn FnMut(f64) -> bool) -> Result<()> {
    let gpu = Gpu::new()?;
    unsafe {
        let mut token = 0;
        let mut manager = None;
        MFCreateDXGIDeviceManager(&mut token, &mut manager)?;
        let manager = manager.ok_or_else(fail)?;
        manager.ResetDevice(&gpu.device, token)?;
        let options = attributes(2)?;
        options.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
        options.SetUnknown(&MF_SOURCE_READER_D3D_MANAGER, &manager)?;
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(source.as_os_str()), &options)?;
        let writer = mp4_writer(target, Some(&manager))?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        let (video_stream, audio_streams) = streams(&reader);
        let (video_index, native) = video_stream.ok_or_else(fail)?;
        let size = native.GetUINT64(&MF_MT_FRAME_SIZE)?;
        let frame_rate = native.GetUINT64(&MF_MT_FRAME_RATE).unwrap_or(pack(30, 1));
        let fps = ((frame_rate >> 32) as u32 / (frame_rate as u32).max(1)).max(1);
        reader.SetStreamSelection(video_index, true)?;
        let decoded = MFCreateMediaType()?;
        decoded.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        decoded.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        reader.SetCurrentMediaType(video_index, None, &decoded)?;
        let stream = writer.AddStream(&video_output_type(codec, bitrate, size, frame_rate)?)?;
        let input = reader.GetCurrentMediaType(video_index)?;
        let parameters = rate_parameters(rate, bitrate, fps)?;
        if writer.SetInputMediaType(stream, &input, &parameters).is_err() {
            writer.SetInputMediaType(stream, &input, None::<&IMFAttributes>)?;
        }
        let mut tracks = vec![Track { reader: video_index, writer: Some(stream), role: Role::Video, done: false }];
        for (index, native) in &audio_streams {
            reader.SetStreamSelection(*index, true)?;
            reader.SetCurrentMediaType(*index, None, native)?;
            let stream = writer.AddStream(native)?;
            writer.SetInputMediaType(stream, native, None::<&IMFAttributes>)?;
            tracks.push(Track { reader: *index, writer: Some(stream), role: Role::Audio, done: false });
        }
        writer.BeginWriting()?;
        // Not i64::MIN: `time - MIN` overflows (wraps in release), and progress
        // was then never reported before the end of a file.
        let mut reported: Option<i64> = None;
        pump(&reader, &mut tracks, |track, sample, time| {
            if track.role == Role::Video && reported.is_none_or(|last| time.saturating_sub(last) >= 10_000_000) {
                reported = Some(time);
                if !progress((time as f64 / UNITS / total).clamp(0.0, 1.0)) {
                    return Err(fail());
                }
            }
            writer.WriteSample(track.writer.ok_or_else(fail)?, sample)
        })?;
        writer.Finalize()?;
        progress(1.0);
        Ok(())
    }
}

/// Copy audio tracks (numbered from 0 in file order) each into its own
/// audio-only MP4, in one pass over the recording, without re-encoding. The
/// player plays them next to the muted video to give every source its own
/// volume. Files are written under a temporary name and renamed when complete.
pub fn extract_tracks(source: &Path, wanted: &[(usize, std::path::PathBuf)]) -> Result<()> {
    unsafe {
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(source.as_os_str()), None::<&IMFAttributes>)?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        let (_, audio) = streams(&reader);
        let mut outputs = Vec::new();
        let mut tracks = Vec::new();
        for (number, target) in wanted {
            let Some((index, native)) = audio.get(*number) else { continue };
            let temporary = target.with_extension("part");
            let writer = mp4_writer(&temporary, None)?;
            reader.SetStreamSelection(*index, true)?;
            reader.SetCurrentMediaType(*index, None, native)?;
            let stream = writer.AddStream(native)?;
            writer.SetInputMediaType(stream, native, None::<&IMFAttributes>)?;
            writer.BeginWriting()?;
            tracks.push(Track { reader: *index, writer: Some(outputs.len() as u32), role: Role::Audio, done: false });
            outputs.push((writer, stream, temporary, target.clone()));
        }
        if outputs.is_empty() {
            return Err(fail());
        }
        let result = pump(&reader, &mut tracks, |track, sample, _| {
            let (writer, stream, ..) = &outputs[track.writer.unwrap_or(0) as usize];
            writer.WriteSample(*stream, sample)
        });
        for (writer, _, temporary, target) in &outputs {
            if result.is_ok() && writer.Finalize().is_ok() && std::fs::rename(temporary, target).is_ok() {
                continue;
            }
            let _ = std::fs::remove_file(temporary);
        }
        result
    }
}

/// Loudness (RMS, 0..1) of each audio track, in file order (diagnostics).
pub fn track_levels(path: &Path) -> Vec<f64> {
    let mut levels = Vec::new();
    unsafe {
        let Ok(reader) = MFCreateSourceReaderFromURL(&HSTRING::from(path.as_os_str()), None::<&IMFAttributes>) else { return levels };
        let (_, audio) = streams(&reader);
        for (index, _) in audio {
            let _ = reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false);
            let _ = reader.SetStreamSelection(index, true);
            let _ = reader.SetCurrentPosition(&GUID::zeroed(), &position(0.0));
            let Ok(pcm) = pcm_type() else { break };
            if reader.SetCurrentMediaType(index, None, &pcm).is_err() {
                levels.push(-1.0);
                continue;
            }
            let (mut sum, mut count) = (0f64, 0u64);
            loop {
                let mut flags = 0u32;
                let mut sample = None;
                if reader.ReadSample(index, 0, None, Some(&mut flags), None, Some(&mut sample)).is_err() || flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
                    break;
                }
                if let Some(sample) = sample {
                    if let Ok(values) = pcm_of(&sample) {
                        for value in values {
                            let value = f64::from(value) / 32768.0;
                            sum += value * value;
                            count += 1;
                        }
                    }
                }
            }
            levels.push(if count > 0 { (sum / count as f64).sqrt() } else { 0.0 });
        }
    }
    levels
}

/// Loudness of every audio track (file order), `per_second` values a second,
/// each 0..255 (square root of the peak, so quiet voices still show).
pub fn peaks(path: &Path, per_second: u32) -> Result<Vec<Vec<u8>>> {
    unsafe {
        let reader = MFCreateSourceReaderFromURL(&HSTRING::from(path.as_os_str()), None::<&IMFAttributes>)?;
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        let (_, audio) = streams(&reader);
        let mut tracks = Vec::new();
        for (index, _) in &audio {
            reader.SetStreamSelection(*index, true)?;
            reader.SetCurrentMediaType(*index, None, &pcm_type()?)?;
            tracks.push(Track { reader: *index, writer: None, role: Role::Audio, done: false });
        }
        let mut out: Vec<Vec<u8>> = vec![Vec::new(); audio.len()];
        let channels = AUDIO_CHANNELS as usize;
        let per_frame = f64::from(per_second) / f64::from(AUDIO_RATE);
        pump(&reader, &mut tracks, |track, sample, time| {
            let Some(slot) = audio.iter().position(|(index, _)| *index == track.reader) else { return Ok(()) };
            let pcm = pcm_of(sample)?;
            let first = time as f64 / UNITS * f64::from(per_second);
            let levels = &mut out[slot];
            for (frame, values) in pcm.chunks(channels).enumerate() {
                let bucket = (first + frame as f64 * per_frame) as usize;
                if levels.len() <= bucket {
                    levels.resize(bucket + 1, 0);
                }
                let peak = values.iter().map(|value| value.unsigned_abs()).max().unwrap_or(0);
                let level = ((f64::from(peak) / 32768.0).sqrt() * 255.0).min(255.0) as u8;
                levels[bucket] = levels[bucket].max(level);
            }
            Ok(())
        })?;
        Ok(out)
    }
}
