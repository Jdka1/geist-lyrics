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
- Lyrics are retrieved from the free LRCLIB service and cached in memory.
- Two-deck model: lyrics for both populated decks are fetched before either becomes active. The view switches on `activeDeck`.
- Timing interpolates the bridge's observed position using tempo between reports. Cue, loop and beat-jump behavior still needs live testing.
- A Swift Accessibility bridge with an initial parser based on Rekordbox 7.3.0's two-deck horizontal layout.

## Run

Requires macOS, Node.js 20 or later, Xcode command-line tools, and network access for LRCLIB. No `npm install` is needed.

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

The optional intense strobe follows the detected BPM, but its beat phase is estimated from track time; the actual Rekordbox beat grid is not available to the bridge, so it may not align with the music. It stops when the deck is paused or the state becomes stale, and is disabled under reduced-motion settings.

## Deliberate exclusions

There is no attempt to read Spotify's private cache, decrypt streamed audio, or pretend Spotify's public playback API knows what Rekordbox is doing. LRCLIB also does not guarantee a timed lyric for every track; unavailable entries show a clear no-lyrics state.
