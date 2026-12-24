<div align="center">

<img src="assets/icon.png" width="88" alt="League Companion icon" />

# League Companion

All your League of Legends and Teamfight Tactics accounts in one window: one-click login, live ranks, and now a full profile for every account with stats, owned champions and skins, and what the collection is worth.

[![Latest release](https://img.shields.io/github/v/release/PourquoiPasMoi/LeagueAccounts?label=download&color=c8aa6e)](https://github.com/PourquoiPasMoi/LeagueAccounts/releases/latest)
![Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0ac8b9)
[![License: MIT](https://img.shields.io/badge/license-MIT-b47dff)](LICENSE)

<img src="docs/screenshots/main.png" alt="Main screen with ranked accounts, the signed-in account highlighted and the total value of all accounts" width="960" />

</div>

## Where this comes from

This project is a fork of [League Accounts by Tariolle](https://github.com/Tariolle/LeagueAccounts). The account manager itself is their work: the Riot Client login, OP.GG rank tracking, ban detection, Credential Manager storage, the League client look and the six translations. If you only need a fast account switcher, their version is excellent and you should go star it.

This fork, now called League Companion, adds a profile page for each account and a few things I wanted on top: knowing which account is signed in, finding which account owns a skin, and adding up what all those skins cost.

## What's new in this fork

### A profile for every account

Double-click a card (or press Enter, or use Profile in the card menu) and the account opens full screen. The page also opens by itself after you log in.

<img src="docs/screenshots/profile-overview.png" alt="Account overview with ranked cards, rank history and recent games" width="960" />

The overview shows Solo/Duo, Flex and TFT ranks with wins, losses and win rate, a rank history chart, and your recent games. Hover any point on the chart to read the exact rank, LP and the change since the previous point. Zoom from all games down to the last week (buttons or Ctrl + scroll) to see each division; the zoom is remembered.

<img src="docs/screenshots/rank-history.png" alt="Rank history chart with the hover readout" width="960" />

### Stats that grow over time

The Stats tab works from a game archive that fills up on its own. Every rank refresh saves the last games listed on the account's OP.GG page, so accounts you never open still get data. Each login through the app adds up to 50 games with full detail from the League client: damage, gold, vision, wards, kill participation, share of team damage, role and multikills. Up to 3,000 games are kept per account.

<img src="docs/screenshots/profile-stats.png" alt="Stats tab with averages and the performance trend chart" width="960" />

You can filter by queue (Solo/Duo, Flex, Normal, ARAM, Arena) and by the last 20, last 50 or all games. The page shows win rate, KDA, kill participation, CS, gold, damage and vision per minute, average game length and OP Score. The trend chart plots one bar per game with a five-game average; switch it between KDA, CS, damage, gold and vision, and hover a bar to see that game.

<img src="docs/screenshots/profile-stats-more.png" alt="Champion performance, recent form, personal records, roles, streaks and days of the week" width="960" />

Below that: performance per champion, your recent form, personal records (most kills, best KDA, most damage, best CS per minute and more), roles, streaks and multikills, and how you do on each day of the week.

### Champions and skins you own

The Champions tab lists every champion the account owns, with mastery and skin count. Search by champion or skin name, sort by mastery, skins or name, and click a champion to see only the skins that account owns, with their RP price and chromas.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/profile-champions.png" alt="Owned champions" /></td>
    <td width="50%"><img src="docs/screenshots/profile-skins.png" alt="Owned skins of one champion with prices" /></td>
  </tr>
</table>

### What each account is worth

The Value tab adds up the RP price of every owned skin and converts it to euros. You set the rate in Settings (125 RP per euro by default). Prestige, reward and event skins were never sold for RP, so they are counted separately and left out of the total. Each card on the main screen shows its account's value, and the sidebar shows the total for all accounts.

<img src="docs/screenshots/profile-value.png" alt="Value tab with the skin total and the breakdown by champion" width="960" />

### Skin finder

Want to play a specific skin? Open Skins in the toolbar, type part of the name, and you get every account that owns it, with a Log in button next to each.

<img src="docs/screenshots/skin-finder.png" alt="Skin finder showing which accounts own Star Guardian skins" width="960" />

### The same game settings on every account

League replaces your settings and keybinds with each account's cloud copy when you sign in. A common fix is to make `Config\PersistedSettings.json` read-only so every account keeps the same setup, but then changing anything means unlocking the file, editing it, and locking it again.

Game settings in the sidebar does that for you. It shows your hotkeys as keycaps (click one and press the new key; duplicate keys turn red), sound sliders with mute buttons, and every interface, game, voice and accessibility option laid out like the in-game Options menu (health bar names, last hit assist, cooldown display, camera lock mode, WASD movement, combat text, map skins and more), plus a searchable list of every value in the file. Searching finds the real switch, not the raw 1 or 0. Every game setting label is shown in the app's language with League's own wording, taken from the game's translations. Apply backs up the file, writes your changes, mirrors them into `game.cfg` and `input.ini`, and locks the file again. Undo last apply puts the previous version back. A Client section holds the League client's own options (low spec mode, close client during game, ability tooltips, window size, client sound and music) with a lock of their own.

The Video tab sets what League otherwise only lets you change in game: resolution (from your monitor's list), window mode, vertical sync, character, environment and effects quality, shadows and anti-aliasing. These live only in this PC's `game.cfg`, and they have their own lock: while locked, League cannot change them, not even from the in-game menu.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/game-settings.png" alt="Game settings page with hotkeys" /></td>
    <td width="50%"><img src="docs/screenshots/game-settings-sound.png" alt="Game settings page with sound sliders" /></td>
  </tr>
</table>

### Game recorder

Off by default. Turn it on in Settings › Recorder and every League game is recorded from champ select to the end, with nothing to press, like Medal.

<img src="docs/screenshots/recorder-library.png" alt="Recordings library with games grouped by game mode, champion banners, results and K/D/A" width="960" />

<img src="docs/screenshots/recorder-viewer.png" alt="A recording opened in the viewer: key moments on the timeline and in a side list, sound waves for game, microphone and Discord, and a clip range set around a kill" width="960" />

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/recorder-sound.png" alt="Volume per sound up to 500 percent" /><br /><sub>Volume per sound, up to 500 %. Saved clips use the same levels.</sub></td>
    <td width="50%"><img src="docs/screenshots/recorder-clips.png" alt="Clips tab with Discord versions and other clips" /><br /><sub>Clips, with Discord versions under 9.5 MB.</sub></td>
  </tr>
</table>

<img src="docs/screenshots/recorder-scoreboard.png" alt="End-of-game scoreboard under the video" width="960" />

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/recorder-overview.png" alt="Gold advantage graph with the hover readout, kills over time and the kill map" /><br /><sub>Gold advantage, kills over time and the kill map. Click a time to watch it.</sub></td>
    <td width="50%"><img src="docs/screenshots/recorder-graphs.png" alt="Graphs tab comparing damage for all ten players" /><br /><sub>Compare any stats for all ten players.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/recorder-runes.png" alt="Runes tab with each rune's end-of-game numbers" /><br /><sub>Every player's runes with their numbers.</sub></td>
    <td><img src="docs/screenshots/recorder-settings.png" alt="Recorder settings" /><br /><sub>Recorder settings: quality, sounds, microphone test, disk limit.</sub></td>
  </tr>
</table>

- Every game mode gets its proper name (Ranked Solo/Duo, Ranked Flex, Ranked 5s, Normal Draft, Swiftplay, ARAM, ARAM: Mayhem, Arena, Clash, Classic Rift and more). The library has Games and Clips tabs, champion banners on each card, and can filter or group games by mode, newest or oldest first. Hover a card for its delete button, or use Select to tick several recordings and delete them at once. Cards are edged in teal for a win and red for a loss. Clips are grouped into Discord versions and other clips, and any clip can be turned into a Discord version (under 9.5 MB) in one click. Right-click a key moment to set a clip around it (6 s before, 4 s after), adjust it and save. Rename any recording with the pencil next to its title. Under the timeline, sound waves show game sound, microphone and Discord separately (follow the zoom, click to jump, hide with one button), so moments where everyone talks are easy to find. The mouse wheel zooms the timeline, each sound strip can be resized, and a clip in progress can be cancelled. Connect Discord channels in Settings › Discord with one button: Discord's own page opens in your browser, you pick a server and a channel and press Authorize, and the app keeps that channel (as many as you like, rename any time; adding a webhook address by hand is still there under Advanced). Then post a clip with a message to one or several channels at once, or press Copy clip and paste the file into any Discord chat with Ctrl+V. Each clip remembers where it was posted: the card shows the channels and the clip's page lists every post with its date. After a successful post the app asks whether to delete the clip from your PC.
- The mouse pointer is recorded, so you can see where you clicked and aimed (switch it off in Settings › Recorder).
- Change the recordings folder at any time: the app offers to move every recording, clip and their data to the new folder (copied, checked, then removed from the old one), in the background. "Bring in recordings from another folder" does the same for an older folder.
- Champ select is part of the video: recording starts when a match is found and moves from the League client into the game with a short, smooth transition, all in one file. If the match is declined or someone dodges, nothing is kept. Prefer games only? Turn off Record champ select in Settings › Recorder.
- After the game, the video goes back to the end-of-game screen with the same transition, so the talk after the match is kept. It stops when you leave that screen (Play again, lobby) or after 10 minutes. Turn off Record after the game to skip it.
- Smaller files: on graphics cards with an AV1 encoder (NVIDIA RTX 40 or newer, AMD RX 7000 or newer, Intel Arc / Core Ultra) choose AV1 in Settings › Recorder for about a third less space at the same picture; other cards keep H.264, which plays everywhere. Variable bitrate gives fights up to twice the bitrate and calm moments less, at the same average size.
- Save space: convert recordings you already have to AV1 on the graphics card, all of them or only the ones you tick with Select › Make smaller. It runs in the background with progress and time left, waits while a game is recorded or a recording plays, and replaces a file only when the smaller copy is complete. Moments, sound tracks, clips and game stats stay as they are.
- Game modes (Settings › Game modes): choose which modes are recorded (for example only Ranked), how long each mode's recordings are kept (from 6 hours to 30 days, or until the disk limit), and their priority: when the disk limit is reached, games of the least important mode are deleted first, oldest first. Clips are never deleted automatically.
- Recordings are saved per account: `<folder>\<account>\Games\` for full games and `<folder>\<account>\Clips\` for clips, with readable names such as `2026-11-13 21-40 Ahri Ranked Solo Win.mp4`. The account is the saved account signed in when the game starts (`Unknown` when none matches).
- Your key moments are marked on the timeline with their own icons: kills, deaths, assists, multikills, first blood, and the dragons, barons, heralds, grubs, towers and inhibitors you took part in, aces you finished, and the game end. Click one to jump there.
- The Recordings page plays games and clips. Pick a start and an end, or add several parts and join them, and save a named clip: Fast (instant, no re-encode), Exact (frame-exact) or Discord (re-encoded to stay under 9.5 MB).
- Save a clip in several cropped versions at once: move and resize a frame over the picture and tick Original, 9:16, 1:1, 4:5 or 16:9; each version is its own file (Discord clips too).
- Key moments only (Settings › Recorder): after a game, keep only the parts you took part in (kills, deaths, assists, objectives, bookmarks) as one recording with previous/next part buttons. A 20-minute game drops to about a quarter of its size. Time kept before and after a moment is adjustable (8 s / 4 s, 12 s before a multikill by default).
- Quality presets (Light 1080p 30 fps by default, Balanced, High, Custom), game sound only (Windows 10 2004 or later), an optional microphone and optional Discord voice chat, and a disk limit that deletes the oldest full games first and never touches clips.
- Microphone window (Settings › Recorder › Microphone and noise gate): pick the microphone, see its level live, and set a noise gate that mutes it between words so keyboard and mouse clicks are not recorded. Drag the line on the meter while you talk and type, set how long it stays open and how smoothly it fades, let it measure your typing, or listen to yourself through it. Each microphone keeps its own gate, and changes apply at once, even during a recorded game.
- Game sound, microphone and Discord are recorded on their own tracks. While watching, the volume button sets each one from 0 to 500 % in 1 % steps (handy when Discord voices are quiet), and saved clips use the same levels; each sound can also be left out of a clip.
- Clicking a recording opens it across the whole window, with a timeline you can zoom and a side list of your key moments with filters (kills, deaths, assists, objectives).
- Highlights: one click in the player saves a clip of your kills, multikills, aces and the objectives you took (or turn on Highlights after every game in Settings › Recorder). Highlight reels get their own group in the Clips tab.
- Hover the timeline to see a small picture of that moment before jumping to it.
- Bookmark key (F8 by default, set in Settings › Recorder): press it during a game to mark the last minute; after the game, Keep bookmarks saves a clip of each one and can delete the full game.
- Music track: with the music player on, Settings › Recorder can record its sound on a separate track, so you keep it in a clip or leave it out.
- Each sound strip under the timeline has its own mute button (game, microphone, Discord).
- Safe against crashes: a game is written to disk as it goes, so a crash or a power cut loses only the last moment. At the next start the recording is repaired, named and added to the library.
- Review notes: press N (or Add note) while watching to write a note at that moment. Notes show on the timeline, have their own filter, and stay with clips cut from that part.
- Search the library by champion, game mode, result, K/D/A or the text of a note.
- Slow motion and keyboard control: play from 0.25× to 2× (− and +, 0 for normal), Space to play or pause, J and L for 10 s, comma and period for one frame, Shift + arrows for the previous or next key moment, Up and Down for the volume, M to mute, F for full screen; press ? for the list. Each account in the Recordings list shows its rank crest.
- Broadcast overlay while watching: hold Tab (or turn on HUD next to full screen) to see the game like a tournament broadcast at that exact moment, in the window or in full screen. A top banner with each team's kills, gold and lead, towers, voidgrubs, every dragon by its type and the Baron buff timer; dragon and Baron timers; and all ten players by lane with level, CS, K/D/A and the gold difference of each lane. Games recorded from this version also show everyone's items and who is dead with their respawn timer. Older recordings get it too, from the League client's match history (items over time only exist for new recordings).
- Under the video, the game's end-of-game stats as in the League client: Scoreboard, Overview (gold advantage over time, kills and objectives, kill map), Stats, Graphs and Runes, with live values on hover. Click a time on the gold graph, the kill strips or the kill map to watch that moment. They are read from the League client's match history after the game and kept next to the recording. Hide them for a full-size view.
- Built for low-end PCs: the picture is captured and converted on the graphics card and encoded by its own video encoder (NVIDIA, Intel or AMD) through Windows Media Foundation, with a software fallback. Nothing extra to download.
- Capture only, the way OBS and Medal work (Windows Graphics Capture of the game window, or the whole screen). The game process is never opened, hooked, read or drawn over. Key moments come from Riot's local live game data.
- Team view (Settings › Recorder, off by default): your teammates' own League Companion recordings of the same game, side by side with yours on the same game clock. Click a view to make it big and switch players at any moment; the sound follows the view you watch. Add their `.mp4` and `.json` files from the player.

### Replays

A Replays page in the sidebar keeps a copy of every League replay after your games (on by default), so they are not lost when the League client clears them, in a `Replays` folder inside your recordings folder.

- Each replay shows both teams with champions, K/D/A, CS, gold, damage, vision and items, read from the replay file itself.
- Watch opens the replay in League (the client must be running; replays only play on the patch they were made on) and the app controls it: pause, seek, ±10 s, speed and the in-game interface.
- A replay is linked to the recording of the same game: open one from the other, and deleting the recording deletes its replay too.

### Patch notes

A Patch notes page in the sidebar shows every League of Legends patch since 2019 in the app's own look, read from Riot's public patch notes in the app's language. Notes are saved on your PC once read, so old patches open instantly and offline; the newest six download by themselves and the rest only when you ask (about 12 MB in all).

- Search across every saved patch, with typo fixes ("anie" finds Annie) and patch numbers ("26.23").
- Pick a topic (Champions, Items, Systems and modes). Under Champions, add an ability such as "Zed Q" to see only that ability's changes, newest first, with the patch and date it last changed.
- Filter by game mode (Summoner's Rift, ARAM, ARAM: Mayhem, Arena, other modes), several at once, so a search for Bard can skip his ARAM: Mayhem changes. Champion changes in modes get their own card with the champion's picture and ability icons.
- End a search with ? to ask a question, like "when was Zed R changed?" ("ultimate" and "passive" work too, in every language of the app): you get that champion's ability changes, newest first.
- A second tab lists every change made to League Companion itself.
- Create image: pick the sections and single cards you want (champions, items, modes...), watch the picture redraw live, and save it in the app's look. It is high resolution so people can zoom in and read; you choose the columns, the sharpness and the largest file size (up to 9.7 MB, so it fits Discord). PNG when it fits, otherwise the best JPEG that does. Search results can become an image too, for example every change to one champion. Images go to `Pictures\League Companion`.

### Overview of all accounts

The Overview row in the sidebar opens one window with every account: Solo/Duo LP won or lost today and over the last 7 days, games and wins, the last game, and days left before LP decay. Below it, the champions played across all accounts for the last 7 days, 30 days or everything, with win rate and KDA. Click an account to open its page. Everything comes from what the app already saved: nothing is fetched.

### Windows notifications

On by default, each with its own switch in Settings › Notifications: LP decay coming up (at 3 days, and again on the last day), a suspension that ended, and a recording saved. They are silent, also come while the app sits in the tray, and nothing is sent anywhere.

### Accounts backup

Settings › Backup writes an encrypted copy of your accounts and their passwords to a folder you choose, every day, week or month. You choose a passphrase (it is not stored); the backup opens with it on any PC. To restore, use Import and pick the backup file.

### Auto accept

Off by default (Settings › Login). When League finds a match it is accepted for you through the League client, also while the app sits in the tray. An optional wait of up to 6 seconds leaves time to decline by hand.

### Phone remote for champ select

Off by default (Settings › Phone remote). Away from the PC when the match pops? Open `http://leaguecompanion.local` (or the PC's address shown in Settings) on a phone on the same Wi-Fi.

- Accept or decline the match, ban and pick with search, lock in.
- Runes: your selected page is kept as it is (also one another app made); change it with an editor laid out like the client's, with the game's icons. Summoner spells with icons.
- Works in custom games too. In ARAM you can reroll and take a champion from the bench.
- While the setting is on, the page stays reachable on your network for as long as the app runs, so the phone can keep it open between matches. It closes when you turn the setting off or quit the app.
- A phone is paired once with a PIN shown in Settings. Everything goes through the League client; the game is never touched.

### Music player

Off by default. Turn it on in Settings › Music and a Music page appears in the sidebar.

- Make playlists from YouTube links (songs or whole playlists), import a playlist you already have on YouTube, or search for songs.
- Import a Deezer playlist or album from its link: each song is found on YouTube (same length, the artist's own upload first), songs without a close match are listed, and “Update from Deezer” adds new songs later.
- Import a Spotify playlist, album or song the same way (whole playlists, however long), or paste a plain list of songs (“Artist - Title” per line). Each playlist can get its own cover image.
- Now playing panel with the song's cover, its waveform as the seek bar, shuffle, repeat, volume and an Up next list. A small floating player keeps playing while you use the rest of the app.
- Light on your PC: the sound comes from YouTube's own player, kept tiny and hidden so YouTube sends its smallest video with it. When the window is closed to the tray it stops drawing, so only the music keeps playing.
- Download speed limit (on by default, 256 kbit/s): songs load slowly and evenly instead of in one burst, so a slow connection does not lose packets in game when a song starts, and less data is used. Change it in Settings › Music.
- Right-click the tray icon while a song is loaded for a small player with the cover, controls, volume (slider, mute, or the mouse wheel) and the moving wave. It only exists while it is open.
- Save songs as MP3: a download button beside every song and a Save as MP3 button on each playlist. The app downloads the sound and makes the MP3 itself (no other program needed), with the song's name, artist and cover in the file. Every playlist gets its own folder; pick the main folder and the quality (128, 192 or 320 kbit/s) in Settings › Music.
- Music overlay (off by default, Settings › Music): a small box with the song that plays, kept above your other apps and above games in Borderless or Windowed mode. Four designs and an opacity setting. The mouse goes through it until you press Move and click (Shift+F9); then you can drag it and use its buttons: previous, play or pause, next, volume and mute. Show or hide with Shift+F10, and set optional keys for play or pause, next, previous, volume up and volume down. It is the app's own window: nothing is drawn inside the game.

### Experimental: champ select and live game assistant

Off by default. Turn it on in Settings › Experimental. It is still under development, so expect changes and rough edges; with it off, the app is the account manager and stats described above.

- In champ select, the Builds page opens like a build board: pick the lane and, if you like, an opponent, then choose from several rune pages with the full tree, summoner spells, and items in separate sections (starting items, core build order, core final build, situational items, boots) plus the skill order, all from OP.GG's play data. A Pro builds tab shows what professional players recently played on the champion (esports.op.gg). Choices are sent to the League client at once through its own local API, with a switch each for runes, spells and the item set in Settings › Experimental. The rune page and item set are named like `LC: Ahri Mid`; your own pages are never touched. The build you picked last for each champion, lane and mode opens first next time.
- ARAM and ARAM: Mayhem are supported: no lane picker, Mayhem has no runes (none are shown or sent), and items and augments come from Mayhem data where OP.GG has it.
- Game overlay (Settings › Experimental, off by default): the ten players next to your game in the app's own windows, never drawn in the game, over Borderless or Windowed games. A panel on the loading screen and a compact one in game, with a style per match type (ranked, normal, ARAM, other), your choice of columns, one panel or your team and the enemies split, a full-screen editor with a preview and snapping guides, and a window to place it on the screen where the game runs. Show or hide it with a key. Click a summoner spell to count its cooldown. Other players' season records are read from their public OP.GG pages (switchable).
- When the game starts, the page switches to a live view of both teams: champions, ranks, team composition, K/D/A, kill participation, CS per minute, vision, items and objectives. It reads only Riot's local live game data; nothing is drawn over or injected into the game.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/champ-select.png" alt="Champ select build page with runes, spells, the build to follow, skill order and matchups" /><br /><sub>Champ select: runes, spells and a build adapted to the enemy team, applied in one click.</sub></td>
    <td width="50%"><img src="docs/screenshots/live-game.png" alt="Live game view with both teams, ranks, K/D/A, CS, vision and items" /><br /><sub>Live game: both teams with ranks, K/D/A, CS per minute, vision and items.</sub></td>
  </tr>
</table>

### Smaller changes

- Closing the window keeps the app in the system tray; quit from the tray icon's menu.
- A short feature guide is shown once and stays in Settings › Accounts and tools.
- What's new: after each update a window lists what changed, in plain words and in your language. It stays in Settings › Updates, and shows a waiting update's notes with a button to install it.
- Since v5.8.0 the account page's Overview and Stats tabs have a new layout with motion: panels come in as you scroll, bars grow, numbers count up, the rank line draws itself. In Stats, click a role to see only those games. Nothing moves when Windows is set to reduce motion.
- Settings opens on side tabs like the League client, and the sidebar lists Recordings, Game settings and Settings above the total value.
- The account that is signed in right now gets a teal frame and a Connected or Playing badge, and its Log in button is disabled.
- Since v5.0.0 the app has a new look: dark, minimal and rounded, with one blue accent (purple in TFT mode), glass menus, and soft motion. Cards lift and catch a light under the mouse, and rank crests glow in their tier color.
- Two designs since v5.29.0 (Settings › Theme › Design): Classic, the dark look with the menu in a dock, and Clean, a calm look in white or black with the pages as tabs at the top of the window. Animated backgrounds are picked on the same page, including Rift icons, a pattern of small League icons.
- League cursors since v5.32.0 (Settings › Theme › Mouse pointer): use League's current pointers or the legacy ones inside the app's window. Off by default. The pictures are read from the League installation on your PC; none ship with the app.
- Champion and skin pictures are downloaded the first time you see them and then load from disk.

## Everything from the original

- One-click login: the app opens the Riot Client, signs in and launches LoL or TFT. While it works, the account's rank emblem forms and shines with League's own rank-up animation (read from your League install), and bursts into light when the login succeeds.
- LoL and TFT ranks from OP.GG, refreshed in the background (every 30 minutes by default).
- The Friend elo filter shows which accounts can play ranked with a friend.
- Each login reads the account's League ban, and a banned account shows the time left.
- Diamond and above: the card counts down to LP decay for Solo/Duo and Flex, from Riot's own number when the League client gives it, otherwise from the date of your last ranked game in that queue.
- Passwords stay in Windows Credential Manager and never reach the interface.
- Launch with Windows, keyboard shortcuts, import and export, automatic updates, six languages and interface sizes from 80 to 200%.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/list.png" alt="Compact list view" /><br /><sub>List view for many accounts.</sub></td>
    <td width="50%"><img src="docs/screenshots/banned.png" alt="Warning before logging in to a banned account" /><br /><sub>See how long a ban lasts before you log in.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/add.png" alt="Add account panel" /><br /><sub>Add one account or paste many.</sub></td>
    <td><img src="docs/screenshots/settings.png" alt="Settings" /><br /><sub>Settings, including the RP to euro rate.</sub></td>
  </tr>
</table>

## Installation

1. Download `LeagueCompanion.exe` from the [latest release](https://github.com/PourquoiPasMoi/LeagueAccounts/releases/latest).
2. Put it in a folder of your own, such as `Documents\LeagueAccounts` (not `Program Files`, so it can update itself), and run it.
3. The exe is not code-signed. If SmartScreen says "Windows protected your PC", click More info, then Run anyway.

You need Windows 10 or 11 with [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/), which current Windows already has. Updates come from this repository's releases; you can turn them off in Settings.

Already using the original app? Close it and run this exe instead. It reads the same saved accounts from `%APPDATA%\LeagueAccounts`, so there is nothing to set up again.

## Usage

Add accounts with Add account (`Ctrl+N`): the Riot Client username, password, region and, optionally, the Riot ID (`Name#TAG`) used to look up ranks. To add many at once, paste one per line in Bulk add:

```text
username1--Player One#EUW--password1
username2--password2
```

Log in with the card's Log in button. If another account is signed in, it is signed out first, and you're warned before an open League client is closed or a match is left. For 2FA or a captcha, finish in the Riot window and the game launches once the sign-in is confirmed.

To fill an account's profile, log in to it once through the app with "Launch the game after signing in" turned on. Owned champions and skins only exist in the League client, so the app reads them while that account is signed in. If League is already open on an account, press Sync now on its page.

<details>
<summary>Keyboard shortcuts</summary>

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+V` | Log in with the selected account |
| `Enter` / double-click | Open the selected account's profile |
| `Ctrl+C` | Copy the account ID (press again for the password) |
| `↑ ↓ ← →` | Move between accounts |
| `Delete` | Delete the selected account (asks first) |
| `Ctrl+F` / `Ctrl+N` / `Ctrl+,` | Search / Add account / Settings |
| `Ctrl+R` / `F5` | Refresh ranks |
| `Ctrl+1` / `Ctrl+2` | League of Legends / TFT mode |
| Right-click | All actions |

</details>

## Privacy and security

- Passwords are stored in Windows Credential Manager (service `LeagueAccounts`), never in the app's files. The account list itself (login names, Riot IDs, notes) and Discord webhook addresses are encrypted with Windows Data Protection, so a copied file cannot be read on another PC or by another Windows user; use Export/Import to move to a new PC. Copied passwords are cleared from the clipboard after 30 seconds and kept out of clipboard history.
- Exports contain passwords in plain text. Keep them private. Backups (Settings › Backup) are encrypted with your passphrase (AES-256-GCM); without it they cannot be opened by anyone.
- The app contacts OP.GG for ranks and recent games, the Riot and League clients on `127.0.0.1`, CommunityDragon for champion and skin pictures, and GitHub for updates. There is no telemetry and no account server.
- Accounts, settings, profiles, game history, cached pictures, game settings backups and logs live in `%APPDATA%\LeagueAccounts\`. Logs hold fixed event codes only, never account data.
- Game settings only touches `PersistedSettings.json`, `game.cfg` and `input.ini` in League's Config folder, and backs the settings file up before every change.
- Recordings stay in the folder you choose (default `Videos\League Companion`) and are never uploaded. The player only serves `.mp4` files from that folder.

## Troubleshooting

| Problem | What to do |
|---|---|
| The profile says it was never synced | Log in to that account through the app with game launch on, or open League on it and press Sync now. |
| Stats only show a few games | Games build up over time: 10 or so from OP.GG per refresh, and up to 50 per login. |
| *Riot Client was not found* | Install the Riot Client, or use Settings, Login, Type into the previous window. |
| Ranks show Unavailable or *Riot ID not found* | Check the Riot ID and region; OP.GG may also be rate limiting. |
| Shown online while using [Deceive](https://github.com/molenzwiebel/Deceive) | Start Deceive first, then log in with League Accounts. |
| Anything else | Attach the newest file from Settings, Log folder to an [issue](https://github.com/PourquoiPasMoi/LeagueAccounts/issues). |

## Building from source

You need [Rust](https://rustup.rs) (MSVC toolchain), [Node.js](https://nodejs.org) 20 or newer, and the Visual Studio C++ Build Tools.

```bash
npm install
npx tauri build --no-bundle
```

The exe ends up in `target/release/LeagueCompanion.exe`. Skin prices come from Meraki Analytics' community data; `node scripts/skin-prices.mjs` refreshes them after new skins come out.

## License and disclaimer

Code under the [MIT License](LICENSE), which also covers the original work by [Tariolle](https://github.com/Tariolle/LeagueAccounts). Bundled Riot Games artwork, fonts and animations keep their original rights; see [THIRD_PARTY_ASSETS.md](THIRD_PARTY_ASSETS.md).

League Accounts isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, League of Legends and Teamfight Tactics are trademarks or registered trademarks of Riot Games, Inc. Rank data and recent games come from OP.GG, skin prices from Meraki Analytics and pictures from CommunityDragon; this project is not affiliated with any of them. Sharing accounts may be against Riot Games' Terms of Service; you are responsible for how you use this tool.
