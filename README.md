# tidyfs

**AI-powered, Git-like reversible file organizer & cloud sync harness.**

`tidyfs` separates **intelligence** from **execution**: AI agents and rule engines only propose structured change plans against a local shadow snapshot; a deterministic Go + SQLite Harness validates, previews (`diff`), rate-limits, applies, and guarantees one-command rollback (`undo`).

## Key Ideas

- **Plan → Diff → Apply → Undo**: Review every rename, move, NFO creation, or duplicate quarantine before touching a single real file.
- **Zero Hard Deletes**: Duplicates and unwanted files are moved to `/.tidyfs_trash/<tx_id>/` and can be restored anytime until you explicitly run `tidyfs gc`.
- **Rule-First + AI Escalation**: Standard files are handled deterministically (0 tokens); messy folders, anime/movie packs, and paired subtitles are resolved by an OpenAI-compatible LLM with tool verification.
- **Unified Storage VFS**: Built for both local drives and cloud storage (115 Cloud, S3/R2, WebDAV).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Quick Start (Milestone 1)

```bash
# Build
go build -o tidyfs ./cmd/tidyfs

# 0. (Optional) Generate a customizable 0-token tidyfs.yaml rule file
./tidyfs init /path/to/messy-folder

# 1. Scan a directory into the local shadow DB (add --sha1 for exact dedup)
./tidyfs scan /path/to/messy-folder --sha1

# 2. Generate a plan (auto-loads tidyfs.yaml if present, or use --pack media|general)
./tidyfs plan /path/to/messy-folder

# 3. Inspect the diff
./tidyfs diff <tx_id>

# 4. Apply safely
./tidyfs apply <tx_id>

# 5. Inspect history or roll back completely
./tidyfs log
./tidyfs undo <tx_id>
```
