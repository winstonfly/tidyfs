package db

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"

	"github.com/tidyfs/tidyfs/internal/store"
)

type PlanStatus string

const (
	PlanDraft    PlanStatus = "draft"
	PlanApplying PlanStatus = "applying"
	PlanApplied  PlanStatus = "applied"
	PlanReverted PlanStatus = "reverted"
	PlanFailed   PlanStatus = "failed"
)

type OpKind string

const (
	OpMkdir  OpKind = "mkdir"
	OpMove   OpKind = "move"
	OpRename OpKind = "rename"
	OpPut    OpKind = "put"
	OpTrash  OpKind = "trash"
)

type OpStatus string

const (
	OpPending  OpStatus = "pending"
	OpDone     OpStatus = "done"
	OpSkipped  OpStatus = "skipped"
	OpFailed   OpStatus = "failed"
	OpReverted OpStatus = "reverted"
)

type Plan struct {
	TxID      string     `json:"tx_id"`
	StoreID   string     `json:"store_id"`
	RootPath  string     `json:"root_path"`
	Pack      string     `json:"pack"`
	Prompt    string     `json:"prompt"`
	Status    PlanStatus `json:"status"`
	CreatedAt time.Time  `json:"created_at"`
	AppliedAt *time.Time `json:"applied_at,omitempty"`
}

type Op struct {
	OpID        string   `json:"op_id"`
	TxID        string   `json:"tx_id"`
	Seq         int      `json:"seq"`
	Kind        OpKind   `json:"kind"`
	Confidence  float64  `json:"confidence"`
	Reason      string   `json:"reason"`
	PayloadJSON string   `json:"payload_json"`
	InverseJSON string   `json:"inverse_json,omitempty"`
	Status      OpStatus `json:"status"`
	Error       string   `json:"error,omitempty"`
}

type DB struct {
	sql *sql.DB
}

func DefaultDBPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home dir: %w", err)
	}
	return filepath.Join(home, ".tidyfs", "tidyfs.db"), nil
}

func Open(dbPath string) (*DB, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, fmt.Errorf("create db dir: %w", err)
	}
	sqlDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	// SQLite works best with a single writer connection.
	sqlDB.SetMaxOpenConns(1)

	d := &DB{sql: sqlDB}
	if err := d.migrate(); err != nil {
		_ = sqlDB.Close()
		return nil, err
	}
	return d, nil
}

func (d *DB) Close() error {
	return d.sql.Close()
}

func (d *DB) migrate() error {
	schema := `
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS nodes (
	store_id   TEXT NOT NULL,
	node_id    TEXT NOT NULL,
	parent_id  TEXT NOT NULL,
	rel_path   TEXT NOT NULL,
	name       TEXT NOT NULL,
	size       INTEGER NOT NULL,
	sha1       TEXT NOT NULL DEFAULT '',
	is_dir     INTEGER NOT NULL,
	mod_time   TEXT NOT NULL,
	scanned_at TEXT NOT NULL,
	PRIMARY KEY (store_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_nodes_store_parent ON nodes(store_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_store_sha1 ON nodes(store_id, sha1);

CREATE TABLE IF NOT EXISTS plans (
	tx_id      TEXT PRIMARY KEY,
	store_id   TEXT NOT NULL,
	root_path  TEXT NOT NULL,
	pack       TEXT NOT NULL,
	prompt     TEXT NOT NULL,
	status     TEXT NOT NULL,
	created_at TEXT NOT NULL,
	applied_at TEXT
);

CREATE TABLE IF NOT EXISTS ops (
	op_id        TEXT PRIMARY KEY,
	tx_id        TEXT NOT NULL,
	seq          INTEGER NOT NULL,
	kind         TEXT NOT NULL,
	confidence   REAL NOT NULL,
	reason       TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	inverse_json TEXT NOT NULL DEFAULT '',
	status       TEXT NOT NULL,
	error        TEXT NOT NULL DEFAULT '',
	FOREIGN KEY (tx_id) REFERENCES plans(tx_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ops_tx_seq ON ops(tx_id, seq);

CREATE TABLE IF NOT EXISTS sync_tasks (
	task_id        TEXT PRIMARY KEY,
	src_uri        TEXT NOT NULL,
	dst_uri        TEXT NOT NULL,
	size           INTEGER NOT NULL,
	sha1           TEXT NOT NULL DEFAULT '',
	pre_sha1       TEXT NOT NULL DEFAULT '',
	uploaded_parts TEXT NOT NULL DEFAULT '',
	status         TEXT NOT NULL,
	updated_at     TEXT NOT NULL
);
`
	if _, err := d.sql.Exec(schema); err != nil {
		return fmt.Errorf("migrate sqlite schema: %w", err)
	}
	return nil
}

// ReplaceStoreNodes atomically refreshes the Shadow FS snapshot for a given store.
func (d *DB) ReplaceStoreNodes(ctx context.Context, storeID string, nodes []store.Node) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM nodes WHERE store_id = ?`, storeID); err != nil {
		return err
	}

	stmt, err := tx.PrepareContext(ctx, `
