#!/bin/zsh
set -euo pipefail
script_dir="$(cd "$(dirname "$0")" && pwd)"
cache_root="${TMPDIR:-/tmp}/geist-swift-cache"
mkdir -p "$cache_root/clang" "$cache_root/swift"
# Builds and ad-hoc signs a helper app when its source or Info.plist changed.
build_app() { # source plist app executable
  local source="$script_dir/$1" plist="$script_dir/$2" app_dir="$script_dir/../build/$3" binary="$script_dir/../build/$3/Contents/MacOS/$4"
  mkdir -p "$app_dir/Contents/MacOS"
  if [[ ! -x "$binary" || "$source" -nt "$binary" || "$plist" -nt "$app_dir/Contents/Info.plist" ]]; then
    cp "$plist" "$app_dir/Contents/Info.plist"
    CLANG_MODULE_CACHE_PATH="$cache_root/clang" SWIFT_MODULE_CACHE_PATH="$cache_root/swift" swiftc -O "$source" -o "$binary" || return 1
    codesign --force --sign - "$app_dir" >/dev/null 2>&1 || return 1
  fi
}
build_app RekordboxBridge.swift Info.plist "Geist Bridge.app" GeistBridge
binary="$script_dir/../build/Geist Bridge.app/Contents/MacOS/GeistBridge"
# --self-test and --inspect run only the Accessibility bridge.
if (( $# )); then exec "$binary" "$@"; fi

# The audio helper reports Rekordbox's speaker latency and the kicks in its output audio,
# which lock the strobe to what is heard. It is launched through LaunchServices so macOS asks
# for System Audio Recording for Geist Audio itself rather than for this terminal; it posts to
# the server, exits when this script does, and the deck display still works if it fails.
audio_binary="Geist Audio.app/Contents/MacOS/GeistAudio"
stop_audio() { pkill -f "$audio_binary" 2>/dev/null || true; }
if build_app AudioClock.swift AudioInfo.plist "Geist Audio.app" GeistAudio; then
  stop_audio
  log="${TMPDIR:-/tmp}/geist-audio.log"
  open -n -g -j --stdout "$log" --stderr "$log" "$script_dir/../build/Geist Audio.app" --args --parent $$ --port 8787 \
    || echo "GΞIST audio helper did not start; the strobe runs without speaker-latency compensation or audio lock." >&2
else
  echo "GΞIST audio helper failed to build; the strobe runs without speaker-latency compensation or audio lock." >&2
fi
trap stop_audio EXIT INT TERM
"$binary"
