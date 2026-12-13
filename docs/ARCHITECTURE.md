# tidyfs Architecture Design

> **AI-powered, Git-like reversible file organizer & cloud sync harness.**
>
> Core principle: **AI and declarative YAML rules propose structured plans; the deterministic TypeScript + SQLite Harness validates, executes with rate/safety guardrails, logs every mutation, and guarantees one-command rollback.**

---

## 1. Motivation & Core Value

Managing large personal file collections across local disks, NAS, 115 Cloud, and S3/WebDAV suffers from three chronic pain points:

1. **Fragile regex-based organizers**: Traditional tools (TMM, MoviePilot, ad-hoc scripts) break on messy filenames, multi-season anime packs, bundled subtitles, BDMV folders, or mixed personal downloads.
2. **Fear of irreversible damage**: Users hesitate to let scripts or AI agents mutate thousands of files directly on local drives or cloud storage because a single mistake is catastrophic and hard to undo.
3. **Opaque, slow cloud transfers**: Tools like `rclone` lack persistent resumable queues, bottleneck observability, rapid-upload pipelines (e.g., 115 SHA1 + 128KB instant upload), and adaptive anti-risk throttling.

`tidyfs` solves this by combining:
- **Deterministic Harness (TypeScript + Node native `node:sqlite`)**: Shadow FS snapshot, `Plan → Diff → Apply → Undo` lifecycle, zero hard-deletes (quarantine trash), batch coalescing, and rate-limited execution.
- **Claude-style Interactive TUI (React Ink)**: Direct `tidyfs <dir>` launches an interactive terminal REPL with inline Diff approval cards and slash commands, alongside scriptable subcommands.
- **Probabilistic Planner (Rules + LLM Agent)**: Rule-first fast path (0 tokens) + directory-bundle LLM reasoning with mandatory tool verification (e.g., TMDB lookup, media header inspection).
- **Unified Storage VFS**: Supports both path-based (`Local`, `S3`, `WebDAV`) and ID-based (`115`, `Google Drive`) backends through explicit capability flags.

---

## 2. Layered System Architecture

```text
┌────────────────────────────────────────────────────────────────┐
│  Interfaces:   Claude-style Ink TUI │ Scriptable CLI │ MCP     │
└───────────────────────────────┬────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────┐
│  Planner Layer (Brain):                                        │
│   ├─ Rule Engine (0-token fast path: standard naming & dedup)  │
│   ├─ AI Agent (directory-bundle batching + tool verification)  │
│   └─ Domain Packs (media / general / custom rules.md)          │
└───────────────────────────────┬────────────────────────────────┘
                                │ Structured Plan (DAG of Ops)
┌───────────────────────────────▼────────────────────────────────┐
│  Harness Engine (TypeScript + node:sqlite):                    │
│   ├─ Shadow FS (local SQLite tree snapshot, zero remote cost)  │
│   ├─ Validator (conflict check, boundary guard, no hard delete)│
│   ├─ Executor (DAG topological order, $ref resolution, retry)  │
│   └─ OpLog & Undo (forward + inverse journal, log/undo/gc)     │
└───────────────────────────────┬────────────────────────────────┘
                                │ Storage VFS Primitives
┌───────────────────────────────▼────────────────────────────────┐
│  Storage Layer (VFS + Sync Pipeline):                          │
│   ├─ LocalStore (local disk / NAS mount)                       │
│   ├─ Store115 (115 Cloud: batch move, instant upload, backoff) │
│   └─ S3Store / WebDAVStore (object storage & remote drives)    │
└────────────────────────────────────────────────────────────────┘
```

---

## 3. Core Lifecycle (`Plan → Diff → Apply → Undo`)

1. **`tidyfs scan <target>`**
   - Scans a local directory or remote cloud folder into the local SQLite **Shadow FS** (`nodes` table).
   - Incremental refresh by subdirectory; never blindly crawls an entire cloud drive.

2. **`tidyfs plan <target> "<instruction>" [--pack media|general]`**
   - Reads only from Shadow FS (zero write API calls).
   - Groups files by **directory bundle** (keeping video + subtitles + NFO together).
   - Runs **Rule Engine** first; escalates ambiguous items to the **AI Agent** with read-only verification tools (`search_tmdb`, `list_episodes`, etc.).
   - Emits a structured `Plan` (`tx_id`) containing ordered atomic operations (`ops`), each annotated with `confidence` (`0.0–1.0`) and `reason`.
   - Passes through **Validator** to detect destination collisions, path traversal, or forbidden hard deletes.

3. **`tidyfs diff <tx_id>`**
   - Renders a Git-like human-readable diff grouped by action (`MKDIR`, `MOVE`, `RENAME`, `CREATE`, `TRASH`).
   - Low-confidence operations (`< 0.85`) are highlighted and require explicit confirmation.

4. **`tidyfs apply <tx_id> [--min-confidence 0.85] [--resume]`**
   - Executes operations in topological order (`mkdir` before `move/rename/put`).
   - Supports **virtual reference resolution (`$ref:<op_id>`)**: when `op_1` creates a new directory on an ID-based backend (like 115), its returned `node_id` is dynamically injected into dependent `move` ops and recorded into `op_1.inverse_json`.
   - Every completed op immediately persists its **inverse operation** to SQLite `ops.inverse_json`.
   - Deletions are never hard-deleted: `TRASH` moves files into `/.tidyfs_trash/<tx_id>/...` preserving relative paths.

