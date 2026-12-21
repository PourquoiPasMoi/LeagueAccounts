//! The game overlay's settings model (no window code, so it can be checked on its own): profiles per match
//! type, two stages each (loading screen, in game), styles, columns, layout, saved positions and where a
//! panel goes on the screen.
//!
//! A profile holds one `Stage` for the loading screen and one for the game. There is always a default
//! profile; Ranked, Normal and ARAM (Mayhem included) and Other may have their own, otherwise the default
//! is used. Positions are fractions of the game's area (the game window, else the main screen), so a
//! change of resolution or monitor never leaves a panel out of view.

use crate::recorder::hotkey;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const STYLES: [&str; 4] = ["table", "rows", "cards", "text"];
/// `combined`: one panel. `split`: your team and the enemies in a panel each. `cards` (loading screen only): each
/// player's numbers as a small block under or over that player's loading card.
pub const LAYOUTS: [&str; 3] = ["combined", "split", "cards"];
pub const TEAMS: [&str; 3] = ["both", "allies", "enemies"];
/// Per-player columns, in the order they can be shown.
pub const COLUMNS: [&str; 17] = [
    "champion", "name", "rank", "record", "winrate", "form", "mastery", "spells", "level", "kda", "kdaRatio", "cs", "csMin", "items", "vision", "gold", "respawn",
];
/// Whole-overlay and per-team parts.
pub const SECTIONS: [&str; 4] = ["clock", "totals", "objectives", "damage"];
/// Profile names: the default and the match types that may override it.
pub const PROFILES: [&str; 5] = ["default", "ranked", "normal", "aram", "other"];
/// The windows a stage can have.
pub const PANELS: [&str; 3] = ["all", "allies", "enemies"];
/// The names a place is saved under: a window's name, or `cards-...` for the per card layout (its own places, so
/// changing the layout never drags a panel to where another layout had it).
pub const PLACES: [&str; 5] = ["all", "allies", "enemies", "cards-allies", "cards-enemies"];
/// The profile file's version: 2 = the loading screen can be split and laid out per card; 3 = the loading cards'
/// geometry measured from the game's own screen (places saved against the first estimate are dropped); 4 = the rows
/// follow the game's sides (blue on the top row), not "your team on top", and places are kept per team colour.
const VERSION: u8 = 4;

/// Where a panel's top-left corner is, as fractions (0..1) of the game's area.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
pub struct Pos {
    pub x: f32,
    pub y: f32,
}

/// Where a team's blocks sit on that team's row of loading cards: `above` the card (outside), `top` inside just under
/// the card's frame ornament, `bottom` inside above the champion's name (the name and the player's name stay
/// readable), or `below` the card (outside). Unknown words read as `top`.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Anchor {
    Above,
    Bottom,
    Below,
    #[serde(other)]
    Top,
}

/// The order a team's players take on the loading screen. `auto`: the order Riot's live player list has them in (what
/// the game's loading screen shows), until that list can be read the order by role when all five have their own role,
/// else the order the client lists them. `lobby`: always the client's order. `role`: by role (top, jungle, mid,
/// bottom, support) when all five have their own role. `reverse`: `auto` backwards.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Order {
    Lobby,
    Role,
    Reverse,
    #[serde(other)]
    Auto,
}

/// Where the loading screen's ten champion cards are, as the game draws them (two rows of five, yours on top). The
/// sizes are percentages of the 16:9 picture that fits the game's area (1920 x 1080 scaled by the smaller of
/// width/1920 and height/1080), the offsets move the whole block. The defaults are measured on one real 1920 x 1080
/// loading screen (cards 258 x 464 px, 38 px apart, left edge 234, rows at 67 and 590) and can be adjusted from the
/// editor; other sizes are assumed to scale with the height, centred.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Card {
    /// Offset of the cards, percent of the picture's width / height (right and down are positive).
    pub dx: f64,
    pub dy: f64,
    /// A card's width, percent of the picture's width (its height follows the card's proportions).
    pub width: f64,
    /// Space between two cards of a row, percent of the picture's width.
    pub gap: f64,
    /// Space between the two rows, percent of the picture's height.
    pub row_gap: f64,
    /// The blue team (the game's team 1) is the top row; off = the red team is. The game puts the blue team on the top
    /// row whichever side you are on.
    pub blue_top: bool,
    /// Your team is the top row: worked out from `blue_top` and the side you play (`seen_from`), never saved.
    #[serde(skip)]
    pub allies_top: bool,
    /// Where your team's blocks sit on its row, and where the enemies' do (per card layout).
    pub anchor_allies: Anchor,
    pub anchor_enemies: Anchor,
    /// The players' order on the loading screen.
    pub order: Order,
}

