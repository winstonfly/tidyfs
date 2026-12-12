package planner

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// LLMConfig holds OpenAI-compatible endpoint settings.
type LLMConfig struct {
	APIKey  string
	BaseURL string
	Model   string
}

func LoadLLMConfigFromEnv() LLMConfig {
	key := os.Getenv("TIDYFS_LLM_API_KEY")
	if key == "" {
		key = os.Getenv("OPENAI_API_KEY")
	}
	baseURL := os.Getenv("TIDYFS_LLM_BASE_URL")
	if baseURL == "" {
		baseURL = os.Getenv("OPENAI_BASE_URL")
	}
	if baseURL == "" {
		baseURL = "https://api.openai.com/v1"
	}
	model := os.Getenv("TIDYFS_LLM_MODEL")
	if model == "" {
		model = "gpt-4o-mini"
	}
	return LLMConfig{
		APIKey:  strings.TrimSpace(key),
		BaseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		Model:   strings.TrimSpace(model),
	}
}

func (c LLMConfig) Enabled() bool {
	return c.APIKey != ""
}

type LLMClient struct {
	cfg  LLMConfig
	http *http.Client
}

func NewLLMClient(cfg LLMConfig) *LLMClient {
	return &LLMClient{
		cfg:  cfg,
		http: &http.Client{Timeout: 60 * time.Second},
	}
}

// LLMSuggestion is the structured action returned by the AI Agent for a single file.
type LLMSuggestion struct {
	SrcPath    string  `json:"src_path"`
	Action     string  `json:"action"`      // "move", "rename", "trash", "skip"
	DstDir     string  `json:"dst_dir"`     // Required for "move" (normalized rel dir, e.g. "/Movies/Title (2023)")
	NewName    string  `json:"new_name"`    // Target filename for "move" or "rename"
	Confidence float64 `json:"confidence"`  // 0.0 to 1.0
	Reason     string  `json:"reason"`
}

type llmPlanResponse struct {
	Suggestions []LLMSuggestion `json:"suggestions"`
}

type chatRequest struct {
	Model          string        `json:"model"`
	Temperature    float64       `json:"temperature"`
	ResponseFormat *respFormat   `json:"response_format,omitempty"`
	Messages       []chatMessage `json:"messages"`
}

type respFormat struct {
	Type string `json:"type"`
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatResponse struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	} `json:"choices"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// SuggestBatch asks an OpenAI-compatible LLM to propose structured actions for a bundle of files.
func (c *LLMClient) SuggestBatch(ctx context.Context, pack, userPrompt string, fileSummaryJSON string) ([]LLMSuggestion, error) {
	systemPrompt := fmt.Sprintf(`You are tidyfs, a careful file organization planner (pack=%s).
Given a JSON list of files and a user instruction, output ONLY a JSON object with this exact schema:
{
  "suggestions": [
    {
      "src_path": "/original/path/file.ext",
      "action": "move" | "rename" | "trash" | "skip",
      "dst_dir": "/Target/Folder",
      "new_name": "Clean Name.ext",
      "confidence": 0.95,
      "reason": "short explanation"
    }
  ]
}
Rules:
- Never invent hard deletes; use "trash" only for obvious duplicates or junk.
- Preserve file extensions.
- Keep sidecar subtitles paired with their video files.
- If unsure, set confidence below 0.80 and explain why in reason.
- Output valid JSON only, no markdown fences.`, pack)

	userMsg := fmt.Sprintf("Instruction: %s\n\nFiles:\n%s", userPrompt, fileSummaryJSON)

	body, err := json.Marshal(chatRequest{
		Model:          c.cfg.Model,
		Temperature:    0.1,
		ResponseFormat: &respFormat{Type: "json_object"},
		Messages: []chatMessage{
			{Role: "system", Content: systemPrompt},
			{Role: "user", Content: userMsg},
		},
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.BaseURL+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("llm request: %w", err)
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("llm status %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var parsed chatResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("decode llm response: %w", err)
	}
	if parsed.Error != nil {
		return nil, fmt.Errorf("llm error: %s", parsed.Error.Message)
	}
	if len(parsed.Choices) == 0 {
		return nil, fmt.Errorf("llm returned no choices")
	}

	content := strings.TrimSpace(parsed.Choices[0].Message.Content)
	content = strings.TrimPrefix(content, "```json")
	content = strings.TrimPrefix(content, "```")
	content = strings.TrimSuffix(content, "```")
	content = strings.TrimSpace(content)

	var out llmPlanResponse
	if err := json.Unmarshal([]byte(content), &out); err != nil {
		return nil, fmt.Errorf("decode llm plan json: %w (raw: %s)", err, content)
	}
	return out.Suggestions, nil
}
