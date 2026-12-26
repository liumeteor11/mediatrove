
import { useAIStore } from "../store/useAIStore";
import i18n from '../i18n';
import { v4 as uuidv4 } from 'uuid';
import { MediaItem } from '../types/types';
import { parseSeasonSuffix } from './seasonSuffix';
export { parseSeasonSuffix } from './seasonSuffix';

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';

// TMDB's `language` param only localizes the returned fields (titles,
// overviews, posters) — matching is unaffected. Search results follow the
// language of the query (a Han-character query gets Chinese artwork/overviews,
// a Latin query gets English ones) so an English search under a Chinese UI
// stays English; without a query (trending, item refreshes) the UI language
// — or the language the item was originally found in — wins.
export const tmdbLanguageFromUI = (): string => (i18n.language?.startsWith('zh') ? 'zh-CN' : 'en-US');

// The app ships exactly two metadata languages; the Han-range regex is the
// existing convention (translateTitleToEnglish / poster scoring use it).
export const detectQueryLang = (q: string): 'zh' | 'en' => (/[\u4e00-\u9fff]/.test(String(q || '')) ? 'zh' : 'en');

export const tmdbLanguageFromQuery = (q: string): string => (detectQueryLang(q) === 'zh' ? 'zh-CN' : 'en-US');

// Items remember the language they were found in (contentLang, stamped by
// searchMedia) so update checks and repairs don't silently re-localize them
// to the current UI language.
export const tmdbLanguageForItem = (item: Pick<MediaItem, 'contentLang'>): string =>
    item?.contentLang === 'zh' ? 'zh-CN'
    : item?.contentLang === 'en' ? 'en-US'
    : tmdbLanguageFromUI();

