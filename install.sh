#!/bin/sh
# mv-build installer — POSIX-safe, idempotent.
#
# Installs the mv-build workflow into ~/.claude/workflows and writes a small
# seat config to ~/.claude/mv-build.config.json. Detects the claude CLI and its
# auth state, optionally wires the GPT-5.x (codex) and Grok seats, and prints
# exactly what to do when something is missing.
#
# It NEVER stores API keys. Keys live in your environment / keychain only; the
# config records a mode flag, not a secret.
#
# Usage:
#   ./install.sh                         interactive
#   curl -fsSL <raw-url>/install.sh | sh non-interactive-ish (uses defaults)
#
# Flags (all optional; enable non-interactive / CI use):
#   -y, --yes                assume defaults, do not prompt
#   --non-interactive        never prompt (implies -y); fail instead of asking
#   --api-key                accept ANTHROPIC_API_KEY auth instead of OAuth
#   --skip-probe             skip the live auth probe (offline / CI)
#   --codex=auto|skip        codex seat: auto-detect (default) or skip
#   --grok=xai|none          grok seat: xai (needs XAI_API_KEY at runtime) or none (default)
#   --claude-cli=NAME        override the claude CLI name/path (default: claude)
#   --codex-cli=NAME         override the codex CLI name/path (default: codex)
#   --dest=DIR               config/workflows root (default: ~/.claude)
#   -h, --help               show this help

set -eu

# ── defaults ────────────────────────────────────────────────────────────────
ASSUME_YES=0
NON_INTERACTIVE=0
AUTH_MODE=oauth          # oauth | api_key
SKIP_PROBE=0
CODEX_CHOICE=auto        # auto | skip
GROK_CHOICE=none         # xai | none
CLAUDE_CLI=claude
CODEX_CLI=codex
DEST="${HOME}/.claude"
RAW_BASE="https://raw.githubusercontent.com/saadmjamal/mv-build/main"

# ── helpers ─────────────────────────────────────────────────────────────────
say()  { printf '%s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m   %s\n' "$*"; }
warn() { printf '  \033[33mwarn\033[0m %s\n' "$*"; }
err()  { printf '  \033[31mfail\033[0m %s\n' "$*" >&2; }
hr()   { printf '%s\n' '────────────────────────────────────────────────────────'; }

usage() {
  sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

# ask NAME PROMPT DEFAULT -> echoes the answer (respects non-interactive/yes)
ask() {
  _def=$3
  if [ "$NON_INTERACTIVE" -eq 1 ] || [ "$ASSUME_YES" -eq 1 ]; then
    printf '%s' "$_def"; return 0
  fi
  printf '%s [%s]: ' "$2" "$_def" > /dev/tty
  if IFS= read -r _ans < /dev/tty && [ -n "$_ans" ]; then
    printf '%s' "$_ans"
  else
    printf '%s' "$_def"
  fi
}

# run_bounded SECONDS CMD... — use `timeout` if present, else run unbounded
run_bounded() {
  _secs=$1; shift
  if command -v timeout >/dev/null 2>&1; then
    timeout "$_secs" "$@"
  else
    "$@"
  fi
}

# ── arg parse ───────────────────────────────────────────────────────────────
for arg in "$@"; do
  case "$arg" in
    -y|--yes)          ASSUME_YES=1 ;;
    --non-interactive) NON_INTERACTIVE=1; ASSUME_YES=1 ;;
    --api-key)         AUTH_MODE=api_key ;;
    --skip-probe)      SKIP_PROBE=1 ;;
    --codex=*)         CODEX_CHOICE=${arg#*=} ;;
    --grok=*)          GROK_CHOICE=${arg#*=} ;;
    --claude-cli=*)    CLAUDE_CLI=${arg#*=} ;;
    --codex-cli=*)     CODEX_CLI=${arg#*=} ;;
    --dest=*)          DEST=${arg#*=} ;;
    -h|--help)         usage ;;
    *) err "unknown flag: $arg (try --help)"; exit 64 ;;
  esac
done

case "$CODEX_CHOICE" in auto|skip) ;; *) err "--codex must be auto|skip"; exit 64 ;; esac
case "$GROK_CHOICE"  in xai|none)  ;; *) err "--grok must be xai|none"; exit 64 ;; esac

WORKFLOWS_DIR="${DEST}/workflows"
MV_HOME="${DEST}/mv-build"
CONFIG="${DEST}/mv-build.config.json"

hr
say "mv-build installer"
hr

# ── 1. claude CLI ───────────────────────────────────────────────────────────
say "1. Claude CLI"
if command -v "$CLAUDE_CLI" >/dev/null 2>&1; then
  ok "found: $(command -v "$CLAUDE_CLI")"
else
  err "'$CLAUDE_CLI' not on PATH."
  info "Install it (official):"
  info "    curl -fsSL https://claude.com/install.sh | sh"
  info "or see https://docs.claude.com/en/docs/claude-code/setup"
  info "Then re-run this installer."
  exit 1
fi

# ── 2. auth ─────────────────────────────────────────────────────────────────
say "2. Claude auth"
if [ "$SKIP_PROBE" -eq 1 ]; then
  warn "auth probe skipped (--skip-probe); assuming $AUTH_MODE"
elif [ "$AUTH_MODE" = "api_key" ]; then
  if [ -n "${ANTHROPIC_API_KEY:-}" ]; then
    ok "ANTHROPIC_API_KEY is set (API-key mode)"
  else
    err "--api-key given but ANTHROPIC_API_KEY is not exported."
    info "    export ANTHROPIC_API_KEY=sk-ant-...    then re-run."
    exit 1
  fi