impl Default for Card {
    fn default() -> Self {
        Self {
            dx: DEFAULT_DX,
            dy: DEFAULT_DY,
            width: DEFAULT_WIDTH,
            gap: DEFAULT_GAP,
            row_gap: DEFAULT_ROW_GAP,
            blue_top: true,
            allies_top: true,
            anchor_allies: Anchor::Top,
            anchor_enemies: Anchor::Bottom,
            order: Order::Auto,
        }
    }
}

// Measured on a real 1920 x 1080 loading screen: card 258 x 464, left edge 234 (the row's middle is 5 px left of the
// screen's), cards 38 px apart, rows at y 67 and 590 (59 px between them). Written as short decimals so a saved
// file reads back equal.
const DEFAULT_WIDTH: f64 = 13.4375;
const DEFAULT_GAP: f64 = 1.9792;
const DEFAULT_ROW_GAP: f64 = 5.463;
const DEFAULT_DX: f64 = -0.2604;
const DEFAULT_DY: f64 = 1.8981;

/// How far inside a card its frame ends (the blocks are as wide as the card's inside), as a share of the card's width.
pub const CARD_INSET: f64 = 4.0 / 258.0;
/// Where a card's name plate starts and where the champion's name sits, as shares of the card's height.
pub const CARD_NAME_TOP: f64 = 0.725;
pub const CARD_ORNAMENT: f64 = 0.035;

impl Card {
    /// The cards as they are for a player on `side` (1 = blue, 2 = red): which row is yours, and the anchors follow the
    /// rows (the settings are written as seen from the blue side).
    pub fn seen_from(&self, side: i64) -> Self {
        let blue = side != 2;
        let mut card = *self;
        card.allies_top = blue == self.blue_top;
        if !blue {
            std::mem::swap(&mut card.anchor_allies, &mut card.anchor_enemies);
        }
        card
    }

    fn tidy(&mut self) {
        let fallback = Self::default();
        let fix = |value: f64, low: f64, high: f64, default: f64| if value.is_finite() { value.clamp(low, high) } else { default };
        self.dx = fix(self.dx, -40.0, 40.0, fallback.dx);
        self.dy = fix(self.dy, -40.0, 40.0, fallback.dy);
        self.width = fix(self.width, 6.0, 18.0, fallback.width);
        self.gap = fix(self.gap, 0.0, 4.0, fallback.gap);
        self.row_gap = fix(self.row_gap, 0.0, 12.0, fallback.row_gap);
    }
}

/// A box in the game's pixels, from the area's top-left corner.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The two rows of loading cards.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rows {
    pub allies: Rect,
    pub enemies: Rect,
    pub card_w: f64,
    pub card_h: f64,
    pub gap: f64,
}

/// A loading card is 258 x 464 on the game's 1080p loading screen.
pub const CARD_RATIO: f64 = 464.0 / 258.0;

