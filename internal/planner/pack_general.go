package planner

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/store"
)

var generalCategoryByExt = map[string]string{
	// Office Documents (Word / PDF / Pages / RTF)
	".pdf": "/Documents/Docs", ".doc": "/Documents/Docs", ".docx": "/Documents/Docs",
	".pages": "/Documents/Docs", ".rtf": "/Documents/Docs", ".odt": "/Documents/Docs",
	// Spreadsheets (Excel / CSV / Numbers)
	".xls": "/Documents/Spreadsheets", ".xlsx": "/Documents/Spreadsheets",
	".csv": "/Documents/Spreadsheets", ".tsv": "/Documents/Spreadsheets",
	".numbers": "/Documents/Spreadsheets", ".ods": "/Documents/Spreadsheets",
	// Presentations (PowerPoint / Keynote)
	".ppt": "/Documents/Slides", ".pptx": "/Documents/Slides",
	".key": "/Documents/Slides", ".odp": "/Documents/Slides",
	// Notes & Text
	".md": "/Documents/Notes", ".txt": "/Documents/Notes",
	".json": "/Documents/Notes", ".yaml": "/Documents/Notes", ".yml": "/Documents/Notes",
	".xml": "/Documents/Notes", ".log": "/Documents/Notes",
	// Ebooks
	".epub": "/Documents/Ebooks", ".mobi": "/Documents/Ebooks", ".azw3": "/Documents/Ebooks",
	// Images
	".jpg": "/Images", ".jpeg": "/Images", ".png": "/Images",
	".webp": "/Images", ".gif": "/Images", ".heic": "/Images", ".svg": "/Images",
	".raw": "/Images", ".dng": "/Images",
	// Videos
	".mkv": "/Videos", ".mp4": "/Videos", ".mov": "/Videos", ".avi": "/Videos",
	".ts": "/Videos", ".m2ts": "/Videos", ".webm": "/Videos",
	// Audio
	".mp3": "/Audio", ".flac": "/Audio", ".wav": "/Audio", ".m4a": "/Audio",
	".aac": "/Audio", ".ogg": "/Audio",
	// Archives
	".zip": "/Archives", ".tar": "/Archives", ".gz": "/Archives", ".tgz": "/Archives",
	".7z": "/Archives", ".rar": "/Archives", ".bz2": "/Archives", ".xz": "/Archives",
	// Installers
	".dmg": "/Installers", ".pkg": "/Installers", ".exe": "/Installers", ".msi": "/Installers",
	".deb": "/Installers", ".rpm": "/Installers", ".appimage": "/Installers",
	".apk": "/Installers", ".ipa": "/Installers",
}

func planGeneral(ctx context.Context, req Request, nodes []store.Node, b *harness.PlanBuilder) error {
	nodeByPath := make(map[string]store.Node)
	seenSHA1 := make(map[string]store.Node)
	var unmatched []store.Node

	for _, n := range nodes {
		if n.IsDir {
			continue
		}
		if strings.EqualFold(n.Name, DefaultRuleFileName) {
			continue
		}
		nodeByPath[store.NormalizeNodeID(n.RelPath)] = n

		// Preserve existing subdirectories by default; only organize loose top-level files.
		curDir := store.NormalizeNodeID(path.Dir(n.RelPath))
		if curDir != "/" {
			continue
		}

		// Stage 1A: Exact SHA1 duplicate detection (if scan computed SHA1).
		if n.SHA1 != "" {
			if orig, dup := seenSHA1[n.SHA1]; dup {
				b.Trash(n, 0.99, fmt.Sprintf("Exact SHA1 duplicate of %s", orig.RelPath))
				continue
			}
			seenSHA1[n.SHA1] = n
		}

		// Stage 1B: Deterministic category grouping for top-level messy files.
		ext := strings.ToLower(path.Ext(n.Name))
		if targetDir, ok := generalCategoryByExt[ext]; ok {
			if curDir != targetDir {
				b.Move(n, targetDir, n.Name, 0.95, fmt.Sprintf("Group %s file into %s", ext, targetDir))
			}
			continue
		}

		unmatched = append(unmatched, n)
	}

	// Stage 2: Escalate remaining files to LLM if configured.
	if len(unmatched) > 0 && req.LLM.Enabled() {
		if err := applyLLMSuggestions(ctx, req, "general", unmatched, nodeByPath, b); err != nil {
			return err
		}
	}
	return nil
}
