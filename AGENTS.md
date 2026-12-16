# GΞIST Lyrics

## Project

Local macOS Rekordbox lyrics display. `server.mjs` serves `public/` on loopback and proxies LRCLIB; `bridge/RekordboxBridge.swift` reads Rekordbox's Accessibility tree and `state-ingest.mjs` forwards deck state to the server. No Spotify playback API is used. The generated `build/` app is ignored by Git.

## Start and demonstrate

From the repository root, start `npm start` and `npm run bridge` in separate retained processes. Check `http://127.0.0.1:8787/api/health` and `/events` for fresh deck state. Open the display at `http://127.0.0.1:8787/` in a normal browser window; do not request fullscreen unless asked. Open Rekordbox in Performance mode, use the 2Deck Horizontal layout, load a track, and press its Play/Pause control. Verify the deck's elapsed time and the server's position advance. Do not interrupt an existing set to load or play a track without an appropriate request.

The bridge needs macOS Accessibility permission for `build/Geist Bridge.app`. The script builds and signs it locally when necessary. If no state arrives, check bridge process output, permission, Rekordbox's layout, and whether its window exposes deck fields. Browser automation may be blocked by an origin permission; respect that block and ask the user to open the local URL if necessary. The bridge is read-only in normal operation.

## Limitations

The Accessibility parser targets Rekordbox 7.3.0's two-deck horizontal layout. When both decks play it retains the previous active deck and does not reliably determine which is audible. Cue, loop, transition and timing reliability require further testing. LRCLIB usually gives line-level timings; the single-word and few-words modes estimate timing within each line. Do not describe it as word-accurate. Local files can be force-aligned (`alignment.mjs`, `align/word_align.py`, optional venv from `npm run setup-align`); only words that survive the jitter check count as measured. Streamed tracks expose no audio: they get published word timings (AMLL TTML database via `amll.mjs`, NetEase YRC via `ncm.mjs`, QQ Music QRC via `qq.mjs`, then LRCLIB) or vocal-guided estimates from Rekordbox's PVDI data (`vocal-timing.mjs`), never alignment. Recording identity comes from ANLZ `.2EX` PPTH via duration/BPM matching in `beatgrid.mjs`; ambiguous matches are not used.

## Development

No package installation is required; Node 20+ and macOS Xcode command-line tools are needed. Run `node --check public/app.js`, `node --check public/pixel-wall.js`, `node --check public/instrumental.js`, `node --check server.mjs`, `node --check alignment.mjs`, `node --check vocal-timing.mjs`, `bridge/run-bridge.sh --self-test`, and `git diff --check` when relevant. Preserve user changes and don't commit generated binaries, credentials, private library data, aligned timing caches (`config/word-timings/`), or diagnostic captures. Alignment jobs use CPU and GPU: avoid batch runs while a set is playing. Keep lyrics readable and animations smooth, and respect reduced-motion settings.

Display choices include low-density lyrics, estimated word timing, motion styles, and high-contrast party themes. Avoid fast strobe effects and preserve the reduced-motion override.

### Visual effects: lessons learned

- Before building from a reference video, extract frames (`ffmpeg -i clip.MOV -vf "fps=1,scale=270:-1,tile=8x2" sheet_%02d.jpg`, plus crops at full resolution). Describe the look back to the user before building.
- Pixel and LED looks must be a real grid, not a font. CSS `mask-image` dot patterns sized in `em` scale with each element's font size, so dots become huge in large or word modes and cannot align across elements. The working approach in `public/pixel-wall.js`: rasterize text into an offscreen canvas at grid resolution (one canvas pixel per LED), threshold the alpha, compose each cell's colour into an `ImageData`, scale it up with `imageSmoothingEnabled = false`, then erase the seams between cells with a repeating `destination-out` pattern. This draws about 30k cells per frame cheaply. Re-rasterize only when the text, font or size changes.
- Small rasterized text needs extra `letterSpacing` and a higher alpha threshold, or letters merge into blobs. Keep secondary lines at least about 9 cells tall.
- `public/pixel-wall.js` is a classic script loaded after `app.js`. It uses the top-level bindings from `app.js` (`state`, `el`, `deckTime`, `gridFor`, `lastBeat`, `baseBpm`, `strobe`). Keep those names stable or update both files.
- Beat-driven effects should detect a change of beat index on the deck clock rather than run timers. Label BPM-only fallbacks in the UI.
- Background canvases sit at `z-index:-1` inside `#stage` with `isolation:isolate`. Transparent overlays use `mix-blend-mode:screen`.
- To verify visuals without touching a live set, run a second demo server (`PORT=8788 GEIST_DEMO=1 node server.mjs`) and drive headless Chrome over CDP (`--headless=new --remote-debugging-port=…`; Node 20 needs `--experimental-websocket`). Call `setEffects(...)`, `setFont(...)` and similar via `Runtime.evaluate` after the page loads. Demo decks have no BPM, so inject `bpm` into `state.decks` to exercise beat effects. Kill both processes afterwards.

