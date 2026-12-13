# MoviePilot & qBittorrent Integration for tidyfs

将 **MoviePilot（自动追剧/下种）** + **tidyfs（保种不动源、边同步边整理、零硬删可回滚）** + **Zinora（L1 内容指纹秒出刮削）** 串成一条全自动媒体流水线。

---

## 方式一：MoviePilot v2 插件（推荐）

### 1. 安装 `tidyfs`
在运行 MoviePilot 的宿主机或容器内安装 Node ≥ 22.5 与 `@winstonfly/tidyfs`：
```bash
npm install -g @winstonfly/tidyfs
```

### 2. 安装插件
将 [`plugins.v2/tidyfsbridge`](./plugins.v2/tidyfsbridge) 复制到 MoviePilot 的 `app/plugins/tidyfsbridge/` 目录后重启 MoviePilot。

### 3. 页面配置
在 MoviePilot 后台打开 **「TidyFS 智能整理同步桥接」**：
- **启用插件**：开启
- **目标存储 URI**：填 `my115_movies:`、`webdav://nas:5006/dav/Media` 或本地目录 `/mnt/media`
- **同步模式**：推荐 `copy`（增量只增不删，保种最安全）
- **边同步边整理规则包**：`media`（自动归类 Movies/TV 并保留 `2160p`/`DV`/`HDR`/`Atmos` 规格标签）
- **仅预览 (`--dry-run`)**：首次建议先开启跑一次看日志，确认无误再关闭
- **Zinora 扫库 Webhook URL（可选）**：如 `http://127.0.0.1:8096/api/v1/library/scan`，同步完成后自动触发 Zinora 增量扫库

---

## 方式二：qBittorrent 下载完成联动脚本（零插件依赖）

适用于只用 MoviePilot 推种、不想动 MoviePilot 容器环境的场景：

1. 赋予执行权限：
   ```bash
   chmod +x integrations/moviepilot/scripts/qb-post-download.sh
   ```
2. 在 **qBittorrent → 设置 → 下载 → Torrent 完成时运行外部程序** 中填入：
   ```bash
   TIDYFS_DST_URI="webdav://nas:5006/dav/Media" /path/to/qb-post-download.sh "%F" "%N"
   ```
   （若需同步完自动通知 Zinora，追加 `ZINORA_SCAN_URL="http://127.0.0.1:8096/api/v1/library/scan"` 即可）
3. 日志默认输出到 `~/.tidyfs/qb-bridge.log`。