/// Where the two rows of cards are in an area of `aw` x `ah` pixels.
pub fn card_rows(aw: i32, ah: i32, card: &Card) -> Rows {
    let (aw, ah) = (f64::from(aw.max(1)), f64::from(ah.max(1)));
    let unit = (aw / 1920.0).min(ah / 1080.0);
    let (ref_w, ref_h) = (1920.0 * unit, 1080.0 * unit);
    let card_w = card.width / 100.0 * ref_w;
    let card_h = card_w * CARD_RATIO;
    let gap = card.gap / 100.0 * ref_w;
    let row_gap = card.row_gap / 100.0 * ref_h;
    let row_w = card_w * 5.0 + gap * 4.0;
    let x = (aw - row_w) / 2.0 + card.dx / 100.0 * ref_w;
    let top = (ah - (card_h * 2.0 + row_gap)) / 2.0 + card.dy / 100.0 * ref_h;
    let first = Rect { x, y: top, w: row_w, h: card_h };
    let second = Rect { y: top + card_h + row_gap, ..first };
    let (allies, enemies) = if card.allies_top { (first, second) } else { (second, first) };
    Rows { allies, enemies, card_w, card_h, gap }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Stage {
    /// Whether this stage shows an overlay at all.
    pub enabled: bool,
    /// `table`, `rows`, `cards` or `text` (no plate).
    pub style: String,
    /// Plate opacity in percent.
    pub opacity: u8,
    /// Size in percent.
    pub scale: u8,
    /// Team colour on the plate edge and names (blue for your team, red for the enemies).
    pub team_colour: bool,
    /// `combined` (one panel), `split` (your team and the enemies each in a panel of their own) or, on the loading
    /// screen only, `cards` (a block per player on that player's loading card).
    pub layout: String,
    /// `both`, `allies` or `enemies`.
    pub teams: String,
    /// Shown player columns, in order.
    pub columns: Vec<String>,
    pub sections: Vec<String>,
    pub positions: BTreeMap<String, Pos>,
    /// Where the loading cards are (used by the loading screen's defaults, guides and per card layout).
    pub card: Card,
    /// In game only: a click on a player's summoner spell icon starts its cooldown count, another click stops it.
    pub spell_timers: bool,
    /// Seconds taken off a timer when it starts (nobody clicks at the instant the spell is used), 0 to 10.
    pub spell_head_start: f64,
}

/// The default head start of a spell timer, in seconds.
pub const SPELL_HEAD_START: f64 = 2.0;

/// The length of a spell timer: the spell's cooldown shortened by its summoner spell haste (`base * 100 / (100 + haste)`,
/// rounded to whole seconds like the game shows it), minus the head start, never under one second.
pub fn spell_seconds(base: f64, haste: f64, head_start: f64) -> f64 {
    let base = if base.is_finite() { base.clamp(0.0, 3600.0) } else { 0.0 };
    let haste = if haste.is_finite() { haste.clamp(0.0, 1000.0) } else { 0.0 };
    let head = if head_start.is_finite() { head_start.clamp(0.0, 10.0) } else { SPELL_HEAD_START };
    ((base * 100.0 / (100.0 + haste)).round() - head).max(1.0)
}

impl Stage {
    /// The loading screen: a wide strip per team, one above the cards and one below them.
    pub fn loading() -> Self {
        Self {
            enabled: true,
            style: "cards".into(),
            opacity: 92,
            scale: 100,
            team_colour: true,
            layout: "split".into(),
            teams: "both".into(),
            columns: ["champion", "name", "rank", "record", "winrate", "mastery", "spells", "form"].map(String::from).to_vec(),
            sections: vec!["damage".into()],
            positions: BTreeMap::new(),
            card: Card::default(),
            spell_timers: false,
            spell_head_start: SPELL_HEAD_START,
        }
    }

    pub fn ingame() -> Self {
        Self {
            enabled: true,
            style: "rows".into(),
            opacity: 90,
            scale: 100,
            team_colour: true,
            layout: "combined".into(),
            teams: "both".into(),
            columns: ["champion", "name", "rank", "kda", "cs", "items"].map(String::from).to_vec(),
            sections: ["clock", "totals", "damage"].map(String::from).to_vec(),
            positions: BTreeMap::new(),
            card: Card::default(),
            spell_timers: true,
            spell_head_start: SPELL_HEAD_START,
        }
    }

    fn tidy(&mut self, loading: bool) {
        self.opacity = self.opacity.clamp(30, 100);
        self.scale = self.scale.clamp(60, 160);
        // Half seconds, 0 to 10.
        self.spell_head_start = if self.spell_head_start.is_finite() { (self.spell_head_start.clamp(0.0, 10.0) * 2.0).round() / 2.0 } else { SPELL_HEAD_START };
        if !STYLES.contains(&self.style.as_str()) {
            self.style = if loading { "table" } else { "rows" }.into();
        }
        if !LAYOUTS.contains(&self.layout.as_str()) {
            self.layout = "combined".into();
        }
        // Only the loading screen has the per card layout; the blocks have the card look.
        if !loading && self.layout == "cards" {
            self.layout = "split".into();
        }
        if loading && self.layout == "cards" && (self.style == "table" || self.style == "rows") {
            self.style = "cards".into();
        }
        self.card.tidy();
        if !TEAMS.contains(&self.teams.as_str()) {
            self.teams = "both".into();
        }
        // Known names only, each once, in the order they are given (the order is the user's choice).
        let known = |list: &mut Vec<String>, all: &[&str]| {
            let mut seen: Vec<String> = Vec::new();
            list.retain(|name| {
                let keep = all.contains(&name.as_str()) && !seen.contains(name);
                if keep {
                    seen.push(name.clone());
                }
                keep
            });
        };
        known(&mut self.columns, &COLUMNS);
        known(&mut self.sections, &SECTIONS);
        self.positions.retain(|panel, pos| PLACES.contains(&panel.as_str()) && pos.x.is_finite() && pos.y.is_finite());
        for pos in self.positions.values_mut() {
            pos.x = pos.x.clamp(0.0, 1.0);
            pos.y = pos.y.clamp(0.0, 1.0);
        }
    }

    /// The panels (windows) this stage shows: one, or your team and the enemies apart.
    pub fn panels(&self) -> Vec<&'static str> {
        if self.layout == "combined" {
            return vec!["all"];
        }
        match self.teams.as_str() {
            "allies" => vec!["allies"],
            "enemies" => vec!["enemies"],
            _ => vec!["allies", "enemies"],
        }
    }
}

