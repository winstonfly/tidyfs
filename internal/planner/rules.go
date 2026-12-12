package planner

import (
	"fmt"
	"os"
	"path"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/store"
)

const DefaultRuleFileName = "tidyfs.yaml"

type RuleSet struct {
	Version int         `yaml:"version"`
	Pack    string      `yaml:"pack,omitempty"`
	Options RuleOptions `yaml:"options,omitempty"`
	Rules   []Rule      `yaml:"rules"`
}

type RuleOptions struct {
	TopLevelOnly *bool    `yaml:"top_level_only,omitempty"` // Default true for general/YAML rules: do not break existing subdirs
	DedupSHA1    *bool    `yaml:"dedup_sha1,omitempty"`     // Default true: quarantine exact SHA1 duplicates
	FallbackPack *bool    `yaml:"fallback_pack,omitempty"`  // Default false when explicit YAML rules are provided
	Ignore       []string `yaml:"ignore,omitempty"`
}

type Rule struct {
	Name       string         `yaml:"name"`
	Match      MatchCondition `yaml:"match"`
	Action     string         `yaml:"action"` // "move", "trash", "skip"
	To         string         `yaml:"to,omitempty"`
	Confidence float64        `yaml:"confidence,omitempty"`

	compiledRegex *regexp.Regexp
	normExts      map[string]bool
}

type MatchCondition struct {
	Ext          []string `yaml:"ext,omitempty"`           // OR match, e.g. [".pdf", ".docx", ".xlsx", ".ppt"]
	Glob         string   `yaml:"glob,omitempty"`          // Match against filename, e.g. "Screenshot*.png"
	Regex        string   `yaml:"regex,omitempty"`         // Match against filename
	NameContains []string `yaml:"name_contains,omitempty"` // OR match (case-insensitive) against filename
	MinSize      int64    `yaml:"min_size,omitempty"`      // Minimum file size in bytes
	MaxSize      int64    `yaml:"max_size,omitempty"`      // Maximum file size in bytes
}

func (o RuleOptions) IsTopLevelOnly() bool {
	if o.TopLevelOnly == nil {
		return true
	}
	return *o.TopLevelOnly
}

func (o RuleOptions) IsDedupSHA1() bool {
	if o.DedupSHA1 == nil {
		return true
	}
	return *o.DedupSHA1
}

func (o RuleOptions) IsFallbackPack() bool {
	if o.FallbackPack == nil {
		return false
	}
	return *o.FallbackPack
}

// LoadRuleSet reads and validates a tidyfs.yaml file.
func LoadRuleSet(filePath string) (*RuleSet, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, fmt.Errorf("read rules %s: %w", filePath, err)
	}
	return ParseRuleSet(raw)
}

func ParseRuleSet(raw []byte) (*RuleSet, error) {
	var rs RuleSet
	if err := yaml.Unmarshal(raw, &rs); err != nil {
		return nil, fmt.Errorf("parse yaml rules: %w", err)
	}
	if rs.Version == 0 {
		rs.Version = 1
	}
	for i := range rs.Rules {
		r := &rs.Rules[i]
		r.Action = strings.ToLower(strings.TrimSpace(r.Action))
		switch r.Action {
		case "move":
			if strings.TrimSpace(r.To) == "" {
				return nil, fmt.Errorf("rule %q: move action requires 'to' directory", r.Name)
			}
		case "trash", "skip":
		default:
			return nil, fmt.Errorf("rule %q: unsupported action %q (supported: move, trash, skip)", r.Name, r.Action)
		}
		if r.Confidence <= 0 || r.Confidence > 1 {
			r.Confidence = 0.98
		}
		if len(r.Match.Ext) > 0 {
			r.normExts = make(map[string]bool, len(r.Match.Ext))
			for _, e := range r.Match.Ext {
				e = strings.ToLower(strings.TrimSpace(e))
				if e == "" {
					continue
				}
				if !strings.HasPrefix(e, ".") {
					e = "." + e
				}
				r.normExts[e] = true
			}
		}
		if r.Match.Regex != "" {
			re, err := regexp.Compile(r.Match.Regex)
			if err != nil {
				return nil, fmt.Errorf("rule %q: invalid regex %q: %w", r.Name, r.Match.Regex, err)
			}
			r.compiledRegex = re
		}
	}
	return &rs, nil
}

// ApplyRuleSet runs deterministic YAML rules (0 tokens) and returns unmatched nodes.
func ApplyRuleSet(rs *RuleSet, nodes []store.Node, b *harness.PlanBuilder) []store.Node {
	topOnly := rs.Options.IsTopLevelOnly()
	dedup := rs.Options.IsDedupSHA1()

	seenSHA1 := make(map[string]store.Node)
	var unmatched []store.Node

	for _, n := range nodes {
		if n.IsDir {
			continue
		}
		// Never move the rule file itself.
		if strings.EqualFold(n.Name, DefaultRuleFileName) {
			continue
		}
		if isIgnored(n, rs.Options.Ignore) {
			continue
		}
		curDir := store.NormalizeNodeID(path.Dir(n.RelPath))
		if topOnly && curDir != "/" {
			continue
		}

		if dedup && n.SHA1 != "" {
			if orig, dup := seenSHA1[n.SHA1]; dup {
				b.Trash(n, 0.99, fmt.Sprintf("Exact SHA1 duplicate of %s", orig.RelPath))
				continue
			}
			seenSHA1[n.SHA1] = n
		}

		matched := false
		for i := range rs.Rules {
			r := &rs.Rules[i]
			if !r.matches(n) {
				continue
			}
			matched = true
			reason := fmt.Sprintf("Rule: %s", r.Name)
			switch r.Action {
			case "move":
				dstDir := store.NormalizeNodeID(r.To)
				if curDir != dstDir {
					b.Move(n, dstDir, n.Name, r.Confidence, reason)
				}
			case "trash":
				b.Trash(n, r.Confidence, reason)
			case "skip":
				// Explicitly leave untouched.
			}
			break
		}

		if !matched {
			unmatched = append(unmatched, n)
		}
	}

	return unmatched
}

