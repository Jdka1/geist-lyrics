# GΞIST Lyrics

A local, fullscreen lyrics display for Rekordbox DJ sets. It is deliberately split into two processes:

```
Rekordbox UI → read-only macOS bridge → localhost state API/SSE → TV browser
                                      ↘ LRCLIB proxy/cache
```

No Spotify API is used. It has not been established that Spotify's playback API exposes Rekordbox's deck state, and this project does not depend on it.

## Current MVP

- Fullscreen, black-background karaoke display; press `f` for browser fullscreen.
- Local-only Node server on `127.0.0.1:8787`, an SSE feed, and a state endpoint.
- Lyrics are retrieved from the free LRCLIB service and cached in memory; word timings also come from the AMLL database, NetEase and QQ Music (see below). Local files whose Rekordbox artist is empty and whose title reads "Song - Artist" are looked up as that song and artist.
- Two-deck model: lyrics for both populated decks are fetched before either becomes active. The view switches on `activeDeck`.
- Timing interpolates the bridge's observed position using tempo between reports. Cue, loop and beat-jump behavior still needs live testing.
- A Swift Accessibility bridge with an initial parser based on Rekordbox 7.3.0's two-deck horizontal layout.

## Run

Requires macOS, Node.js 20 or later, Xcode command-line tools, and network access for LRCLIB. Run `npm install` before starting Geist.

```sh
cd geist-lyrics
npm start
```

In a second terminal, run the bridge:

```sh
npm run bridge
```

Enable **Geist Bridge** under System Settings → Privacy & Security → Accessibility when prompted. The generated app is at `build/Geist Bridge.app`. Open the display:

```sh
open http://127.0.0.1:8787
```

Use that browser window on the projector, then press `f`. Select **Display** to change colors and typefaces. For a simulated visual test without Rekordbox, use `npm run demo` instead of `npm start` and do not run the bridge.

## Recording timings for 1 word mode

**A few words** uses the same two timing sources as 1 word mode (recording timings or estimated), but shows short phrases. Each line is split into chunks of up to four words: faster passages get more words per chunk and slower ones fewer. Chunks break at punctuation and long pauses, never span two lines, avoid ending on words like “the” or “to”, and don't leave a single word on its own.

**1 word (recording timings)** displays each word from its onset until the next word begins. The first word remains visible before its onset, and the last word stays visible after it is sung. It never silently falls back to estimates. Geist identifies the exact recording on the deck from Rekordbox's analysis files (`USBANLZ/*/ANLZ0000.2EX` names the file path or streaming track ID) and uses, in order:

