#!/bin/bash
# Build fnOS's app.tgz + manifest package layout.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd -P)"
WORK="$(mktemp -d "$ROOT/.build-fpk.XXXXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT
SRC="$WORK/package"
APP="$WORK/app"
mkdir -p "$SRC" "$APP" "$ROOT/dist"

meta() { sed -nE "s/^$1[[:space:]]*=[[:space:]]*//p" "$ROOT/manifest" | tr -d ' \r'; }
VERSION="$(meta version)"
APPNAME="$(meta appname)"
PLATFORM="$(meta platform)"
cp -r "$ROOT/cmd" "$ROOT/config" "$ROOT/wizard" "$SRC/"
cp "$ROOT/ICON.PNG" "$ROOT/ICON_256.PNG" "$ROOT/manifest" "$SRC/"
cp -r "$ROOT/ui" "$ROOT/mcp" "$ROOT/templates" "$APP/"
mkdir -p "$APP/server"
cp "$ROOT/server/fnlxc.py" "$ROOT/server/host_environment.py" "$ROOT/server/fnlxc_server" "$APP/server/"
printf '%s\n' "$VERSION" > "$APP/.version"

find "$APP" "$SRC" -type d -exec chmod 755 {} +
find "$APP" "$SRC" -type f -exec chmod 644 {} +
chmod 755 "$SRC"/cmd/* "$APP/server/fnlxc_server" "$APP/templates/lxc-local"
( cd "$APP" && tar --owner=0 --group=0 -czf "$SRC/app.tgz" .version * )
checksum="$(md5sum "$SRC/app.tgz" | cut -d' ' -f1)"
sed -i "s|^checksum.*|checksum = $checksum|" "$SRC/manifest"

out="$ROOT/dist/$APPNAME-$PLATFORM-$VERSION.fpk"
( cd "$SRC" && tar --owner=0 --group=0 -czf "$WORK/package.fpk" * )
mv -f -- "$WORK/package.fpk" "$out"
printf 'Built %s (%s bytes); app.tgz MD5: %s\n' "$out" "$(stat -c%s "$out")" "$checksum"
