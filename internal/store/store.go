package store

import (
	"context"
	"time"
)

// Capabilities declares backend-specific behaviors so the Harness can optimize
// batching, cost warnings, and rapid-upload pipelines cleanly.
type Capabilities struct {
	IDBased        bool // true for 115/GDrive, false for Local/S3
	BatchMove      bool // true if backend supports coalesced batch move
	InstantUpload  bool // true if backend supports SHA1 rapid upload
	ServerSideMove bool // false for S3 (copy+delete)
}

// Node represents a file or directory in any storage backend.
type Node struct {
	StoreID  string    `json:"store_id"`
	NodeID   string    `json:"node_id"`   // Path-based stores use normalized rel path (e.g. "/a/b.mkv"); ID-based use remote ID
	ParentID string    `json:"parent_id"` // Parent NodeID ("/" for root children, "" for root itself)
	RelPath  string    `json:"rel_path"`  // Always normalized POSIX path relative to scan root (e.g. "/Movies/a.mkv")
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	SHA1     string    `json:"sha1,omitempty"`
	IsDir    bool      `json:"is_dir"`
	ModTime  time.Time `json:"mod_time"`
}

// ScanOptions controls how List walks a target directory.
type ScanOptions struct {
	ComputeSHA1 bool
	IgnoreTrash bool // Skip /.tidyfs_trash by default
}

// Store is the minimal storage VFS contract required by the Harness.
type Store interface {
	ID() string
	Root() string
	Capabilities() Capabilities

	// List recursively scans the store root and returns all discovered nodes.
	List(ctx context.Context, opts ScanOptions) ([]Node, error)

	// Mkdir creates a single directory under parentID and returns its NodeID.
	// If the directory already exists, it returns its NodeID and existed=true.
	Mkdir(ctx context.Context, parentID, name string) (nodeID string, existed bool, err error)

	// Move moves nodeID into dstParentID with newName (if newName == "", keeps original name).
	// Returns the resulting NodeID (may change on path-based stores, stays same on ID-based stores).
	Move(ctx context.Context, nodeID, dstParentID, newName string) (newNodeID string, err error)

	// Rename renames nodeID in place and returns the resulting NodeID.
	Rename(ctx context.Context, nodeID, newName string) (newNodeID string, err error)

	// Put writes a new small file (e.g. NFO, sidecar metadata) under parentID.
	Put(ctx context.Context, parentID, name string, data []byte) (newNodeID string, err error)

	// Remove deletes a file or an empty directory. Only called by Undo (for newly created
	// artifacts/dirs) or by explicit GC inside the quarantine trash directory.
	Remove(ctx context.Context, nodeID string) error

	// Exists checks whether nodeID currently exists on the backend.
	Exists(ctx context.Context, nodeID string) (bool, error)
}
