package harness_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/planner"
	"github.com/tidyfs/tidyfs/internal/store"
)

func writeTestFile(t *testing.T, root, rel, content string) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func assertExists(t *testing.T, root, rel string, want bool) {
	t.Helper()
	full := filepath.Join(root, filepath.FromSlash(rel))
	_, err := os.Stat(full)
	got := err == nil
	if got != want {
		t.Fatalf("exists(%s) = %v, want %v (err=%v)", rel, got, want, err)
	}
}

func TestMediaPackPlanApplyAndUndo(t *testing.T) {
	ctx := context.Background()
	workDir := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "tidyfs.db")

	// Seed messy media files: 4K + 1080p duplicate movie, paired subtitle, TV episode.
	writeTestFile(t, workDir, "The.Wandering.Earth.II.2023.2160p.WEB-DL.mkv", "4k-video-data")
	writeTestFile(t, workDir, "The.Wandering.Earth.II.2023.2160p.WEB-DL.zh.ass", "zh-sub-data")
	writeTestFile(t, workDir, "The.Wandering.Earth.II.2023.1080p.mp4", "1080p-dup-data")
	writeTestFile(t, workDir, "Three.Body.S01E05.1080p.mkv", "tv-ep5-data")

	st, err := store.NewLocalStore(workDir)
	if err != nil {
		t.Fatal(err)
	}
	database, err := db.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()

	// 1. Scan into Shadow FS.
	nodes, err := st.List(ctx, store.ScanOptions{IgnoreTrash: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := database.ReplaceStoreNodes(ctx, st.ID(), nodes); err != nil {
		t.Fatal(err)
	}

	// 2. Plan using media pack (rules only, no LLM).
	plan, ops, report, err := planner.GeneratePlan(ctx, planner.Request{
		StoreID:     st.ID(),
		RootPath:    st.Root(),
		Pack:        "media",
		Prompt:      "Organize movies and TV",
		GenerateNFO: true,
	}, nodes)
	if err != nil {
		t.Fatal(err)
	}
	if !report.OK() {
		t.Fatalf("expected valid plan, got errors: %v", report.Errors)
	}
	if err := database.SavePlan(ctx, plan, ops); err != nil {
		t.Fatal(err)
	}

	// 3. Apply.
	exec := harness.NewExecutor(database, st)
	summary, err := exec.Apply(ctx, plan.TxID, harness.ApplyOptions{})
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}
	if summary.Failed != 0 || summary.Done == 0 {
		t.Fatalf("unexpected apply summary: %+v", summary)
	}

	// Verify organized layout.
	assertExists(t, workDir, "Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.mkv", true)
	assertExists(t, workDir, "Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.zh.ass", true)
	assertExists(t, workDir, "Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.nfo", true)
	assertExists(t, workDir, "TV/Three Body/Season 01/Three Body - S01E05.mkv", true)
	// Lower-quality duplicate must be quarantined, not hard-deleted.
	assertExists(t, workDir, "The.Wandering.Earth.II.2023.1080p.mp4", false)
	assertExists(t, workDir, ".tidyfs_trash/"+plan.TxID+"/The.Wandering.Earth.II.2023.1080p.mp4", true)

	// 4. Undo completely.
	undoSummary, err := exec.Undo(ctx, plan.TxID)
	if err != nil {
		t.Fatalf("undo failed: %v", err)
	}
	if undoSummary.Reverted != summary.Done {
		t.Fatalf("reverted %d ops, want %d", undoSummary.Reverted, summary.Done)
	}

	// Verify exact restoration of original state.
	assertExists(t, workDir, "The.Wandering.Earth.II.2023.2160p.WEB-DL.mkv", true)
	assertExists(t, workDir, "The.Wandering.Earth.II.2023.2160p.WEB-DL.zh.ass", true)
	assertExists(t, workDir, "The.Wandering.Earth.II.2023.1080p.mp4", true)
	assertExists(t, workDir, "Three.Body.S01E05.1080p.mkv", true)
	assertExists(t, workDir, "Movies", false)
	assertExists(t, workDir, "TV", false)
	assertExists(t, workDir, ".tidyfs_trash", false)
}

