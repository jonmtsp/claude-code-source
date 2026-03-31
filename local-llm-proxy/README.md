# Local LLM Support for claude-code

Run claude-code against a local MLX LM (or any OpenAI-compatible) server instead of the Anthropic API.

## How it works

```
claude-code  →  Anthropic Messages API
                      ↓
              [local-llm-proxy/proxy.js]   (translates format)
                      ↓
              MLX LM server (:8080)        (runs the model)
```

The proxy translates:
- Anthropic `/v1/messages` → OpenAI `/v1/chat/completions`
- Tool use blocks ↔ OpenAI function calls
- Anthropic SSE streaming ↔ OpenAI streaming chunks

## Quick start

### 1. Install MLX LM (macOS with Apple Silicon)

```bash
python3 -m venv ~/mlx-venv
~/mlx-venv/bin/pip install mlx-lm
```

### 2. Start everything

```bash
./local-llm-proxy/start-local-llm.sh \
  --model mlx-community/Llama-3.2-3B-Instruct-4bit \
  --venv ~/mlx-venv
```

This will:
1. Activate the venv and start `mlx_lm.server` on port 8080
2. Start the Anthropic→OpenAI proxy on port 8899
3. Launch `claude` with the right environment variables

### 3. Or start components separately

**Terminal 1 – MLX LM server:**
```bash
source ~/mlx-venv/bin/activate
python -m mlx_lm.server \
  --model mlx-community/Llama-3.2-3B-Instruct-4bit \
  --port 8080 --host 127.0.0.1
```

**Terminal 2 – Proxy:**
```bash
LOCAL_LLM_MODEL=mlx-community/Llama-3.2-3B-Instruct-4bit \
LOCAL_LLM_URL=http://localhost:8080 \
node local-llm-proxy/proxy.js
```

**Terminal 3 – claude-code:**
```bash
source local-llm-proxy/.env.local.example
claude
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `CLAUDE_CODE_USE_LOCAL_LLM` | — | Set to `1` / `true` to enable local mode |
| `ANTHROPIC_BASE_URL` | `http://localhost:8899` | Proxy URL |
| `ANTHROPIC_MODEL` | — | Model name passed to MLX LM |
| `LOCAL_LLM_MODEL` | — | Override model name at proxy level |
| `LOCAL_PROXY_PORT` | `8899` | Proxy listen port |
| `LOCAL_LLM_URL` | `http://localhost:8080` | MLX LM server base URL |
| `LOCAL_LLM_VENV` | auto-detected | Python venv path |
| `DISABLE_PROMPT_CACHING` | — | Set to `1` to disable (recommended) |

## Supported MLX models

Any model from [mlx-community](https://huggingface.co/mlx-community) will work.
Good starting points:

| Model | Size | Notes |
|---|---|---|
| `mlx-community/Llama-3.2-3B-Instruct-4bit` | ~2 GB | Fastest, smallest |
| `mlx-community/Llama-3.1-8B-Instruct-4bit` | ~5 GB | Good balance |
| `mlx-community/Qwen2.5-Coder-7B-Instruct-4bit` | ~5 GB | Code-optimised |
| `mlx-community/Mistral-7B-Instruct-v0.3-4bit` | ~5 GB | General purpose |

## Notes

- Tool use (bash, file editing, etc.) is fully translated but results depend on the local model's instruction-following quality
- Prompt caching is disabled (not supported by local models)
- Cost tracking will show $0 since local inference has no API cost
- Thinking/extended reasoning features are not supported
