#!/usr/bin/env bash
set -euo pipefail

PRESET="nvidia-free"
WITH_ANTIGRAVITY=0
PLUGIN_ONLY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preset) PRESET="$2"; shift 2 ;;
    --with-antigravity) WITH_ANTIGRAVITY=1; shift ;;
    --plugin-only) PLUGIN_ONLY=1; WITH_ANTIGRAVITY=1; shift ;;
    *) echo "Unknown arg: $1 (usage: --preset nvidia-free|ollama-4gb|ollama-8gb|custom [--with-antigravity] [--plugin-only])" >&2; exit 1 ;;
  esac
done

case "$PRESET" in
  nvidia-free) PRESET_FILE="nvidia-nim-3lane.json" ;;
  ollama-4gb)  PRESET_FILE="ollama-local-4gb.json" ;;
  ollama-8gb)  PRESET_FILE="ollama-local-8gb.json" ;;
  custom)      PRESET_FILE="openai-compatible.json" ;;
  *) echo "Invalid preset: $PRESET" >&2; exit 1 ;;
esac

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPENCODE_DIR="$HOME/.config/opencode"
OG_DIR="$HOME/.opengravity"
BACKUP_DIR="$OPENCODE_DIR/.backups/opengravity_$(date +%Y%m%d_%H%M%S)"

mkdir -p "$OPENCODE_DIR/plugins" "$OPENCODE_DIR/commands" "$OG_DIR/mcp" "$OG_DIR/bridge"

if [[ "$PLUGIN_ONLY" -eq 0 ]]; then
  for f in opencode.json AGENTS.md; do
    if [[ -f "$OPENCODE_DIR/$f" ]]; then
      mkdir -p "$BACKUP_DIR"
      cp "$OPENCODE_DIR/$f" "$BACKUP_DIR/$f"
    fi
  done
  [[ -d "$BACKUP_DIR" ]] && echo "[BACKUP] Saved previous config to $BACKUP_DIR"

  cp "$SCRIPT_DIR/plugins/opengravity-harness.ts" "$OPENCODE_DIR/plugins/opengravity-harness.ts"
  cp "$SCRIPT_DIR/prompts/AGENTS.md" "$OPENCODE_DIR/AGENTS.md"
  cp "$SCRIPT_DIR/commands/"*.md "$OPENCODE_DIR/commands/"
  cp "$SCRIPT_DIR/mcp/"*.mjs "$OG_DIR/mcp/"
  cp "$SCRIPT_DIR/bridge/opengravity_bridge.py" "$OG_DIR/bridge/opengravity_bridge.py"

  sed "s|{OPENGRAVITY_DIR}|$OG_DIR|g" "$SCRIPT_DIR/presets/$PRESET_FILE" > "$OPENCODE_DIR/opencode.json"
fi

if [[ "$WITH_ANTIGRAVITY" -eq 1 ]]; then
  AGY_PLUGIN="$HOME/.gemini/config/plugins/opengravity"
  rm -rf "$AGY_PLUGIN"
  mkdir -p "$AGY_PLUGIN"
  for item in plugin.json hooks.json mcp_config.json LICENSE README.md; do
    [[ -f "$SCRIPT_DIR/$item" ]] && cp "$SCRIPT_DIR/$item" "$AGY_PLUGIN/$item"
  done
  for dir in assets dist bridge plugins presets prompts commands skills agents; do
    [[ -d "$SCRIPT_DIR/$dir" ]] && cp -R "$SCRIPT_DIR/$dir" "$AGY_PLUGIN/$dir"
  done
  if [[ -f "$SCRIPT_DIR/rules/AGENTS.md" ]]; then
    mkdir -p "$AGY_PLUGIN/rules"
    cp "$SCRIPT_DIR/rules/AGENTS.md" "$AGY_PLUGIN/rules/AGENTS.md"
  fi
  find "$AGY_PLUGIN" -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
  echo "[ANTIGRAVITY] Installed native OpenGravity plugin -> $AGY_PLUGIN"
fi

echo "[OK] OpenGravity installed (preset: $PRESET)."
