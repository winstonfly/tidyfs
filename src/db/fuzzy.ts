/**
 * Lightweight, zero-dependency fuzzy matcher for filenames and paths.
 * Supports:
 *  - Exact / prefix / substring matches (highest score)
 *  - Ordered subsequence matching with word-boundary bonuses (e.g. "znc102" -> "Zinora-Client-1.0.2-macOS.dmg")
 *  - Typo tolerance via Levenshtein edit distance on filename words (e.g. "zinroa" -> "Zinora")
 */

function damerauLevenshtein(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i][0] = i;
  for (let j = 0; j <= n; j++) d[0][j] = j;

  for (let i = 1; i <= m; i++) {
    let rowMin = d[i][0];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      // Adjacent character transposition counts as 1 edit (e.g. "zinroa" <-> "zinora")
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, d[i - 2][j - 2] + 1);
      }
      d[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return d[m][n];
}

function subsequenceScore(needle: string, haystack: string): number {
  let ni = 0;
  let consecutive = 0;
  let score = 0;

  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      ni++;
      consecutive++;
      score += 3 + Math.min(consecutive * 2, 10);
      // Bonus for matching at start of string or after separator
      if (hi === 0 || /[\s._\-/]/.test(haystack[hi - 1])) {
        score += 6;
      }
    } else {
      consecutive = 0;
    }
  }

  if (ni !== needle.length) return 0;
  // Normalize into 42..68 range so substring/prefix always rank higher
  const density = needle.length / Math.max(1, haystack.length);
  return Math.min(68, Math.round(42 + density * 16 + Math.min(10, score / needle.length)));
}

function scoreToken(token: string, nameLower: string, pathLower: string): number {
  if (!token) return 1;

  // 1. Exact / prefix / substring on filename
  if (nameLower === token) return 100;
  if (nameLower.startsWith(token)) return 92;
  if (nameLower.includes(token)) return 82;

  // 2. Substring on full relative path
  if (pathLower.includes(token)) return 72;

  // 3. Ordered subsequence on filename (e.g. "znc102" -> "zinora-client-1.0.2-macos.dmg")
  const subName = subsequenceScore(token, nameLower);
  if (subName > 0) return subName;

  // 4. Typo tolerance on filename word segments (for tokens length >= 4)
  if (token.length >= 4) {
    const maxDist = token.length >= 7 ? 2 : 1;
    const words = nameLower.split(/[\s._\-/()[\]]+/).filter((w) => w.length >= 3);
    let bestDist = maxDist + 1;
    for (const w of words) {
      const d = damerauLevenshtein(token, w, maxDist);
      if (d < bestDist) bestDist = d;
      // Also allow prefix-typo match (e.g. "zinroa" vs "zinora")
      if (w.length > token.length) {
        const dp = damerauLevenshtein(token, w.slice(0, token.length), maxDist);
        if (dp < bestDist) bestDist = dp;
      }
    }
    if (bestDist <= maxDist) {
      return bestDist === 1 ? 52 : 40;
    }
  }

  // 5. Fallback subsequence across full relative path
  const subPath = subsequenceScore(token, pathLower);
  if (subPath > 0) return Math.max(30, subPath - 12);

  return 0;
}

/**
 * Returns a positive relevance score if all space-separated tokens match,
 * or 0 if any token fails to match.
 */
export function fuzzyScore(query: string, name: string, relPath: string): number {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return 1;

  const nameLower = name.toLowerCase();
  const pathLower = relPath.toLowerCase();

  let total = 0;
  for (const tok of tokens) {
    const s = scoreToken(tok, nameLower, pathLower);
    if (s <= 0) return 0;
    total += s;
  }
  return Math.round(total / tokens.length);
}