### Vocal gaps, drop animations and pixel mode

- `public/instrumental.js` sets three flags on `body`:
  - `data-silent`: no one is singing (before the first line, a gap of 6 s or more between lines, after the last line). Lyrics are off screen in every mode and appear only as the singing starts (150 ms lead), never previewed early. This applies whether or not animations are on.
  - `data-drop`: the deck is in a Rekordbox `drop` phrase (from `gridFor(track).sections`, which `beatgrid.mjs` parses from PSSI). Drop animations run, dimmed (`BEHIND_LYRICS`) behind the lyrics with a dark outline around the letters.
  - `data-break`: drop and silent together. The animations run at full strength.
- The user does not want animations in intros, build-ups, breakdowns or outros, because nothing is hype yet. Without phrase analysis there are no drop animations, and `#break-note` says so; never fall back silently. The setting is Party effects → Drop animations, on by default. Reduced motion turns the animations off.
- Read the loaded timeline from `displayedLyrics` (`lines`, `words`). `currentLyrics` is only the recording wrapper (`durationMs`, `ready`), and reading `currentLyrics.lines` was a real bug that silently disabled breaks. LRCLIB and AMLL words usually have no `end`, so a line's end is estimated from its last word's start plus 600 ms, or from the word count.
- During drops, `pixel-wall.js` runs three chunky animations from the centre outward on every beat: blob (a swelling filled blob with a wobbly edge), rings (round or square shockwaves) and spokes (a sunburst that turns each beat). It switches to a different one every 8 beats, so a drop of more than 2 bars shows at least two. The user wants chunky blocks, not thin 1-pixel streaks or literal fireworks.
- The break animations draw on a coarse grid (`BLOCK` × `BLOCK` LED pixels) into a fading glow buffer (`embers`), which leaves trails. Fronts that sweep across the screen must raise blocks to a level (`glow`, using max) rather than add to them, or the screen saturates. Clamp fade factors such as `Math.max(0, 1 - k) ** n`. A negative base with a fractional power gives NaN, which sticks in the buffer as black blocks.
- `.pixel-wall` is `display:none` unless `data-effects=mosaic`, `data-pixel=on` or `data-drop=on`. A new canvas effect needs its own display rule.
- In pixel mode (`data-pixel=on`), every effect must render inside the LED grid; do not leave CSS overlays on top. The strobe lights the whole grid in the strobe colour (hard hits draw the lyric pixels dark). Pulse and Color flash change the brightness and colour of the lyric pixels. Each Hypnotic background has a per-pixel formula in `trancePixel`, dimmed in the lyric band, with a dark outline around the letters for readability. CSS hides the strobe overlay and trance layers when pixel mode is on.
- Headless checks of drops and gaps: the live bridge overwrites `state`, so call `events.close()`, mark the deck `playing`, and replace the clock (`deckTime = () => window.fakeT`) to jump through the song. Both the lyric position and the phrase lookup use it. Then read `body.dataset.silent`, `drop` and `break` plus `#break-note`. With CDP `Runtime.evaluate`, the value is at `result.result.value`.
