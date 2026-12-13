<div align="center">

# tidyfs

**像 Git 一样可回滚的智能文件整理、极速查找与流式双向同步工具 —— 仿 Claude Code 交互式终端、0-Token YAML 规则沉淀、内置 MCP Server。**

[![npm version](https://img.shields.io/npm/v/@winstonfly/tidyfs?color=D97757)](https://www.npmjs.com/package/@winstonfly/tidyfs)
[![GitHub Release](https://img.shields.io/github/v/release/winstonfly/tidyfs)](https://github.com/winstonfly/tidyfs/releases)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README_zh.md) · [115 网盘官方插件](https://github.com/winstonfly/tidyfs-driver-115) · [MoviePilot 联动插件](./integrations/moviepilot/README.md)

</div>

---

> **一句话介绍**：安全整理杂乱的下载目录、NAS 影视库和网盘——**零硬删、一键 `/undo` 回滚、AI 沉淀 0-Token YAML 规则、恒定内存流式 `copy` / `mirror` / `bisync` 双向同步**，支持本地、WebDAV、S3 与开放插件协议（含 115 网盘）。

## 为什么做 tidyfs？

| 能力 | **tidyfs** | rclone | Hazel | TinyMediaManager |
|---|:---:|:---:|:---:|:---:|
| **仿 Claude Code 交互式终端（TUI）** | ✅ | ❌ | ❌ | ❌ |
| **Git 级事务日志与 `/undo` 一键回滚** | ✅ | ❌ | ❌ | ❌ |
| **零硬删设计**（所有删除均移入 `.tidyfs_trash`） | ✅ | ❌ | ⚠️ | ❌ |
| **AI 规则沉淀为 0-Token `tidyfs.yaml`** | ✅ | ❌ | ❌ | ❌ |
| **边同步边整理**（PT 保种源目录不动，目标端自动整齐） | ✅ | ❌ | ❌ | ❌ |
| **三方 `bisync` 双向同步 + 冲突保留 + >50% 误删熔断** | ✅ | ⚠️ | ❌ | ❌ |
| **恒定内存流式传输**（50GB+ 4K/蓝光原盘不 OOM） | ✅ | ✅ | N/A | N/A |
| **内置 MCP Server**（Claude Desktop / Cursor 直接调用） | ✅ | ❌ | ❌ | ❌ |
| **开放存储驱动插件协议（TSP v1）** | ✅ | 内置 | ❌ | ❌ |

## 核心特性

- **仿 Claude Code 交互体验**：直接输入 `tidyfs` 进入交互式界面，支持 `/use`、`/ls`、`/plan`、`/sync`、`/find`、`/undo`、`/distill`、`/settings`，带彩色 Diff 预览、审批菜单、实时进度条以及持久化 `↑`/`↓` 历史命令回溯。
- **0-Token 规则引擎 + AI 规则沉淀**：内置 `general`（文档/表格/PDF/压缩包/安装包/图片）与 `media`（电影/剧集/合集，自动保留 `2160p`/`DV`/`HDR`/`H265`/`Atmos` 规格标签）两套规则包，日常整理 **0 Token 消耗**；也可以用自然语言生成方案后一键 `/distill` 沉淀为 `tidyfs.yaml`。
- **Git 级安全可回滚（`node:sqlite`）**：先建本地 Shadow FS 索引 → 生成变更计划预览 Diff → 审批执行并记录逆操作 → 随时 `/undo` 完整还原。
- **通用流式同步与三方 `bisync`**：
  - `copy`：单向增量同步（默认，绝不删目标端文件）
  - `mirror`：严格镜像对齐，目标端多余文件移入 `.tidyfs_trash`（零硬删）
  - `bisync`：基于 SQLite `bisync_state` 的三方比对双向同步（`A ↔ B`），双边冲突自动保留双份（`*.conflict-A/B-<ts>`），>50% 删除自动触发防掉盘熔断
  - 恒定内存流式管道（本地间走 APFS/Linux 零拷贝 `copyFile`，跨 WebDAV/S3 走单趟 SHA1 流式传输）
- **极速模糊查找 & 后台守护**：`/find <关键词>` 与 `--dups` 跨库秒搜；`tidyfs watch` 支持本地 `fs.watch` 与远程网盘低频轮询自动整理。
- **内置 MCP Server**：一行配置接入 Claude Desktop / Cursor，让 AI 助手安全地帮你的电脑和网盘整理文件。
- **开放插件协议（TSP v1）**：通过 JSON-RPC over stdio 无限扩展网盘驱动，官方提供零依赖 Go 编写的 [tidyfs-driver-115](https://github.com/winstonfly/tidyfs-driver-115)（支持终端扫码登录与防风控护栏）。

## 安装

需要 **Node.js ≥ 22.5.0**（使用 Node 原生 `node:sqlite`，免编译）。

```bash
npm install -g @winstonfly/tidyfs
```

或从 GitHub Release 直接安装：

```bash
npm install -g https://github.com/winstonfly/tidyfs/releases/download/v0.2.1/winstonfly-tidyfs-0.2.1.tgz
```

## 快速上手

### 1. 交互式终端（推荐）

```bash
tidyfs
```

进入后可直接输入：
```text
/use ~/Downloads          # 切换本地目录或远程网盘别名（如 /use my115_inbox）
/plan                     # 0-Token 生成整理计划并预览 Diff（确认执行 / 逐项勾选 / 取消）
/undo                     # 一键回滚上一次执行
/find 发票                 # 模糊查找所有已索引文件
/pack media               # 切换到影视整理规则包
/sync ~/WorkA ~/WorkB --mode bisync --dry-run
```

### 2. 命令行模式

```bash
# 整理目录（先预览计划，再执行或回滚）
tidyfs plan ~/Downloads --pack general
tidyfs apply <tx_id>
tidyfs undo <tx_id>

# 通用流式同步（copy | mirror | bisync）
tidyfs sync ~/Downloads ~/Backup --mode copy
tidyfs sync ~/Movies webdav://nas.local:5006/dav/Movies --mode mirror --organize media --dry-run
tidyfs sync ~/WorkA ~/WorkB --mode bisync

# 模糊查找 & 重复文件检测
tidyfs find "合同 2026"
tidyfs find --dups

# 后台自动监听整理
tidyfs watch ~/Downloads --pack general
```

### 3. 接入 Claude Desktop / Cursor（MCP Server）

```json
{
  "mcpServers": {
    "tidyfs": {
      "command": "tidyfs",
      "args": ["mcp"]
    }
  }
}
```

### 4. 接入 115 网盘插件（TSP v1）

安装 [tidyfs-driver-115](https://github.com/winstonfly/tidyfs-driver-115/releases) 后：

```bash
tidyfs settings remote add my115 --driver tidyfs-driver-115 --root-cid 0
tidyfs /use my115:
```

## 开源协议

[MIT](./LICENSE) © winstonfly
