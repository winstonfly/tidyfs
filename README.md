# tidyfs

**AI-powered, Git-like reversible file organizer, fuzzy finder & MCP harness with a Claude Code-style interactive CLI.**

`tidyfs` separates **intelligence** from **execution**: declarative `tidyfs.yaml` rules (0 tokens) and optional AI agents propose structured change plans against a local SQLite shadow snapshot; a deterministic TypeScript + Node SQLite Harness validates, previews (`diff`), streams live per-op progress, applies safely with zero hard-deletes, and guarantees one-command rollback (`undo`).

## Highlights

- **Claude Code-style Interactive TUI (`Ink`)**: Run `tidyfs ~/Downloads` for a rich terminal experience — Tool Call tree (`● Scan` / `● Plan` / `● Apply`), live progress bar + spinner, arrow-key approval menu, `Space` per-op toggle, inline plan refinement (`r`), and `/` slash-command autocomplete.
- **0-Token Declarative Rules & AI Distillation (`/distill`)**: Use AI once to distill natural-language preferences (or an approved Plan) into a validated `tidyfs.yaml`, then run forever at **0 tokens**.
- **Git-like Safety (`Plan → Diff → Apply → Undo`)**: Zero hard deletes. Duplicates and unwanted files move to `/.tidyfs_trash/<tx_id>/` and can be restored anytime via `tidyfs undo <tx_id>`.
- **Instant Fuzzy `find` (<2ms)**: Subsequence abbreviations (`znc102` → `Zinora-Client-1.0.2`), typo tolerance (`zinroa` → `Zinora`), multi-word queries, and `--dups` SHA1 duplicate detection.
- **Built-in MCP Server (`tidyfs mcp`)**: Let Claude Desktop, Cursor, or Claude Code safely search and organize your files through the reversible Harness.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design and [docs/DRIVER_PROTOCOL.md](docs/DRIVER_PROTOCOL.md) to build third-party storage driver plugins in any language (Go, Rust, Python, Node).

## Quick Start

```bash
pnpm install
pnpm build

# Mode A: Launch Claude Code-style interactive terminal UI
node dist/index.js ~/Downloads

# Mode B: Scriptable CLI subcommands
node dist/index.js init ~/Downloads --template mac-downloads
node dist/index.js scan ~/Downloads --sha1
node dist/index.js plan ~/Downloads
node dist/index.js find zinroa
node dist/index.js distill ~/Downloads "Put planning docs in /Work" --write
node dist/index.js sync /local/movies 115://0 --organize media
node dist/index.js watch ~/Downloads
node dist/index.js apply <tx_id>
node dist/index.js log
node dist/index.js undo <tx_id>
```

## MCP Server Integration (Claude Desktop / Cursor / Claude Code)

Expose `tidyfs_scan`, `tidyfs_find`, `tidyfs_plan`, `tidyfs_apply`, `tidyfs_undo`, and `tidyfs_distill` over stdio:

```json
{
  "mcpServers": {
    "tidyfs": {
      "command": "node",
      "args": ["/path/to/tidyfs/dist/index.js", "mcp"]
    }
  }
}
```

## Optional LLM, TMDB & Cloud Storage Configuration

`tidyfs` works **100% offline at 0 tokens** by default. Set environment variables only for features you enable:

```bash
# OpenAI-compatible LLM (optional, for AI escalation & /distill)
export OPENAI_API_KEY="sk-..."
export TIDYFS_LLM_BASE_URL="https://api.openai.com/v1"
export TIDYFS_LLM_MODEL="gpt-4o-mini"

# TMDB metadata verification for media pack (optional, supports v3 key or v4 Bearer token)
export TMDB_API_KEY="..."

# 115 Cloud OpenAPI (for 115://cid sync & rapid upload)
export TIDYFS_115_TOKEN="..."

# S3 / Cloudflare R2 / MinIO (for s3://bucket/prefix)
export TIDYFS_S3_ENDPOINT="https://<account>.r2.cloudflarestorage.com"
export TIDYFS_S3_ACCESS_KEY="..."
export TIDYFS_S3_SECRET_KEY="..."
```