impl Stage {
    /// The name a panel's place is saved under. On the loading screen the places are kept per team colour (the
    /// editor shows the blue side): a player on the red side finds the blue team's place under "enemies".
    pub fn place_key(&self, loading: bool, panel: &str, side: i64) -> &'static str {
        let panel = match (loading && side == 2, panel) {
            (true, "allies") => "enemies",
            (true, "enemies") => "allies",
            _ => panel,
        };
        match (loading && self.layout == "cards", panel) {
            (true, "allies") => "cards-allies",
            (true, "enemies") => "cards-enemies",
            (_, "allies") => "allies",
            (_, "enemies") => "enemies",
            _ => "all",
        }
    }
}

impl Default for Stage {
    fn default() -> Self {
        Self::ingame()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Profile {
    pub loading: Stage,
    pub ingame: Stage,
}

impl Default for Profile {
    fn default() -> Self {
        Self { loading: Stage::loading(), ingame: Stage::ingame() }
    }
}

impl Profile {
    pub fn stage(&self, loading: bool) -> &Stage {
        if loading { &self.loading } else { &self.ingame }
    }

    pub fn stage_mut(&mut self, loading: bool) -> &mut Stage {
        if loading { &mut self.loading } else { &mut self.ingame }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Prefs {
    /// The settings file's version (see `VERSION`).
    pub version: u8,
    pub enabled: bool,
    /// Shows or hides the in-game overlay (or shows it while held).
    pub key_show: String,
    /// Unlocks the panels so they can be dragged.
    pub key_interact: String,
    /// Shown only while `key_show` is held, instead of toggled.
    pub hold: bool,
    /// Looks up the other players' season records online (OP.GG's page head) for the losses the client does not send.
    pub look_up: bool,
    pub default: Profile,
    pub ranked: Option<Profile>,
    pub normal: Option<Profile>,
    pub aram: Option<Profile>,
    pub other: Option<Profile>,
}

/// The settings that are not a stage's: the switch and the keys. Each field that is `Some` replaces one value;
/// the rest of the settings (stages, profiles, positions) are never touched by it.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct General {
    pub enabled: Option<bool>,
    pub key_show: Option<String>,
    pub key_interact: Option<String>,
    pub hold: Option<bool>,
    pub look_up: Option<bool>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            version: VERSION,
            enabled: false,
            key_show: "Shift+F11".into(),
            key_interact: "Shift+F12".into(),
            hold: false,
            look_up: true,
            default: Profile::default(),
            ranked: None,
            normal: None,
            aram: None,
            other: None,
        }
    }
}

impl Prefs {
    fn slot(&self, name: &str) -> Option<&Option<Profile>> {
        match name {
            "ranked" => Some(&self.ranked),
            "normal" => Some(&self.normal),
            "aram" => Some(&self.aram),
            "other" => Some(&self.other),
            _ => None,
        }
    }

