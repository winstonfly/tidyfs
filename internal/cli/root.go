package cli

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/planner"
	"github.com/tidyfs/tidyfs/internal/store"
)

func NewRootCmd() *cobra.Command {
	var dbPath string

	root := &cobra.Command{
		Use:   "tidyfs",
		Short: "AI-powered, Git-like reversible file organizer & sync harness",
		Long:  "tidyfs separates planning from execution: preview every change as a diff, apply safely with zero hard deletes, and undo any transaction in one command.",
	}
	root.PersistentFlags().StringVar(&dbPath, "db", "", "Path to SQLite state database (default ~/.tidyfs/tidyfs.db)")

	openDB := func() (*db.DB, error) {
		p := dbPath
		if p == "" {
			var err error
			p, err = db.DefaultDBPath()
			if err != nil {
				return nil, err
			}
		}
		return db.Open(p)
	}

	root.AddCommand(
		newInitCmd(),
		newScanCmd(openDB),
		newPlanCmd(openDB),
		newDiffCmd(openDB),
		newApplyCmd(openDB),
		newLogCmd(openDB),
		newUndoCmd(openDB),
		newGCCmd(),
	)

	return root
}

func newInitCmd() *cobra.Command {
	var force bool

	cmd := &cobra.Command{
		Use:   "init [dir]",
		Short: "Create a starter tidyfs.yaml declarative rule file (0 tokens)",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			dir := "."
			if len(args) == 1 {
				dir = args[0]
			}
			absDir, err := filepath.Abs(dir)
			if err != nil {
				return err
			}
			target := filepath.Join(absDir, planner.DefaultRuleFileName)
			if !force {
				if _, err := os.Stat(target); err == nil {
					return fmt.Errorf("%s already exists (use --force to overwrite)", target)
				}
			}
			if err := os.WriteFile(target, []byte(planner.DefaultRuleSetTemplate()), 0o644); err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Created %s\n", target)
			return nil
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "Overwrite existing tidyfs.yaml")
	return cmd
}

func newScanCmd(openDB func() (*db.DB, error)) *cobra.Command {
	var computeSHA1 bool

	cmd := &cobra.Command{
		Use:   "scan <dir>",
		Short: "Scan a directory into the local SQLite Shadow FS",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := store.NewLocalStore(args[0])
			if err != nil {
				return err
			}
			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			ctx := cmd.Context()
			nodes, err := st.List(ctx, store.ScanOptions{
				ComputeSHA1: computeSHA1,
				IgnoreTrash: true,
			})
			if err != nil {
				return err
			}
			if err := database.ReplaceStoreNodes(ctx, st.ID(), nodes); err != nil {
				return err
			}

			files, dirs := 0, 0
			for _, n := range nodes {
				if n.IsDir {
					dirs++
				} else {
					files++
				}
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Scanned %s -> %d files, %d dirs stored in Shadow FS\n", st.Root(), files, dirs)
			return nil
		},
	}
	cmd.Flags().BoolVar(&computeSHA1, "sha1", false, "Compute SHA1 hashes for exact duplicate detection")
	return cmd
}

