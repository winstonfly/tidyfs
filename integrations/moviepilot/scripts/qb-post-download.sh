#!/usr/bin/env bash
# qBittorrent / Transmission / MoviePilot 下载完成联动脚本
# 功能：保持 PT 做种源目录 100% 不动，调用 tidyfs 边流式同步边按影视规则整理到目标端，
#       同步完成后可选通知 Zinora 触发增量扫库（自动沉淀 L1 指纹）。
#
# qBittorrent 设置 -> 下载 -> Torrent 完成时运行外部程序：
#   /path/to/qb-post-download.sh "%F" "%N"
#
# 常用环境变量（也可直接改下面默认值）：
#   TIDYFS_BIN        tidyfs 可执行文件路径（默认 tidyfs）
#   TIDYFS_DST_URI    目标存储 URI（必填，如 webdav://nas:5006/dav/Media 或 my115_movies: 或 /mnt/media）
#   TIDYFS_MODE       copy | mirror | bisync（默认 copy，保种场景推荐 copy）
#   TIDYFS_PACK       media | general | ""（默认 media）
#   TIDYFS_DRY_RUN    设为 1 则仅预览不写入
#   ZINORA_SCAN_URL   可选：Zinora 增量扫库地址（如 http://127.0.0.1:8096/api/v1/library/scan）
#   ZINORA_API_KEY    可选：Zinora Bearer Token

set -euo pipefail

CONTENT_PATH="${1:-}"
TORRENT_NAME="${2:-unknown}"

TIDYFS_BIN="${TIDYFS_BIN:-tidyfs}"
TIDYFS_DST_URI="${TIDYFS_DST_URI:-}"
TIDYFS_MODE="${TIDYFS_MODE:-copy}"
TIDYFS_PACK="${TIDYFS_PACK:-media}"
TIDYFS_CONCURRENCY="${TIDYFS_CONCURRENCY:-4}"
TIDYFS_DRY_RUN="${TIDYFS_DRY_RUN:-0}"
ZINORA_SCAN_URL="${ZINORA_SCAN_URL:-}"
ZINORA_API_KEY="${ZINORA_API_KEY:-}"
LOG_FILE="${TIDYFS_LOG_FILE:-$HOME/.tidyfs/qb-bridge.log}"

mkdir -p "$(dirname "$LOG_FILE")"
log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"
}

if [[ -z "$CONTENT_PATH" ]]; then
  log "ERROR: 缺少下载路径参数（qBittorrent 请传 \"%F\"）"
  exit 1
fi

if [[ -z "$TIDYFS_DST_URI" ]]; then
  log "ERROR: 请先设置环境变量 TIDYFS_DST_URI（例如 my115_movies: 或 webdav://nas/Media）"
  exit 1
fi

# 若下载的是单文件，取其父目录或建临时软链目录；若是目录则直接同步该目录
SRC_DIR="$CONTENT_PATH"
if [[ -f "$CONTENT_PATH" ]]; then
  SRC_DIR="$(dirname "$CONTENT_PATH")"
fi

CMD=("$TIDYFS_BIN" "sync" "$SRC_DIR" "$TIDYFS_DST_URI" "--mode" "$TIDYFS_MODE" "--concurrency" "$TIDYFS_CONCURRENCY")
if [[ -n "$TIDYFS_PACK" && "$TIDYFS_MODE" != "bisync" ]]; then
  CMD+=("--organize" "$TIDYFS_PACK")
fi
if [[ "$TIDYFS_DRY_RUN" == "1" ]]; then
  CMD+=("--dry-run")
fi

log "START torrent=\"$TORRENT_NAME\" src=\"$SRC_DIR\" dst=\"$TIDYFS_DST_URI\" mode=$TIDYFS_MODE"
if "${CMD[@]}" >> "$LOG_FILE" 2>&1; then
  log "DONE  torrent=\"$TORRENT_NAME\" synced successfully"
else
  log "FAIL  torrent=\"$TORRENT_NAME\" tidyfs exited with $?"
  exit 1
fi

if [[ "$TIDYFS_DRY_RUN" != "1" && -n "$ZINORA_SCAN_URL" ]]; then
  AUTH_HEADER=()
  if [[ -n "$ZINORA_API_KEY" ]]; then
    AUTH_HEADER=(-H "Authorization: Bearer $ZINORA_API_KEY")
  fi
  if curl -fsS -X POST "$ZINORA_SCAN_URL" \
      -H "Content-Type: application/json" \
      "${AUTH_HEADER[@]}" \
      -d '{"mode":"incremental"}' >> "$LOG_FILE" 2>&1; then
    log "ZINORA scan triggered: $ZINORA_SCAN_URL"
  else
    log "WARN: Zinora scan webhook failed (sync itself succeeded)"
  fi
fi
