#!/usr/bin/env bash
# Sets up Smart Context on a Mac and keeps it running in the background.
#
#   ./tools/install-macos.sh                   # Claude Code in the terminal, and Codex
#   ./tools/install-macos.sh --desktop         # also the Claude desktop app (advanced)
#   ./tools/install-macos.sh --with-dashboard  # also install & start LLM Usage Dash (:4700)
#   ./tools/install-macos.sh --uninstall       # stop it and remove the background jobs
#
# Needs Homebrew. It installs Ollama and uv if missing, picks a local model that
# fits this Mac's memory, installs Smart Context, and registers launchd jobs that
# start it at login and restart it if it stops. It does NOT edit your Claude or
# Codex settings: it prints the lines to add.
#
# Status: written for macOS on Apple Silicon. Not yet tested on a real Mac.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
AGENTS="$HOME/Library/LaunchAgents"
PROXY_LABEL="dev.smartcontext.proxy"
INTERCEPT_LABEL="dev.smartcontext.intercept"
DASHBOARD_LABEL="dev.smartcontext.dashboard"
DATA="$HOME/.smartcontext"
DOMAIN="gui/$(id -u)"

unload() { launchctl bootout "$DOMAIN/$1" 2>/dev/null || true; }

if [[ "${1:-}" == "--uninstall" ]]; then
  for label in "$PROXY_LABEL" "$INTERCEPT_LABEL" "$DASHBOARD_LABEL"; do
    unload "$label"
    rm -f "$AGENTS/$label.plist"
  done
  echo "Smart Context stopped and removed from login items."
  echo "Remove the lines you added to ~/.claude/settings.json and ~/.codex/config.toml."
  echo "Your saved data is in $DATA (delete it if you no longer need it)."
  exit 0
fi

DESKTOP=0
WITH_DASHBOARD=0
for arg in "$@"; do
  case "$arg" in
    --desktop) DESKTOP=1 ;;
    --with-dashboard) WITH_DASHBOARD=1 ;;
  esac
done

command -v brew >/dev/null || { echo "Install Homebrew first: https://brew.sh"; exit 1; }
command -v ollama >/dev/null || brew install ollama
command -v uv >/dev/null || brew install uv
brew services start ollama >/dev/null

# Pick a model by unified memory. The model must fit alongside everything else
# you run, so these leave plenty of headroom.
MEM_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
if [[ -n "${SMARTCONTEXT_LOCAL_MODEL:-}" ]]; then MODEL="$SMARTCONTEXT_LOCAL_MODEL"
elif (( MEM_GB >= 36 )); then MODEL="qwen3.8:27b"
else MODEL="gemma4:12b"
fi
echo "This Mac has ${MEM_GB} GB of memory; using local model $MODEL."
echo "Downloading it (this can take a while the first time)..."
ollama pull "$MODEL"

echo "Installing Smart Context..."
cd "$REPO"
uv venv --quiet
uv pip install --quiet -e ".[mcp]"
mkdir -p "$DATA" "$AGENTS"
UV="$(command -v uv)"

write_plist() {  # label, log file, then the smart-context arguments
  local label="$1" log="$2"; shift 2
  local args=""
  for a in "$UV" run --no-sync --directory "$REPO" smart-context "$@"; do
    args+="    <string>$a</string>"$'\n'
  done
  cat > "$AGENTS/$label.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
$args  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>SMARTCONTEXT_MODE</key><string>prune</string>
    <key>SMARTCONTEXT_LOCAL_MODEL</key><string>$MODEL</string>
    <key>SMARTCONTEXT_MIN_BLOCK_CHARS</key><string>1800</string>
    <key>SMARTCONTEXT_TRIM_TOOLS</key><string>false</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DATA/$log</string>
  <key>StandardErrorPath</key><string>$DATA/$log</string>
</dict>
</plist>
PLIST
  unload "$label"
  launchctl bootstrap "$DOMAIN" "$AGENTS/$label.plist"
}

write_plist "$PROXY_LABEL" server.log serve
if (( DESKTOP )); then
  CA="$(uv run --no-sync smart-context intercept --init)"
  write_plist "$INTERCEPT_LABEL" intercept.log -v intercept
fi

if (( WITH_DASHBOARD )); then
  command -v npm >/dev/null || { echo "Install Node.js/npm to build LLM Usage Dash."; exit 1; }
  echo "Building LLM Usage Dash..."
  (cd "$REPO/dashboard/server" && npm install --silent)
  (cd "$REPO/dashboard/client" && npm install --silent && npm run build)
  NODE_BIN="$(command -v node)"
  cat > "$AGENTS/$DASHBOARD_LABEL.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$DASHBOARD_LABEL</string>
  <key>WorkingDirectory</key><string>$REPO/dashboard/server</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$REPO/dashboard/server/src/index.js</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DATA/dashboard.log</string>
  <key>StandardErrorPath</key><string>$DATA/dashboard.log</string>
</dict>
</plist>
PLIST
  unload "$DASHBOARD_LABEL"
  launchctl bootstrap "$DOMAIN" "$AGENTS/$DASHBOARD_LABEL.plist"
fi

echo "Waiting for Smart Context to start..."
for _ in $(seq 1 30); do
  curl -fs http://127.0.0.1:4711/_smartcontext/health >/dev/null && break
  sleep 1
done
if ! curl -fs http://127.0.0.1:4711/_smartcontext/health >/dev/null; then
  echo "Smart Context did not start. See $DATA/server.log"; exit 1
fi
echo "Smart Context is running and will start at every login."
echo
echo "== Next: connect your tools =="
echo
echo "1. Add this to ~/.claude/settings.json (keep anything already there):"
echo
if (( DESKTOP )); then
cat <<JSON
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711",
    "HTTPS_PROXY": "http://127.0.0.1:4712",
    "NO_PROXY": "localhost,127.0.0.1,::1",
    "NODE_EXTRA_CA_CERTS": "$CA"
  }
JSON
else
cat <<JSON
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4711"
  }
JSON
fi
echo
echo "2. Let Claude fetch trimmed text back when it needs it:"
echo
echo "  claude mcp add --scope user smart-context -- \"$UV\" run --no-sync --directory \"$REPO\" smart-context mcp"
echo
echo "3. Codex (optional): see \"Connect Codex\" in README.md."
echo
echo "Then restart Claude Code. Watch it work at http://127.0.0.1:4711/dashboard"
if (( WITH_DASHBOARD )); then
  echo "Full LLM Usage Dash is running at http://localhost:4700"
fi
