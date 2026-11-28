#!/bin/sh
# Packages Glide and installs it for this user (no root needed):
#   ~/.local/share/glide/           the app
#   ~/.local/bin/glide              launcher (runs it on X11/XWayland)
#   ~/.local/share/applications/    menu entry; Glide adds its own autostart entry
#
#   sh scripts/install-linux.sh             install and start
#   sh scripts/install-linux.sh --sandbox   also set up Chromium's setuid sandbox helper (sudo)
#
# Chromium sandboxes its renderers with user namespaces or a setuid helper. Ubuntu 23.10+ blocks
# unprivileged user namespaces for unconfined apps and the helper must be owned by root, so
# without --sandbox Glide starts with --no-sandbox (it only ever loads its own local pages).
set -eu
cd "$(dirname "$0")/.."

SANDBOX=0
for a in "$@"; do [ "$a" = "--sandbox" ] && SANDBOX=1; done

DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
DEST="$DATA/glide"
BIN="$HOME/.local/bin"

echo "› packaging"
[ -d node_modules ] || npm ci
node scripts/package.js

echo "› stopping a running Glide"
pkill -f "$DEST/glide" 2>/dev/null || true
sleep 0.5

echo "› installing to $DEST"
rm -rf "$DEST"
mkdir -p "$DEST" "$BIN" "$DATA/applications" "$DATA/icons/hicolor/256x256/apps"
cp -a out/Glide-linux-x64/. "$DEST/"
cp assets/icon.png "$DATA/icons/hicolor/256x256/apps/glide.png"

FLAGS="--ozone-platform=x11"
if [ "$SANDBOX" = 1 ]; then
  echo "› setting up the sandbox helper (sudo)"
  sudo chown root:root "$DEST/chrome-sandbox"
  sudo chmod 4755 "$DEST/chrome-sandbox"
else
  FLAGS="$FLAGS --no-sandbox"
fi

cat > "$BIN/glide" <<EOF
#!/bin/sh
# Glide launcher: glide [--toggle | --clipboard | --open | --settings | --quit]
exec "$DEST/glide" $FLAGS "\$@"
EOF
chmod 755 "$BIN/glide"

cat > "$DATA/applications/glide.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Glide
Comment=Sidebar: clipboard history, captures, a file shelf, todo and now playing
Exec=$BIN/glide --open
Icon=glide
Terminal=false
Categories=Utility;
StartupWMClass=Glide
Actions=Clipboard;Quit;

[Desktop Action Clipboard]
Name=Search clipboard
Exec=$BIN/glide --clipboard

[Desktop Action Quit]
Name=Quit Glide
Exec=$BIN/glide --quit
EOF
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DATA/applications" >/dev/null 2>&1 || true
command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q "$DATA/icons/hicolor" >/dev/null 2>&1 || true

echo "› starting Glide"
nohup "$BIN/glide" >/dev/null 2>&1 &
echo "✓ installed. The pill is on the edge of your screen (left by default); Super+Shift+X shows or hides Glide."
case ":$PATH:" in *":$BIN:"*) ;; *) echo "  (add $BIN to your PATH to run \`glide\` from a terminal)";; esac
