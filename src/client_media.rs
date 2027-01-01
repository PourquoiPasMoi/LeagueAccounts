//! The League client's own ranked emblem clips (tier promotion videos), read
//! from the installed client's archive on this PC. Nothing is downloaded and
//! nothing is shipped with the app: without League installed there are none.
//!
//! The client and the game keep their files in `.wad` archives. Each entry is
//! found by the xxHash64 of its lower-case path; the videos are stored
//! uncompressed, the game's pictures (see `cursors`) zstd-packed.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

const ARCHIVE: &str = r"Plugins\rcp-fe-lol-static-assets\assets.wad";
const FOLDER: &str = "plugins/rcp-fe-lol-static-assets/global/default/videos/ranked/";
const TIERS: [&str; 11] = [
    "unranked", "iron", "bronze", "silver", "gold", "platinum", "emerald", "diamond", "master", "grandmaster", "challenger",
];
/// A clip bigger than this is not one of these.
const MAX_BYTES: u32 = 16 * 1024 * 1024;

/// `tier-promotion-to-<tier>.webm` (the emblem forming) or
/// `tier-promotion-from-<tier>.webm` (the emblem bursting into light).
fn valid(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".webm") else { return false };
    let tier = stem.strip_prefix("tier-promotion-to-").or_else(|| stem.strip_prefix("tier-promotion-from-"));
    tier.is_some_and(|tier| TIERS.contains(&tier))
}

/// The clip's bytes, or `None` when League or the clip is not there.
pub fn ranked_clip(name: &str) -> Option<Vec<u8>> {
    if !valid(name) {
        return None;
    }
    let archive = crate::game_settings::install_dir()?.join(ARCHIVE);
    let bytes = entry(&archive, xxh64(format!("{FOLDER}{name}").as_bytes()), MAX_BYTES)?;
    // A WebM (Matroska) file starts with this mark.
    bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]).then_some(bytes)
}

/// The client's loot screen keeps its own item pictures (keys, fragments, logos),
/// which its API does not serve. `name` is the path below the screen's folder.
pub(crate) fn loot_picture(name: &str) -> Option<Vec<u8>> {
    let archive = crate::game_settings::install_dir()?.join(r"Plugins\rcp-fe-lol-loot\assets.wad");
    let path = format!("plugins/rcp-fe-lol-loot/global/default/{name}");
    entry(&archive, xxh64(path.as_bytes()), MAX_BYTES)
}

/// One entry of a version 3 archive, unpacked: stored as it is (type 0) or
/// zstd-packed (type 3). `max` bounds both its packed and unpacked size.
pub(crate) fn entry(archive: &Path, wanted: u64, max: u32) -> Option<Vec<u8>> {
    let mut file = File::open(archive).ok()?;
    let mut head = [0u8; 272];
    file.read_exact(&mut head).ok()?;
    if &head[..2] != b"RW" || head[2] != 3 {
        return None;
    }
    let count = u32::from_le_bytes(head[268..272].try_into().ok()?) as usize;
    if count > 1_000_000 {
        return None;
    }
    let mut table = vec![0u8; count * 32];
    file.read_exact(&mut table).ok()?;
    let row = table.as_chunks::<32>().0.iter().find(|row| u64::from_le_bytes(row[..8].try_into().unwrap_or_default()) == wanted)?;
    let at = u32::from_le_bytes(row[8..12].try_into().ok()?);
    let stored = u32::from_le_bytes(row[12..16].try_into().ok()?);
    let size = u32::from_le_bytes(row[16..20].try_into().ok()?);
    let kind = row[20] & 0x0f;
    if size == 0 || size > max || stored == 0 || stored > max || !(kind == 3 || (kind == 0 && stored == size)) {
        return None;
    }
    file.seek(SeekFrom::Start(u64::from(at))).ok()?;
    let mut bytes = vec![0u8; stored as usize];
    file.read_exact(&mut bytes).ok()?;
    if kind == 0 {
        return Some(bytes);
    }
    let mut unpacked = vec![0u8; size as usize];
    let written = zstd_safe::decompress(&mut unpacked[..], &bytes).ok()?;
    (written == size as usize).then_some(unpacked)
}

/// xxHash64 with seed 0, as the client names its archive entries.
pub(crate) fn xxh64(input: &[u8]) -> u64 {
    const P1: u64 = 11400714785074694791;
    const P2: u64 = 14029467366897019727;
    const P3: u64 = 1609587929392839161;
    const P4: u64 = 9650029242287828579;
    const P5: u64 = 2870177450012600261;
    let round = |acc: u64, lane: u64| acc.wrapping_add(lane.wrapping_mul(P2)).rotate_left(31).wrapping_mul(P1);
    let merge = |acc: u64, value: u64| (acc ^ round(0, value)).wrapping_mul(P1).wrapping_add(P4);
    let u64_at = |at: usize| u64::from_le_bytes(input[at..at + 8].try_into().unwrap_or_default());
    let u32_at = |at: usize| u64::from(u32::from_le_bytes(input[at..at + 4].try_into().unwrap_or_default()));
    let length = input.len();
    let mut at = 0;
    let mut hash = if length >= 32 {
        let mut v = [P1.wrapping_add(P2), P2, 0, 0u64.wrapping_sub(P1)];
        while at + 32 <= length {
            for (lane, value) in v.iter_mut().enumerate() {
                *value = round(*value, u64_at(at + lane * 8));
            }
            at += 32;
        }
        let mut hash = v[0].rotate_left(1).wrapping_add(v[1].rotate_left(7)).wrapping_add(v[2].rotate_left(12)).wrapping_add(v[3].rotate_left(18));
        for value in v {
            hash = merge(hash, value);
        }
        hash
    } else {
        P5
    };
    hash = hash.wrapping_add(length as u64);
    while at + 8 <= length {
        hash = (hash ^ round(0, u64_at(at))).rotate_left(27).wrapping_mul(P1).wrapping_add(P4);
        at += 8;
    }
    if at + 4 <= length {
        hash = (hash ^ u32_at(at).wrapping_mul(P1)).rotate_left(23).wrapping_mul(P2).wrapping_add(P3);
        at += 4;
    }
    while at < length {
        hash = (hash ^ u64::from(input[at]).wrapping_mul(P5)).rotate_left(11).wrapping_mul(P1);
        at += 1;
    }
    hash ^= hash >> 33;
    hash = hash.wrapping_mul(P2);
    hash ^= hash >> 29;
    hash = hash.wrapping_mul(P3);
    hash ^ (hash >> 32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_match_the_client() {
        assert_eq!(xxh64(b""), 0xef46db3751d8e999);
        assert_eq!(xxh64(format!("{FOLDER}tier-promotion-to-gold.webm").as_bytes()), 0x0776c4efc2c6b853);
        assert_eq!(xxh64(format!("{FOLDER}tier-promotion-from-gold.webm").as_bytes()), 0x2e848940581c15c7);
    }

    #[test]
    fn only_ranked_clips() {
        assert!(valid("tier-promotion-to-challenger.webm"));
        assert!(valid("tier-promotion-from-unranked.webm"));
        assert!(!valid("tier-promotion-to-../x.webm"));
        assert!(!valid("emblem.webm"));
    }
}
