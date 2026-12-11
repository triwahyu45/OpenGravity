#!/usr/bin/env bash
set -euo pipefail

PRESET="nvidia-free"
WITH_ANTIGRAVITY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preset) PRESET="$2"; shift 2 ;;
    --with-antigravity) WITH_ANTIGRAVITY=1; shift ;;
    *) echo "Unknown arg: $1 (usage: --preset nvidia-free|ollama-4gb|ollama-8gb|custom [--with-antigravity])" >&2; exit 1 ;;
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

if [[ "$WITH_ANTIGRAVITY" -eq 1 ]]; then
  AGY_RULES="$HOME/.gemini/config/rules"
  mkdir -p "$AGY_RULES"
  cp "$SCRIPT_DIR/rules/antigravity/opengravity-delegation.md" "$AGY_RULES/opengravity-delegation.md"
  echo "[ANTIGRAVITY] Installed delegation rule -> $AGY_RULES/opengravity-delegation.md"
fi

echo "[OK] OpenGravity installed (preset: $PRESET)."