func newPlanCmd(openDB func() (*db.DB, error)) *cobra.Command {
	var pack string
	var rulesPath string
	var generateNFO bool
	var noLLM bool
	var autoScan bool

	cmd := &cobra.Command{
		Use:   "plan <dir> [instruction]",
		Short: "Generate a validated change plan from Shadow FS without touching real files",
		Args:  cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := store.NewLocalStore(args[0])
			if err != nil {
				return err
			}
			prompt := ""
			if len(args) == 2 {
				prompt = args[1]
			}

			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			ctx := cmd.Context()
			nodes, err := database.ListNodes(ctx, st.ID())
			if err != nil {
				return err
			}
			if len(nodes) == 0 || autoScan {
				nodes, err = st.List(ctx, store.ScanOptions{IgnoreTrash: true})
				if err != nil {
					return err
				}
				if err := database.ReplaceStoreNodes(ctx, st.ID(), nodes); err != nil {
					return err
				}
			}

			var ruleSet *planner.RuleSet
			effectiveRules := rulesPath
			if effectiveRules == "" {
				candidate := filepath.Join(st.Root(), planner.DefaultRuleFileName)
				if _, statErr := os.Stat(candidate); statErr == nil {
					effectiveRules = candidate
				}
			}
			if effectiveRules != "" {
				ruleSet, err = planner.LoadRuleSet(effectiveRules)
				if err != nil {
					return err
				}
				fmt.Fprintf(cmd.OutOrStdout(), "Loaded rules from %s\n", effectiveRules)
			}

			var llmCfg planner.LLMConfig
			if !noLLM {
				llmCfg = planner.LoadLLMConfigFromEnv()
			}

			plan, ops, report, err := planner.GeneratePlan(ctx, planner.Request{
				StoreID:     st.ID(),
				RootPath:    st.Root(),
				Pack:        pack,
				Prompt:      prompt,
				GenerateNFO: generateNFO,
				RuleSet:     ruleSet,
				LLM:         llmCfg,
			}, nodes)
			if err != nil {
				return err
			}

			if !report.OK() {
				for _, e := range report.Errors {
					fmt.Fprintf(cmd.ErrOrStderr(), "VALIDATION ERROR: %s\n", e)
				}
				return fmt.Errorf("plan failed safety validation with %d error(s)", len(report.Errors))
			}

			if err := database.SavePlan(ctx, plan, ops); err != nil {
				return err
			}

			fmt.Fprint(cmd.OutOrStdout(), harness.FormatDiff(plan, ops))
			if len(ops) > 0 {
				fmt.Fprintf(cmd.OutOrStdout(), "\nNext step: tidyfs apply %s\n", plan.TxID)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&pack, "pack", "general", "Domain pack to use: media, general")
	cmd.Flags().StringVarP(&rulesPath, "rules", "r", "", "Path to declarative tidyfs.yaml rules file (auto-detected if present in target dir)")
	cmd.Flags().BoolVar(&generateNFO, "nfo", true, "Generate Emby/Jellyfin .nfo metadata files (media pack)")
	cmd.Flags().BoolVar(&noLLM, "no-llm", false, "Run deterministic rules only (disable LLM escalation)")
	cmd.Flags().BoolVar(&autoScan, "rescan", false, "Force a fresh scan before planning")
	return cmd
}

func newDiffCmd(openDB func() (*db.DB, error)) *cobra.Command {
	return &cobra.Command{
		Use:   "diff <tx_id>",
		Short: "Preview a saved plan as a Git-like diff",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			ctx := cmd.Context()
			plan, err := database.GetPlan(ctx, args[0])
			if err != nil {
				return err
			}
			ops, err := database.GetOps(ctx, args[0])
			if err != nil {
				return err
			}
			fmt.Fprint(cmd.OutOrStdout(), harness.FormatDiff(*plan, ops))
			return nil
		},
	}
}

