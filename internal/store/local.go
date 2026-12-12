package store

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const TrashDirName = ".tidyfs_trash"

// LocalStore implements Store against a local filesystem root directory.
// All NodeIDs are normalized POSIX paths rooted at "/" (e.g., "/Movies/foo.mkv").
type LocalStore struct {
	id      string
	rootAbs string
}

// NewLocalStore creates a LocalStore bound strictly to rootDir.
func NewLocalStore(rootDir string) (*LocalStore, error) {
	abs, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, fmt.Errorf("resolve root dir: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return nil, fmt.Errorf("stat root dir: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("root path is not a directory: %s", abs)
	}
	return &LocalStore{
		id:      "local:" + abs,
		rootAbs: abs,
	}, nil
}

func (s *LocalStore) ID() string   { return s.id }
func (s *LocalStore) Root() string { return s.rootAbs }

func (s *LocalStore) Capabilities() Capabilities {
	return Capabilities{
		IDBased:        false,
		BatchMove:      false,
		InstantUpload:  false,
		ServerSideMove: true,
	}
}

// NormalizeNodeID turns any relative path into a canonical "/a/b" form.
func NormalizeNodeID(p string) string {
	clean := path.Clean("/" + strings.TrimSpace(strings.ReplaceAll(p, "\\", "/")))
	if clean == "." || clean == "" {
		return "/"
	}
	return clean
}

// safeAbs resolves a canonical NodeID ("/a/b") into an absolute OS path,
// guaranteeing it cannot escape s.rootAbs.
func (s *LocalStore) safeAbs(nodeID string) (string, error) {
	norm := NormalizeNodeID(nodeID)
	rel := strings.TrimPrefix(norm, "/")
	full := filepath.Join(s.rootAbs, filepath.FromSlash(rel))

	relCheck, err := filepath.Rel(s.rootAbs, full)
	if err != nil {
		return "", fmt.Errorf("resolve relative path: %w", err)
	}
	if relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path escapes store root: %s", nodeID)
	}
	return full, nil
}

func (s *LocalStore) List(ctx context.Context, opts ScanOptions) ([]Node, error) {
	var nodes []Node
	err := filepath.WalkDir(s.rootAbs, func(absPath string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if absPath == s.rootAbs {
			return nil
		}

		name := d.Name()
		// Skip internal state dir and optionally trash dir
		if d.IsDir() && name == ".tidyfs" {
			return filepath.SkipDir
		}
		if opts.IgnoreTrash && d.IsDir() && name == TrashDirName {
			return filepath.SkipDir
		}
		// Skip macOS clutter
		if name == ".DS_Store" {
			return nil
		}

		relOS, err := filepath.Rel(s.rootAbs, absPath)
		if err != nil {
			return err
		}
		relPosix := NormalizeNodeID(filepath.ToSlash(relOS))
		parentPosix := path.Dir(relPosix)

		info, err := d.Info()
		if err != nil {
			return err
		}

		node := Node{
			StoreID:  s.id,
			NodeID:   relPosix,
			ParentID: parentPosix,
			RelPath:  relPosix,
			Name:     name,
			Size:     info.Size(),
			IsDir:    d.IsDir(),
			ModTime:  info.ModTime().UTC(),
		}

		if !d.IsDir() && opts.ComputeSHA1 {
			sum, err := HashFileSHA1(absPath)
			if err != nil {
				return fmt.Errorf("sha1 %s: %w", relPosix, err)
			}
			node.SHA1 = sum
		}

		nodes = append(nodes, node)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return nodes, nil
}

func (s *LocalStore) Mkdir(_ context.Context, parentID, name string) (string, bool, error) {
	if strings.ContainsAny(name, `/\`) || name == "" || name == "." || name == ".." {
		return "", false, fmt.Errorf("invalid directory name: %q", name)
	}
	targetID := NormalizeNodeID(path.Join(NormalizeNodeID(parentID), name))
	abs, err := s.safeAbs(targetID)
	if err != nil {
		return "", false, err
	}
	if info, statErr := os.Stat(abs); statErr == nil {
		if !info.IsDir() {
			return "", false, fmt.Errorf("target exists and is not a directory: %s", targetID)
		}
		return targetID, true, nil
	}
	if err := os.Mkdir(abs, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return targetID, true, nil
		}
		return "", false, fmt.Errorf("mkdir %s: %w", targetID, err)
	}
	return targetID, false, nil
}

func (s *LocalStore) Move(_ context.Context, nodeID, dstParentID, newName string) (string, error) {
	srcID := NormalizeNodeID(nodeID)
	srcAbs, err := s.safeAbs(srcID)
	if err != nil {
		return "", err
	}
	if newName == "" {
		newName = path.Base(srcID)
	}
	if strings.ContainsAny(newName, `/\`) || newName == "." || newName == ".." {
		return "", fmt.Errorf("invalid target name: %q", newName)
	}

	dstParentNorm := NormalizeNodeID(dstParentID)
	dstParentAbs, err := s.safeAbs(dstParentNorm)
	if err != nil {
		return "", err
	}
	if info, statErr := os.Stat(dstParentAbs); statErr != nil || !info.IsDir() {
		return "", fmt.Errorf("destination parent directory does not exist: %s", dstParentNorm)
	}

	dstID := NormalizeNodeID(path.Join(dstParentNorm, newName))
	dstAbs, err := s.safeAbs(dstID)
	if err != nil {
		return "", err
	}
	if srcAbs == dstAbs {
		return dstID, nil
	}
	if _, statErr := os.Stat(dstAbs); statErr == nil {
		return "", fmt.Errorf("destination already exists: %s", dstID)
	}

	if err := os.Rename(srcAbs, dstAbs); err != nil {
		return "", fmt.Errorf("move %s -> %s: %w", srcID, dstID, err)
	}
	return dstID, nil
}

func (s *LocalStore) Rename(ctx context.Context, nodeID, newName string) (string, error) {
	srcID := NormalizeNodeID(nodeID)
	parentID := path.Dir(srcID)
	return s.Move(ctx, srcID, parentID, newName)
}

func (s *LocalStore) Put(_ context.Context, parentID, name string, data []byte) (string, error) {
	if strings.ContainsAny(name, `/\`) || name == "" || name == "." || name == ".." {
		return "", fmt.Errorf("invalid file name: %q", name)
	}
	parentNorm := NormalizeNodeID(parentID)
	targetID := NormalizeNodeID(path.Join(parentNorm, name))
	abs, err := s.safeAbs(targetID)
	if err != nil {
		return "", err
	}
	if _, statErr := os.Stat(abs); statErr == nil {
		return "", fmt.Errorf("file already exists: %s", targetID)
	}
	if err := os.WriteFile(abs, data, 0o644); err != nil {
		return "", fmt.Errorf("write %s: %w", targetID, err)
	}
	return targetID, nil
}

func (s *LocalStore) Remove(_ context.Context, nodeID string) error {
	norm := NormalizeNodeID(nodeID)
	if norm == "/" {
		return errors.New("refusing to remove store root")
	}
	abs, err := s.safeAbs(norm)
	if err != nil {
		return err
	}
	if err := os.Remove(abs); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", norm, err)
	}
	return nil
}

func (s *LocalStore) Exists(_ context.Context, nodeID string) (bool, error) {
	abs, err := s.safeAbs(nodeID)
	if err != nil {
		return false, err
	}
	_, err = os.Stat(abs)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, err
}

// HashFileSHA1 computes the lowercase hex SHA1 digest of a local file.
func HashFileSHA1(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha1.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
