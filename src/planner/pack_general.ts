import * as path from 'node:path';
import type { PlanBuilder } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import { applyLLMSuggestions, isLLMEnabled } from './llm.js';
import type { PlanRequest } from './planner.js';
import { DEFAULT_RULE_FILE_NAME } from './rules.js';

const GENERAL_CATEGORY_BY_EXT: Record<string, string> = {
  // Office Documents
  '.pdf': '/Documents/Docs',
  '.doc': '/Documents/Docs',
  '.docx': '/Documents/Docs',
  '.pages': '/Documents/Docs',
  '.rtf': '/Documents/Docs',
  '.odt': '/Documents/Docs',
  // Spreadsheets
  '.xls': '/Documents/Spreadsheets',
  '.xlsx': '/Documents/Spreadsheets',
  '.csv': '/Documents/Spreadsheets',
  '.tsv': '/Documents/Spreadsheets',
  '.numbers': '/Documents/Spreadsheets',
  '.ods': '/Documents/Spreadsheets',
  // Presentations
  '.ppt': '/Documents/Slides',
  '.pptx': '/Documents/Slides',
  '.key': '/Documents/Slides',
  '.odp': '/Documents/Slides',
  // Notes & Text
  '.md': '/Documents/Notes',
  '.txt': '/Documents/Notes',
  '.json': '/Documents/Notes',
  '.yaml': '/Documents/Notes',
  '.yml': '/Documents/Notes',
  '.xml': '/Documents/Notes',
  '.log': '/Documents/Notes',
  // Ebooks
  '.epub': '/Documents/Ebooks',
  '.mobi': '/Documents/Ebooks',
  '.azw3': '/Documents/Ebooks',
  // Images
  '.jpg': '/Images',
  '.jpeg': '/Images',
  '.png': '/Images',
  '.webp': '/Images',
  '.gif': '/Images',
  '.heic': '/Images',
  '.svg': '/Images',
  '.raw': '/Images',
  '.dng': '/Images',
  // Videos
  '.mkv': '/Videos',
  '.mp4': '/Videos',
  '.mov': '/Videos',
  '.avi': '/Videos',
  '.ts': '/Videos',
  '.m2ts': '/Videos',
  '.webm': '/Videos',
  // Audio
  '.mp3': '/Audio',
  '.flac': '/Audio',
  '.wav': '/Audio',
  '.m4a': '/Audio',
  '.aac': '/Audio',
  '.ogg': '/Audio',
  // Archives
  '.zip': '/Archives',
  '.tar': '/Archives',
  '.gz': '/Archives',
  '.tgz': '/Archives',
  '.7z': '/Archives',
  '.rar': '/Archives',
  '.bz2': '/Archives',
  '.xz': '/Archives',
  // Installers
  '.dmg': '/Installers',
  '.pkg': '/Installers',
  '.exe': '/Installers',
  '.msi': '/Installers',
  '.deb': '/Installers',
  '.rpm': '/Installers',
  '.appimage': '/Installers',
  '.apk': '/Installers',
  '.ipa': '/Installers',
};

export async function planGeneral(req: PlanRequest, nodes: FileNode[], b: PlanBuilder): Promise<void> {
  const nodeByPath = new Map<string, FileNode>();
  const seenSha1 = new Map<string, FileNode>();
  const unmatched: FileNode[] = [];

  const ordered = [...nodes].sort((a, b) => a.name.length - b.name.length || (a.relPath < b.relPath ? -1 : 1));

  for (const node of ordered) {
    if (node.isDir) continue;
    if (node.name.toLowerCase() === DEFAULT_RULE_FILE_NAME) continue;
    nodeByPath.set(normalizeNodeId(node.relPath), node);

    const curDir = normalizeNodeId(path.posix.dirname(node.relPath));
    if (curDir !== '/') continue; // Preserve existing subdirectories by default

    if (node.sha1) {
      const orig = seenSha1.get(node.sha1);
      if (orig) {
        b.trash(node, 0.99, `Exact SHA1 duplicate of ${orig.relPath}`);
        continue;
      }
      seenSha1.set(node.sha1, node);
    }

    const ext = path.posix.extname(node.name).toLowerCase();
    const targetDir = GENERAL_CATEGORY_BY_EXT[ext];
    if (targetDir) {
      if (curDir !== targetDir) {
        b.move(node, targetDir, node.name, 0.95, `Group ${ext} file into ${targetDir}`);
      }
      continue;
    }

    unmatched.push(node);
  }

  if (unmatched.length > 0 && isLLMEnabled(req.llm)) {
    await applyLLMSuggestions(req.llm, 'general', req.prompt, unmatched, nodeByPath, b);
  }
}
