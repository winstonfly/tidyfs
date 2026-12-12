package planner

import (
	"context"
	"fmt"
	"strings"

	"github.com/tidyfs/tidyfs/internal/db"
	"github.com/tidyfs/tidyfs/internal/harness"
	"github.com/tidyfs/tidyfs/internal/store"
)

type Request struct {
	StoreID     string
	RootPath    string
	Pack        string // "media" or "general"
	Prompt      string
	GenerateNFO bool
	RuleSet     *RuleSet
	LLM         LLMConfig
}

// GeneratePlan builds and validates a deterministic/AI-assisted Plan from Shadow FS nodes.
func GeneratePlan(ctx context.Context, req Request, shadowNodes []store.Node) (db.Plan, []db.Op, harness.ValidationReport, error) {
	pack := strings.ToLower(strings.TrimSpace(req.Pack))
	if pack == "" && req.RuleSet != nil && req.RuleSet.Pack != "" {
		pack = strings.ToLower(strings.TrimSpace(req.RuleSet.Pack))
	}
	if pack == "" {
		pack = "general"
	}

	b := harness.NewPlanBuilder(req.StoreID, req.RootPath, pack, req.Prompt, shadowNodes)

	var err error
	if req.RuleSet != nil {
		unmatched := ApplyRuleSet(req.RuleSet, shadowNodes, b)
		if req.RuleSet.Options.IsFallbackPack() && len(unmatched) > 0 {
			switch pack {
			case "media":
				err = planMedia(ctx, req, unmatched, b)
			case "general":
				err = planGeneral(ctx, req, unmatched, b)
			}
		} else if len(unmatched) > 0 && req.LLM.Enabled() {
			nodeByPath := make(map[string]store.Node, len(unmatched))
			for _, n := range unmatched {
				nodeByPath[store.NormalizeNodeID(n.RelPath)] = n
			}
			err = applyLLMSuggestions(ctx, req, pack, unmatched, nodeByPath, b)
		}
	} else {
		switch pack {
		case "media":
			err = planMedia(ctx, req, shadowNodes, b)
		case "general":
			err = planGeneral(ctx, req, shadowNodes, b)
		default:
			return db.Plan{}, nil, harness.ValidationReport{}, fmt.Errorf("unknown pack %q (supported: media, general)", pack)
		}
	}
	if err != nil {
		return db.Plan{}, nil, harness.ValidationReport{}, err
	}

	plan, ops := b.Build()
	report := harness.ValidatePlan(ops, shadowNodes)
	return plan, ops, report, nil
}
