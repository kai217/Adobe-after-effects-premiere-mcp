#!/bin/bash
# KAI Bridge for Copilot: one-time setup on a Mac (no admin rights needed).
#   Terminal:  curl -fsSL https://raw.githubusercontent.com/kai217/Adobe-after-effects-premiere-mcp/main/bridge/install_copilot_bridge_mac.command | bash
# What it does:
#   1. uses your Node (18+), or puts a private copy of Node in ~/.kai-node (nothing system-wide)
#   2. downloads the MCP from GitHub into ~/KAI-AE-MCP (an older copy is renamed, not deleted)
#   3. installs its packages and writes a Mac config.json
#   4. installs the KAI panel for After Effects / Illustrator if it is not there yet
#   5. puts "Start KAI Bridge.command" in ~/KAI-AE-MCP; double-click it before using Copilot
set -e
REPO="https://codeload.github.com/kai217/Adobe-after-effects-premiere-mcp/zip/refs/heads/main"
DEST="$HOME/KAI-AE-MCP"
NODEV="v22.12.0"

# 1. Node
NODE=""
if command -v node >/dev/null 2>&1; then
  MAJ="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$MAJ" -ge 18 ] && NODE="$(command -v node)"
fi
if [ -z "$NODE" ]; then
  ARCH="$(uname -m)"; [ "$ARCH" = "arm64" ] || ARCH="x64"
  ND="$HOME/.kai-node/node-$NODEV-darwin-$ARCH"
  if [ ! -x "$ND/bin/node" ]; then
    mkdir -p "$HOME/.kai-node"
    echo "Downloading Node $NODEV (private copy)..."
    curl -fsSL "https://nodejs.org/dist/$NODEV/node-$NODEV-darwin-$ARCH.tar.gz" | tar xz -C "$HOME/.kai-node"
  fi
  NODE="$ND/bin/node"
fi
NPM="$(dirname "$NODE")/npm"
export PATH="$(dirname "$NODE"):$PATH"
echo "1/5  Node: $("$NODE" -v) ($NODE)"

# 2. code
TMP="$(mktemp -d)"
curl -fsSL "$REPO" -o "$TMP/mcp.zip"
unzip -q "$TMP/mcp.zip" -d "$TMP"
SRC="$(find "$TMP" -maxdepth 1 -type d -name 'Adobe-after-effects-premiere-mcp-*' | head -1)"
if [ -e "$DEST" ]; then mv "$DEST" "$DEST.previous-$(date +%Y%m%d-%H%M%S)"; fi
mv "$SRC" "$DEST"
rm -rf "$TMP"
echo "2/5  MCP downloaded to $DEST"

# 3. packages + config
cd "$DEST"
"$NPM" install --no-audit --no-fund --omit=dev >/dev/null 2>&1 || "$NPM" install --no-audit --no-fund --omit=dev --ignore-scripts >/dev/null
printf '{\n  "workDir": "%s",\n  "mode": "panel",\n  "timeoutSec": 120\n}\n' "$HOME/KAI-AE-MCP-work" > "$DEST/config.json"
mkdir -p "$HOME/KAI-AE-MCP-work/bridge"
echo "3/5  Packages installed, config.json written"

# 4. panel (keeps an existing install, e.g. the Jobs panel)
EXT="$HOME/Library/Application Support/Adobe/CEP/extensions/com.kai.mcp.bridge"
if [ -f "$EXT/CSXS/manifest.xml" ]; then
  echo "4/5  KAI panel already installed (kept as is)"
else
  mkdir -p "$(dirname "$EXT")"; cp -R "$DEST/cep" "$EXT"
  xattr -dr com.apple.quarantine "$EXT" 2>/dev/null || true
  for v in 9 10 11 12 13 14; do defaults write "com.adobe.CSXS.$v" PlayerDebugMode 1; done
  echo "4/5  KAI panel installed (restart After Effects / Illustrator)"
fi

# 5. launcher
L="$DEST/Start KAI Bridge.command"
printf '#!/bin/bash\ncd "%s"\n"%s" bridge/kai-bridge.mjs\n' "$DEST" "$NODE" > "$L"
chmod +x "$L"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
echo "5/5  Launcher: $L"
echo
echo "Next:"
echo "  a) Double-click \"Start KAI Bridge.command\" in $DEST and leave that window open."
echo "  b) Chrome > chrome://extensions > Developer mode on > Load unpacked > $DEST/bridge/extension"
echo "  c) Open After Effects, then copilot.cloud.microsoft. The KAI Bridge panel there should turn green."
open "$DEST" 2>/dev/null || true
