use serde::{Deserialize, Serialize};

/// One League account tracked by the application.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Account {
    pub account_id: String,
    pub name: String,
    /// Set only when both OP.GG profiles report that the saved Riot ID is missing.
    #[serde(default)]
    pub riot_id_not_found: bool,
    pub region: String,
    pub region_display: String,
    /// Passwords are never written to the normal accounts file. They are kept
    /// in Windows Credential Manager and only held here while the app runs.
    #[serde(skip_serializing, default)]
    pub password: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_tier")]
    pub tier: String,
    #[serde(default)]
    pub division: String,
    #[serde(default)]
    pub lp: String,
    #[serde(default)]
    pub level: String,
    #[serde(default = "default_history")]
    pub reached_last_season: String,
    #[serde(default = "default_history")]
    pub finished_last_season: String,
    /// Teamfight Tactics ranked standing for the same Riot account.
    #[serde(default)]
    pub tft: TftRank,
    /// LoL source freshness; TFT has its own independent fetch state.
    #[serde(default)]
    pub rank_provenance: Option<RankProvenance>,
    #[serde(default)]
    pub tft_provenance: Option<RankProvenance>,
    /// Product locale the game should start in, independent of `region`.
    /// `None` leaves Riot's own choice untouched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    /// Skip Riot's "update your profile" flow at sign-in. VN accounts are
    /// blocked by the region's identity provider: Riot waits for a domain the
    /// tool patches out of `hosts`, retries until its internal limit, then
    /// continues. With the patch in place this flag makes the wait worthwhile
    /// instead of showing a login that never completes.
    #[serde(default)]
    pub skip_profile_update: bool,
    /// League suspension Riot reported at the last sign-in through the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ban: Option<Ban>,
    /// The user's own labels for the account ("main", "smurf"), see [`clean_tags`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    /// Unix ms the password was last set or changed in the app; `None` for
    /// passwords saved before this was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password_changed_at: Option<u64>,
}

/// Longest tag, in characters.
pub const TAG_LENGTH: usize = 24;
/// Most tags an account can carry.
pub const TAG_LIMIT: usize = 8;

/// Tags as they are stored: trimmed, on one line, not repeated (case does not
/// count) and within [`TAG_LENGTH`] and [`TAG_LIMIT`].
pub fn clean_tags(tags: &[String]) -> Vec<String> {
    let mut clean: Vec<String> = Vec::new();
    for tag in tags {
        let text: String = tag.split_whitespace().collect::<Vec<_>>().join(" ").chars().filter(|c| !c.is_control()).take(TAG_LENGTH).collect();
        let text = text.trim_end().to_owned();
        if !text.is_empty() && !clean.iter().any(|seen| seen.to_lowercase() == text.to_lowercase()) {
            clean.push(text);
        }
    }
    clean.truncate(TAG_LIMIT);
    clean
}

/// A League suspension read from Riot's account information.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Ban {
    /// Unix milliseconds when the suspension ends; `None` when permanent.
    pub until: Option<u64>,
}

impl Ban {
    pub fn active(&self, now_millis: u64) -> bool {
        self.until.is_none_or(|until| until > now_millis)
    }
}

/// Ranked TFT standing: the current set and the previous set's final rank.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct TftRank {
    #[serde(default = "default_tier")]
    pub tier: String,
    #[serde(default)]
    pub division: String,
    #[serde(default)]
    pub lp: String,
    #[serde(default = "default_history")]
    pub last_set: String,
}

impl Default for TftRank {
    fn default() -> Self {
        Self {
            tier: default_tier(),
            division: String::new(),
            lp: String::new(),
            last_set: default_history(),
        }
    }
}

impl TftRank {
    pub fn error() -> Self {
        Self {
            tier: "Error".to_owned(),
            division: String::new(),
            lp: String::new(),
            last_set: "...".to_owned(),
        }
    }
}

fn default_tier() -> String {
    "Unranked".to_owned()
}

fn default_history() -> String {
    "N/A".to_owned()
}

impl Account {
    pub fn key(&self) -> AccountKey {
        AccountKey {
            account_id: self.account_id.clone(),
            region: self.region.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct AccountKey {
    pub account_id: String,
    pub region: String,
}

/// One recent game from the structured data on an OP.GG profile page.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpggGame {
    /// Unix ms when the game started.
    pub start: u64,
    /// OP.GG's queue type, e.g. `SOLORANKED`, `FLEXRANKED`, `NORMAL`, `ARAM`.
    pub queue: String,
    pub champion: String,
    /// `None` for a remake or an unknown result.
    pub win: Option<bool>,
    pub kills: u32,
    pub deaths: u32,
    pub assists: u32,
    pub cs: u32,
    /// OP Score times ten (6.4 → 64).
    pub op_score_x10: Option<u32>,
}

/// One LP observation OP.GG recorded for the profile.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpggLpPoint {
    /// Unix ms.
    pub at: u64,
    pub tier: String,
    pub division: String,
    pub lp: i64,
}

/// A finished season's Solo/Duo rank from OP.GG: where it ended and its peak.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct SeasonRank {
    /// OP.GG's label, e.g. `S2025` or `S2024 S3`.
    pub season: String,
    pub tier: String,
    pub division: String,
    pub lp: i64,
    pub peak_tier: String,
    pub peak_division: String,
    pub peak_lp: i64,
}

/// Place on the server's Solo/Duo ladder as OP.GG shows it ("Ladder Rank 1,142,342 (30.3% of top)").
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LadderRank {
    pub rank: u64,
    /// The share of players at or above this place, as text ("30.3").
    pub top: String,
    /// Unix ms when it was read.
    pub at: u64,
}

