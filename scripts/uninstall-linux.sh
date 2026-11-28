#!/bin/sh
# Removes Glide installed by install-linux.sh.
#   sh scripts/uninstall-linux.sh              app, launcher, menu entry, shortcuts and data
#   sh scripts/uninstall-linux.sh --keep-data  keep settings, clipboard history, shelf and todos
set -eu

KEEP=0
for a in "$@"; do [ "$a" = "--keep-data" ] && KEEP=1; done
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"

pkill -f "$DATA/glide/glide" 2>/dev/null || true
sleep 0.5

rm -rf "$DATA/glide"
rm -f "$HOME/.local/bin/glide" "$DATA/applications/glide.desktop" "$DATA/icons/hicolor/256x256/apps/glide.png"
rm -f "$CONFIG/autostart/glide.desktop"
rm -f "${XDG_RUNTIME_DIR:-/tmp}/glide-$(id -u).ctl"

# GNOME keyboard shortcuts Glide added (custom keybindings named glide-*)
if command -v gsettings >/dev/null 2>&1; then
  KEY=org.gnome.settings-daemon.plugins.media-keys
  LIST=$(gsettings get $KEY custom-keybindings 2>/dev/null || echo "@as []")
  for k in toggle clipboard; do
    P="/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/glide-$k/"
    gsettings reset-recursively "$KEY.custom-keybinding:$P" 2>/dev/null || true
    LIST=$(printf '%s' "$LIST" | sed "s#, '$P'##; s#'$P', ##; s#'$P'##")
  done
  case "$LIST" in "[]") LIST="@as []";; esac
  gsettings set $KEY custom-keybindings "$LIST" 2>/dev/null || true
fi

if [ "$KEEP" = 0 ]; then rm -rf "$CONFIG/Glide"; echo "✓ Glide and its data removed"; else echo "✓ Glide removed (data kept in $CONFIG/Glide)"; fi
