# Agent CLI Invocations

Quick reference for calling peer agent CLIs non-interactively (read-only review defaults; adjust permissions/sandbox if edits are needed).

## Claude Code (`claude`)

```bash
claude -p --model claude-opus-5-5 --effort high \
  --permission-mode dontAsk --allowedTools "Read,Glob,Grep" \
  --no-session-persistence <<'EOF'
Your prompt here
EOF
```

- **Models:** `claude-opus-5-5` (Opus 5.5), or aliases `opus` / `sonnet`.
- **Effort:** `--effort low|medium|high|xhigh|max`.

## Codex (`codex`)

```bash
codex exec -m gpt-6.2-sol \
  -c model_reasoning_effort='"high"' \
  -c sandbox_mode='"read-only"' \
  -c approval_policy='"never"' \
  -o /tmp/codex_out.md - <<'EOF'
Your prompt here
EOF
```

- **Models:** `gpt-6.2-sol` (Sol 6.2); see `~/.codex/models_cache.json` for other slugs.
- **Notes:** `-c` values are parsed as TOML (quote strings like `'"high"'`); `-` reads the prompt from stdin; `-o` saves only the final answer. Use `sandbox_mode='"workspace-write"'` for edits.

## Antigravity (`agy`)

```bash
agy --model gemini-4-neon-high --mode plan -p 'Your prompt here'
```

- **Models:** Run `agy models` for current slugs (e.g. `gemini-4-neon-high`, `gemini-4-neon-xhigh`, `claude-opus-5-5-high`).
- **Flag gotcha:** `-p` consumes the immediately following token as the prompt, so put `--model` / `--mode` / `--effort` **before** `-p` (or use `-p='...'`).
- **Modes:** `--mode plan` (read-only), `accept-edits`, or `auto`.