func (r *Rule) matches(n store.Node) bool {
	m := r.Match

	if len(r.normExts) > 0 {
		ext := strings.ToLower(path.Ext(n.Name))
		if !r.normExts[ext] {
			return false
		}
	}
	if m.Glob != "" {
		ok, err := path.Match(strings.ToLower(m.Glob), strings.ToLower(n.Name))
		if err != nil || !ok {
			return false
		}
	}
	if r.compiledRegex != nil {
		if !r.compiledRegex.MatchString(n.Name) {
			return false
		}
	}
	if len(m.NameContains) > 0 {
		lowerName := strings.ToLower(n.Name)
		found := false
		for _, kw := range m.NameContains {
			if kw != "" && strings.Contains(lowerName, strings.ToLower(kw)) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	if m.MinSize > 0 && n.Size < m.MinSize {
		return false
	}
	if m.MaxSize > 0 && n.Size > m.MaxSize {
		return false
	}
	return true
}

func isIgnored(n store.Node, patterns []string) bool {
	rel := strings.TrimPrefix(store.NormalizeNodeID(n.RelPath), "/")
	for _, pat := range patterns {
		pat = strings.TrimSpace(pat)
		if pat == "" {
			continue
		}
		if strings.HasSuffix(pat, "/**") {
			prefix := strings.TrimSuffix(pat, "/**")
			prefix = strings.TrimPrefix(prefix, "/")
			if rel == prefix || strings.HasPrefix(rel, prefix+"/") {
				return true
			}
			continue
		}
		if ok, _ := path.Match(strings.ToLower(pat), strings.ToLower(n.Name)); ok {
			return true
		}
		if ok, _ := path.Match(strings.ToLower(pat), strings.ToLower(rel)); ok {
			return true
		}
	}
	return false
}

// DefaultRuleSetTemplate returns a ready-to-use tidyfs.yaml covering office docs,
// images/screenshots, videos, audio, archives, installers, and ebooks (0 tokens).
func DefaultRuleSetTemplate() string {
	return `# tidyfs declarative rules (0 tokens, deterministic, reversible)
version: 1
pack: general

options:
  top_level_only: true   # Only organize loose top-level files; preserve existing subdirectories
  dedup_sha1: true       # Quarantine exact SHA1 duplicates (requires: tidyfs scan --sha1)
  ignore:
    - "*.crdownload"
    - "*.part"
    - "*.download"

rules:
  - name: Screenshots
    match:
      glob: "Screenshot*"
      ext: [".png", ".jpg", ".jpeg", ".webp"]
    action: move
    to: "/Images/Screenshots"

  - name: Office Documents (Word / PDF / Pages)
    match:
      ext: [".doc", ".docx", ".pdf", ".pages", ".rtf", ".odt"]
    action: move
    to: "/Documents/Docs"

  - name: Spreadsheets (Excel / CSV / Numbers)
    match:
      ext: [".xls", ".xlsx", ".csv", ".tsv", ".numbers", ".ods"]
    action: move
    to: "/Documents/Spreadsheets"

  - name: Presentations (PowerPoint / Keynote)
    match:
      ext: [".ppt", ".pptx", ".key", ".odp"]
    action: move
    to: "/Documents/Slides"

  - name: Text & Markdown Notes
    match:
      ext: [".md", ".txt", ".json", ".yaml", ".yml", ".xml", ".log"]
    action: move
    to: "/Documents/Notes"

  - name: Ebooks
    match:
      ext: [".epub", ".mobi", ".azw3"]
    action: move
    to: "/Documents/Ebooks"

  - name: Images & Photos
    match:
      ext: [".jpg", ".jpeg", ".png", ".heic", ".webp", ".gif", ".svg", ".raw", ".dng"]
    action: move
    to: "/Images"

  - name: Videos
    match:
      ext: [".mkv", ".mp4", ".mov", ".avi", ".ts", ".m2ts", ".webm"]
    action: move
    to: "/Videos"

  - name: Audio
    match:
      ext: [".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg"]
    action: move
    to: "/Audio"

  - name: Archives
    match:
      ext: [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz"]
    action: move
    to: "/Archives"

  - name: Installers & Disk Images
    match:
      ext: [".dmg", ".pkg", ".exe", ".msi", ".deb", ".rpm", ".appimage", ".apk", ".ipa"]
    action: move
    to: "/Installers"
`
}
