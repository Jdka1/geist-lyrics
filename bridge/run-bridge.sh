#!/bin/zsh
set -euo pipefail
script_dir="$(cd "$(dirname "$0")" && pwd)"
app_dir="$script_dir/../build/Geist Bridge.app"
binary="$app_dir/Contents/MacOS/GeistBridge"
cache_root="${TMPDIR:-/tmp}/geist-swift-cache"
mkdir -p "$cache_root/clang" "$cache_root/swift" "$app_dir/Contents/MacOS"
if [[ ! -x "$binary" || "$script_dir/RekordboxBridge.swift" -nt "$binary" || "$script_dir/Info.plist" -nt "$app_dir/Contents/Info.plist" ]]; then
  cp "$script_dir/Info.plist" "$app_dir/Contents/Info.plist"
  CLANG_MODULE_CACHE_PATH="$cache_root/clang" SWIFT_MODULE_CACHE_PATH="$cache_root/swift" \
    swiftc "$script_dir/RekordboxBridge.swift" -o "$binary"
  codesign --force --sign - "$app_dir" >/dev/null 2>&1
fi
exec "$binary" "$@"
