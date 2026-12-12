package harness

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/store"
)

type ApplyOptions struct {
	MinConfidence float64 // Ops below this threshold are skipped (0 means apply all)
	Resume        bool    // Continue from previously failed/partial apply
}

type ApplySummary struct {
	TxID    string
	Done    int
	Skipped int
	Failed  int
}

// Executor runs validated plans against a Store while journaling inverse ops to SQLite.
type Executor struct {
	db    *db.DB
	store store.Store
}

func NewExecutor(database *db.DB, st store.Store) *Executor {
	return &Executor{db: database, store: st}
}

func (e *Executor) Apply(ctx context.Context, txID string, opts ApplyOptions) (*ApplySummary, error) {
	plan, err := e.db.GetPlan(ctx, txID)
	if err != nil {
		return nil, fmt.Errorf("load plan %s: %w", txID, err)
	}
	if plan.Status == db.PlanApplied && !opts.Resume {
		return nil, fmt.Errorf("plan %s is already applied", txID)
	}
	if plan.Status == db.PlanReverted {
		return nil, fmt.Errorf("plan %s was already reverted; create a new plan instead", txID)
	}

	ops, err := e.db.GetOps(ctx, txID)
	if err != nil {
		return nil, fmt.Errorf("load ops for %s: %w", txID, err)
	}

	if err := e.db.UpdatePlanStatus(ctx, txID, db.PlanApplying, nil); err != nil {
		return nil, err
	}

	// Track dynamic "$ref:<op_id>" -> concrete NodeID mappings.
	refs := make(map[string]string)
	summary := &ApplySummary{TxID: txID}

	for _, op := range ops {
		if op.Status == db.OpDone {
			// Restore ref mapping for resumed runs.
			if op.Kind == db.OpMkdir && op.InverseJSON != "" {
				var inv MkdirInverse
				if json.Unmarshal([]byte(op.InverseJSON), &inv) == nil && inv.CreatedNodeID != "" {
					refs[RefPrefix+op.OpID] = inv.CreatedNodeID
				}
			}
			summary.Done++
			continue
		}

		if opts.MinConfidence > 0 && op.Confidence < opts.MinConfidence && op.Kind != db.OpMkdir {
			_ = e.db.UpdateOpResult(ctx, op.OpID, db.OpSkipped, "", fmt.Sprintf("below min confidence %.2f", opts.MinConfidence))
			summary.Skipped++
			continue
		}

		invJSON, execErr := e.execOne(ctx, txID, op, refs)
		if execErr != nil {
			_ = e.db.UpdateOpResult(ctx, op.OpID, db.OpFailed, "", execErr.Error())
			_ = e.db.UpdatePlanStatus(ctx, txID, db.PlanFailed, nil)
			summary.Failed++
			return summary, fmt.Errorf("op %s (%s) failed: %w", op.OpID, op.Kind, execErr)
		}

		if err := e.db.UpdateOpResult(ctx, op.OpID, db.OpDone, invJSON, ""); err != nil {
			return summary, fmt.Errorf("record op %s inverse: %w", op.OpID, err)
		}
		summary.Done++
	}

	now := time.Now().UTC()
	if err := e.db.UpdatePlanStatus(ctx, txID, db.PlanApplied, &now); err != nil {
		return summary, err
	}
	return summary, nil
}

func resolveRef(id string, refs map[string]string) (string, error) {
	if !strings.HasPrefix(id, RefPrefix) {
		return id, nil
	}
	resolved, ok := refs[id]
	if !ok {
		return "", fmt.Errorf("missing resolved node id for %s", id)
	}
	return resolved, nil
}

func (e *Executor) execOne(ctx context.Context, txID string, op db.Op, refs map[string]string) (string, error) {
	switch op.Kind {
	case db.OpMkdir:
		var p MkdirPayload
		if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
			return "", err
		}
		parentID, err := resolveRef(p.ParentID, refs)
		if err != nil {
			return "", err
		}
		nodeID, existed, err := e.store.Mkdir(ctx, parentID, p.Name)
		if err != nil {
			return "", err
		}
		refs[RefPrefix+op.OpID] = nodeID
		return mustJSON(MkdirInverse{
			CreatedNodeID: nodeID,
			Existed:       existed,
		}), nil

	case db.OpMove:
		var p MovePayload
		if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
			return "", err
		}
		dstParentID, err := resolveRef(p.DstParentID, refs)
		if err != nil {
			return "", err
		}
		newNodeID, err := e.store.Move(ctx, p.NodeID, dstParentID, p.NewName)
		if err != nil {
			return "", err
		}
		return mustJSON(MoveInverse{
			NewNodeID:   newNodeID,
			OldParentID: p.OldParentID,
			OldName:     p.OldName,
		}), nil

	case db.OpRename:
		var p RenamePayload
		if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
			return "", err
		}
		newNodeID, err := e.store.Rename(ctx, p.NodeID, p.NewName)
		if err != nil {
			return "", err
		}
		return mustJSON(RenameInverse{
			NewNodeID: newNodeID,
			OldName:   p.OldName,
		}), nil

	case db.OpPut:
		var p PutPayload
		if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
			return "", err
		}
		parentID, err := resolveRef(p.ParentID, refs)
		if err != nil {
			return "", err
		}
		newNodeID, err := e.store.Put(ctx, parentID, p.Name, []byte(p.Content))
		if err != nil {
			return "", err
		}
		return mustJSON(PutInverse{
			CreatedNodeID: newNodeID,
		}), nil

	case db.OpTrash:
		var p TrashPayload
		if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
			return "", err
		}
		// Ensure quarantine path /.tidyfs_trash/<tx_id>/<original_parent_segments>
		relParent := strings.TrimPrefix(path.Dir(store.NormalizeNodeID(p.SrcPath)), "/")
		segments := []string{store.TrashDirName, txID}
		if relParent != "" && relParent != "." {
			segments = append(segments, strings.Split(relParent, "/")...)
		}

		curParent := "/"
		var createdDirs []string
		for _, seg := range segments {
			if seg == "" {
				continue
			}
			dirID, existed, err := e.store.Mkdir(ctx, curParent, seg)
			if err != nil {
				return "", fmt.Errorf("create trash dir %s: %w", seg, err)
			}
			if !existed {
				createdDirs = append(createdDirs, dirID)
			}
			curParent = dirID
		}

		trashedNodeID, err := e.store.Move(ctx, p.NodeID, curParent, p.OldName)
		if err != nil {
			return "", err
		}
		return mustJSON(TrashInverse{
			TrashedNodeID: trashedNodeID,
			OldParentID:   p.OldParentID,
			OldName:       p.OldName,
			CreatedDirs:   createdDirs,
		}), nil

	default:
		return "", fmt.Errorf("unsupported op kind: %s", op.Kind)
	}
}
