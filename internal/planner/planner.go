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
	LLM         LLMConfig
}

// GeneratePlan builds and validates a deterministic/AI-assisted Plan from Shadow FS nodes.
func GeneratePlan(ctx context.Context, req Request, shadowNodes []store.Node) (db.Plan, []db.Op, harness.ValidationReport, error) {
	pack := strings.ToLower(strings.TrimSpace(req.Pack))
	if pack == "" {
		pack = "general"
	}

	b := harness.NewPlanBuilder(req.StoreID, req.RootPath, pack, req.Prompt, shadowNodes)

	var err error
	switch pack {
	case "media":
		err = planMedia(ctx, req, shadowNodes, b)
	case "general":
		err = planGeneral(ctx, req, shadowNodes, b)
	default:
		return db.Plan{}, nil, harness.ValidationReport{}, fmt.Errorf("unknown pack %q (supported: media, general)", pack)
	}
	if err != nil {
		return db.Plan{}, nil, harness.ValidationReport{}, err
	}

	plan, ops := b.Build()
	report := harness.ValidatePlan(ops, shadowNodes)
	return plan, ops, report, nil
}