func TestGeneralPackSHA1DedupAndUndo(t *testing.T) {
	ctx := context.Background()
	workDir := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "tidyfs.db")

	writeTestFile(t, workDir, "invoice_2026.pdf", "identical-pdf-bytes")
	writeTestFile(t, workDir, "invoice_2026_copy.pdf", "identical-pdf-bytes")
	writeTestFile(t, workDir, "photo.png", "png-bytes")

	st, err := store.NewLocalStore(workDir)
	if err != nil {
		t.Fatal(err)
	}
	database, err := db.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()

	nodes, err := st.List(ctx, store.ScanOptions{ComputeSHA1: true, IgnoreTrash: true})
	if err != nil {
		t.Fatal(err)
	}

	plan, ops, report, err := planner.GeneratePlan(ctx, planner.Request{
		StoreID:  st.ID(),
		RootPath: st.Root(),
		Pack:     "general",
	}, nodes)
	if err != nil || !report.OK() {
		t.Fatalf("plan error=%v report=%+v", err, report)
	}
	if err := database.SavePlan(ctx, plan, ops); err != nil {
		t.Fatal(err)
	}

	exec := harness.NewExecutor(database, st)
	if _, err := exec.Apply(ctx, plan.TxID, harness.ApplyOptions{}); err != nil {
		t.Fatal(err)
	}

	assertExists(t, workDir, "Documents/Docs/invoice_2026.pdf", true)
	assertExists(t, workDir, "Images/photo.png", true)
	assertExists(t, workDir, ".tidyfs_trash/"+plan.TxID+"/invoice_2026_copy.pdf", true)

	if _, err := exec.Undo(ctx, plan.TxID); err != nil {
		t.Fatal(err)
	}
	assertExists(t, workDir, "invoice_2026.pdf", true)
	assertExists(t, workDir, "invoice_2026_copy.pdf", true)
	assertExists(t, workDir, "photo.png", true)
	assertExists(t, workDir, "Documents", false)
	assertExists(t, workDir, "Images", false)
}

func TestYAMLRuleSetOfficeDocsAndTopLevelProtection(t *testing.T) {
	ctx := context.Background()
	workDir := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "tidyfs.db")

	writeTestFile(t, workDir, "report.docx", "word-bytes")
	writeTestFile(t, workDir, "budget.xlsx", "excel-bytes")
	writeTestFile(t, workDir, "deck.pptx", "ppt-bytes")
	writeTestFile(t, workDir, "spec.pdf", "pdf-bytes")
	writeTestFile(t, workDir, "Screenshot-1211.png", "png-bytes")
	writeTestFile(t, workDir, "DobiVersionTests/sample.mkv", "dv-sample")

	rs, err := planner.ParseRuleSet([]byte(planner.DefaultRuleSetTemplate()))
	if err != nil {
		t.Fatal(err)
	}

	st, err := store.NewLocalStore(workDir)
	if err != nil {
		t.Fatal(err)
	}
	database, err := db.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()

	nodes, err := st.List(ctx, store.ScanOptions{IgnoreTrash: true})
	if err != nil {
		t.Fatal(err)
	}

	plan, ops, report, err := planner.GeneratePlan(ctx, planner.Request{
		StoreID:  st.ID(),
		RootPath: st.Root(),
		RuleSet:  rs,
	}, nodes)
	if err != nil || !report.OK() {
		t.Fatalf("plan error=%v report=%+v", err, report)
	}
	if err := database.SavePlan(ctx, plan, ops); err != nil {
		t.Fatal(err)
	}

	exec := harness.NewExecutor(database, st)
	if _, err := exec.Apply(ctx, plan.TxID, harness.ApplyOptions{}); err != nil {
		t.Fatal(err)
	}

	assertExists(t, workDir, "Documents/Docs/report.docx", true)
	assertExists(t, workDir, "Documents/Docs/spec.pdf", true)
	assertExists(t, workDir, "Documents/Spreadsheets/budget.xlsx", true)
	assertExists(t, workDir, "Documents/Slides/deck.pptx", true)
	assertExists(t, workDir, "Images/Screenshots/Screenshot-1211.png", true)
	// Existing subdirectory must remain untouched.
	assertExists(t, workDir, "DobiVersionTests/sample.mkv", true)

	if _, err := exec.Undo(ctx, plan.TxID); err != nil {
		t.Fatal(err)
	}
	assertExists(t, workDir, "report.docx", true)
	assertExists(t, workDir, "budget.xlsx", true)
	assertExists(t, workDir, "deck.pptx", true)
	assertExists(t, workDir, "spec.pdf", true)
	assertExists(t, workDir, "Screenshot-1211.png", true)
	assertExists(t, workDir, "DobiVersionTests/sample.mkv", true)
	assertExists(t, workDir, "Documents", false)
	assertExists(t, workDir, "Images", false)
}
