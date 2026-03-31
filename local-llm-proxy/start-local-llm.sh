#!/usr/bin/env bash
# start-local-llm.sh
#
# Starts the MLX LM server, the Anthropic→OpenAI proxy, and claude-code
# configured to use the local LLM.
#
# Usage:
#   ./local-llm-proxy/start-local-llm.sh [options] [-- claude-code-args...]
#
# Options:
#   --model <model>       MLX model to load (e.g. mlx-community/Llama-3.2-3B-Instruct-4bit)
#   --venv <path>         Path to Python venv (default: ~/mlx-venv or first venv found)
#   --mlm-port <port>     MLX LM server port (default: 8080)
#   --proxy-port <port>   Proxy server port (default: 8899)
#   --no-mlx              Skip starting MLX LM server (assume it's already running)
#   --no-proxy            Skip starting proxy (use ANTHROPIC_BASE_URL directly)
#   --help                Show this help

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

# --- Defaults ---
MLX_MODEL="${LOCAL_LLM_MODEL:-}"
VENV_PATH="${LOCAL_LLM_VENV:-}"
MLX_PORT="${LOCAL_LLM_MLX_PORT:-8080}"
PROXY_PORT="${LOCAL_PROXY_PORT:-8899}"
START_MLX=true
START_PROXY=true
CLAUDE_ARGS=()

# --- Argument parsing ---
while [[ $# -gt 0 ]]; do
  case "$1" in
    --model)    MLX_MODEL="$2"; shift 2 ;;
    --venv)     VENV_PATH="$2"; shift 2 ;;
    --mlx-port) MLX_PORT="$2"; shift 2 ;;
    --proxy-port) PROXY_PORT="$2"; shift 2 ;;
    --no-mlx)   START_MLX=false; shift ;;
    --no-proxy) START_PROXY=false; shift ;;
    --help)
      head -25 "$0" | grep "^#" | sed 's/^# *//'
      exit 0
      ;;
    --)         shift; CLAUDE_ARGS+=("$@"); break ;;
    *)          CLAUDE_ARGS+=("$1"); shift ;;
  esac
done

# --- Find Python venv ---
find_venv() {
  # Common locations
  local candidates=(
    "$HOME/mlx-venv"
    "$HOME/.venv"
    "$HOME/venv"
    "$HOME/env"
    "$HOME/.mlx-env"
    "/opt/mlx-venv"
    "/opt/venv"
    "$REPO_DIR/.venv"
    "$REPO_DIR/venv"
  )
  for c in "${candidates[@]}"; do
    if [[ -f "$c/bin/activate" ]] && "$c/bin/python" -c "import mlx_lm" 2>/dev/null; then
      echo "$c"
      return 0
    fi
  done
  # Search more broadly
  while IFS= read -r -d '' venv; do
    local venv_dir
    venv_dir="$(dirname "$venv")/bin"
    if [[ -x "$venv_dir/python" ]] && "$venv_dir/python" -c "import mlx_lm" 2>/dev/null; then
      echo "$(dirname "$venv")"
      return 0
    fi
  done < <(find "$HOME" -maxdepth 5 -name "pyvenv.cfg" -print0 2>/dev/null)
  return 1
}

if $START_MLX; then
  if [[ -z "$VENV_PATH" ]]; then
    echo "🔍 Looking for Python venv with mlx_lm..."
    if VENV_PATH=$(find_venv); then
      echo "✅ Found venv: $VENV_PATH"
    else
      echo "❌ Could not find a Python venv with mlx_lm installed."
      echo "   Please set --venv <path> or LOCAL_LLM_VENV=<path>"
      echo "   To create one: python3 -m venv ~/mlx-venv && ~/mlx-venv/bin/pip install mlx-lm"
      exit 1
    fi
  fi

  if [[ -z "$MLX_MODEL" ]]; then
    echo "❌ No model specified. Use --model <model-name>"
    echo "   Example: --model mlx-community/Llama-3.2-3B-Instruct-4bit"
    echo ""
    echo "   Available models from mlx-community:"
    echo "     mlx-community/Llama-3.2-3B-Instruct-4bit  (fast, small)"
    echo "     mlx-community/Llama-3.1-8B-Instruct-4bit  (balanced)"
    echo "     mlx-community/Mistral-7B-Instruct-v0.3-4bit"
    echo "     mlx-community/Qwen2.5-Coder-7B-Instruct-4bit  (code-focused)"
    exit 1
  fi
fi

# --- Cleanup on exit ---
MLX_PID=""
PROXY_PID=""

