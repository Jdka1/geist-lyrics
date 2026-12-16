# GΞIST Lyrics

## Project

Local macOS Rekordbox lyrics display. `server.mjs` serves `public/` on loopback and proxies LRCLIB; `bridge/RekordboxBridge.swift` reads Rekordbox's Accessibility tree and `state-ingest.mjs` forwards deck state to the server. No Spotify playback API is used. The generated `build/` app is ignored by Git.

## Start and demonstrate

From the repository root, start `npm start` and `npm run bridge` in separate retained processes. Check `http://127.0.0.1:8787/api/health` and `/events` for fresh deck state. Open the display at `http://127.0.0.1:8787/` in a normal browser window; do not request fullscreen unless asked. Open Rekordbox in Performance mode, use the 2Deck Horizontal layout, load a track, and press its Play/Pause control. Verify the deck's elapsed time and the server's position advance. Do not interrupt an existing set to load or play a track without an appropriate request.

The bridge needs macOS Accessibility permission for `build/Geist Bridge.app`. The script builds and signs it locally when necessary. If no state arrives, check bridge process output, permission, Rekordbox's layout, and whether its window exposes deck fields. Browser automation may be blocked by an origin permission; respect that block and ask the user to open the local URL if necessary. The bridge is read-only in normal operation.

## Limitations

The Accessibility parser targets Rekordbox 7.3.0's two-deck horizontal layout. When both decks play it retains the previous active deck and does not reliably determine which is audible. Cue, loop, transition and timing reliability require further testing. LRCLIB usually gives line-level timings; the single-word mode estimates timing within each line. Do not describe it as word-accurate. Local files can be force-aligned (`alignment.mjs`, `align/word_align.py`, optional venv from `npm run setup-align`); only words that survive the jitter check count as measured. Streamed tracks expose no audio: they get published word timings or vocal-guided estimates from Rekordbox's PVDI data (`vocal-timing.mjs`), never alignment. Recording identity comes from ANLZ `.2EX` PPTH via duration/BPM matching in `beatgrid.mjs`; ambiguous matches are not used.

## Development

No package installation is required; Node 20+ and macOS Xcode command-line tools are needed. Run `node --check public/app.js`, `node --check server.mjs`, `node --check alignment.mjs`, `node --check vocal-timing.mjs`, `bridge/run-bridge.sh --self-test`, and `git diff --check` when relevant. Preserve user changes and don't commit generated binaries, credentials, private library data, aligned timing caches (`config/word-timings/`), or diagnostic captures. Alignment jobs use CPU and GPU: avoid batch runs while a set is playing. Keep lyrics readable and animations smooth, and respect reduced-motion settings.

Display choices include low-density lyrics, estimated word timing, motion styles, and high-contrast party themes. Avoid fast strobe effects and preserve the reduced-motion override.