INSERT INTO nodes (store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time, scanned_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, n := range nodes {
		isDir := 0
		if n.IsDir {
			isDir = 1
		}
		if _, err := stmt.ExecContext(
			ctx,
			storeID,
			n.NodeID,
			n.ParentID,
			n.RelPath,
			n.Name,
			n.Size,
			n.SHA1,
			isDir,
			n.ModTime.UTC().Format(time.RFC3339Nano),
			now,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (d *DB) ListNodes(ctx context.Context, storeID string) ([]store.Node, error) {
	rows, err := d.sql.QueryContext(ctx, `
SELECT store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time
FROM nodes WHERE store_id = ? ORDER BY rel_path ASC`, storeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []store.Node
	for rows.Next() {
		var n store.Node
		var isDir int
		var modStr string
		if err := rows.Scan(&n.StoreID, &n.NodeID, &n.ParentID, &n.RelPath, &n.Name, &n.Size, &n.SHA1, &isDir, &modStr); err != nil {
			return nil, err
		}
		n.IsDir = isDir == 1
		if t, parseErr := time.Parse(time.RFC3339Nano, modStr); parseErr == nil {
			n.ModTime = t
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

func (d *DB) SavePlan(ctx context.Context, p Plan, ops []Op) error {
	tx, err := d.sql.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var appliedStr *string
	if p.AppliedAt != nil {
		s := p.AppliedAt.UTC().Format(time.RFC3339Nano)
		appliedStr = &s
	}

	_, err = tx.ExecContext(ctx, `
INSERT INTO plans (tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		p.TxID, p.StoreID, p.RootPath, p.Pack, p.Prompt, string(p.Status), p.CreatedAt.UTC().Format(time.RFC3339Nano), appliedStr,
	)
	if err != nil {
		return err
	}

	stmt, err := tx.PrepareContext(ctx, `
INSERT INTO ops (op_id, tx_id, seq, kind, confidence, reason, payload_json, inverse_json, status, error)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, op := range ops {
		if _, err := stmt.ExecContext(ctx,
			op.OpID, p.TxID, op.Seq, string(op.Kind), op.Confidence, op.Reason,
			op.PayloadJSON, op.InverseJSON, string(op.Status), op.Error,
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (d *DB) GetPlan(ctx context.Context, txID string) (*Plan, error) {
	row := d.sql.QueryRowContext(ctx, `
SELECT tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at
FROM plans WHERE tx_id = ?`, txID)

	var p Plan
	var status, createdStr string
	var appliedStr sql.NullString
	if err := row.Scan(&p.TxID, &p.StoreID, &p.RootPath, &p.Pack, &p.Prompt, &status, &createdStr, &appliedStr); err != nil {
		return nil, err
	}
	p.Status = PlanStatus(status)
	if t, err := time.Parse(time.RFC3339Nano, createdStr); err == nil {
		p.CreatedAt = t
	}
	if appliedStr.Valid {
		if t, err := time.Parse(time.RFC3339Nano, appliedStr.String); err == nil {
			p.AppliedAt = &t
		}
	}
	return &p, nil
}

func (d *DB) ListPlans(ctx context.Context, limit int) ([]Plan, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := d.sql.QueryContext(ctx, `
SELECT tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at
FROM plans ORDER BY created_at DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Plan
	for rows.Next() {
		var p Plan
		var status, createdStr string
		var appliedStr sql.NullString
		if err := rows.Scan(&p.TxID, &p.StoreID, &p.RootPath, &p.Pack, &p.Prompt, &status, &createdStr, &appliedStr); err != nil {
			return nil, err
		}
		p.Status = PlanStatus(status)
		if t, err := time.Parse(time.RFC3339Nano, createdStr); err == nil {
			p.CreatedAt = t
		}
		if appliedStr.Valid {
			if t, err := time.Parse(time.RFC3339Nano, appliedStr.String); err == nil {
				p.AppliedAt = &t
			}
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (d *DB) GetOps(ctx context.Context, txID string) ([]Op, error) {
	rows, err := d.sql.QueryContext(ctx, `
SELECT op_id, tx_id, seq, kind, confidence, reason, payload_json, inverse_json, status, error
FROM ops WHERE tx_id = ? ORDER BY seq ASC`, txID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Op
	for rows.Next() {
		var op Op
		var kind, status string
		if err := rows.Scan(&op.OpID, &op.TxID, &op.Seq, &kind, &op.Confidence, &op.Reason, &op.PayloadJSON, &op.InverseJSON, &status, &op.Error); err != nil {
			return nil, err
		}
		op.Kind = OpKind(kind)
		op.Status = OpStatus(status)
		out = append(out, op)
	}
	return out, rows.Err()
}

func (d *DB) UpdatePlanStatus(ctx context.Context, txID string, status PlanStatus, appliedAt *time.Time) error {
	var appliedStr *string
	if appliedAt != nil {
		s := appliedAt.UTC().Format(time.RFC3339Nano)
		appliedStr = &s
	}
	_, err := d.sql.ExecContext(ctx, `
UPDATE plans SET status = ?, applied_at = COALESCE(?, applied_at) WHERE tx_id = ?`,
		string(status), appliedStr, txID)
	return err
}

func (d *DB) UpdateOpResult(ctx context.Context, opID string, status OpStatus, inverseJSON, errMsg string) error {
	_, err := d.sql.ExecContext(ctx, `
UPDATE ops SET status = ?, inverse_json = CASE WHEN ? != '' THEN ? ELSE inverse_json END, error = ?
WHERE op_id = ?`,
		string(status), inverseJSON, inverseJSON, errMsg, opID)
	return err
}