cleanup() {
  echo ""
  echo "🛑 Shutting down..."
  if [[ -n "$PROXY_PID" ]] && kill -0 "$PROXY_PID" 2>/dev/null; then
    kill "$PROXY_PID" 2>/dev/null || true
    echo "   Proxy stopped (PID $PROXY_PID)"
  fi
  if [[ -n "$MLX_PID" ]] && kill -0 "$MLX_PID" 2>/dev/null; then
    kill "$MLX_PID" 2>/dev/null || true
    echo "   MLX LM server stopped (PID $MLX_PID)"
  fi
}
trap cleanup EXIT INT TERM

# --- Start MLX LM server ---
if $START_MLX; then
  echo "🚀 Starting MLX LM server..."
  echo "   Model: $MLX_MODEL"
  echo "   Port:  $MLX_PORT"
  echo "   Venv:  $VENV_PATH"
  echo ""

  # shellcheck disable=SC1091
  source "$VENV_PATH/bin/activate"

  python -m mlx_lm.server \
    --model "$MLX_MODEL" \
    --port "$MLX_PORT" \
    --host 127.0.0.1 \
    &
  MLX_PID=$!

  # Wait for MLX LM to be ready
  echo "⏳ Waiting for MLX LM server to be ready..."
  for i in $(seq 1 60); do
    if curl -sf "http://localhost:${MLX_PORT}/health" >/dev/null 2>&1 || \
       curl -sf "http://localhost:${MLX_PORT}/v1/models" >/dev/null 2>&1; then
      echo "✅ MLX LM server is ready"
      break
    fi
    if ! kill -0 "$MLX_PID" 2>/dev/null; then
      echo "❌ MLX LM server process died. Check the model name and try again."
      exit 1
    fi
    sleep 2
    if [[ $i -eq 60 ]]; then
      echo "❌ Timed out waiting for MLX LM server"
      exit 1
    fi
  done
fi

# --- Start proxy ---
if $START_PROXY; then
  echo ""
  echo "🔌 Starting Anthropic→OpenAI proxy on port $PROXY_PORT..."

  LOCAL_LLM_URL="http://localhost:${MLX_PORT}" \
  LOCAL_PROXY_PORT="$PROXY_PORT" \
  LOCAL_LLM_MODEL="${MLX_MODEL:-}" \
  node "$SCRIPT_DIR/proxy.js" &
  PROXY_PID=$!

  # Brief wait for proxy to start
  sleep 1
  if ! kill -0 "$PROXY_PID" 2>/dev/null; then
    echo "❌ Proxy failed to start"
    exit 1
  fi
  echo "✅ Proxy running (PID $PROXY_PID)"
fi

# --- Run claude ---
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "🤖 Starting claude-code with local LLM"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

export CLAUDE_CODE_USE_LOCAL_LLM=true
export ANTHROPIC_BASE_URL="http://localhost:${PROXY_PORT}"
export ANTHROPIC_API_KEY="local-llm-key"
export LOCAL_PROXY_PORT="$PROXY_PORT"
export LOCAL_LLM_MODEL="${MLX_MODEL:-local-model}"
# Disable features that require Anthropic-specific infrastructure
export DISABLE_PROMPT_CACHING=1
export CLAUDE_CODE_DISABLE_TELEMETRY=1

# Use the model name for display (can be overridden by --model flag in claude)
if [[ -n "$MLX_MODEL" ]]; then
  export ANTHROPIC_MODEL="$MLX_MODEL"
fi

# Find the claude executable
CLAUDE_BIN=""
if command -v claude &>/dev/null; then
  CLAUDE_BIN="claude"
elif [[ -f "$REPO_DIR/node_modules/.bin/claude" ]]; then
  CLAUDE_BIN="$REPO_DIR/node_modules/.bin/claude"
elif [[ -f "$HOME/.npm-global/bin/claude" ]]; then
  CLAUDE_BIN="$HOME/.npm-global/bin/claude"
fi

if [[ -z "$CLAUDE_BIN" ]]; then
  echo "⚠️  claude binary not found. Run claude-code from this environment:"
  echo ""
  echo "   export CLAUDE_CODE_USE_LOCAL_LLM=true"
  echo "   export ANTHROPIC_BASE_URL=http://localhost:${PROXY_PORT}"
  echo "   export ANTHROPIC_API_KEY=local-llm-key"
  echo "   export ANTHROPIC_MODEL='${MLX_MODEL:-local-model}'"
  echo "   export DISABLE_PROMPT_CACHING=1"
  echo "   claude ${CLAUDE_ARGS[*]:-}"
  echo ""
  echo "Proxy and MLX LM server are running. Press Ctrl+C to stop."
  wait
else
  exec "$CLAUDE_BIN" "${CLAUDE_ARGS[@]:-}"
fi
