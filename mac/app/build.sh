#!/bin/bash
# Builds mac/build/Switchboard.app: the menu-bar app plus the Node agent it runs.
#   ./build.sh            build and ad-hoc sign
#   ./build.sh --install  also copy the app to ~/Applications
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
agent="$here/../agent"
out="$here/../build"
app="$out/Switchboard.app"

# The agent's one dependency (playwright-core) travels inside the app.
if [ ! -d "$agent/node_modules/playwright-core" ]; then
  (cd "$agent" && npm install --omit=dev)
fi

cd "$here"
swift build -c release
bin="$(swift build -c release --show-bin-path)/Switchboard"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/agent"
cp "$bin" "$app/Contents/MacOS/Switchboard"
cp "$here/Info.plist" "$app/Contents/Info.plist"
cp "$here/AppIcon.icns" "$app/Contents/Resources/AppIcon.icns"
rsync -a --exclude test --exclude dev --exclude .gitignore \
  "$agent/src" "$agent/package.json" "$agent/node_modules" "$app/Contents/Resources/agent/"

# A named identity keeps the same signature across builds, so macOS asks for Keychain access only once.
codesign --force --deep --sign "${SIGN_ID:--}" "$app"
codesign --verify --deep --strict "$app"
echo "Built $app"

if [ "${1:-}" = "--install" ]; then
  mkdir -p "$HOME/Applications"
  rm -rf "$HOME/Applications/Switchboard.app"
  cp -R "$app" "$HOME/Applications/Switchboard.app"
  echo "Installed ~/Applications/Switchboard.app"
fi
