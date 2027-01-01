//! Core functionality for LeagueAccounts.
//!
//! The desktop front-end lives in `src-tauri` (Rust shell) and `ui` (web
//! interface); this crate intentionally keeps
//! account storage, credential handling, and OP.GG parsing independent so the
//! behavior can be exercised without starting a window.

pub mod account_manager;
pub mod autotype;
pub mod backup;
pub mod builds;
pub mod champions;
pub mod client_media;
pub mod clipboard;
pub mod collection;
pub mod credentials;
pub mod daily;
pub mod cursors;
pub mod discord;
pub mod discord_link;
pub mod exe_name;
pub mod game_locale;
pub mod gameoverlay_model;
pub mod game_settings;
pub mod image_cache;
pub mod item_art;
pub mod lastpick;
pub mod livegame;
pub mod mayhem;
pub mod probuilds;
pub mod profiles;
pub mod protect;
pub mod records;
#[cfg(windows)]
pub mod recap;
pub mod recorder;
#[cfg(windows)]
pub mod remote;
pub mod replays;
pub mod locales;
pub mod logging;
pub mod music;
#[cfg(windows)]
pub mod music_wave;
pub mod models;
pub mod notes;
pub mod overview;
pub mod patchnotes;
pub mod rank_fetcher;
pub mod riot_client;
pub mod self_update;
pub mod shop;
#[cfg(windows)]
pub mod sound_name;
#[cfg(windows)]
pub mod toast;
pub mod updates;
pub mod vn_hosts;
pub mod utils;
pub mod wishlist;

pub use account_manager::AccountManager;
pub use models::{Account, RankInfo, TftRank};
pub use rank_fetcher::{RankFetcher, RankProvider};
