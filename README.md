# tidyfs

**AI-powered, Git-like reversible file organizer & cloud sync harness with a Claude-style interactive CLI.**

`tidyfs` separates **intelligence** from **execution**: declarative `tidyfs.yaml` rules (0 tokens) and optional AI agents propose structured change plans against a local SQLite shadow snapshot; a deterministic TypeScript + Node SQLite Harness validates, previews (`diff`), applies, and guarantees one-command rollback (`undo`).

## Key Ideas

- **Claude-style Interactive TUI (`Ink`)**: Run `tidyfs ~/Downloads` to enter an interactive REPL with inline Plan Diff approval cards, slash commands (`/scan`, `/plan`, `/pack media`, `/init`, `/log`, `/undo`), and natural-language organization.
- **0-Token Declarative YAML Rules**: Run `tidyfs init` to generate a customizable `tidyfs.yaml` covering office documents (`.docx`, `.xlsx`, `.pptx`, `.pdf`), images/screenshots, videos, audio, archives, installers, and SHA1 exact deduplication.
- **Plan → Diff → Apply → Undo**: Review every rename, move, NFO creation, or duplicate quarantine before touching a single real file.
- **Zero Hard Deletes**: Duplicates and unwanted files are moved to `/.tidyfs_trash/<tx_id>/` and can be restored anytime until you explicitly run `tidyfs gc`.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design.

## Quick Start

```bash
pnpm install
pnpm build

# Mode A: Launch Claude-style interactive terminal UI
node dist/index.js ~/Downloads

# Mode B: Scriptable CLI subcommands
node dist/index.js init ~/Downloads
node dist/index.js scan ~/Downloads --sha1
node dist/index.js plan ~/Downloads
node dist/index.js distill ~/Downloads "Put planning docs in /Work and ignore DobiVersionTests" --write
node dist/index.js apply <tx_id>
node dist/index.js log
node dist/index.js undo <tx_id>
```