1. **Reviewed timings** from `config/word-timings/` (below).
2. **Timings measured from the local audio file.** When the deck's recording is a local file, the server runs `align/word_align.py` in the background (one job at a time, `nice 15`): Demucs separates the vocal stem and the MMS forced aligner places each published lyric line's words on it. Each word is re-aligned after scrambling the published line times; only words that land on the same frames are treated as measured. The rest are interpolated between measured neighbours and marked estimated, and an alignment with under 30% measured words is rejected (for example, LRCLIB lyrics that are not what this version sings). Times include the file's encoder delay, because Rekordbox's clock counts it. Results are cached in `config/word-timings/aligned/`. Alignment typically takes about 30–40 s on an M2 Pro, so a track loaded a minute before it plays is ready in time. Install the optional aligner once with `npm run setup-align` (about 600 MB of packages and 1.3 GB of models in `build/` and `~/.cache/torch`); set `GEIST_ALIGN=off` to disable it.
3. **AMLL TTML database word timings** ([amll-ttml-db](https://github.com/amll-dev/amll-ttml-db), CC0): hand-made syllable timings, matched by Spotify ID or by title and artists confirmed against the release duration on NetEase. The index is cached in `build/amll/`.
4. **NetEase Cloud Music word timings (YRC)**, matched by exact title, a shared artist and a release duration within 2 s.
5. **LRCLIB word timings**, including alternate records with matching duration.
6. **QQ Music word timings (QRC)**, matched like NetEase. QRC is encrypted with a fixed public key; `qq.mjs` decrypts it locally.

If Rekordbox's vocal detection shows that a published timeline (3–6) is offset from this recording as a whole, Geist shifts it.

Streamed tracks (Spotify, TIDAL, Beatport, SoundCloud) cannot be aligned: Rekordbox does not expose their audio and Geist does not capture or decrypt it. For them, only published word timings count as recording timings.

**1 word (estimated)** uses Rekordbox's vocal detection (the `PVDI` tag, a 0–4 vocal level every 46 ms computed from the exact recording, streams included) when the track is identified unambiguously. Line starts are moved to vocal onsets, and words are spread over the frames where vocals are present instead of over the whole gap to the next line. Without that data, it divides each line evenly until the next line.

Evaluation on 32 local tracks that also have LRCLIB word timings (December 2026): 2 alignments were rejected because LRCLIB's lyrics were not what the recording sings. In the other 30, a median of 80% of words (55–97%) were measured. Compared with those measured word starts, evenly divided estimates had a median error of 340 ms, vocal-guided estimates 272 ms, and LRCLIB word timings 225 ms (190 ms after offset correction). Spectrogram checks on several tracks put measured words on vocal onsets where LRCLIB timings were offset by up to about 1 s. On 20 aligned local tracks, NetEase word starts had a median error of 145 ms and QQ Music 233 ms; both had one track whose timings belonged to a different edit (about 7.5 s off). The reference is the aligner itself, not hand-annotated ground truth, so these figures compare methods rather than prove absolute accuracy. Errors remain likely with held notes, ad-libs, overlapping voices, and lyrics that differ from the recording.

To add reviewed timings by hand:

1. Start with the same audio file you load into Rekordbox. Use the lyrics as sung, including repeats and any lead ad-libs you want to show. An aligner can produce a draft from the audio and lyrics. For example, [turbo-lyrics](https://github.com/LoggeL/turbo-lyrics) accepts a reference LRC and a vocal stem with the original recording's time origin: `turbo-lyrics vocals.wav --reference song.lrc -o song.json`.
2. Review the draft against the original audio. Correct early and late starts and ends, fill in omitted words, and resolve overlapping voices into the single lyric stream you want to show. Keep the JSON in WhisperX format, with `segments[].words[]` entries containing `word`, `start`, and `end`. Times are seconds from the start of the file. For example:

   ```json
   {"segments":[{"text":"Look up","words":[
     {"word":"Look","start":2.480,"end":2.680},
     {"word":"up","start":2.760,"end":3.120}
   ]}]}
   ```

3. Put the reviewed JSON in `config/word-timings/`. In that directory, create `tracks.json` with an entry for each recording. Use the exact title and artist shown in Rekordbox and the track's original duration in milliseconds.

   ```json
   [{"artist":"Example Artist","title":"Example Track","durationMs":198400,"file":"song.json"}]
   ```

4. Refresh the display and select **1 word (recording timings)**. Geist accepts a single match within 300 ms of the reported duration. If versions have the same title, artist and nearly the same length, give them distinct titles in Rekordbox so Geist can distinguish them.

Reviewed timestamps resolve where words occur in the recording. Live display timing still depends on the Rekordbox Accessibility readings, interpolation, and screen and audio latency. The bridge reads elapsed time in tenths of a second and polls about four times per second. The display intersects successive readings into a deck clock: in recorded live sessions it was within about 20 ms (median) of the best fit to Rekordbox's readings, where extrapolating the latest reading lagged by about 90 ms. After a cue or jump, the display shows the old position until the next reading, about 0.3 s. This does not measure the latency between Rekordbox's clock and the speakers. Check sync on the screen and speakers you'll use for the set, especially after cues, loops and deck changes.

## Bridge contract

Run the server first. The companion prints one JSON line each time it has a valid state:

```json
{
  "activeDeck":"A",
  "decks":{
    "A":{"artist":"Artist","title":"Track","positionMs":48120,"durationMs":230000,"tempo":1.04,"playing":true},
    "B":{"artist":"Artist 2","title":"Next Track","positionMs":0,"durationMs":180000,"tempo":1,"playing":false}
  }
}
```

`npm run bridge` compiles and starts `bridge/RekordboxBridge.swift`, then pipes its state to the server. The bridge requires Accessibility permission and does not send control events to Rekordbox.

To capture the actual exposed labels for calibration (with Rekordbox Performance mode visible and tracks loaded), run `bridge/run-bridge.sh --inspect`. It exits after printing read-only AX records including roles, labels, values and help. These records can contain track and library information. The permission must apply to the actual process launching the bridge; granting permission to a different application may not authorize it.

## Investigation result and recommended next step

On this Mac, Rekordbox is installed at `/Applications/rekordbox 7/rekordbox.app`, version **7.3.0.0379** (`com.pioneerdj.rekordboxdj`). The bundle contains no `.sdef` AppleScript definition, so native scripting is not an option. Rekordbox's database/play-history integrations are delayed and lack live deck transport state, so they cannot meet karaoke sync requirements.

The Accessibility tree was inspected with a Spotify track playing on deck 1. Its title, artist, elapsed and remaining time (tenths of a second), original BPM, and adjusted BPM are exposed and have been read by the bridge. Playing is inferred from movement of the elapsed time. When both decks move, it retains the previous deck: it does not yet know which is audible, and sync-master status alone is not a reliable substitute for mixer state. Cue, loop and deck transition behavior still require live verification. Interruptions in deck updates have been observed and are still being investigated.

The optional strobe and the Mosaic lightning effect follow Rekordbox's analysed beat grid (`/api/beatgrid`) on the smoothed deck clock. When no grid is found they estimate beat phase from BPM, and the settings panel says so. Both stop when the deck is paused or the state becomes stale, and are disabled under reduced-motion settings.

## Pixel wall and Mosaic lightning

**Pixel wall** (Display → Pixel wall) turns the whole screen into a grid of square LED pixels. The lyric text is lit pixel by pixel within that grid. `public/pixel-wall.js` draws the current line (or the current word, in word modes) into a hidden canvas exactly one cell per grid pixel, using the selected typeface, size and letter case. Cells the text covers light up; the rest stay dim. A faint halo surrounds the letters. The next line is drawn smaller and dimmer. You can set pixel size (4–24 px) and lyric color (blue/magenta/red sweep, theme accent, white). The DOM lyrics remain for layout and screen readers but are made transparent.

**Mosaic lightning** (Party effect) lights 7×7-pixel panels on each beat in jagged bolts, spreading bursts or horizontal sweeps. Each panel fades over about half a second, with occasional white sparkles. It draws into the same grid when Pixel wall is on and behind normal lyrics when it is off. It pulses at most once per beat over part of the screen, never as a full-screen strobe. Strobe sync also adjusts its timing. It also runs during long instrumental breaks (`public/instrumental.js`, `body[data-break=on]`).

## Deliberate exclusions

There is no attempt to read Spotify's private cache, decrypt streamed audio, or pretend Spotify's public playback API knows what Rekordbox is doing. LRCLIB also does not guarantee a timed lyric for every track; unavailable entries show a clear no-lyrics state.
