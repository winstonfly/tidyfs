package harness

import (
	"encoding/json"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/store"
)

const RefPrefix = "$ref:"

// ---- Forward Payloads ----

type MkdirPayload struct {
	ParentID string `json:"parent_id"` // Concrete NodeID or "$ref:<op_id>"
	Name     string `json:"name"`
	DstPath  string `json:"dst_path"` // Human-readable normalized path for diff & validation
}

type MovePayload struct {
	NodeID      string `json:"node_id"`
	SrcPath     string `json:"src_path"`
	OldParentID string `json:"old_parent_id"`
	OldName     string `json:"old_name"`
	DstParentID string `json:"dst_parent_id"` // Concrete NodeID or "$ref:<op_id>"
	NewName     string `json:"new_name"`
	DstPath     string `json:"dst_path"`
}

type RenamePayload struct {
	NodeID  string `json:"node_id"`
	SrcPath string `json:"src_path"`
	OldName string `json:"old_name"`
	NewName string `json:"new_name"`
	DstPath string `json:"dst_path"`
}

type PutPayload struct {
	ParentID string `json:"parent_id"` // Concrete NodeID or "$ref:<op_id>"
	Name     string `json:"name"`
	DstPath  string `json:"dst_path"`
	Content  string `json:"content"`
}

type TrashPayload struct {
	NodeID      string `json:"node_id"`
	SrcPath     string `json:"src_path"`
	OldParentID string `json:"old_parent_id"`
	OldName     string `json:"old_name"`
	TrashPath   string `json:"trash_path"` // Preview path under /.tidyfs_trash/<tx_id>/...
}

// ---- Inverse Payloads (for Undo) ----

type MkdirInverse struct {
	CreatedNodeID string `json:"created_node_id"`
	Existed       bool   `json:"existed"`
}

type MoveInverse struct {
	NewNodeID   string `json:"new_node_id"`
	OldParentID string `json:"old_parent_id"`
	OldName     string `json:"old_name"`
}

type RenameInverse struct {
	NewNodeID string `json:"new_node_id"`
	OldName   string `json:"old_name"`
}

type PutInverse struct {
	CreatedNodeID string `json:"created_node_id"`
}

type TrashInverse struct {
	TrashedNodeID string   `json:"trashed_node_id"`
	OldParentID   string   `json:"old_parent_id"`
	OldName       string   `json:"old_name"`
	CreatedDirs   []string `json:"created_dirs,omitempty"` // Created in order; remove in reverse on undo
}

// NewTxID generates a short, readable Git-like transaction ID (e.g., "tx_a1b2c3d4").
func NewTxID() string {
	return "tx_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
}

// PlanBuilder constructs a topologically ordered Plan with automatic directory
// dependency ($ref) resolution against a Shadow FS snapshot.
type PlanBuilder struct {
	txID      string
	storeID   string
	rootPath  string
	pack      string
	prompt    string
	knownDirs map[string]string // normalized relPath -> concrete NodeID or "$ref:<op_id>"
	ops       []db.Op
}

func NewPlanBuilder(storeID, rootPath, pack, prompt string, shadowNodes []store.Node) *PlanBuilder {
	knownDirs := map[string]string{
		"/": "/",
	}
	for _, n := range shadowNodes {
		if n.IsDir {
			knownDirs[store.NormalizeNodeID(n.RelPath)] = n.NodeID
		}
	}
	return &PlanBuilder{
		txID:      NewTxID(),
		storeID:   storeID,
		rootPath:  rootPath,
		pack:      pack,
		prompt:    prompt,
		knownDirs: knownDirs,
	}
}

func (b *PlanBuilder) TxID() string { return b.txID }

func (b *PlanBuilder) nextOpID() string {
	return fmt.Sprintf("%s_op_%04d", b.txID, len(b.ops)+1)
}

func mustJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(raw)
}

// EnsureDir guarantees every segment of relDir exists, emitting Mkdir ops as needed,
// and returns the directory's concrete NodeID or "$ref:<op_id>".
func (b *PlanBuilder) EnsureDir(relDir string, confidence float64, reason string) string {
	norm := store.NormalizeNodeID(relDir)
	if ref, ok := b.knownDirs[norm]; ok {
		return ref
	}

	parent := path.Dir(norm)
	name := path.Base(norm)
	parentRef := b.EnsureDir(parent, confidence, reason)

	opID := b.nextOpID()
	b.ops = append(b.ops, db.Op{
		OpID:       opID,
		TxID:       b.txID,
		Seq:        len(b.ops) + 1,
		Kind:       db.OpMkdir,
		Confidence: confidence,
		Reason:     reason,
		PayloadJSON: mustJSON(MkdirPayload{
			ParentID: parentRef,
			Name:     name,
			DstPath:  norm,
		}),
		Status: db.OpPending,
	})
	ref := RefPrefix + opID
	b.knownDirs[norm] = ref
	return ref
}