5. **`tidyfs log` & `tidyfs undo <tx_id>`**
   - `log` lists past transactions like `git log`.
   - `undo <tx_id>` replays `inverse_json` in reverse topological order, restoring original names, parent directories, and trashed files, and removing newly generated files (e.g., NFOs) and empty directories.

6. **`tidyfs gc [--older-than 7d]`**
   - Permanently purges quarantined files inside `/.tidyfs_trash/` once the user is confident in past transactions.

---

## 4. SQLite Data Model

Node.js built-in `node:sqlite` (`DatabaseSync`, zero native compilation):

| Table | Purpose | Key Columns |
| :--- | :--- | :--- |
| `nodes` | Shadow FS directory snapshot | `store_id`, `node_id`, `parent_id`, `rel_path`, `name`, `size`, `sha1`, `is_dir`, `mod_time`, `scanned_at` |
| `plans` | Transaction header | `tx_id`, `store_id`, `root_path`, `pack`, `prompt`, `status`, `created_at`, `applied_at` |
| `ops` | Atomic operations & undo journal | `op_id`, `tx_id`, `seq`, `kind`, `confidence`, `reason`, `payload_json`, `inverse_json`, `status`, `error` |
| `sync_tasks` | Resumable cross-store transfer queue | `task_id`, `src_uri`, `dst_uri`, `size`, `sha1`, `pre_sha1`, `uploaded_parts`, `status` |

---

## 5. Storage VFS Abstraction

To cleanly bridge path-based (`Local`, `S3`) and ID-based (`115`, `Google Drive`) backends, `Store` exposes explicit capabilities:

```go
type Capabilities struct {
    IDBased        bool // true for 115/GDrive, false for Local/S3
    BatchMove      bool // true for 115 (coalesces moves into batch requests)
    InstantUpload  bool // true for 115 (SHA1 + 128KB pre-hash rapid upload)
    ServerSideMove bool // false for S3 (copy+delete cost awareness)
}
```

Core write primitives are minimal and atomic:
- `List(ctx, root)`
- `Mkdir(ctx, parentID, name) -> (newNodeID, error)`
- `Move(ctx, nodeID, dstParentID, newName) -> (newNodeID, error)`
- `Rename(ctx, nodeID, newName) -> (newNodeID, error)`
- `Put(ctx, parentID, name, content) -> (newNodeID, error)`
- `Remove(ctx, nodeID)` (only invoked by `undo` for newly created artifacts/empty dirs or by `gc` inside trash)

---

## 6. AI Planner & Anti-Hallucination Strategy

1. **Directory Bundle Batching**: Sends files grouped by folder so sidecar subtitles (`.ass/.srt`), artwork, and videos stay paired during renaming/moving.
2. **Three-Stage Funnel**:
   - Stage 1: Deterministic Go rules (exact hash duplicates, clean naming, extension grouping) — **0 tokens**.
   - Stage 2: Fast/cheap OpenAI-compatible LLM (Gemini Flash, DeepSeek, GPT-4o-mini, Ollama) with strict JSON Schema output.
   - Stage 3: Human approval for any op below confidence threshold.
3. **Tool-Verified Metadata**: For the `media` pack, the LLM must query TMDB tools rather than hallucinating TMDB IDs, release years, or episode titles.

---

## 7. Roadmap

- **Milestone 1 (Local Closed Loop & Harness Core)**
  - `LocalStore`, SQLite Shadow FS + OpLog, Validator, DAG Executor (`$ref` resolution), `Undo`.
  - Rule engine + OpenAI-compatible LLM planner + `media` (TMDB + NFO + subtitle pairing) & `general` packs.
  - CLI (`scan`, `plan`, `diff`, `apply`, `log`, `undo`, `gc`).
- **Milestone 2 (115 Cloud & High-Speed Sync)**
  - `Store115` with batch coalescing, token-bucket rate limiter, risk backoff, and quarantine trash.
  - Multi-threaded SHA1 hashing pipeline + 115 rapid upload + `sync --organize`.
- **Milestone 3 (Web UI, MCP & Multi-Cloud)**
  - Built-in MCP Server (`tidyfs mcp`) so external agents (Claude Desktop, Cursor, etc.) can safely operate through the Harness.
  - `S3/R2`, `WebDAV`, and `TSP v1` external storage driver plugins (`tidyfs-driver-115`).
- **Milestone 4 (Cloud Metadata Sidecar & Downstream Player Integration)**
  - **R2 / S3 Metadata Sidecar (`media.nfoTarget`)**: Keep 115 clean (videos + subtitles only) while writing generated `.nfo` and `meta.json` to Cloudflare R2 / S3 keyed by `movies/{tmdbid}.nfo`, `tv/{tmdbid}/S01E01.nfo`, and `by-sha1/{sha1}.json` so downstream clients (e.g. Zinora, Emby, Jellyfin) share one zero-egress global metadata cache.
  - **Post-Apply Webhook**: Optional webhook notification after `apply` / `watch` cycles to trigger incremental library refresh in downstream media servers.