    fn slot_mut(&mut self, name: &str) -> Option<&mut Option<Profile>> {
        match name {
            "ranked" => Some(&mut self.ranked),
            "normal" => Some(&mut self.normal),
            "aram" => Some(&mut self.aram),
            "other" => Some(&mut self.other),
            _ => None,
        }
    }

    /// The profile in use for a match type: its own, else the default.
    pub fn profile(&self, name: &str) -> &Profile {
        self.slot(name).and_then(Option::as_ref).unwrap_or(&self.default)
    }

    /// The profile a drag or an edit lands in (the same one `profile` returns).
    pub fn profile_mut(&mut self, name: &str) -> &mut Profile {
        let own = match name {
            "ranked" => self.ranked.as_mut(),
            "normal" => self.normal.as_mut(),
            "aram" => self.aram.as_mut(),
            "other" => self.other.as_mut(),
            _ => None,
        };
        match own {
            Some(profile) => profile,
            None => &mut self.default,
        }
    }

    /// Changes the switch and/or the keys, nothing else.
    pub fn set_general(&mut self, general: &General) {
        if let Some(value) = general.enabled {
            self.enabled = value;
        }
        if let Some(value) = &general.key_show {
            self.key_show = value.clone();
        }
        if let Some(value) = &general.key_interact {
            self.key_interact = value.clone();
        }
        if let Some(value) = general.hold {
            self.hold = value;
        }
        if let Some(value) = general.look_up {
            self.look_up = value;
        }
    }

    /// Replaces one stage's look (style, columns, layout...) and keeps its saved places and every other
    /// stage and profile as they are. A match type without a profile of its own has nothing to edit: false.
    pub fn set_stage(&mut self, name: &str, loading: bool, mut stage: Stage) -> bool {
        if name != "default" && !self.has_own(name) {
            return false;
        }
        let target = self.profile_mut(name).stage_mut(loading);
        stage.positions = std::mem::take(&mut target.positions);
        *target = stage;
        true
    }

    /// Replaces one stage's saved places (a drag in the editor or in the positioning window).
    pub fn set_positions(&mut self, name: &str, loading: bool, positions: BTreeMap<String, Pos>) -> bool {
        if name != "default" && !self.has_own(name) {
            return false;
        }
        self.profile_mut(name).stage_mut(loading).positions = positions;
        true
    }

    /// Whether a match type has a profile of its own.
    pub fn has_own(&self, name: &str) -> bool {
        self.slot(name).is_some_and(Option::is_some)
    }

    /// `copy`: a profile of its own, copied from the default. `reset`: factory settings (the default) or
    /// no profile of its own (the others, so the default is used again). `forget_positions`: places only.
    pub fn act(&mut self, name: &str, action: &str, loading: Option<bool>) {
        match action {
            "copy" => {
                let copy = self.default.clone();
                if let Some(slot) = self.slot_mut(name) {
                    *slot = Some(copy);
                }
            }
            "reset" => {
                if name == "default" {
                    self.default = Profile::default();
                } else if let Some(slot) = self.slot_mut(name) {
                    *slot = None;
                }
            }
            "forget_positions" => {
                let profile = self.profile_mut(name);
                for stage in [true, false] {
                    if loading.is_none_or(|only| only == stage) {
                        profile.stage_mut(stage).positions.clear();
                    }
                }
            }
            _ => {}
        }
    }

    /// Clean up after an edit or a read: ranges, known names, and keys that cannot be used or that another
    /// shortcut already has (`taken` lists those, e.g. the music overlay's and the bookmark key).
    pub fn tidy(&mut self, taken: &[String]) {
        self.default.loading.tidy(true);
        self.default.ingame.tidy(false);
        for name in ["ranked", "normal", "aram", "other"] {
            if let Some(profile) = self.slot_mut(name).and_then(Option::as_mut) {
                profile.loading.tidy(true);
                profile.ingame.tidy(false);
            }
        }
        for key in [&mut self.key_show, &mut self.key_interact] {
            if !key.is_empty() && (hotkey::parse(key).is_none() || taken.contains(key)) {
                key.clear();
            }
        }
        if self.key_show == self.key_interact {
            self.key_interact.clear();
        }
    }

