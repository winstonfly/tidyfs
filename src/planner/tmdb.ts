import { loadGlobalConfigSync } from '../config/config.js';

export interface TMDBMovie {
  id: number;
  title: string;
  originalTitle: string;
  year: string;
  overview: string;
  releaseDate: string;
  voteAverage: number;
}

export interface TMDBEpisode {
  showId: number;
  showTitle: string;
  season: number;
  episode: number;
  episodeName: string;
  overview: string;
  airDate: string;
}

export interface TMDBConfig {
  apiKey: string; // Supports either v3 API key or v4 Bearer Read Access Token
  language: string;
  baseUrl: string;
}

export function loadTMDBConfigFromEnv(): TMDBConfig {
  const cfg = loadGlobalConfigSync().tmdb;
  return {
    apiKey: (process.env.TIDYFS_TMDB_API_KEY || process.env.TMDB_API_KEY || cfg?.apiKey || '').trim(),
    language: (process.env.TIDYFS_TMDB_LANG || cfg?.language || 'zh-CN').trim(),
    baseUrl: (process.env.TIDYFS_TMDB_BASE_URL || 'https://api.themoviedb.org/3').trim().replace(/\/+$/, ''),
  };
}

export function isTMDBEnabled(cfg?: TMDBConfig): cfg is TMDBConfig {
  return Boolean(cfg && cfg.apiKey.length > 0);
}

export class TMDBClient {
  private movieCache = new Map<string, TMDBMovie | null>();
  private tvCache = new Map<string, { id: number; name: string } | null>();
  private epCache = new Map<string, TMDBEpisode | null>();

  constructor(private cfg: TMDBConfig) {}

  private async request<T>(endpoint: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${this.cfg.baseUrl}${endpoint}`);
    url.searchParams.set('language', this.cfg.language);
    for (const [k, v] of Object.entries(params)) {
      if (v) url.searchParams.set(k, v);
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    // JWT v4 token starts with "eyJ"
    if (this.cfg.apiKey.startsWith('eyJ')) {
      headers.Authorization = `Bearer ${this.cfg.apiKey}`;
    } else {
      url.searchParams.set('api_key', this.cfg.apiKey);
    }

    const res = await fetch(url.toString(), { headers });
    if (!res.ok) {
      throw new Error(`TMDB HTTP ${res.status} on ${endpoint}`);
    }
    return (await res.json()) as T;
  }

  async searchMovie(title: string, year?: string): Promise<TMDBMovie | null> {
    const key = `${title.toLowerCase()}|${year ?? ''}`;
    if (this.movieCache.has(key)) return this.movieCache.get(key) ?? null;

    try {
      const data = await this.request<{
        results?: Array<{
          id: number;
          title?: string;
          original_title?: string;
          overview?: string;
          release_date?: string;
          vote_average?: number;
        }>;
      }>('/search/movie', { query: title, year: year ?? '' });

      const first = data.results?.[0];
      if (!first) {
        this.movieCache.set(key, null);
        return null;
      }
      const movie: TMDBMovie = {
        id: first.id,
        title: first.title || title,
        originalTitle: first.original_title || first.title || title,
        year: (first.release_date || year || '').slice(0, 4),
        overview: first.overview || '',
        releaseDate: first.release_date || '',
        voteAverage: first.vote_average ?? 0,
      };
      this.movieCache.set(key, movie);
      return movie;
    } catch {
      this.movieCache.set(key, null);
      return null;
    }
  }

  async lookupEpisode(showQuery: string, season: number, episode: number): Promise<TMDBEpisode | null> {
    const tvKey = showQuery.toLowerCase();
    let tv = this.tvCache.get(tvKey);
    if (tv === undefined) {
      try {
        const data = await this.request<{ results?: Array<{ id: number; name?: string }> }>('/search/tv', {
          query: showQuery,
        });
        const first = data.results?.[0];
        tv = first ? { id: first.id, name: first.name || showQuery } : null;
      } catch {
        tv = null;
      }
      this.tvCache.set(tvKey, tv);
    }
    if (!tv) return null;

    const epKey = `${tv.id}|${season}|${episode}`;
    if (this.epCache.has(epKey)) return this.epCache.get(epKey) ?? null;

    try {
      const data = await this.request<{
        name?: string;
        overview?: string;
        air_date?: string;
      }>(`/tv/${tv.id}/season/${season}/episode/${episode}`, {});

      const ep: TMDBEpisode = {
        showId: tv.id,
        showTitle: tv.name,
        season,
        episode,
        episodeName: data.name || '',
        overview: data.overview || '',
        airDate: data.air_date || '',
      };
      this.epCache.set(epKey, ep);
      return ep;
    } catch {
      this.epCache.set(epKey, null);
      return null;
    }
  }
}
