package planner

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"regexp"
	"strconv"
	"strings"

	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/store"
)

var (
	videoExts = map[string]bool{
		".mkv": true, ".mp4": true, ".avi": true, ".mov": true,
		".ts": true, ".m2ts": true, ".wmv": true, ".flv": true, ".iso": true,
	}
	subtitleExts = map[string]bool{
		".srt": true, ".ass": true, ".ssa": true, ".vtt": true, ".sup": true,
	}

	reTVEpisode = regexp.MustCompile(`(?i)^(.+?)[.\s_-]+S(\d{1,2})E(\d{1,3})\b`)
	reMovieYear = regexp.MustCompile(`(?i)^(.+?)[.\s_(\[-]+((?:19|20)\d{2})[\]) ._-]*`)
	reRes2160   = regexp.MustCompile(`(?i)\b(2160p|4k|uhd)\b`)
	reRes1080   = regexp.MustCompile(`(?i)\b(1080p|fhd)\b`)
	reRes720    = regexp.MustCompile(`(?i)\b(720p|hd)\b`)
)

type parsedMovie struct {
	Title      string
	Year       string
	Resolution string
	QualityOrd int // 2160 > 1080 > 720 > 0
}

type parsedEpisode struct {
	Title      string
	Season     int
	Episode    int
	Resolution string
}

func planMedia(ctx context.Context, req Request, nodes []store.Node, b *harness.PlanBuilder) error {
	// Index files by directory so subtitles stay paired with their videos.
	filesByDir := make(map[string][]store.Node)
	nodeByPath := make(map[string]store.Node)
	for _, n := range nodes {
		if n.IsDir {
			continue
		}
		dir := path.Dir(store.NormalizeNodeID(n.RelPath))
		filesByDir[dir] = append(filesByDir[dir], n)
		nodeByPath[store.NormalizeNodeID(n.RelPath)] = n
	}

	// Track best quality per movie key ("title|year") for duplicate wash-up.
	type movieCandidate struct {
		node   store.Node
		parsed parsedMovie
		subs   []store.Node
	}
	movieGroups := make(map[string][]movieCandidate)
	var unmatched []store.Node
	claimed := make(map[string]bool)

	for dir, dirFiles := range filesByDir {
		_ = dir
		var videos []store.Node
		var subs []store.Node
		for _, f := range dirFiles {
			ext := strings.ToLower(path.Ext(f.Name))
			if videoExts[ext] {
				videos = append(videos, f)
			} else if subtitleExts[ext] {
				subs = append(subs, f)
			}
		}

		for _, v := range videos {
			pairedSubs := findPairedSubtitles(v, subs)

			if ep, ok := parseTVEpisode(v.Name); ok {
				claimed[v.NodeID] = true
				seasonDir := fmt.Sprintf("/TV/%s/Season %02d", ep.Title, ep.Season)
				ext := path.Ext(v.Name)
				newName := fmt.Sprintf("%s - S%02dE%02d%s", ep.Title, ep.Season, ep.Episode, ext)
				b.Move(v, seasonDir, newName, 0.96, "Matched TV episode naming rule")

				for _, sub := range pairedSubs {
					claimed[sub.NodeID] = true
					subSuffix := extractSubtitleSuffix(v.Name, sub.Name)
					subName := fmt.Sprintf("%s - S%02dE%02d%s", ep.Title, ep.Season, ep.Episode, subSuffix)
					b.Move(sub, seasonDir, subName, 0.95, "Paired sidecar subtitle with episode")
				}
				continue
			}

			if mv, ok := parseMovie(v.Name); ok {
				claimed[v.NodeID] = true
				for _, sub := range pairedSubs {
					claimed[sub.NodeID] = true
				}
				key := strings.ToLower(mv.Title) + "|" + mv.Year
				movieGroups[key] = append(movieGroups[key], movieCandidate{
					node:   v,
					parsed: mv,
					subs:   pairedSubs,
				})
				continue
			}

			unmatched = append(unmatched, v)
			unmatched = append(unmatched, pairedSubs...)
		}
	}

	// Process movie groups (keep highest quality, quarantine lower-quality duplicates, generate NFO).
	for _, group := range movieGroups {
		bestIdx := 0
		for i := 1; i < len(group); i++ {
			if group[i].parsed.QualityOrd > group[bestIdx].parsed.QualityOrd ||
				(group[i].parsed.QualityOrd == group[bestIdx].parsed.QualityOrd && group[i].node.Size > group[bestIdx].node.Size) {
				bestIdx = i
			}
		}

		best := group[bestIdx]
		movieDir := fmt.Sprintf("/Movies/%s (%s)", best.parsed.Title, best.parsed.Year)
		ext := path.Ext(best.node.Name)
		baseStem := fmt.Sprintf("%s (%s)", best.parsed.Title, best.parsed.Year)
		if best.parsed.Resolution != "" {
			baseStem += " - " + best.parsed.Resolution
		}
		newName := baseStem + ext

		b.Move(best.node, movieDir, newName, 0.97, "Matched movie naming rule")
		for _, sub := range best.subs {
			subSuffix := extractSubtitleSuffix(best.node.Name, sub.Name)
			b.Move(sub, movieDir, baseStem+subSuffix, 0.96, "Paired sidecar subtitle with movie")
		}

		if req.GenerateNFO {
			nfoName := baseStem + ".nfo"
			nfoPath := store.NormalizeNodeID(path.Join(movieDir, nfoName))
			if _, exists := nodeByPath[nfoPath]; !exists {
				nfoContent := renderMovieNFO(best.parsed.Title, best.parsed.Year)
				b.Put(movieDir, nfoName, nfoContent, 0.95, "Generate Emby/Jellyfin movie NFO")
			}
		}

		// Quarantine lower-quality duplicates instead of hard deleting.
		for i, cand := range group {
			if i == bestIdx {
				continue
			}
			reason := fmt.Sprintf("Duplicate movie (keeping higher quality %s)", best.node.Name)
			b.Trash(cand.node, 0.90, reason)
			for _, sub := range cand.subs {
				b.Trash(sub, 0.90, "Sidecar subtitle of quarantined duplicate movie")
			}
		}
	}

	// Stage 2: Escalate unmatched files to LLM Agent if configured.
	if len(unmatched) > 0 && req.LLM.Enabled() {
		if err := applyLLMSuggestions(ctx, req, "media", unmatched, nodeByPath, b); err != nil {
			return err
		}
	}

	return nil
}