    /// Settings saved before the loading screen could be split: its one big panel hid the champion cards, so a
    /// loading stage that was never placed by hand (no saved place) becomes the split, card look strips. One that
    /// was dragged somewhere keeps its panel and its place.
    fn migrate(&mut self, from: u64) {
        let mut stages: Vec<&mut Stage> = vec![&mut self.default.loading];
        for profile in [&mut self.ranked, &mut self.normal, &mut self.aram, &mut self.other].into_iter().flatten() {
            stages.push(&mut profile.loading);
        }
        for stage in stages {
            if from < 2 && stage.layout == "combined" && stage.positions.is_empty() {
                stage.layout = "split".into();
                if stage.style == "table" || stage.style == "rows" {
                    stage.style = "cards".into();
                }
            }
            if from < 4 {
                // Places set against "your team on the top row" belong to a rule the game does not follow.
                for key in ["allies", "enemies", "cards-allies", "cards-enemies"] {
                    stage.positions.remove(key);
                }
            }
            if from < 3 {
                // The cards were a guess before the game's own screen was measured: the saved sizes of that guess
                // go, and so do the per card places that were set against it.
                let old = Card { dx: 0.0, dy: 0.0, width: 11.4, gap: 1.1, row_gap: 3.4, ..Card::default() };
                if stage.card == old {
                    stage.card = Card::default();
                }
                stage.positions.remove("cards-allies");
                stage.positions.remove("cards-enemies");
            }
        }
    }

    /// Reads the saved file. The first version (one flat set of options) becomes the default profile's
    /// in-game stage; the loading screen starts with its own defaults.
    pub fn from_json(bytes: &[u8]) -> Self {
        let Ok(value) = serde_json::from_slice::<Value>(bytes) else { return Self::default() };
        if value.get("default").is_some() {
            let from = value.get("version").and_then(Value::as_u64).unwrap_or(0);
            let mut prefs: Self = serde_json::from_value(value).unwrap_or_default();
            if from < u64::from(VERSION) {
                prefs.migrate(from);
            }
            prefs.version = VERSION;
            return prefs;
        }
        let flag = |name: &str, fallback: bool| value.get(name).and_then(Value::as_bool).unwrap_or(fallback);
        let text = |name: &str, fallback: &str| value.get(name).and_then(Value::as_str).unwrap_or(fallback).to_owned();
        let number = |name: &str, fallback: u64| value.get(name).and_then(Value::as_u64).unwrap_or(fallback);
        let mut stage = Stage::ingame();
        stage.style = if text("layout", "compact") == "table" { "table" } else { "rows" }.into();
        stage.opacity = number("opacity", 90).min(255) as u8;
        stage.scale = number("scale", 100).min(255) as u8;
        stage.teams = text("teams", "both");
        stage.columns = ["champion", "name"].map(String::from).to_vec();
        for (flag_name, column) in [("showRanks", "rank"), ("showMastery", "mastery"), ("showKda", "kda"), ("showCs", "cs"), ("showItems", "items")] {
            if flag(flag_name, true) {
                stage.columns.push(column.into());
            }
        }
        stage.sections = Vec::new();
        for (flag_name, section) in [("showTotals", "totals"), ("showDamage", "damage")] {
            if flag(flag_name, true) {
                stage.sections.push(section.into());
            }
        }
        stage.sections.insert(0, "clock".into());
        Self {
            enabled: flag("enabled", false),
            key_show: text("keyShow", "Shift+F11"),
            key_interact: text("keyInteract", "Shift+F12"),
            hold: flag("hold", false),
            look_up: true,
            default: Profile { loading: Stage::loading(), ingame: stage },
            ..Self::default()
        }
    }
}

/// Which profile a match uses, from its queue and game mode (custom games count by their mode).
pub fn profile_key(queue_id: i64, game_mode: &str) -> &'static str {
    use crate::recorder::queues;
    match queues::group(queue_id, "") {
        "ranked_solo" | "ranked_flex" => "ranked",
        "normal" => "normal",
        "aram" | "aram_mayhem" => "aram",
        // Custom games, Practice Tool and the like: by what is played.
        _ => match game_mode.to_ascii_uppercase().as_str() {
            "ARAM" | "KIWI" => "aram",
            "CLASSIC" => "normal",
            _ => "other",
        },
    }
}