else
  info "probing a trivial completion (claude -p \"ok\" --model claude-haiku-4-5)..."
  if run_bounded 60 "$CLAUDE_CLI" -p "ok" --model claude-haiku-4-5 >/dev/null 2>&1; then
    ok "authenticated (OAuth or existing key works)"
  else
    err "auth probe failed."
    hr
    info "Fix it one of two ways:"
    info ""
    info "  A) Subscription OAuth (recommended — uses your Claude Max/Pro plan):"
    info "       claude          # launch the CLI"
    info "       /login          # sign in with your Claude subscription"
    info ""
    info "  B) API key (metered per token):"
    info "       export ANTHROPIC_API_KEY=sk-ant-..."
    info "       ./install.sh --api-key"
    hr
    if [ "$NON_INTERACTIVE" -eq 1 ]; then exit 1; fi
    _cont=$(ask cont "Continue anyway and finish install? (y/N)" "N")
    case "$_cont" in y|Y|yes|YES) warn "continuing without a verified auth" ;; *) exit 1 ;; esac
  fi
fi

# ── 3. codex seat (optional) ────────────────────────────────────────────────
say "3. GPT-5.x (codex) seat — optional cross-vendor reviewer"
CODEX_CONFIGURED=""
if [ "$CODEX_CHOICE" = "skip" ]; then
  warn "skipped (--codex=skip)"
elif command -v "$CODEX_CLI" >/dev/null 2>&1; then
  ok "found: $(command -v "$CODEX_CLI")"
  CODEX_CONFIGURED="$CODEX_CLI"
  # advisory login-state check; never fatal
  if "$CODEX_CLI" login status >/dev/null 2>&1; then
    ok "codex is logged in"
  else
    warn "codex present but may not be logged in."
    info "    $CODEX_CLI login      # ChatGPT Plus/Pro subscription OAuth"
    info "  (the seat re-checks reachability at runtime and degrades gracefully.)"
  fi
else
  warn "'$CODEX_CLI' not on PATH — the codex seat will be skipped."
  info "  To add it later: install the Codex CLI, run '$CODEX_CLI login', re-run this installer."
  info "  Without codex, the second reviewer falls back to an independent Claude pass."
fi

# ── 4. grok seat (optional) ─────────────────────────────────────────────────
say "4. Grok seat — optional second review voice (xAI)"
GROK_MODE=none
if [ "$GROK_CHOICE" = "xai" ]; then
  GROK_MODE=xai_api_key
else
  _g=$(ask grok "Enable the Grok seat via xAI API key? (y/N)" "N")
  case "$_g" in y|Y|yes|YES) GROK_MODE=xai_api_key ;; *) GROK_MODE=none ;; esac
fi
if [ "$GROK_MODE" = "xai_api_key" ]; then
  ok "grok seat enabled (mode=xai_api_key)"
  if [ -n "${XAI_API_KEY:-}" ]; then
    ok "XAI_API_KEY is set"
  else
    warn "XAI_API_KEY is not exported — the seat is enabled but will skip until you set it."
    info "    export XAI_API_KEY=xai-...    (keep it in your shell profile / keychain)"
  fi
else
  warn "grok seat disabled"
fi

# ── 5. write config + install workflow ──────────────────────────────────────
say "5. Writing config and installing the workflow"
mkdir -p "$WORKFLOWS_DIR" "$MV_HOME/runs"

# config is a plain, key-free JSON document
{
  printf '{\n'
  printf '  "version": 1,\n'
  printf '  "claude_cli": "%s",\n' "$CLAUDE_CLI"
  printf '  "auth_mode": "%s",\n' "$AUTH_MODE"
  printf '  "codex_cli": "%s",\n' "$CODEX_CONFIGURED"
  printf '  "grok": { "mode": "%s" }\n' "$GROK_MODE"
  printf '}\n'
} > "$CONFIG"
ok "wrote $CONFIG"

# install the workflow: prefer the copy next to this script; else fetch it.
SCRIPT_DIR=$(unset CDPATH; cd -- "$(dirname -- "$0")" 2>/dev/null && pwd -P || true)
SRC_WF=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/workflows/mv-build.js" ]; then
  SRC_WF="$SCRIPT_DIR/workflows/mv-build.js"
fi
if [ -n "$SRC_WF" ]; then
  cp "$SRC_WF" "$WORKFLOWS_DIR/mv-build.js"
  ok "installed workflow from $SRC_WF"
elif command -v curl >/dev/null 2>&1; then
  if curl -fsSL "$RAW_BASE/workflows/mv-build.js" -o "$WORKFLOWS_DIR/mv-build.js"; then
    ok "installed workflow from $RAW_BASE/workflows/mv-build.js"
  else
    err "could not download the workflow. Clone the repo and re-run ./install.sh."
    exit 1
  fi
else
  err "no local workflow copy and curl is unavailable. Clone the repo and re-run ./install.sh."
  exit 1
fi

# ── done ────────────────────────────────────────────────────────────────────
hr
ok "mv-build installed"
say ""
say "Config : $CONFIG"
say "Workflow: $WORKFLOWS_DIR/mv-build.js"
say "Runs    : $MV_HOME/runs   (lessons accumulate in $MV_HOME/lessons.md)"
say ""
say "Use it from a Claude Code session:"
say "    Workflow({ name: \"mv-build\", args: { task: \"...\" } })"
say ""
say "Seats: primary Claude reviewer is always on. codex=$( [ -n "$CODEX_CONFIGURED" ] && echo on || echo off), grok=$GROK_MODE."
hr
