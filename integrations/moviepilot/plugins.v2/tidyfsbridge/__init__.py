"""
TidyFSBridge — Lightweight MoviePilot v2 Plugin for tidyfs.

Listens to MoviePilot transfer/download events and delegates reversible,
0-token media organization & constant-memory streaming sync (copy/mirror/bisync)
to the `tidyfs` CLI without mutating PT seeding sources.
"""

from __future__ import annotations

import shutil
import subprocess
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

try:
    from app.core.event import Event, eventmanager
    from app.log import logger
    from app.plugins import _PluginBase
    from app.schemas.types import EventType
except ImportError:  # Fallback stubs for local syntax/unit verification outside MoviePilot
    import logging

    logger = logging.getLogger("TidyFSBridge")

    class _PluginBase:  # type: ignore[no-redef]
        def update_config(self, config: dict) -> None:
            pass

    class Event:  # type: ignore[no-redef]
        event_data: Dict[str, Any] = {}

    class EventType:  # type: ignore[no-redef]
        TransferComplete = "transfer.complete"

    class _DummyEventManager:
        def register(self, *_args: Any, **_kwargs: Any):
            def _dec(fn: Any) -> Any:
                return fn

            return _dec

    eventmanager = _DummyEventManager()


class TidyFSBridge(_PluginBase):
    plugin_name = "TidyFS 智能整理同步桥接"
    plugin_desc = "下载/整理完成后自动调用 tidyfs 进行零硬删可回滚整理与跨盘流式同步（支持本地/115/WebDAV/S3），保持 PT 保种源不动。"
    plugin_icon = "https://raw.githubusercontent.com/winstonfly/tidyfs/main/docs/icon.png"
    plugin_version = "0.1.0"
    plugin_author = "winstonfly"
    author_url = "https://github.com/winstonfly/tidyfs"
    plugin_config_prefix = "tidyfsbridge_"
    plugin_order = 30
    auth_level = 1

    _enabled: bool = False
    _tidyfs_bin: str = "tidyfs"
    _src_override: str = ""
    _dst_uri: str = ""
    _sync_mode: str = "copy"
    _organize_pack: str = "media"
    _concurrency: int = 4
    _dry_run: bool = False
    _zinora_scan_url: str = ""
    _zinora_api_key: str = ""
    _run_once: bool = False

    def init_plugin(self, config: Optional[dict] = None) -> None:
        if not config:
            return
        self._enabled = bool(config.get("enabled", False))
        self._tidyfs_bin = str(config.get("tidyfs_bin") or "tidyfs").strip()
        self._src_override = str(config.get("src_override") or "").strip()
        self._dst_uri = str(config.get("dst_uri") or "").strip()
        mode = str(config.get("sync_mode") or "copy").strip().lower()
        self._sync_mode = mode if mode in ("copy", "mirror", "bisync") else "copy"
        self._organize_pack = str(config.get("organize_pack") or "media").strip()
        try:
            self._concurrency = max(1, int(config.get("concurrency") or 4))
        except (TypeError, ValueError):
            self._concurrency = 4
        self._dry_run = bool(config.get("dry_run", False))
        self._zinora_scan_url = str(config.get("zinora_scan_url") or "").strip()
        self._zinora_api_key = str(config.get("zinora_api_key") or "").strip()
        self._run_once = bool(config.get("run_once", False))

        if self._run_once:
            self._run_once = False
            config["run_once"] = False
            self.update_config(config)
            if self._src_override and self._dst_uri:
                logger.info(f"[TidyFSBridge] 手动触发一次同步: {self._src_override} -> {self._dst_uri}")
                self._run_tidyfs_sync(self._src_override)
            else:
                logger.warning("[TidyFSBridge] 手动触发需要填写「源目录」与「目标 URI」。")

    def get_state(self) -> bool:
        return self._enabled

    def get_api(self) -> List[Dict[str, Any]]:
        return []

    def get_form(self) -> Tuple[List[dict], Dict[str, Any]]:
        return [
            {
                "component": "VForm",
                "content": [
                    {
                        "component": "VRow",
                        "content": [
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VSwitch",
                                        "props": {"model": "enabled", "label": "启用插件"},
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VSwitch",
                                        "props": {"model": "dry_run", "label": "仅预览 (--dry-run)"},
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VSwitch",
                                        "props": {"model": "run_once", "label": "保存后立即执行一次"},
                                    }
                                ],
                            },
                        ],
                    },
                    {
                        "component": "VRow",
                        "content": [
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 6},
                                "content": [
                                    {
                                        "component": "VTextField",
                                        "props": {
                                            "model": "src_override",
                                            "label": "源目录（留空则自动取事件目标路径）",
                                            "placeholder": "/downloads/complete",
                                        },
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 6},
                                "content": [
                                    {
                                        "component": "VTextField",
                                        "props": {
                                            "model": "dst_uri",
                                            "label": "目标存储 URI（必填）",
                                            "placeholder": "my115_movies: 或 webdav://nas:5006/dav/Media",
                                        },
                                    }
                                ],
                            },
                        ],
                    },
                    {
                        "component": "VRow",
                        "content": [
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VSelect",
                                        "props": {
                                            "model": "sync_mode",
                                            "label": "同步模式",
                                            "items": [
                                                {"title": "copy（增量只增不删，最安全）", "value": "copy"},
                                                {"title": "mirror（镜像，多余文件移入回收站）", "value": "mirror"},
                                                {"title": "bisync（三方双向同步，保留冲突）", "value": "bisync"},
                                            ],
                                        },
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VSelect",
                                        "props": {
                                            "model": "organize_pack",
                                            "label": "边同步边整理规则包",
                                            "items": [
                                                {"title": "media（影视规范目录）", "value": "media"},
                                                {"title": "general（通用文档分类）", "value": "general"},
                                                {"title": "不整理（原样同步）", "value": ""},
                                            ],
                                        },
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VTextField",
                                        "props": {
                                            "model": "tidyfs_bin",
                                            "label": "tidyfs 命令路径",
                                            "placeholder": "tidyfs",
                                        },
                                    }
                                ],
                            },
                        ],
                    },
                    {
                        "component": "VRow",
                        "content": [
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 8},
                                "content": [
                                    {
                                        "component": "VTextField",
                                        "props": {
                                            "model": "zinora_scan_url",
                                            "label": "Zinora 扫库 Webhook URL（可选）",
                                            "placeholder": "http://127.0.0.1:8096/api/v1/library/scan",
                                        },
                                    }
                                ],
                            },
                            {
                                "component": "VCol",
                                "props": {"cols": 12, "md": 4},
                                "content": [
                                    {
                                        "component": "VTextField",
                                        "props": {
                                            "model": "zinora_api_key",
                                            "label": "Zinora Bearer Token（可选）",
                                            "type": "password",
                                        },
                                    }
                                ],
                            },
                        ],
                    },
                ],
            }
        ], {
            "enabled": False,
            "tidyfs_bin": "tidyfs",
            "src_override": "",
            "dst_uri": "",
            "sync_mode": "copy",
            "organize_pack": "media",
            "concurrency": 4,
            "dry_run": False,
            "zinora_scan_url": "",
            "zinora_api_key": "",
            "run_once": False,
        }

    def get_page(self) -> List[dict]:
        return []

    def stop_service(self) -> None:
        pass

    @eventmanager.register(EventType.TransferComplete)
    def on_transfer_complete(self, event: Event) -> None:
        if not self._enabled or not self._dst_uri:
            return
        data = event.event_data or {}
        src_path = self._src_override
        if not src_path:
            transferinfo = data.get("transferinfo")
            if transferinfo is not None:
                target_item = getattr(transferinfo, "target_diritem", None) or getattr(transferinfo, "target_item", None)
                src_path = getattr(target_item, "path", "") or ""
        if not src_path:
            logger.debug("[TidyFSBridge] 未提取到有效源目录，跳过本次事件。")
            return
        self._run_tidyfs_sync(src_path)

    def _run_tidyfs_sync(self, src_path: str) -> bool:
        bin_path = shutil.which(self._tidyfs_bin) or self._tidyfs_bin
        cmd: List[str] = [
            bin_path,
            "sync",
            src_path,
            self._dst_uri,
            "--mode",
            self._sync_mode,
            "--concurrency",
            str(self._concurrency),
        ]
        if self._organize_pack and self._sync_mode != "bisync":
            cmd.extend(["--organize", self._organize_pack])
        if self._dry_run:
            cmd.append("--dry-run")

        logger.info(f"[TidyFSBridge] 执行命令: {' '.join(cmd)}")
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=3600,
                check=False,
            )
            if proc.stdout:
                logger.info(f"[TidyFSBridge] stdout:\n{proc.stdout.strip()}")
            if proc.returncode != 0:
                logger.error(f"[TidyFSBridge] 退出码 {proc.returncode}: {proc.stderr.strip()}")
                return False
        except FileNotFoundError:
            logger.error(f"[TidyFSBridge] 未找到 tidyfs 命令: {self._tidyfs_bin}，请先安装 @winstonfly/tidyfs")
            return False
        except Exception as exc:
            logger.error(f"[TidyFSBridge] 执行异常: {exc}")
            return False

        if not self._dry_run and self._zinora_scan_url:
            self._notify_zinora_scan()
        return True

    def _notify_zinora_scan(self) -> None:
        try:
            headers = {"Content-Type": "application/json"}
            if self._zinora_api_key:
                headers["Authorization"] = f"Bearer {self._zinora_api_key}"
            req = urllib.request.Request(
                self._zinora_scan_url,
                data=b'{"mode":"incremental"}',
                headers=headers,
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                logger.info(f"[TidyFSBridge] 已通知 Zinora 增量扫库: HTTP {resp.status}")
        except Exception as exc:
            logger.warning(f"[TidyFSBridge] 通知 Zinora 扫库失败（不影响同步结果）: {exc}")