/// The game's area on the screen: x, y, width, height in pixels.
pub type Area = (i32, i32, i32, i32);

/// Where a panel's top-left corner goes: its saved place, else the default for that panel, always inside the area.
/// `panel` is the window (`all`, `allies`, `enemies`); `saved` is the place saved under `Stage::place_key`.
pub fn place(area: Area, size: (i32, i32), saved: Option<Pos>, panel: &str, stage: &Stage, loading: bool) -> (i32, i32) {
    let (ax, ay, aw, ah) = area;
    let (width, height) = size;
    let (x, y) = match saved {
        Some(pos) => (ax + (pos.x * aw as f32).round() as i32, ay + (pos.y * ah as f32).round() as i32),
        None => {
            let (x, y) = default_place((aw, ah), size, panel, stage, loading);
            (ax + x, ay + y)
        }
    };
    (x.clamp(ax, (ax + aw - width).max(ax)), y.clamp(ay, (ay + ah - height).max(ay)))
}

/// The default top-left corner of a panel, from the area's corner. In game: the sides or the top middle. On the
/// loading screen: outside the champion cards, a team's panel above or below its own row, a combined panel in the
/// free band under the cards when it fits, else the one above them, else the bottom edge.
pub fn default_place(area: (i32, i32), size: (i32, i32), panel: &str, stage: &Stage, loading: bool) -> (i32, i32) {
    let (aw, ah) = area;
    let (width, height) = size;
    if !loading {
        return match panel {
            "allies" => (aw / 100, ah * 9 / 100),
            "enemies" => (aw - width - aw / 100, ah * 9 / 100),
            _ => ((aw - width) / 2, ah * 7 / 100),
        };
    }
    let rows = card_rows(aw, ah, &stage.card);
    let margin = (f64::from(ah) * 0.0222).round();
    let gap = (f64::from(ah) * 0.0074).round();
    let (w, h) = (f64::from(width), f64::from(height));
    let (x, y) = if stage.layout != "combined" && (panel == "allies" || panel == "enemies") {
        let (row, other) = if panel == "allies" { (rows.allies, rows.enemies) } else { (rows.enemies, rows.allies) };
        let card = &stage.card;
        let y = if stage.layout == "cards" {
            match if panel == "allies" { card.anchor_allies } else { card.anchor_enemies } {
                Anchor::Above => row.y - h - gap,
                Anchor::Below => row.y + row.h + gap,
                Anchor::Top => row.y + row.h * CARD_ORNAMENT,
                Anchor::Bottom => row.y + row.h * CARD_NAME_TOP - h,
            }
        } else if row.y <= other.y {
            row.y - h - gap
        } else {
            row.y + row.h + gap
        };
        let x = if stage.layout == "cards" { row.x } else { row.x + (row.w - w) / 2.0 };
        (x, y)
    } else {
        let top = rows.allies.y.min(rows.enemies.y);
        let end = (rows.allies.y + rows.allies.h).max(rows.enemies.y + rows.enemies.h);
        let y = if end + gap + h <= f64::from(ah) - margin {
            end + gap
        } else if top - gap - h >= margin {
            top - gap - h
        } else {
            f64::from(ah) - margin - h
        };
        ((f64::from(aw) - w) / 2.0, y)
    };
    (x.round() as i32, y.round() as i32)
}

/// A corner as the fractions to save.
pub fn fraction(area: Area, corner: (i32, i32)) -> Pos {
    let (ax, ay, aw, ah) = area;
    Pos {
        x: (((corner.0 - ax) as f32) / aw.max(1) as f32).clamp(0.0, 1.0),
        y: (((corner.1 - ay) as f32) / ah.max(1) as f32).clamp(0.0, 1.0),
    }
}
