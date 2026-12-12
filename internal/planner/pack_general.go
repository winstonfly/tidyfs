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
	// Documents
	".pdf": "/Documents", ".doc": "/Documents", ".docx": "/Documents",
	".xls": "/Documents", ".xlsx": "/Documents", ".ppt": "/Documents",
	".pptx": "/Documents", ".md": "/Documents", ".txt": "/Documents", ".csv": "/Documents",
	// Images
	".jpg": "/Images", ".jpeg": "/Images", ".png": "/Images",
	".webp": "/Images", ".gif": "/Images", ".heic": "/Images", ".svg": "/Images",
	// Videos
	".mkv": "/Videos", ".mp4": "/Videos", ".mov": "/Videos", ".avi": "/Videos",
	// Audio
	".mp3": "/Audio", ".flac": "/Audio", ".wav": "/Audio", ".m4a": "/Audio",
	// Archives
	".zip": "/Archives", ".tar": "/Archives", ".gz": "/Archives",
	".7z": "/Archives", ".rar": "/Archives",
	// Installers
	".dmg": "/Installers", ".pkg": "/Installers", ".exe": "/Installers", ".msi": "/Installers",
}

func planGeneral(ctx context.Context, req Request, nodes []store.Node, b *harness.PlanBuilder) error {
	nodeByPath := make(map[string]store.Node)
	seenSHA1 := make(map[string]store.Node)
	var unmatched []store.Node

	for _, n := range nodes {
		if n.IsDir {
			continue
		}
		nodeByPath[store.NormalizeNodeID(n.RelPath)] = n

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
			curDir := store.NormalizeNodeID(path.Dir(n.RelPath))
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
