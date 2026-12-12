package harness

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/store"
)

const DefaultConfidenceThreshold = 0.85

type ValidationReport struct {
	Errors        []string
	Warnings      []string
	LowConfidence int
}

func (r *ValidationReport) OK() bool {
	return len(r.Errors) == 0
}

// ValidatePlan checks safety invariants before a plan is persisted or applied:
// - No illegal filenames or root escape
// - No duplicate destination collisions
// - No duplicate mutations on the same source node
// - Valid confidence scores in [0, 1]
// - Tracks low-confidence ops as warnings
func ValidatePlan(ops []db.Op, existingNodes []store.Node) ValidationReport {
	var rep ValidationReport

	existingPaths := make(map[string]bool, len(existingNodes))
	for _, n := range existingNodes {
		existingPaths[store.NormalizeNodeID(n.RelPath)] = true
	}

	claimedDst := make(map[string]string) // dstPath -> opID
	touchedSrc := make(map[string]string) // nodeID -> opID
	declaredOps := make(map[string]bool)  // opID -> true (for $ref checks)

	for _, op := range ops {
		if op.Confidence < 0 || op.Confidence > 1 {
			rep.Errors = append(rep.Errors, fmt.Sprintf("%s: confidence %.2f out of [0,1]", op.OpID, op.Confidence))
		} else if op.Confidence < DefaultConfidenceThreshold {
			rep.LowConfidence++
			rep.Warnings = append(rep.Warnings, fmt.Sprintf("%s (%s): low confidence %.0f%% - %s", op.OpID, op.Kind, op.Confidence*100, op.Reason))
		}

		switch op.Kind {
		case db.OpMkdir:
			var p MkdirPayload
			if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: invalid mkdir payload: %v", op.OpID, err))
				continue
			}
			if err := validateName(p.Name); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			if err := validateRef(p.ParentID, declaredOps); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}

		case db.OpMove:
			var p MovePayload
			if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: invalid move payload: %v", op.OpID, err))
				continue
			}
			if err := validateName(p.NewName); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			if err := validateRef(p.DstParentID, declaredOps); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			if prev, dup := touchedSrc[p.NodeID]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: source node %s already mutated by %s", op.OpID, p.SrcPath, prev))
			}
			touchedSrc[p.NodeID] = op.OpID

			dst := store.NormalizeNodeID(p.DstPath)
			if prev, dup := claimedDst[dst]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: destination collision at %s (also claimed by %s)", op.OpID, dst, prev))
			}
			claimedDst[dst] = op.OpID

		case db.OpRename:
			var p RenamePayload
			if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: invalid rename payload: %v", op.OpID, err))
				continue
			}
			if err := validateName(p.NewName); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			if prev, dup := touchedSrc[p.NodeID]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: source node %s already mutated by %s", op.OpID, p.SrcPath, prev))
			}
			touchedSrc[p.NodeID] = op.OpID

			dst := store.NormalizeNodeID(p.DstPath)
			if prev, dup := claimedDst[dst]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: destination collision at %s (also claimed by %s)", op.OpID, dst, prev))
			}
			claimedDst[dst] = op.OpID

		case db.OpPut:
			var p PutPayload
			if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: invalid put payload: %v", op.OpID, err))
				continue
			}
			if err := validateName(p.Name); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			if err := validateRef(p.ParentID, declaredOps); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", op.OpID, err))
			}
			dst := store.NormalizeNodeID(p.DstPath)
			if prev, dup := claimedDst[dst]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: destination collision at %s (also claimed by %s)", op.OpID, dst, prev))
			}
			if existingPaths[dst] {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("%s: target file %s already exists and may fail on apply", op.OpID, dst))
			}
			claimedDst[dst] = op.OpID

		case db.OpTrash:
			var p TrashPayload
			if err := json.Unmarshal([]byte(op.PayloadJSON), &p); err != nil {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: invalid trash payload: %v", op.OpID, err))
				continue
			}
			if prev, dup := touchedSrc[p.NodeID]; dup {
				rep.Errors = append(rep.Errors, fmt.Sprintf("%s: source node %s already mutated by %s", op.OpID, p.SrcPath, prev))
			}
			touchedSrc[p.NodeID] = op.OpID

		default:
			rep.Errors = append(rep.Errors, fmt.Sprintf("%s: unsupported op kind %q (hard deletes are forbidden)", op.OpID, op.Kind))
		}

		declaredOps[op.OpID] = true
	}

	return rep
}

func validateName(name string) error {
	if strings.TrimSpace(name) == "" {
		return fmt.Errorf("empty filename")
	}
	if name == "." || name == ".." || strings.ContainsAny(name, `/\`) {
		return fmt.Errorf("illegal filename %q", name)
	}
	return nil
}

func validateRef(id string, declared map[string]bool) error {
	if !strings.HasPrefix(id, RefPrefix) {
		return nil
	}
	refOpID := strings.TrimPrefix(id, RefPrefix)
	if !declared[refOpID] {
		return fmt.Errorf("unresolved forward reference %s", id)
	}
	return nil
}
