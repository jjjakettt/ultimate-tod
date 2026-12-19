#!/bin/bash
# Installs a build of Ultimate TOD into your own Subway Builder (macOS).
#   scripts/install-local.sh dev       Dev build (testing tools)
#   scripts/install-local.sh release   Release build (what players get)
# Only one build can be installed at a time; both share your saved TOD data.
# The first run also moves data from the old "Transit-Oriented Development" mod
# (com.local.transit-oriented-development) and switches the enabled mod over. Backups are kept.
set -euo pipefail
BUILD="${1:-dev}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GAME="$HOME/Library/Application Support/metro-maker4"
SRC="$ROOT/dist/$BUILD/ultimate-tod"
OLD_ID="com.local.transit-oriented-development"
NEW_ID="ultimate-tod"
STAMP="$(date +%Y%m%d-%H%M%S)"

if pgrep -x "Subway Builder" >/dev/null; then
  echo "Quit Subway Builder first (it rewrites its settings and mod data on exit)." >&2
  exit 1
fi
[ -f "$SRC/index.js" ] || { echo "No $BUILD build yet: run node scripts/build.js" >&2; exit 1; }

BACKUP="$GAME/ultimate-tod-backups/$STAMP"
mkdir -p "$BACKUP"
cp "$GAME/settings.json" "$BACKUP/settings.json"

# saved data: copy the old mod's data to the new id once (the old file stays where it is)
DATA="$GAME/mod-data"
if [ -f "$DATA/$OLD_ID.json" ] && [ ! -f "$DATA/$NEW_ID.json" ]; then
  cp "$DATA/$OLD_ID.json" "$DATA/$NEW_ID.json"
  echo "Copied your TOD data to the new mod id."
fi
[ -f "$DATA/$NEW_ID.json" ] && cp "$DATA/$NEW_ID.json" "$BACKUP/$NEW_ID.json"

# the old mod folder moves into the backup so it can't run alongside the new one
if [ -d "$GAME/mods/transit-oriented-development" ]; then
  mv "$GAME/mods/transit-oriented-development" "$BACKUP/old-mod-transit-oriented-development"
  echo "Moved the old mod folder into $BACKUP"
fi

rm -rf "$GAME/mods/$NEW_ID"
mkdir -p "$GAME/mods/$NEW_ID"
cp "$SRC/index.js" "$SRC/manifest.json" "$GAME/mods/$NEW_ID/"

# enabled mods: swap the old id for the new one (or add it)
python3 - "$GAME/settings.json" "$OLD_ID" "$NEW_ID" <<'PY'
import json, sys
path, old, new = sys.argv[1:]
with open(path) as f:
    s = json.load(f)
mods = [m for m in s.get("enabledMods", []) if m not in (old, new)]
mods.append(new)
s["enabledMods"] = mods
with open(path, "w") as f:
    json.dump(s, f, indent=2)
print("Enabled mods:", ", ".join(mods))
PY
echo "Installed the $BUILD build ($(python3 -c "import json;print(json.load(open('$SRC/manifest.json'))['version'])")). Backups: $BACKUP"
