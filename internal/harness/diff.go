package harness

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/tidyfs/tidyfs/internal/db"
)

// FormatDiff renders a Git-like human-readable preview of a Plan and its Ops.
func FormatDiff(plan db.Plan, ops []db.Op) string {
	var sb strings.Builder

	lowConf := 0
	for _, op := range ops {
		if op.Confidence < DefaultConfidenceThreshold {
			lowConf++
		}
	}

	fmt.Fprintf(&sb, "Plan %s [%s]  pack=%s  target=%s\n", plan.TxID, plan.Status, plan.Pack, plan.RootPath)
	if plan.Prompt != "" {
		fmt.Fprintf(&sb, "Prompt: %s\n", plan.Prompt)
	}
	fmt.Fprintf(&sb, "Total ops: %d", len(ops))
	if lowConf > 0 {
		fmt.Fprintf(&sb, "  (WARNING: %d low-confidence ops < %.0f%%)", lowConf, DefaultConfidenceThreshold*100)
	}
	sb.WriteString("\n" + strings.Repeat("─", 72) + "\n")

	if len(ops) == 0 {
		sb.WriteString("  (no changes proposed)\n")
		return sb.String()
	}

	for _, op := range ops {
		tag := strings.ToUpper(string(op.Kind))
		warn := ""
		if op.Confidence < DefaultConfidenceThreshold {
			warn = " !WARN"
		}
		pct := int(op.Confidence * 100)

		switch op.Kind {
		case db.OpMkdir:
			var p MkdirPayload
			_ = json.Unmarshal([]byte(op.PayloadJSON), &p)
			fmt.Fprintf(&sb, "[%-6s %3d%%%s] + dir  %s\n", tag, pct, warn, p.DstPath)

		case db.OpMove:
			var p MovePayload
			_ = json.Unmarshal([]byte(op.PayloadJSON), &p)
			fmt.Fprintf(&sb, "[%-6s %3d%%%s] %s\n", tag, pct, warn, p.SrcPath)
			fmt.Fprintf(&sb, "              -> %s\n", p.DstPath)
			if op.Reason != "" {
				fmt.Fprintf(&sb, "                 reason: %s\n", op.Reason)
			}

		case db.OpRename:
			var p RenamePayload
			_ = json.Unmarshal([]byte(op.PayloadJSON), &p)
			fmt.Fprintf(&sb, "[%-6s %3d%%%s] %s\n", tag, pct, warn, p.SrcPath)
			fmt.Fprintf(&sb, "              -> %s\n", p.DstPath)
			if op.Reason != "" {
				fmt.Fprintf(&sb, "                 reason: %s\n", op.Reason)
			}

		case db.OpPut:
			var p PutPayload
			_ = json.Unmarshal([]byte(op.PayloadJSON), &p)
			fmt.Fprintf(&sb, "[%-6s %3d%%%s] + file %s (%d bytes)\n", "CREATE", pct, warn, p.DstPath, len(p.Content))
			if op.Reason != "" {
				fmt.Fprintf(&sb, "                 reason: %s\n", op.Reason)
			}

		case db.OpTrash:
			var p TrashPayload
			_ = json.Unmarshal([]byte(op.PayloadJSON), &p)
			fmt.Fprintf(&sb, "[%-6s %3d%%%s] ~ %s -> %s\n", tag, pct, warn, p.SrcPath, p.TrashPath)
			if op.Reason != "" {
				fmt.Fprintf(&sb, "                 reason: %s\n", op.Reason)
			}
		}
	}

	return sb.String()
}
