import * as path from 'node:path';
import type { PlanBuilder } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import { applyLLMSuggestions, isLLMEnabled } from './llm.js';
import type { PlanRequest } from './planner.js';
import { isTMDBEnabled, TMDBClient, type TMDBMovie } from './tmdb.js';

const VIDEO_EXTS = new Set(['.mkv', '.mp4', '.avi', '.mov', '.ts', '.m2ts', '.wmv', '.flv', '.iso']);
const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sup']);

const RE_TV = /^(.+?)[.\s_-]+S(\d{1,2})E(\d{1,3})\b/i;
const RE_MOVIE = /^(.+?)[.\s_(\[-]+((?:19|20)\d{2})[\]) ._-]*/i;
const RE_2160 = /\b(2160p|4k|uhd)\b/i;
const RE_1080 = /\b(1080p|fhd)\b/i;
const RE_720 = /\b(720p|hd)\b/i;

const ORGANIZED_MEDIA_ROOTS = new Set(['movies', 'tv', 'collections', 'anime']);
const RE_AD_BRACKET = /[【\[][^】\]]*(?:发布|首发|www\.|\.com|\.cn|\.co|影视|剧集网|蓝光资源|高码版|帧率|字幕|音轨|配音|无台标|无水印|杜比视界|完结剧集|剧场版|原盘|港版|真人秀|国语|粤语|中字|双语|全\d+集|共\d+G|[\d.]+GB|[\d.]+TB|4k|2160p|1080p)[^】\]]*[】\]]/gi;
const RE_LEADING_TAG = /^(?:【[^】]+】|\[[^\]]+\])\s*/;
const RE_YEAR = /\b((?:19|20)\d{2})\b/;
const RE_SEASON_FOLDER = /(?:S\d{1,2}\b|第[一二三四五六七八九十\d]+季|全\d+集|完结剧集|【(?:国产剧|国剧|美剧|韩剧|日剧|英剧|港剧|台剧)】)/i;
const RE_COLLECTION_FOLDER = /(?:合集|全集|合辑|系列|六部曲|三部曲|\d+部高分|\d+部\(|作品合集)/i;
const RE_ANIME_FOLDER = /(?:【(?:动漫|动画)】|\bAnime\b)/i;
const RE_MEDIA_HINT = /(?:2160p|1080p|1080i|720p|4k|uhd|blu-?ray|web-?dl|h265|h264|hevc|x265|x264|remux|dvdrip|hdtv|\.mkv|\.mp4|\.iso|\b(?:19|20)\d{2}\b)/i;

function stripFolderAds(raw: string): string {
  let s = raw.trim();
  // Remove ad brackets first
  s = s.replace(RE_AD_BRACKET, ' ');
  // Remove remaining leading category tags like 【国产剧】【古装】
  while (RE_LEADING_TAG.test(s)) {
    s = s.replace(RE_LEADING_TAG, '');
  }
  // Strip trailing file extension if folder was named after a file (e.g. ".mkv", ".iso", ".mp4")
  s = s.replace(/\.(?:mkv|mp4|iso|avi|ts)$/i, '');
  // Cut off technical release specs starting at resolution/codec/year when preceded by title
  const specCut = /\s*[.\s_-]+(?:2160p|1080p|1080i|720p|4K|UHD|Blu-?Ray|WEB-DL|HR-HDTV|DVDRip|HDTV|NEW\.REMASTERED|KOREAN)\b.*$/i;
  s = s.replace(specCut, '');
  // Clean dots/underscores if title has no CJK characters or mixed release dots
  s = s.replaceAll('_', ' ').replace(/\.+/g, ' ').replace(/\s+/g, ' ').trim();
  // Strip trailing punctuation/dashes
  s = s.replace(/[\s\-–—.]+$/, '').trim();
  return s;
}

function classifyMediaFolder(name: string): { dstDir: string; cleanName: string; confidence: number; reason: string } | null {
  if (ORGANIZED_MEDIA_ROOTS.has(name.toLowerCase())) return null;
  if (!RE_MEDIA_HINT.test(name) && !RE_SEASON_FOLDER.test(name) && !RE_COLLECTION_FOLDER.test(name) && !RE_ANIME_FOLDER.test(name)) {
    return null;
  }

  const yearMatch = RE_YEAR.exec(name);
  const year = yearMatch?.[1] ?? '';

  if (RE_ANIME_FOLDER.test(name)) {
    const clean = stripFolderAds(name) || name;
    return { dstDir: '/Anime', cleanName: clean, confidence: 0.94, reason: 'Matched anime folder rule' };
  }

  if (RE_COLLECTION_FOLDER.test(name)) {
    const clean = stripFolderAds(name) || name;
    return { dstDir: '/Collections', cleanName: clean, confidence: 0.93, reason: 'Matched media collection folder rule' };
  }

  if (RE_SEASON_FOLDER.test(name)) {
    let clean = stripFolderAds(name);
    if (year) {
      clean = clean.replace(new RegExp(`[.\\s_-]*${year}.*$`), '').trim();
    }
    const seasonMatch = /\b(S\d{1,2})\b/i.exec(name);
    if (!clean) clean = name;
    let finalName = clean;
    if (year && !finalName.includes(year)) finalName = `${finalName} (${year})`;
    else if (seasonMatch && !finalName.toLowerCase().includes(seasonMatch[1].toLowerCase())) {
      finalName = `${finalName} ${seasonMatch[1].toUpperCase()}`;
    }
    return { dstDir: '/TV', cleanName: finalName, confidence: 0.94, reason: 'Matched TV series folder rule' };
  }

  // Movie folder
  let clean = stripFolderAds(name);
  if (year) {
    clean = clean.replace(new RegExp(`[.\\s_-]*${year}.*$`), '').trim();
  }
  if (!clean) return null;
  const finalName = year ? `${clean} (${year})` : clean;
  return { dstDir: '/Movies', cleanName: finalName, confidence: 0.93, reason: 'Matched movie folder rule (cleaned ad tags)' };
}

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

function renderMovieNfo(title: string, year: string, tmdb?: TMDBMovie | null): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<movie>',
    `  <title>${xmlEscape(tmdb?.title || title)}</title>`,
  ];
  if (tmdb?.originalTitle && tmdb.originalTitle !== (tmdb.title || title)) {
    lines.push(`  <originaltitle>${xmlEscape(tmdb.originalTitle)}</originaltitle>`);
  }
  lines.push(`  <year>${xmlEscape(tmdb?.year || year)}</year>`);
  if (tmdb?.id) {
    lines.push(`  <tmdbid>${tmdb.id}</tmdbid>`);
    lines.push(`  <uniqueid type="tmdb" default="true">${tmdb.id}</uniqueid>`);
  }
  if (tmdb?.releaseDate) {
    lines.push(`  <premiered>${xmlEscape(tmdb.releaseDate)}</premiered>`);
  }
  if (tmdb?.voteAverage) {
    lines.push(`  <rating>${tmdb.voteAverage.toFixed(1)}</rating>`);
  }
  if (tmdb?.overview) {
    lines.push(`  <plot>${xmlEscape(tmdb.overview)}</plot>`);
  }
  lines.push('</movie>', '');
  return lines.join('\n');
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
  const topLevelDirs: FileNode[] = [];

  for (const n of nodes) {
    const norm = normalizeNodeId(n.relPath);
    nodeByPath.set(norm, n);
    if (n.isDir) {
      if (n.parentId === '/' || n.parentId === '' || path.posix.dirname(norm) === '/') {
        topLevelDirs.push(n);
      }
      continue;
    }
    const dir = path.posix.dirname(norm);
    const list = filesByDir.get(dir) ?? [];
    list.push(n);
    filesByDir.set(dir, list);
  }

  // If this is a shallow cloud listing (e.g. 115 max_depth=1) or contains top-level movie/TV release folders,
  // organize those folders directly when no nested video files were scanned inside them.
  const claimedFolderDst = new Map<string, number>();
  for (const dirNode of topLevelDirs) {
    const hasScannedChildren = filesByDir.has(normalizeNodeId(dirNode.relPath));
    if (hasScannedChildren) continue;
    const classified = classifyMediaFolder(dirNode.name);
    if (!classified) continue;

    let finalName = classified.cleanName;
    let conf = classified.confidence;
    let reason = classified.reason;
    const baseKey = normalizeNodeId(path.posix.join(classified.dstDir, finalName)).toLowerCase();
    const count = (claimedFolderDst.get(baseKey) ?? 0) + 1;
    claimedFolderDst.set(baseKey, count);
    if (count > 1) {
      finalName = `${finalName} (${count})`;
      conf = 0.78;
      reason = `${reason} (duplicate name disambiguated #${count} — please review)`;
    }
    b.move(dirNode, classified.dstDir, finalName, conf, reason);
  }

  const movieGroups = new Map<string, MovieCandidate[]>();
  const unmatched: FileNode[] = [];
  const tmdb = req.tmdbClient ?? (isTMDBEnabled(req.tmdb) ? new TMDBClient(req.tmdb) : undefined);

  for (const dirFiles of filesByDir.values()) {
    const videos = dirFiles.filter((f) => VIDEO_EXTS.has(path.posix.extname(f.name).toLowerCase()));
    const subs = dirFiles.filter((f) => SUB_EXTS.has(path.posix.extname(f.name).toLowerCase()));

    for (const v of videos) {
      const ext = path.posix.extname(v.name);
      const stem = v.name.slice(0, v.name.length - ext.length);
      const pairedSubs = findPairedSubtitles(v, subs);

      const tvMatch = RE_TV.exec(stem);
      if (tvMatch) {
        let title = cleanTitle(tvMatch[1]);
        const season = Number(tvMatch[2]);
        const ep = Number(tvMatch[3]);
        const code = `S${String(season).padStart(2, '0')}E${String(ep).padStart(2, '0')}`;

        let epSuffix = '';
        let reason = 'Matched TV episode naming rule';
        if (tmdb) {
          const verified = await tmdb.lookupEpisode(title, season, ep);
          if (verified) {
            title = verified.showTitle || title;
            if (verified.episodeName) {
              epSuffix = ` - ${verified.episodeName.replace(/[\\/:*?"<>|]/g, ' ').trim()}`;
            }
            reason = `TMDB verified TV #${verified.showId}`;
          }
        }

        const seasonDir = `/TV/${title}/Season ${String(season).padStart(2, '0')}`;
        const newName = `${title} - ${code}${epSuffix}${ext}`;
        b.move(v, seasonDir, newName, 0.96, reason);

        for (const sub of pairedSubs) {
          const suffix = extractSubSuffix(v.name, sub.name);
          b.move(sub, seasonDir, `${title} - ${code}${epSuffix}${suffix}`, 0.95, 'Paired sidecar subtitle with episode');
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
    const verifiedMovie = tmdb ? await tmdb.searchMovie(best.title, best.year) : null;
    const finalTitle = (verifiedMovie?.title || best.title).replace(/[\\/:*?"<>|]/g, ' ').trim();
    const finalYear = verifiedMovie?.year || best.year;
    const movieDir = `/Movies/${finalTitle} (${finalYear})`;
    const ext = path.posix.extname(best.node.name);
    const baseStem = best.resolution ? `${finalTitle} (${finalYear}) - ${best.resolution}` : `${finalTitle} (${finalYear})`;

    const mvReason = verifiedMovie ? `TMDB verified movie #${verifiedMovie.id}` : 'Matched movie naming rule';
    b.move(best.node, movieDir, baseStem + ext, verifiedMovie ? 0.99 : 0.97, mvReason);
    for (const sub of best.subs) {
      const suffix = extractSubSuffix(best.node.name, sub.name);
      b.move(sub, movieDir, baseStem + suffix, 0.96, 'Paired sidecar subtitle with movie');
    }

    if (req.generateNfo ?? true) {
      const nfoName = `${baseStem}.nfo`;
      const nfoPath = normalizeNodeId(path.posix.join(movieDir, nfoName));
      if (!nodeByPath.has(nfoPath)) {
        b.put(
          movieDir,
          nfoName,
          renderMovieNfo(finalTitle, finalYear, verifiedMovie),
          0.95,
          verifiedMovie ? `Generate TMDB-verified Emby/Jellyfin NFO (#${verifiedMovie.id})` : 'Generate Emby/Jellyfin movie NFO',
        );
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
