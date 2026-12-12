import * as path from 'node:path';
import type { PlanBuilder } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import { applyLLMSuggestions, isLLMEnabled } from './llm.js';
import type { PlanRequest } from './planner.js';

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.avi', '.mov', '.ts', '.m2ts', '.wmv', '.flv', '.iso']);
const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sup']);

const RE_TV = /^(.+?)[.\s_-]+S(\d{1,2})E(\d{1,3})\b/i;
const RE_MOVIE = /^(.+?)[.\s_(\[-]+((?:19|20)\d{2})[\]) ._-]*/i;
const RE_2160 = /\b(2160p|4k|uhd)\b/i;
const RE_1080 = /\b(1080p|fhd)\b/i;
const RE_720 = /\b(720p|hd)\b/i;

function cleanTitle(raw: string): string {
  return raw.replaceAll('.', ' ').replaceAll('_', ' ').trim().replace(/\s+/g, ' ');
}

function detectResolution(stem: string): { label: string; ord: number } {
  if (RE_2160.test(stem)) return { label: '2160p', ord: 2160 };
  if (RE_1080.test(stem)) return { label: '1080p', ord: 1080 };
  if (RE_720.test(stem)) return { label: '720p', ord: 720 };
  return { label: '', ord: 0 };
}

function xmlEscape(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function renderMovieNfo(title: string, year: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<movie>\n  <title>${xmlEscape(title)}</title>\n  <year>${xmlEscape(year)}</year>\n</movie>\n`;
}

function findPairedSubtitles(video: FileNode, subs: FileNode[]): FileNode[] {
  const vStem = video.name.slice(0, video.name.length - path.posix.extname(video.name).length).toLowerCase();
  return subs.filter((s) => s.name.toLowerCase().startsWith(vStem));
}

function extractSubSuffix(videoName: string, subName: string): string {
  const vStem = videoName.slice(0, videoName.length - path.posix.extname(videoName).length);
  if (subName.length > vStem.length && subName.slice(0, vStem.length).toLowerCase() === vStem.toLowerCase()) {
    return subName.slice(vStem.length);
  }
  return path.posix.extname(subName);
}

interface MovieCandidate {
  node: FileNode;
  title: string;
  year: string;
  resolution: string;
  qualityOrd: number;
  subs: FileNode[];
}

export async function planMedia(req: PlanRequest, nodes: FileNode[], b: PlanBuilder): Promise<void> {
  const filesByDir = new Map<string, FileNode[]>();
  const nodeByPath = new Map<string, FileNode>();

  for (const n of nodes) {
    if (n.isDir) continue;
    const norm = normalizeNodeId(n.relPath);
    nodeByPath.set(norm, n);
    const dir = path.posix.dirname(norm);
    const list = filesByDir.get(dir) ?? [];
    list.push(n);
    filesByDir.set(dir, list);
  }

  const movieGroups = new Map<string, MovieCandidate[]>();
  const unmatched: FileNode[] = [];

  for (const dirFiles of filesByDir.values()) {
    const videos = dirFiles.filter((f) => VIDEO_EXTS.has(path.posix.extname(f.name).toLowerCase()));
    const subs = dirFiles.filter((f) => SUB_EXTS.has(path.posix.extname(f.name).toLowerCase()));

    for (const v of videos) {
      const ext = path.posix.extname(v.name);
      const stem = v.name.slice(0, v.name.length - ext.length);
      const pairedSubs = findPairedSubtitles(v, subs);

      const tvMatch = RE_TV.exec(stem);
      if (tvMatch) {
        const title = cleanTitle(tvMatch[1]);
        const season = Number(tvMatch[2]);
        const ep = Number(tvMatch[3]);
        const seasonDir = `/TV/${title}/Season ${String(season).padStart(2, '0')}`;
        const code = `S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}`;
        const newName = `${title} - ${code}${ext}`;
        b.move(v, seasonDir, newName, 0.96, 'Matched TV episode naming rule');

        for (const sub of pairedSubs) {
          const suffix = extractSubSuffix(v.name, sub.name);
          b.move(sub, seasonDir, `${title} - ${code}${suffix}`, 0.95, 'Paired sidecar subtitle with episode');
        }
        continue;
      }

      const mvMatch = RE_MOVIE.exec(stem);
      if (mvMatch) {
        const title = cleanTitle(mvMatch[1]);
        const year = mvMatch[2];
        const res = detectResolution(stem);
        const key = `${title.toLowerCase()}|${year}`;
        const group = movieGroups.get(key) ?? [];
        group.push({
          node: v,
          title,
          year,
          resolution: res.label,
          qualityOrd: res.ord,
          subs: pairedSubs,
        });
        movieGroups.set(key, group);
        continue;
      }

      unmatched.push(v, ...pairedSubs);
    }
  }

  for (const group of movieGroups.values()) {
    let bestIdx = 0;
    for (let i = 1; i < group.length; i++) {
      if (
        group[i].qualityOrd > group[bestIdx].qualityOrd ||
        (group[i].qualityOrd === group[bestIdx].qualityOrd && group[i].node.size > group[bestIdx].node.size)
      ) {
        bestIdx = i;
      }
    }

    const best = group[bestIdx];
    const movieDir = `/Movies/${best.title} (${best.year})`;
    const ext = path.posix.extname(best.node.name);
    const baseStem = best.resolution ? `${best.title} (${best.year}) - ${best.resolution}` : `${best.title} (${best.year})`;

    b.move(best.node, movieDir, baseStem + ext, 0.97, 'Matched movie naming rule');
    for (const sub of best.subs) {
      const suffix = extractSubSuffix(best.node.name, sub.name);
      b.move(sub, movieDir, baseStem + suffix, 0.96, 'Paired sidecar subtitle with movie');
    }

    if (req.generateNfo ?? true) {
      const nfoName = `${baseStem}.nfo`;
      const nfoPath = normalizeNodeId(path.posix.join(movieDir, nfoName));
      if (!nodeByPath.has(nfoPath)) {
        b.put(movieDir, nfoName, renderMovieNfo(best.title, best.year), 0.95, 'Generate Emby/Jellyfin movie NFO');
      }
    }

    for (let i = 0; i < group.length; i++) {
      if (i === bestIdx) continue;
      const dup = group[i];
      b.trash(dup.node, 0.9, `Duplicate movie (keeping higher quality ${best.node.name})`);
      for (const sub of dup.subs) {
        b.trash(sub, 0.9, 'Sidecar subtitle of quarantined duplicate movie');
      }
    }
  }

  if (unmatched.length > 0 && isLLMEnabled(req.llm)) {
    await applyLLMSuggestions(req.llm, 'media', req.prompt, unmatched, nodeByPath, b);
  }
}