func (b *PlanBuilder) Move(n store.Node, dstRelDir, newName string, confidence float64, reason string) {
	if newName == "" {
		newName = n.Name
	}
	dstDirNorm := store.NormalizeNodeID(dstRelDir)
	dstFull := store.NormalizeNodeID(path.Join(dstDirNorm, newName))
	if dstFull == store.NormalizeNodeID(n.RelPath) {
		return // No-op
	}
	// If parent didn't change, emit a simpler Rename op.
	if dstDirNorm == store.NormalizeNodeID(path.Dir(n.RelPath)) {
		b.Rename(n, newName, confidence, reason)
		return
	}

	dstParentRef := b.EnsureDir(dstDirNorm, confidence, "Create target directory")
	opID := b.nextOpID()
	b.ops = append(b.ops, db.Op{
		OpID:       opID,
		TxID:       b.txID,
		Seq:        len(b.ops) + 1,
		Kind:       db.OpMove,
		Confidence: confidence,
		Reason:     reason,
		PayloadJSON: mustJSON(MovePayload{
			NodeID:      n.NodeID,
			SrcPath:     n.RelPath,
			OldParentID: n.ParentID,
			OldName:     n.Name,
			DstParentID: dstParentRef,
			NewName:     newName,
			DstPath:     dstFull,
		}),
		Status: db.OpPending,
	})
}

func (b *PlanBuilder) Rename(n store.Node, newName string, confidence float64, reason string) {
	if newName == "" || newName == n.Name {
		return
	}
	dstFull := store.NormalizeNodeID(path.Join(path.Dir(n.RelPath), newName))
	opID := b.nextOpID()
	b.ops = append(b.ops, db.Op{
		OpID:       opID,
		TxID:       b.txID,
		Seq:        len(b.ops) + 1,
		Kind:       db.OpRename,
		Confidence: confidence,
		Reason:     reason,
		PayloadJSON: mustJSON(RenamePayload{
			NodeID:  n.NodeID,
			SrcPath: n.RelPath,
			OldName: n.Name,
			NewName: newName,
			DstPath: dstFull,
		}),
		Status: db.OpPending,
	})
}

func (b *PlanBuilder) Put(dstRelDir, name, content string, confidence float64, reason string) {
	dstDirNorm := store.NormalizeNodeID(dstRelDir)
	dstParentRef := b.EnsureDir(dstDirNorm, confidence, "Create target directory")
	dstFull := store.NormalizeNodeID(path.Join(dstDirNorm, name))
	opID := b.nextOpID()
	b.ops = append(b.ops, db.Op{
		OpID:       opID,
		TxID:       b.txID,
		Seq:        len(b.ops) + 1,
		Kind:       db.OpPut,
		Confidence: confidence,
		Reason:     reason,
		PayloadJSON: mustJSON(PutPayload{
			ParentID: dstParentRef,
			Name:     name,
			DstPath:  dstFull,
			Content:  content,
		}),
		Status: db.OpPending,
	})
}

func (b *PlanBuilder) Trash(n store.Node, confidence float64, reason string) {
	relClean := strings.TrimPrefix(store.NormalizeNodeID(n.RelPath), "/")
	trashPreview := store.NormalizeNodeID(path.Join("/", store.TrashDirName, b.txID, relClean))
	opID := b.nextOpID()
	b.ops = append(b.ops, db.Op{
		OpID:       opID,
		TxID:       b.txID,
		Seq:        len(b.ops) + 1,
		Kind:       db.OpTrash,
		Confidence: confidence,
		Reason:     reason,
		PayloadJSON: mustJSON(TrashPayload{
			NodeID:      n.NodeID,
			SrcPath:     n.RelPath,
			OldParentID: n.ParentID,
			OldName:     n.Name,
			TrashPath:   trashPreview,
		}),
		Status: db.OpPending,
	})
}

func (b *PlanBuilder) Build() (db.Plan, []db.Op) {
	plan := db.Plan{
		TxID:      b.txID,
		StoreID:   b.storeID,
		RootPath:  b.rootPath,
		Pack:      b.pack,
		Prompt:    b.prompt,
		Status:    db.PlanDraft,
		CreatedAt: time.Now().UTC(),
	}
	return plan, b.ops
}
