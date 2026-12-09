#!/bin/sh
set -eu
SOURCE="$(dirname "$(readlink -f "$0")")"
: "${HOME:?HOME is not set}"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
TARGET="$HOME/.local/opt/absentmotion"
BIN="$HOME/.local/bin"
DESKTOP="$DATA/applications/absentmotion.desktop"
ICON="$DATA/icons/hicolor/256x256/apps/absentmotion.png"
MIME="$DATA/mime/packages/absentmotion.xml"

refresh() {
    if command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q "$DATA/applications" 2>/dev/null || true; fi
    if command -v update-mime-database >/dev/null 2>&1; then update-mime-database "$DATA/mime" >/dev/null 2>&1 || true; fi
    if command -v gtk-update-icon-cache >/dev/null 2>&1; then gtk-update-icon-cache -q -t "$DATA/icons/hicolor" >/dev/null 2>&1 || true; fi
}

case "${1:-}" in
    --uninstall)
        rm -rf "$TARGET" "${XDG_CACHE_HOME:-$HOME/.cache}/absentmotion"
        rm -f "$DESKTOP" "$ICON" "$MIME"
        if [ -L "$BIN/absentmotion" ]; then rm -f "$BIN/absentmotion"; fi
        refresh
        echo "LeleMotion was removed. Your projects stay in ${XDG_DATA_HOME:-$HOME/.local/share}/absentmotion."
        exit 0
        ;;
    "") ;;
    *)
        echo "usage: $0 [--uninstall]" >&2
        exit 2
        ;;
esac

if [ ! -x "$SOURCE/bin/LeleMotion" ]; then
    echo "Run install.sh from the unpacked LeleMotion folder." >&2
    exit 1
fi
case "$TARGET" in
    *[\"\`\$\\%]*)
        echo "Your home folder path has a character a menu entry cannot hold. Start LeleMotion with $SOURCE/bin/lelemotion.sh instead." >&2
        exit 1
        ;;
esac

if [ "$SOURCE" != "$TARGET" ]; then
    mkdir -p "$(dirname "$TARGET")"
    rm -rf "$TARGET.new"
    cp -a "$SOURCE" "$TARGET.new"
    rm -rf "$TARGET"
    mv "$TARGET.new" "$TARGET"
fi
chmod 755 "$TARGET/bin/LeleMotion" "$TARGET/bin/lelemotion.sh" "$TARGET/install.sh"

mkdir -p "$(dirname "$DESKTOP")" "$(dirname "$ICON")" "$(dirname "$MIME")" "$BIN"
cp "$TARGET/lib/LeleMotion.png" "$ICON"
cat > "$DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=LeleMotion
Comment=Video and motion graphics editor
Exec="$TARGET/bin/lelemotion.sh" %F
Icon=$ICON
Categories=AudioVideo;Video;
MimeType=application/x-absentmotion-project;
StartupWMClass=app-absentmotion-pc-MainKt
Terminal=false
EOF
cat > "$MIME" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/x-absentmotion-project">
    <comment>LeleMotion project</comment>
    <glob pattern="*.absproj"/>
    <glob pattern="*.amproj"/>
  </mime-type>
</mime-info>
EOF
ln -sf "$TARGET/bin/lelemotion.sh" "$BIN/absentmotion"
refresh

echo "LeleMotion is installed in $TARGET."
echo "Start it from your app menu, or run: $BIN/absentmotion"
echo "Remove it with: $TARGET/install.sh --uninstall"
