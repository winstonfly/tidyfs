package harness

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/store"
)

type UndoSummary struct {
	TxID     string
	Reverted int
}

// Undo rolls back all completed ops in txID in strict reverse topological order.
func (e *Executor) Undo(ctx context.Context, txID string) (*UndoSummary, error) {
	plan, err := e.db.GetPlan(ctx, txID)
	if err != nil {
		return nil, fmt.Errorf("load plan %s: %w", txID, err)
	}
	if plan.Status == db.PlanReverted {
		return nil, fmt.Errorf("plan %s is already reverted", txID)
	}
	if plan.Status == db.PlanDraft {
		return nil, fmt.Errorf("plan %s was never applied", txID)
	}

	ops, err := e.db.GetOps(ctx, txID)
	if err != nil {
		return nil, fmt.Errorf("load ops: %w", err)
	}

	summary := &UndoSummary{TxID: txID}
	// Replay inverses in strict reverse order.
	for i := len(ops) - 1; i >= 0; i-- {
		op := ops[i]
		if op.Status != db.OpDone {
			continue
		}
		if err := e.undoOne(ctx, op); err != nil {
			return summary, fmt.Errorf("undo op %s (%s) failed: %w", op.OpID, op.Kind, err)
		}
		if err := e.db.UpdateOpResult(ctx, op.OpID, db.OpReverted, "", ""); err != nil {
			return summary, err
		}
		summary.Reverted++
	}

	if err := e.db.UpdatePlanStatus(ctx, txID, db.PlanReverted, nil); err != nil {
		return summary, err
	}
	return summary, nil
}

func (e *Executor) undoOne(ctx context.Context, op db.Op) error {
	switch op.Kind {
	case db.OpMkdir:
		var inv MkdirInverse
		if err := json.Unmarshal([]byte(op.InverseJSON), &inv); err != nil {
			return err
		}
		if inv.Existed || inv.CreatedNodeID == "" {
			return nil
		}
		// Only removes empty directories created by this plan.
		return e.store.Remove(ctx, inv.CreatedNodeID)

	case db.OpMove:
		var inv MoveInverse
		if err := json.Unmarshal([]byte(op.InverseJSON), &inv); err != nil {
			return err
		}
		_, err := e.store.Move(ctx, inv.NewNodeID, inv.OldParentID, inv.OldName)
		return err

	case db.OpRename:
		var inv RenameInverse
		if err := json.Unmarshal([]byte(op.InverseJSON), &inv); err != nil {
			return err
		}
		_, err := e.store.Rename(ctx, inv.NewNodeID, inv.OldName)
		return err

	case db.OpPut:
		var inv PutInverse
		if err := json.Unmarshal([]byte(op.InverseJSON), &inv); err != nil {
			return err
		}
		if inv.CreatedNodeID == "" {
			return nil
		}
		return e.store.Remove(ctx, inv.CreatedNodeID)

	case db.OpTrash:
		var inv TrashInverse
		if err := json.Unmarshal([]byte(op.InverseJSON), &inv); err != nil {
			return err
		}
		if _, err := e.store.Move(ctx, inv.TrashedNodeID, inv.OldParentID, inv.OldName); err != nil {
			return err
		}
		// Best-effort cleanup of empty quarantine folders created for this trash op.
		for i := len(inv.CreatedDirs) - 1; i >= 0; i-- {
			_ = e.store.Remove(ctx, inv.CreatedDirs[i])
		}
		return nil

	default:
		return fmt.Errorf("unsupported undo op kind: %s", op.Kind)
	}
}

// GCTrash permanently removes quarantined transaction folders inside /.tidyfs_trash
// older than maxAge (0 removes all quarantined trash).
func GCTrash(rootDir string, maxAge time.Duration) (int, error) {
	trashRoot := filepath.Join(rootDir, store.TrashDirName)
	entries, err := os.ReadDir(trashRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	removed := 0
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		full := filepath.Join(trashRoot, entry.Name())
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if maxAge > 0 && info.ModTime().After(cutoff) {
			continue
		}
		if err := os.RemoveAll(full); err != nil {
			return removed, err
		}
		removed++
	}
	// Remove empty .tidyfs_trash root if nothing left.
	if rem, err := os.ReadDir(trashRoot); err == nil && len(rem) == 0 {
		_ = os.Remove(trashRoot)
	}
	return removed, nil
}