// Season-level details (name, air date, overview, poster) live on the season
// endpoint — TMDB's title search only returns the show-level entry.
export const getTMDBSeasonDetails = async (id: number, season: number, language: string = tmdbLanguageFromUI()): Promise<any | null> => {
    const s = useAIStore.getState();
    const key = s.getDecryptedTmdbKey && s.getDecryptedTmdbKey();
    if (!s.enableTmdb || !key) return null;
    try {
        const url = `${TMDB_BASE_URL}/tv/${id}/season/${season}?api_key=${key}&language=${encodeURIComponent(language)}`;
        const res = await fetch(url);
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
};

// Season-level poster: `/tv/{id}/season/{n}` carries the artwork for that
// season specifically, while the show-level poster is usually season 1's —
// the right pick when the user is tracking a later season.
export const getTMDBSeasonPoster = async (id: number, season: number, language: string = tmdbLanguageFromUI()): Promise<string | null> => {
    const s = useAIStore.getState();
    const key = s.getDecryptedTmdbKey && s.getDecryptedTmdbKey();
    if (!s.enableTmdb || !key) return null;
    try {
        const url = `${TMDB_BASE_URL}/tv/${id}/season/${season}?api_key=${key}&language=${encodeURIComponent(language)}`;
        const res = await fetch(url);
        if (!res.ok) return null;
        const data = await res.json();
        return data?.poster_path ? getTMDBPosterUrl(data.poster_path, 'w500') : null;
    } catch {
        return null;
    }
};
const TMDB_DETAILS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const tmdbDetailsMemCache = new Map<string, { ts: number; data: any }>();

// The work entries embedded in a person result's known_for list
// (/search/multi person hits carry their most notable works inline).
export interface TMDBKnownFor {
  id: number;
  title?: string;
  name?: string;
  overview?: string;
  poster_path: string | null;
  release_date?: string;
  first_air_date?: string;
  media_type: 'movie' | 'tv' | 'person';
  vote_average: number;
}

export interface TMDBMedia {
  id: number;
  title?: string;
  name?: string; // for TV
  original_title?: string;
  original_name?: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  release_date?: string;
  first_air_date?: string; // for TV
  media_type: 'movie' | 'tv' | 'person';
  genre_ids: number[];
  vote_average: number;
  known_for?: TMDBKnownFor[];
}

export const searchTMDB = async (query: string, type: 'movie' | 'tv' | 'multi' = 'multi', language: string = tmdbLanguageFromUI()): Promise<TMDBMedia[]> => {
  const s = useAIStore.getState();
  const key = s.getDecryptedTmdbKey && s.getDecryptedTmdbKey();

  // The settings toggle must fully disable TMDB, not just cover fetching —
  // otherwise switching it off still sends searches to TMDB.
  if (!s.enableTmdb) return [];

  if (!key) {
    console.warn("TMDB API Key is missing");
    return [];
  }

  try {
    const url = `${TMDB_BASE_URL}/search/${type}?api_key=${key}&query=${encodeURIComponent(query)}&language=${encodeURIComponent(language)}&include_adult=false`;
    const t0 = performance.now();
    // A polluted/hung DNS path must not stall the whole search: TMDB is one
    // of several parallel sources and the AI path can still answer.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));
    if (!res.ok) throw new Error(`TMDB Error: ${res.statusText}`);
    const data = await res.json();
    // /search/tv and /search/movie results omit media_type; stamp it so the
    // downstream item conversion sets tmdbMediaType and enrichment works.
    const rawResults = data.results || [];
    const results = rawResults.map((r: any) => (
      r && !r.media_type && (type === 'tv' || type === 'movie')
        ? { ...r, media_type: type }
        : r
    ));
    // Mirror other providers into the I/O log — TMDB lookups used to be
    // completely invisible there, which made poster failures undiagnosable.
    try {
      useAIStore.getState().appendLog({
        id: uuidv4(),
        ts: Date.now(),
        channel: 'search',
        provider: 'tmdb',
        query,
        request: { query, type, language },
        response: { count: Array.isArray(results) ? results.length : 0, firstPosterPath: results[0]?.poster_path ?? null },
        durationMs: Math.round(performance.now() - t0)
      });
    } catch {}
    return results;
  } catch (error) {
    console.error("TMDB Search Failed:", error);
    return [];
  }
};

export const getTMDBDetails = async (id: number, type: 'movie' | 'tv', language: string = tmdbLanguageFromUI()): Promise<any> => {
    const s = useAIStore.getState();
    const key = s.getDecryptedTmdbKey && s.getDecryptedTmdbKey();
    if (!s.enableTmdb || !key) return null

    try {
        // v2: invalidates details cached before the season-suffix/count fixes —
        // a record fetched with the old key could keep wrong counts alive for
        // the full 7-day TTL.
        const cacheKey = `tmdb_details_v2_${type}_${id}_${language}`;
        const now = Date.now();
        const mem = tmdbDetailsMemCache.get(cacheKey);
        if (mem && (now - mem.ts) < TMDB_DETAILS_CACHE_TTL_MS) return mem.data;

        if (typeof localStorage !== 'undefined') {
            const cachedTs = localStorage.getItem(`${cacheKey}_ts`);
            const cached = localStorage.getItem(cacheKey);
            if (cachedTs && cached) {
                const ts = parseInt(cachedTs, 10);
                if (!Number.isNaN(ts) && (now - ts) < TMDB_DETAILS_CACHE_TTL_MS) {
                    const data = JSON.parse(cached);
                    tmdbDetailsMemCache.set(cacheKey, { ts, data });
                    return data;
                }
            }
        }

        const url = `${TMDB_BASE_URL}/${type}/${id}?api_key=${key}&language=${encodeURIComponent(language)}&append_to_response=credits,images`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`TMDB Error: ${res.statusText}`);
        const data = await res.json();
        tmdbDetailsMemCache.set(cacheKey, { ts: now, data });
        if (typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem(cacheKey, JSON.stringify(data));
                localStorage.setItem(`${cacheKey}_ts`, now.toString());
            } catch {}
        }
        return data;
    } catch (error) {
        console.error("TMDB Details Failed:", error);
        return null;
    }
};

export const testTmdbConnection = async (apiKey: string): Promise<{ ok: boolean; error?: string }> => {
    try {
        const url = `${TMDB_BASE_URL}/authentication/token/new?api_key=${apiKey}`;
        const res = await fetch(url);
        if (res.ok) {
            return { ok: true };
        } else {
            const data = await res.json();
            return { ok: false, error: data.status_message || res.statusText };
        }
    } catch (e: any) {
        return { ok: false, error: e.message };
    }
};

export const getTMDBPosterUrl = (path: string | null, size: 'w500' | 'original' = 'w500') => {
    if (!path) return null;
    return `https://image.tmdb.org/t/p/${size}${path}`;
};