func newApplyCmd(openDB func() (*db.DB, error)) *cobra.Command {
	var minConf float64
	var resume bool
	var yes bool

	cmd := &cobra.Command{
		Use:   "apply <tx_id>",
		Short: "Execute a validated plan and journal every op for rollback",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			ctx := cmd.Context()
			plan, err := database.GetPlan(ctx, args[0])
			if err != nil {
				return err
			}
			ops, err := database.GetOps(ctx, args[0])
			if err != nil {
				return err
			}

			if !yes {
				fmt.Fprint(cmd.OutOrStdout(), harness.FormatDiff(*plan, ops))
				fmt.Fprintf(cmd.OutOrStdout(), "\nApply %d ops to %s? [y/N]: ", len(ops), plan.RootPath)
				reader := bufio.NewReader(cmd.InOrStdin())
				line, _ := reader.ReadString('\n')
				ans := strings.ToLower(strings.TrimSpace(line))
				if ans != "y" && ans != "yes" {
					fmt.Fprintln(cmd.OutOrStdout(), "Aborted.")
					return nil
				}
			}

			st, err := store.NewLocalStore(plan.RootPath)
			if err != nil {
				return err
			}
			exec := harness.NewExecutor(database, st)
			summary, err := exec.Apply(ctx, plan.TxID, harness.ApplyOptions{
				MinConfidence: minConf,
				Resume:        resume,
			})
			if err != nil {
				return err
			}

			// Refresh Shadow FS after successful apply.
			if refreshed, scanErr := st.List(context.Background(), store.ScanOptions{IgnoreTrash: true}); scanErr == nil {
				_ = database.ReplaceStoreNodes(context.Background(), st.ID(), refreshed)
			}

			fmt.Fprintf(cmd.OutOrStdout(), "Applied %s: done=%d skipped=%d failed=%d\n", summary.TxID, summary.Done, summary.Skipped, summary.Failed)
			fmt.Fprintf(cmd.OutOrStdout(), "To revert everything: tidyfs undo %s\n", summary.TxID)
			return nil
		},
	}
	cmd.Flags().Float64Var(&minConf, "min-confidence", 0, "Skip ops below this confidence threshold (e.g. 0.85)")
	cmd.Flags().BoolVar(&resume, "resume", false, "Resume a partially applied or failed transaction")
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "Apply without interactive confirmation")
	return cmd
}

func newLogCmd(openDB func() (*db.DB, error)) *cobra.Command {
	var limit int

	cmd := &cobra.Command{
		Use:   "log",
		Short: "List past plans and transactions (like git log)",
		RunE: func(cmd *cobra.Command, args []string) error {
			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			plans, err := database.ListPlans(cmd.Context(), limit)
			if err != nil {
				return err
			}
			if len(plans) == 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "No transactions found.")
				return nil
			}
			for _, p := range plans {
				fmt.Fprintf(cmd.OutOrStdout(), "%-12s  %-9s  pack=%-8s  %s  %s\n",
					p.TxID, "["+string(p.Status)+"]", p.Pack, p.CreatedAt.Local().Format("2006-01-02 15:04:05"), p.RootPath)
			}
			return nil
		},
	}
	cmd.Flags().IntVarP(&limit, "limit", "n", 20, "Maximum number of transactions to show")
	return cmd
}

func newUndoCmd(openDB func() (*db.DB, error)) *cobra.Command {
	return &cobra.Command{
		Use:   "undo <tx_id>",
		Short: "Roll back an applied transaction completely",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			database, err := openDB()
			if err != nil {
				return err
			}
			defer database.Close()

			ctx := cmd.Context()
			plan, err := database.GetPlan(ctx, args[0])
			if err != nil {
				return err
			}
			st, err := store.NewLocalStore(plan.RootPath)
			if err != nil {
				return err
			}

			exec := harness.NewExecutor(database, st)
			summary, err := exec.Undo(ctx, plan.TxID)
			if err != nil {
				return err
			}

			if refreshed, scanErr := st.List(context.Background(), store.ScanOptions{IgnoreTrash: true}); scanErr == nil {
				_ = database.ReplaceStoreNodes(context.Background(), st.ID(), refreshed)
			}

			fmt.Fprintf(cmd.OutOrStdout(), "Reverted %s (%d ops undone). Target restored.\n", summary.TxID, summary.Reverted)
			return nil
		},
	}
}

func newGCCmd() *cobra.Command {
	var olderThan time.Duration

	cmd := &cobra.Command{
		Use:   "gc <dir>",
		Short: "Permanently purge quarantined files inside /.tidyfs_trash",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			st, err := store.NewLocalStore(args[0])
			if err != nil {
				return err
			}
			removed, err := harness.GCTrash(st.Root(), olderThan)
			if err != nil {
				return err
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Purged %d quarantined transaction folder(s) under %s/%s\n", removed, st.Root(), store.TrashDirName)
			return nil
		},
	}
	cmd.Flags().DurationVar(&olderThan, "older-than", 0, "Only purge trash older than this duration (e.g. 168h for 7 days; 0 purges all)")
	return cmd
}
