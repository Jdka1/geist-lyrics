
# GΞIST Lyrics

A real-time lyrics visualizer for Rekordbox DJ sets. Built for projecting synchronized lyrics onto screens and walls while mixing.

## Features

- Automatically fetches lyrics for tracks loaded in Rekordbox.
- Line-by-line, phrase-by-phrase, and word-by-word display modes.
- Customizable fonts, colors, LED pixel effects, and beat-synced visuals.
- Supports local and streamed tracks.
- Runs locally in your browser. No Spotify API required.

## Getting started

Requires macOS, Node.js 20+, Xcode command-line tools, and Rekordbox.

```bash
git clone https://github.com/Jdka1/geist-lyrics.git
cd geist-lyrics
npm install
npm start
```

In a second terminal:

```bash
npm run bridge
```

Grant Geist Bridge Accessibility permissions in macOS when prompted. Allow Geist Audio under System Audio Recording so beat effects can lock to Rekordbox’s audio.

Open http://localhost:8787, move the window to your projector or external display, and press `F` for fullscreen.

To try the visuals without Rekordbox, run `npm run demo` instead.

## How it works

A lightweight Swift bridge reads track information, playback position, and tempo from Rekordbox through the macOS Accessibility API.

A local Node.js server fetches lyrics from LRCLIB and other lyric databases, synchronizes them with playback, and streams updates to the browser.

For local audio files, optional AI-powered vocal separation and forced alignment provide more precise word timings.

```bash
npm run setup-align
```

## Limitations

- Currently tested on macOS with Rekordbox 7.3.0.
- Word-level timing depends on available lyrics and recording data.
- Streamed audio cannot be directly aligned.
- Deck switching, loops, and cue synchronization are still being refined.

Built for my own DJ sets. Shared for anyone who wants to experiment with it.