/// Values returned by the rank provider.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RankInfo {
    /// `None` when the page shows no ladder place (unranked, or the page changed).
    pub ladder: Option<LadderRank>,
    /// `None` when a lookup cannot verify the Riot ID (for example a timeout).
    pub riot_id_not_found: Option<bool>,
    pub tier: String,
    pub division: String,
    pub lp: String,
    pub level: String,
    pub reached_last_season: String,
    pub finished_last_season: String,
    /// `None` when the TFT profile could not be fetched.
    pub tft: Option<TftRank>,
    pub provenance: Option<RankProvenance>,
    pub tft_provenance: Option<RankProvenance>,
    /// Recent LoL games listed on the profile page (empty when unavailable).
    pub recent_games: Vec<OpggGame>,
    /// OP.GG's own LP history for the current season (empty when unavailable).
    pub lp_history: Vec<OpggLpPoint>,
    /// Past seasons' ranks (empty when unavailable).
    pub seasons: Vec<SeasonRank>,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Freshness {
    Fresh,
    Stale,
    #[default]
    Unknown,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RankFetchError {
    ProfileNotFound,
    RateLimited,
    ProviderUnavailable,
    ParsingFailed,
    Forbidden,
    Timeout,
    RenewalFailed,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct RankProvenance {
    pub source: String,
    /// Unix milliseconds; never substitute fetch time for source update time.
    pub fetched_at: Option<u64>,
    pub source_updated_at: Option<u64>,
    pub freshness: Freshness,
    /// Unix milliseconds after which a fresh source turns stale.
    pub fresh_until: Option<u64>,
    pub renewal_attempted: bool,
    pub renewal_succeeded: bool,
    pub error: Option<RankFetchError>,
}

impl RankInfo {
    pub fn unranked() -> Self {
        Self {
            riot_id_not_found: None,
            tier: "Unranked".to_owned(),
            division: String::new(),
            lp: String::new(),
            level: String::new(),
            reached_last_season: "Unranked".to_owned(),
            finished_last_season: "Unranked".to_owned(),
            tft: Some(TftRank::default()),
            ..Self::default()
        }
    }

    pub fn error() -> Self {
        Self {
            riot_id_not_found: None,
            tier: "Error".to_owned(),
            division: String::new(),
            lp: String::new(),
            level: String::new(),
            reached_last_season: "...".to_owned(),
            finished_last_season: "...".to_owned(),
            tft: None,
            ..Self::default()
        }
    }

    pub fn apply_to(&self, account: &mut Account) {
        // Accounts saved before provenance existed have a level from a past fetch.
        let fetched_before = account.rank_provenance.is_some() || !account.level.is_empty();
        let tft_fetched_before = fetched_before || account.tft_provenance.is_some();
        // League and TFT sources advance independently. A result whose known
        // source time is older than what the account already records cannot
        // roll that path back, but it must not discard the other path's result.
        if !source_is_older(self.provenance.as_ref(), account.rank_provenance.as_ref()) {
            if let Some(not_found) = self.riot_id_not_found {
                account.riot_id_not_found = not_found;
            }
            // A failed request must not replace the last known standing with
            // Unranked.
            if self.tier != "Error" || self.riot_id_not_found == Some(true) {
                account.tier = if self.tier.is_empty() {
                    "Unranked".to_owned()
                } else {
                    self.tier.clone()
                };
                account.division = self.division.clone();
                account.lp = self.lp.clone();
                account.level = self.level.clone();
                account.reached_last_season = if self.reached_last_season.is_empty() {
                    "N/A".to_owned()
                } else {
                    self.reached_last_season.clone()
                };
                account.finished_last_season = if self.finished_last_season.is_empty() {
                    "N/A".to_owned()
                } else {
                    self.finished_last_season.clone()
                };
            } else if !fetched_before && (account.tier.is_empty() || account.tier == "Unranked")
            {
                // No successful fetch yet: show Error rather than an invented
                // standing.
                account.tier = "Error".to_owned();
            }
            if self.tier == "Error" && self.provenance.is_none() {
                let provenance = account
                    .rank_provenance
                    .get_or_insert_with(RankProvenance::default);
                provenance.error = Some(RankFetchError::ProviderUnavailable);
                provenance.freshness = Freshness::Stale;
            } else {
                account.rank_provenance = self.provenance.clone();
            }
        }
        if !source_is_older(self.tft_provenance.as_ref(), account.tft_provenance.as_ref()) {
            if let Some(tft) = &self.tft {
                account.tft = tft.clone();
            } else if !tft_fetched_before && account.tft.tier == "Unranked" {
                account.tft = TftRank::error();
            }
            if self.tft.is_none() && self.tft_provenance.is_none() {
                let provenance = account
                    .tft_provenance
                    .get_or_insert_with(RankProvenance::default);
                provenance.error = Some(RankFetchError::ProviderUnavailable);
                provenance.freshness = Freshness::Stale;
            } else {
                account.tft_provenance = self.tft_provenance.clone();
            }
        }
    }
}

/// True only when both sides publish an update time and the incoming result is
/// earlier. Unknown times keep the existing error-retention rules.
fn source_is_older(
    incoming: Option<&RankProvenance>,
    existing: Option<&RankProvenance>,
) -> bool {
    match (
        incoming.and_then(|provenance| provenance.source_updated_at),
        existing.and_then(|provenance| provenance.source_updated_at),
    ) {
        (Some(incoming), Some(existing)) => incoming < existing,
        _ => false,
    }
}