func parseTVEpisode(name string) (parsedEpisode, bool) {
	stem := strings.TrimSuffix(name, path.Ext(name))
	m := reTVEpisode.FindStringSubmatch(stem)
	if len(m) < 4 {
		return parsedEpisode{}, false
	}
	season, err1 := strconv.Atoi(m[2])
	ep, err2 := strconv.Atoi(m[3])
	if err1 != nil || err2 != nil {
		return parsedEpisode{}, false
	}
	title := cleanTitle(m[1])
	if title == "" {
		return parsedEpisode{}, false
	}
	res, _ := detectResolution(stem)
	return parsedEpisode{
		Title:      title,
		Season:     season,
		Episode:    ep,
		Resolution: res,
	}, true
}

func parseMovie(name string) (parsedMovie, bool) {
	stem := strings.TrimSuffix(name, path.Ext(name))
	m := reMovieYear.FindStringSubmatch(stem)
	if len(m) < 3 {
		return parsedMovie{}, false
	}
	title := cleanTitle(m[1])
	if title == "" {
		return parsedMovie{}, false
	}
	res, ord := detectResolution(stem)
	return parsedMovie{
		Title:      title,
		Year:       m[2],
		Resolution: res,
		QualityOrd: ord,
	}, true
}

func cleanTitle(raw string) string {
	s := strings.NewReplacer(".", " ", "_", " ").Replace(raw)
	s = strings.TrimSpace(s)
	// Collapse multiple spaces.
	return strings.Join(strings.Fields(s), " ")
}

func detectResolution(stem string) (string, int) {
	switch {
	case reRes2160.MatchString(stem):
		return "2160p", 2160
	case reRes1080.MatchString(stem):
		return "1080p", 1080
	case reRes720.MatchString(stem):
		return "720p", 720
	default:
		return "", 0
	}
}

func findPairedSubtitles(video store.Node, subs []store.Node) []store.Node {
	vStem := strings.ToLower(strings.TrimSuffix(video.Name, path.Ext(video.Name)))
	var matched []store.Node
	for _, s := range subs {
		sLower := strings.ToLower(s.Name)
		if strings.HasPrefix(sLower, vStem) {
			matched = append(matched, s)
		}
	}
	return matched
}

func extractSubtitleSuffix(videoName, subName string) string {
	vStem := strings.TrimSuffix(videoName, path.Ext(videoName))
	if len(subName) > len(vStem) && strings.EqualFold(subName[:len(vStem)], vStem) {
		return subName[len(vStem):]
	}
	return path.Ext(subName)
}

func renderMovieNFO(title, year string) string {
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<movie>
  <title>%s</title>
  <year>%s</year>
</movie>
`, xmlEscape(title), xmlEscape(year))
}

func xmlEscape(s string) string {
	return strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	).Replace(s)
}

func applyLLMSuggestions(
	ctx context.Context,
	req Request,
	pack string,
	candidates []store.Node,
	nodeByPath map[string]store.Node,
	b *harness.PlanBuilder,
) error {
	type fileInfo struct {
		Path string `json:"path"`
		Name string `json:"name"`
		Size int64  `json:"size"`
	}
	infos := make([]fileInfo, 0, len(candidates))
	for _, n := range candidates {
		infos = append(infos, fileInfo{Path: n.RelPath, Name: n.Name, Size: n.Size})
	}
	raw, err := json.MarshalIndent(infos, "", "  ")
	if err != nil {
		return err
	}

	client := NewLLMClient(req.LLM)
	suggestions, err := client.SuggestBatch(ctx, pack, req.Prompt, string(raw))
	if err != nil {
		return fmt.Errorf("ai planner failed: %w", err)
	}

	for _, s := range suggestions {
		n, ok := nodeByPath[store.NormalizeNodeID(s.SrcPath)]
		if !ok {
			continue
		}
		conf := s.Confidence
		if conf <= 0 {
			conf = 0.70
		}
		if conf > 1 {
			conf = 1.0
		}
		switch strings.ToLower(s.Action) {
		case "move":
			if s.DstDir != "" {
				b.Move(n, s.DstDir, s.NewName, conf, s.Reason)
			}
		case "rename":
			if s.NewName != "" {
				b.Rename(n, s.NewName, conf, s.Reason)
			}
		case "trash":
			b.Trash(n, conf, s.Reason)
		}
	}
	return nil
}
