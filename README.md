<div align="center">

# tidyfs

**Git-like reversible file organizer, fuzzy finder & streaming bisync harness — with a Claude Code-style interactive TUI, 0-token YAML distillation, and MCP server.**

[![npm version](https://img.shields.io/npm/v/@winstonfly/tidyfs?color=D97757)](https://www.npmjs.com/package/@winstonfly/tidyfs)
[![GitHub Release](https://img.shields.io/github/v/release/winstonfly/tidyfs)](https://github.com/winstonfly/tidyfs/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README_zh.md) · [115 Cloud Plugin](https://github.com/winstonfly/tidyfs-driver-115) · [MoviePilot Integration](./integrations/moviepilot/README.md)

</div>

---

> **TL;DR**: Organize chaotic Downloads, NAS libraries, and cloud drives with **zero hard-deletes**, **one-step `/undo` rollback**, **0-token deterministic YAML rules**, and **constant-memory streaming `copy` / `mirror` / `bisync`** across Local, WebDAV, S3, and pluggable cloud drivers.

<!-- Replace with a 15-second terminal recording (e.g. via VHS or asciinema) -->
<!-- ![tidyfs demo](./docs/demo.gif) -->

## Why tidyfs?

| Capability | **tidyfs** | rclone | Hazel | TinyMediaManager |
|---|:---:|:---:|:---:|:---:|
| **Claude Code-style interactive TUI** | ✅ | ❌ | ❌ | ❌ |
| **Git-like transaction journal & `/undo` rollback** | ✅ | ❌ | ❌ | ❌ |
| **Zero hard-delete** (all removals go to `.tidyfs_trash`) | ✅ | ❌ | ⚠️ | ❌ |
| **AI → 0-token YAML rule distillation** (`tidyfs.yaml`) | ✅ | ❌ | ❌ | ❌ |
| **Organize-on-the-fly sync** (keep PT/seeding source untouched) | ✅ | ❌ | ❌ | ❌ |
| **3-way `bisync` with conflict preservation & >50% circuit breaker** | ✅ | ⚠️ | ❌ | ❌ |
| **Constant-memory streaming** (multi-GB 4K / Blu-ray ISO safe) | ✅ | ✅ | N/A | N/A |
| **Built-in MCP server** (for Claude Desktop / Cursor) | ✅ | ❌ | ❌ | ❌ |
| **Open storage plugin protocol (TSP v1)** | ✅ | Built-in | ❌ | ❌ |

## Key Features

- **Claude Code-style Interactive TUI**: Launch `tidyfs` with no arguments to enter an interactive workspace with slash commands (`/use`, `/ls`, `/plan`, `/sync`, `/find`, `/undo`, `/distill`, `/settings`), diff preview, approval menu, live progress bar, and persistent `↑`/`↓` command history.
- **0-Token Rules + AI Distillation**: Built-in `general` (Documents, Spreadsheets, PDFs, Archives, Installers, Images) and `media` (Movies, TV Shows, Collections — preserving `2160p`/`DV`/`HDR`/`HEVC`/`Atmos` tags) packs work with **0 LLM tokens**. Optionally describe rules in plain language and `/distill` them into deterministic `tidyfs.yaml`.
- **Git-like Reversibility (`node:sqlite`)**: Every run indexes into a local Shadow FS, previews a full diff, logs atomic operations with inverse payloads, and rolls back cleanly via `/undo`.
- **Universal Streaming Sync & 3-Way `bisync`**:
  - `copy`: incremental additive sync (`A → B`)
  - `mirror`: exact mirror with **zero hard-delete** (extra destination files move to `.tidyfs_trash`)
  - `bisync`: SQLite-backed 3-way reconciliation (`A ↔ B`) with automatic dual-copy conflict preservation (`*.conflict-A/B-<ts>`) and a >50% mass-deletion circuit breaker
  - Constant-memory streaming (`fs.copyFile` zero-copy on APFS/Linux + single-pass SHA1 `Readable` streams for WebDAV/S3)
- **Fuzzy Finder & Watch Daemon**: Instant `/find <keyword>` & `--dups` across all indexed stores, plus background `watch` daemon for local folders and remote drives.
- **MCP Server**: Expose `tidyfs_scan`, `tidyfs_plan`, `tidyfs_apply`, `tidyfs_undo`, and `tidyfs_find` directly to Claude Desktop, Cursor, or any MCP client.
- **TSP v1 Storage Plugin Protocol**: Extend `tidyfs` to any cloud drive via JSON-RPC over stdio — see the official zero-dependency Go plugin [tidyfs-driver-115](https://github.com/winstonfly/tidyfs-driver-115).

## Installation

Requires **Node.js ≥ 22.5.0** (uses native `node:sqlite`, zero native C++ build steps).

```bash
npm install -g @winstonfly/tidyfs
```

Or install directly from GitHub Releases:

```bash
npm install -g https://github.com/winstonfly/tidyfs/releases/download/v0.2.1/winstonfly-tidyfs-0.2.1.tgz
```

## Quick Start

### 1. Interactive Mode (Recommended)

```bash
tidyfs
```

Inside the TUI:
```text
/use ~/Downloads          # Switch target directory (or remote alias like my115_inbox:)
/plan                     # Preview 0-token organization diff (approve with y, or refine/review)
/undo                     # Roll back the last transaction in 1 second
/find invoice             # Fuzzy search across all indexed files
/pack media               # Switch to movie/TV media pack
/sync ~/WorkA ~/WorkB --mode bisync --dry-run
```

### 2. CLI Commands

```bash
# Organize a folder (preview first, then apply)
tidyfs plan ~/Downloads --pack general
tidyfs apply <tx_id>
tidyfs undo <tx_id>

# Universal streaming sync (copy | mirror | bisync)
tidyfs sync ~/Downloads ~/Backup --mode copy
tidyfs sync ~/Movies webdav://nas.local:5006/dav/Movies --mode mirror --organize media --dry-run
tidyfs sync ~/WorkA ~/WorkB --mode bisync

# Fuzzy search & duplicate detection
tidyfs find "report 2026"
tidyfs find --dups

# Background auto-organizer daemon
tidyfs watch ~/Downloads --pack general
```

### 3. MCP Server (Claude Desktop / Cursor)

Add to your MCP config:

```json
{
  "mcpServers": {
    "tidyfs": {
      "command": "tidyfs",
      "args": ["mcp"]
    }
  }
}
```

### 4. Cloud Storage Plugins (TSP v1)

Connect 115 Cloud via [tidyfs-driver-115](https://github.com/winstonfly/tidyfs-driver-115):

```bash
tidyfs settings remote add my115 --driver tidyfs-driver-115 --root-cid 0
tidyfs /use my115:
```

## License

[MIT](./LICENSE) © winstonfly
