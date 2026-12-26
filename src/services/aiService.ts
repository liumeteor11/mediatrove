import { searchTMDB, getTMDBDetails, getTMDBPosterUrl, tmdbLanguageFromUI, tmdbLanguageFromQuery, tmdbLanguageForItem, detectQueryLang, parseSeasonSuffix, getTMDBSeasonPoster, getTMDBSeasonDetails } from './tmdbService';
import { searchBangumi } from './bangumiService';
import { usePluginStore } from '../store/usePluginStore';
import { PluginExecutor } from './pluginService';
import OpenAI from "openai";
import { MediaType, MediaItem, SeasonInfo, SearchDiagnostics, SearchPhase } from "../types/types";
import { v4 as uuidv4 } from 'uuid';
import { useAIStore } from "../store/useAIStore";
import { useCollectionStore } from "../store/useCollectionStore";
import i18n from '../i18n';
import type { AIProvider, TrendingMode } from '../store/useAIStore';
import { buildRequestExtras, getModelCapabilities, getNativeSearchTools, ReasoningLevel } from './modelCatalog';
import { buildUpdatePatch, UpdateCandidate, SafeUpdate } from './updateGuard';
import { getWikiContext } from './wikiService';
import { getLearnedAlias } from './learnedAlias';
import { getCachedRewrite, cacheRewrite, parseRewriteTerms } from './queryRewrite';
import { normalizeSearchQuery } from './seasonSuffix';
import { invoke } from "@tauri-apps/api/core";
import { toast } from 'react-toastify';

// Define Window interface to include Tauri API check
declare global {
  interface Window {
    __TAURI__?: any;
  }
}

let lastQuotaErrorTs = 0;
const showQuotaError = (msg: string) => {
    if (msg.includes("Quota Exceeded") || msg.includes("429")) {
        const now = Date.now();
        if (now - lastQuotaErrorTs > 60000) {
            toast.error(i18n.t('ai_config.search_quota_exceeded', { defaultValue: "Search quota exceeded (429). Please check the current search engine key billing/quota." }));
            lastQuotaErrorTs = now;
        }
    }
};

const isTauriEnv = typeof window !== 'undefined' && (
  ('__TAURI__' in window) || ('__TAURI_INTERNALS__' in window) ||
  (typeof window.location !== 'undefined' && (
    window.location.protocol === 'tauri:' ||
    (typeof window.location.origin === 'string' && window.location.origin.startsWith('http://tauri.localhost'))
  ))
);

type TauriSearchProvider = 'vertex' | 'serper' | 'yandex' | 'duckduckgo' | 'deepseek';

const isUnsupportedParamError = (e: any): boolean => {
    const status = e?.status ?? e?.response?.status;
    const msg = String(e?.message || e?.error?.message || '');
    return status === 400 || status === 422 ||
        /(^|\D)400(\D|$)/.test(msg) || /(^|\D)422(\D|$)/.test(msg) ||
        /unsupported|not support|unknown (parameter|field|argument)|invalid (parameter|field|argument)/i.test(msg) ||
        // MiMo rejects the web_search tool while its console plugin is off
        // ("请启用 Web Search 插件") — fall back to the app's own engines.
        /请启用|web.?search.*(plugin|插件)|(plugin|插件).*(web.?search|搜索)|未开通.*(搜索|插件)/i.test(msg);
};

const normalizeTauriSearchProvider = (sp: any): TauriSearchProvider => {
  const v = String(sp || '').toLowerCase();
  if (v === 'google') return 'vertex'; // legacy: Custom Search → Vertex AI Search
  return (v === 'vertex' || v === 'serper' || v === 'yandex' || v === 'deepseek') ? (v as any) : 'duckduckgo';
};

const resolveTauriSearchProviderList = (input: {
  provider: any;
  vertexKey?: string;
  vertexProject?: string;
  vertexEngine?: string;
  vertexLocation?: string;
  serperKey?: string;
  yandexKey?: string;
  yandexUser?: string;
  deepseekKey?: string;
}): Array<{ provider: TauriSearchProvider; apiKey?: string; project?: string; engine?: string; location?: string; user?: string }> => {
  const clean = (v?: string): string | undefined => {
    const s = (v ?? '').trim();
    if (!s) return undefined;
    const l = s.toLowerCase();
    if (l === 'undefined' || l === 'null') return undefined;
    return s;
  };

  const requested = normalizeTauriSearchProvider(input.provider);
  const vertexKey = clean(input.vertexKey);
  const vertexProject = clean(input.vertexProject);
  const vertexEngine = clean(input.vertexEngine);
  const vertexLocation = clean(input.vertexLocation);
  const serperKey = clean(input.serperKey);
  const yandexKey = clean(input.yandexKey);
  const yandexUser = clean(input.yandexUser);
  // DeepSeek's Search API shares the chat API key, so it only joins the list
  // when the caller explicitly offers one (AI provider is deepseek).
  const deepseekKey = clean(input.deepseekKey);

  // The user's selected engine always goes first; the remaining configured
  // engines follow as fallbacks (Vertex before Serper/Yandex), with keyless
  // DuckDuckGo always last.
  const candidates: TauriSearchProvider[] = [requested, 'vertex', 'serper', 'yandex', 'deepseek', 'duckduckgo'];
  const uniq = Array.from(new Set(candidates));

  const out: Array<{ provider: TauriSearchProvider; apiKey?: string; project?: string; engine?: string; location?: string; user?: string }> = [];

  // Helper to split keys
  const splitKeys = (k?: string) => (k || '').split(/[;；]/).map(x => x.trim()).filter(x => x);

  for (const p of uniq) {
    if (p === 'vertex') {
      if (vertexKey && vertexProject && vertexEngine) {
         const keys = splitKeys(vertexKey);
         keys.forEach(k => out.push({ provider: 'vertex', apiKey: k, project: vertexProject, engine: vertexEngine, location: vertexLocation || 'global' }));
      }
      continue;
    }
    if (p === 'serper') {
      if (serperKey) {
         const keys = splitKeys(serperKey);
         keys.forEach(k => out.push({ provider: 'serper', apiKey: k }));
      }
      continue;
    }
    if (p === 'yandex') {
      if (yandexKey && yandexUser) {
         const keys = splitKeys(yandexKey);
         keys.forEach(k => out.push({ provider: 'yandex', apiKey: k, user: yandexUser }));
      }
      continue;
    }
    if (p === 'deepseek') {
      // Selected or explicitly offered only — never an automatic fallback,
      // so foreign chat keys are never sent to api.deepseek.com.
      if (requested === 'deepseek' && deepseekKey) {
         const keys = splitKeys(deepseekKey);
         keys.forEach(k => out.push({ provider: 'deepseek', apiKey: k }));
      }
      continue;
    }
    out.push({ provider: 'duckduckgo' });
  }

  if (out.length === 0) return [{ provider: 'duckduckgo' }];
  return out;
};

const fetchWithTimeout = async (input: RequestInfo | URL, init: RequestInit & { timeoutMs?: number } = {}) => {
    const ms = init.timeoutMs ?? 10000;
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort('timeout'), ms);
    try {
        const res = await fetch(input, { ...init, signal: controller.signal });
        return res;
    } finally {
        clearTimeout(id);
    }
};

// Bounds any awaitable — used for the query-rewrite call, which is a
// best-effort accelerator: a slow model must not hold the whole search
// hostage past the main AI round's own latency.
const REWRITE_TIMEOUT_MS = 4000;
// Hard bound for the underlying request: the UI stops waiting after
// REWRITE_TIMEOUT_MS, but a late answer is cached so the next search benefits.
const REWRITE_REQUEST_TIMEOUT_MS = 15000;
// How long a lookup keeps waiting for fallback search engines once the
// requested engine has already answered with results. The fallbacks only add
// candidates; a blocked or slow DuckDuckGo used to add its whole timeout to
// every lookup even though the requested engine had long answered.
const FALLBACK_ENGINE_GRACE_MS = 2000;
// Bounds any awaitable and resolves to `fallback` past the deadline. Exported
// for UI flows that must stay responsive (the media-card refresh button)
// while the underlying backend call may legally run much longer.
export const withTimeout = async <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), ms); });
    try {
        return await Promise.race([p, timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
};

const searchCache = new Map<string, { ts: number; data: any }>();
const CACHE_TTL = 1000 * 60 * 60 * 2; // 2 hours
const testConnectionCache = new Map<string, { ts: number; res: any }>();
const TEST_CACHE_TTL = 60 * 1000; // 1 minute

// Simple Semaphore to limit concurrent API calls
class Semaphore {
    private max: number;
    private counter: number;
    private waiting: { resolve: () => void, reject: (err: any) => void }[];

    constructor(max: number) {
        this.max = max;
        this.counter = 0;
        this.waiting = [];
    }

    acquire() {
        if (this.counter < this.max) {
            this.counter++;
            return Promise.resolve();
        } else {
            return new Promise<void>((resolve, reject) => {
                this.waiting.push({ resolve, reject });
            });
        }
    }

    release() {
        this.counter--;
        if (this.waiting.length > 0) {
            this.counter++;
            const { resolve } = this.waiting.shift()!;
            resolve();
        }
    }
}

// Limit concurrent requests to avoid rate limits
const apiLimiter = new Semaphore(4);
const searchLimiter = new Semaphore(6);

const OMDB_API_KEY = import.meta.env.VITE_OMDB_API_KEY;

const FALLBACK_POSTER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900" data-placeholder="mediatrove-placeholder"><rect width="600" height="900" fill="#1a1a1a"/></svg>';
export const FALLBACK_POSTER = `data:image/svg+xml;utf8,${encodeURIComponent(FALLBACK_POSTER_SVG)}`;

const normalizeImageUrl = (value: any): string | undefined => {
  let s = String(value ?? '').trim();
  if (!s) return undefined;
  s = s
    .replace(/^[<("'“‘\[]+/g, '')
    .replace(/[>"'”’\].,;:)]+$/g, '')
    .trim();
  if (!s) return undefined;
  const lower = s.toLowerCase();
  if (lower === 'n/a' || lower === 'na' || lower === 'null' || lower === 'undefined') return undefined;
  if (lower.startsWith('x-raw-image')) return undefined;
  if (lower.includes('moviepostersgallery.com/wp-content/uploads/2020/08/movie-posters-gallery_social.jpg')) return undefined;
  // NOTE: m.media-amazon.com is NOT blocked here — OMDb API posters are
  // hosted there. Engine-search amazon junk is filtered separately in
  // pickFromResults and the trending prefetch.
  if (lower.includes('i.ebayimg.com/') || lower.includes('ebayimg.com/')) return undefined;
  if (lower.startsWith('data:') || lower.startsWith('blob:')) return s;
  if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(s)) return `https://${s}`;
  return s;
};

export const isPlaceholderPosterUrl = (value?: string): boolean => {
  const s = String(value ?? '').trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  if (s === FALLBACK_POSTER) return true;
  if (lower.startsWith('x-raw-image')) return true;
  if (lower.includes('moviepostersgallery.com/wp-content/uploads/2020/08/movie-posters-gallery_social.jpg')) return true;
  if (lower.includes('placehold.co') || lower.includes('no+image') || lower.includes('image+error')) return true;
  if (lower.includes('mediatrove-placeholder')) return true;
  if (lower.includes('i.ebayimg.com/') || lower.includes('ebayimg.com')) return true;
  for (const host of ['via.placeholder.com', 'placeholder.com', 'placehold.it', 'dummyimage.com', 'placeimg.com', 'lorempixel.com', 'fakeimg.pl', 'dummyimg.com']) {
    if (lower.includes(host)) return true;
  }
  return false;
};

const isBlockedPosterUrl = (value?: string): boolean => {
  return isPlaceholderPosterUrl(value);
};

const FRANCHISE_ALIASES: Record<string, string[]> = {
  '辛普森一家': ['辛普森一家', 'The Simpsons'],
  'The Simpsons': ['辛普森一家'],
  '疯狂动物城': ['动物方城市', 'Zootopia', 'Zootropolis'],
  'Zootopia': ['疯狂动物城', 'Zootropolis'],
  'Zootropolis': ['Zootopia', '疯狂动物城'],
  '速度与激情': ['速激', 'Fast & Furious', 'The Fast and the Furious'],
  'Fast & Furious': ['Fast and Furious', 'The Fast and the Furious', '速度与激情', '速激'],
  '复仇者联盟': ["Avengers", "Marvel's The Avengers"],
  'Avengers': ['复仇者联盟', "Marvel's The Avengers"],
  '哈利·波特': ['哈利波特', 'Harry Potter'],
  'Harry Potter': ['哈利·波特', '哈利波特'],
  '蜘蛛侠': ['Spiderman', 'Spider-Man'],
  'Spider-Man': ['蜘蛛侠', 'Spiderman'],
  '玩具总动员': ['Toy Story'],
  'Toy Story': ['玩具总动员']
};

const prefetchedImages = new Map<string, string>();

type PosterCacheEntry = { candidates: string[]; preferred?: string; ts: number };
export type PosterSearchResult = { picked?: string; candidates: string[] };
const POSTER_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
let posterCacheStore: Record<string, PosterCacheEntry> | null = null;

const normalizePosterKey = (v: any) => String(v ?? '').toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, '');
const makePosterCacheKey = (title: string, year: string, type: string) => {
  const y = String(year || '').trim().slice(0, 4);
  const yKey = /^\d{4}$/.test(y) ? y : '';
  const t = normalizePosterKey(type || '');
  const n = normalizePosterKey(title || '');
  return `${t}|${n}|${yKey}`;
};

const readPosterCacheStore = () => {
  if (posterCacheStore) return posterCacheStore;
  try {
    const raw = localStorage.getItem('media_tracker_poster_cache_v1');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        posterCacheStore = parsed;
        return posterCacheStore;
      }
    }
  } catch {}
  posterCacheStore = {};
  return posterCacheStore;
};

const writePosterCacheStore = (store: Record<string, PosterCacheEntry>) => {
  posterCacheStore = store;
  try {
    localStorage.setItem('media_tracker_poster_cache_v1', JSON.stringify(store));
  } catch {}
};

const getPosterCacheEntry = (key: string): PosterCacheEntry | undefined => {
  const store = readPosterCacheStore();
  const entry = store[key];
  if (!entry) return undefined;
  if (Date.now() - (entry.ts || 0) > POSTER_CACHE_TTL) return undefined;
  return entry;
};

const updatePosterCacheEntry = (key: string, entry: PosterCacheEntry) => {
  const store = readPosterCacheStore();
  store[key] = entry;
  writePosterCacheStore(store);
};

const updatePosterCandidates = (key: string, incoming: string[], preferred?: string) => {
  const existing = getPosterCacheEntry(key);
  const base = existing?.candidates || [];
  const merged = [...base, ...incoming]
    .map(u => normalizeImageUrl(u))
    .filter((u): u is string => !!u && !isBlockedPosterUrl(u));
  const uniq = Array.from(new Set(merged));
  const limited = uniq.slice(0, 8);
  const next: PosterCacheEntry = {
    candidates: limited,
    preferred: preferred || existing?.preferred,
    ts: Date.now()
  };
  updatePosterCacheEntry(key, next);
};

const getPosterCandidates = (key: string) => getPosterCacheEntry(key)?.candidates || [];
const getPreferredPoster = (key: string) => getPosterCacheEntry(key)?.preferred;
const setPreferredPoster = (key: string, url: string) => {
  if (!url || isBlockedPosterUrl(url)) return;
  const existing = getPosterCacheEntry(key);
  const next: PosterCacheEntry = {
    candidates: existing?.candidates || [],
    preferred: url,
    ts: Date.now()
  };
  updatePosterCacheEntry(key, next);
};

const checkImage = async (url: string): Promise<boolean> => {
    if (!url || isPlaceholderPosterUrl(url)) return false;
    const loaded = await new Promise<{ ok: boolean; w: number; h: number }>((resolve) => {
        const img = new Image();
        let timer: any = null;
        img.onload = () => {
            if (timer) clearTimeout(timer);
            resolve({ ok: true, w: img.naturalWidth || 0, h: img.naturalHeight || 0 });
        };
        img.onerror = () => {
            if (timer) clearTimeout(timer);
            resolve({ ok: false, w: 0, h: 0 });
        };
        timer = setTimeout(() => {
            img.src = "";
            resolve({ ok: false, w: 0, h: 0 });
        }, 5000);
        img.src = url;
    });
    if (!loaded.ok || loaded.w < 60 || loaded.h < 60) return false;
    // Some CDNs answer broken requests with a tiny pixel / all-black or
    // uniform frame. Probe a CORS copy; hosts that do not allow canvas readback
    // are treated as usable rather than falsely rejected.
    const looksBlank = await new Promise<boolean>((resolve) => {
        try {
            const probe = new Image();
            probe.crossOrigin = 'anonymous';
            let settled = false;
            const done = (v: boolean) => { if (settled) return; settled = true; resolve(v); };
            const timer = setTimeout(() => done(false), 4000);
            probe.onload = () => {
                clearTimeout(timer);
                try {
                    const canvas = document.createElement('canvas');
                    canvas.width = 16;
                    canvas.height = 16;
                    const ctx = canvas.getContext('2d');
                    if (!ctx) return done(false);
                    ctx.drawImage(probe, 0, 0, 16, 16);
                    const { data } = ctx.getImageData(0, 0, 16, 16);
                    let sum = 0;
                    let sumSq = 0;
                    const n = data.length / 4;
                    for (let i = 0; i < data.length; i += 4) {
                        const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
                        sum += lum;
                        sumSq += lum * lum;
                    }
                    const avg = sum / n;
                    const variance = Math.max(0, sumSq / n - avg * avg);
                    if (avg < 6) return done(true); // pure black
                    if (variance < 2 && (avg < 18 || avg > 240)) return done(true); // uniform frame
                    done(false);
                } catch {
                    done(false);
                }
            };
            probe.onerror = () => { clearTimeout(timer); done(false); };
            probe.src = url;
        } catch {
            resolve(false);
        }
    });
    return !looksBlank;
};
export const checkPosterUsable = checkImage;

const fetchPosterFromOMDB = async (title: string, year: string): Promise<string | undefined> => {
  const s = useAIStore.getState();
  const key = (s.getDecryptedOmdbKey && s.getDecryptedOmdbKey()) || OMDB_API_KEY;
  if (!key) return undefined;
  try {
    const cleanYear = year ? year.split('-')[0].trim() : '';
    const url = `https://www.omdbapi.com/?t=${encodeURIComponent(title)}&y=${cleanYear}&apikey=${key}`;
    const response = await fetch(url);
    const data = await response.json();
    if (data.Response === "True" && data.Poster && data.Poster !== "N/A") {
      const poster = normalizeImageUrl(data.Poster);
      if (!poster) return undefined;
      const isValid = await checkImage(poster);
      if (isValid) return poster;
    }
  } catch (error) { console.warn("OMDB fetch failed", error); }
  return undefined;
};

// API-direct poster lookup: the TMDB search endpoint returns a structured
// poster_path for the matched movie/series — far higher confidence than
// scoring engine results. Books/comics/music have no TMDB entry, so those
// types skip it.
const fetchPosterFromTMDB = async (title: string, year: string, type: string): Promise<string | undefined> => {
    const t = String(type || '').toLowerCase();
    const kind: 'movie' | 'tv' | null =
        /tv|series|drama|剧集|电视剧|番剧|剧/.test(t) ? 'tv'
        : /movie|film|电影/.test(t) ? 'movie'
        : null;
    if (!kind) return undefined;
    // TMDB barely indexes Douyin-native short dramas, and a loose tv search
    // ("污染者" -> some unrelated show) would otherwise hand back wrong
    // artwork and block the Douban/Bilibili sources. Only trust an exact title
    // match (with the release year when known) for short dramas.
    const isShortDrama = /short\s*drama|短剧/.test(t);
    try {
        // Search the season-stripped base title for TV: TMDB search neither
        // matches "终极名单 第二季"-style queries reliably nor carries
        // per-season entries. Movie titles keep their "Part 2" suffix — it is
        // part of the film's name, not a season.
        const parsedSeason = kind === 'tv'
            ? parseSeasonSuffix(title)
            : { base: normalizeSearchQuery(title, MediaType.MOVIE).base || title, season: null };
        const base = parsedSeason.base;
        const season = parsedSeason.season;
        // Localize by the title's language, not the UI's — an English title
        // under a Chinese UI should still get the English artwork.
        const results = await searchTMDB(base, kind, tmdbLanguageFromQuery(base));
        if (!Array.isArray(results) || results.length === 0) return undefined;
        const yNum = /^\d{4}$/.test(String(year || '')) ? parseInt(String(year), 10) : null;
        const normKey = (v: any) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
        const qb = normKey(base);
        let best: any = undefined;
        if (isShortDrama) {
            const yearMatches = (r: any) => {
                if (yNum === null) return true;
                const cy = parseInt(String(r.release_date || r.first_air_date || '').slice(0, 4), 10);
                return isNaN(cy) || Math.abs(cy - yNum) <= 1;
            };
            const exact = results.find((r: any) => [r.name, r.title, r.original_name, r.original_title]
                .some((v: any) => normKey(v) === qb) && yearMatches(r));
            if (!exact) return undefined;
            best = exact;
        } else {
            if (kind === 'tv' && season != null) {
                // The release year of a season-suffixed item is the season's
                // premiere year, not the show's first-air year. Prefer the show
                // whose title equals the base title ("Signal", not "Anonymous
                // Signal" 2025 or "Heart Signal").
                best = results.find((r: any) => [r.name, r.title, r.original_name, r.original_title]
                    .some((v: any) => normKey(v) === qb)) || undefined;
            }
            if (!best && yNum !== null) {
                // Release year within ±1 (streaming dates often shift by a year).
                best = results.find((r: any) => {
                    const d = String(r.release_date || r.first_air_date || '');
                    const cy = parseInt(d.slice(0, 4), 10);
                    return !isNaN(cy) && Math.abs(cy - yNum) <= 1;
                });
            }
            if (!best) {
                const qn = normKey(title);
                best = results.find((r: any) => normKey(r.title || r.name) === qn)
                    || results.find((r: any) => normKey(r.title || r.name) === qb)
                    || results[0];
            }
        }
        // Prefer the season-specific poster for later seasons; the show-level
        // poster_path is usually season 1's artwork.
        if (kind === 'tv' && season && typeof best?.id === 'number') {
            const seasonPoster = await getTMDBSeasonPoster(best.id, season, tmdbLanguageFromQuery(base));
            if (seasonPoster && await checkImage(seasonPoster)) return seasonPoster;
        }
        const url = getTMDBPosterUrl(best?.poster_path || null, 'w500');
        if (url && await checkImage(url)) return url;
    } catch {}
    return undefined;
};

// Poster APIs (OMDb in particular) are English-first databases: a Chinese
// title that missed every source gets one retry with the English title.
// Resolution order: curated franchise aliases (offline, instant) → a tiny AI
// translation. Cached per session; latin titles never enter the retry.
const titleTranslationCache = new Map<string, string>();

const translateTitleToEnglish = async (title: string): Promise<string | undefined> => {
    const t = String(title || '').trim();
    if (!t || !/[\u4e00-\u9fff]/.test(t)) return undefined;
    const cached = titleTranslationCache.get(t);
    if (cached) return cached;
    const aliases = FRANCHISE_ALIASES[t] || [];
    const alias = aliases.find(a => /[a-z]/i.test(a) && !/[\u4e00-\u9fff]/.test(a));
    if (alias) {
        titleTranslationCache.set(t, alias);
        return alias;
    }
    // Mechanical and budget-limited: thinking would only eat the 200-token
    // cap, so the call never asks for it.
    try {
        const text = await callAI([
            { role: 'system', content: 'You translate media titles. Reply with the official English title only - no quotes, no explanation, no extra words.' },
            { role: 'user', content: `Give the official English title of this media work: ${t}` }
        ], 0, { disableSearch: true, maxTokens: 200, reasoningEffort: 'off' });
        const en = String(text || '')
            .split('\n')[0].trim()
            .replace(/^["'「『]+|["'」』]+$/g, '')
            .trim();
        if (en && en.length <= 120 && !/[\u4e00-\u9fff]/.test(en)) {
            titleTranslationCache.set(t, en);
            return en;
        }
    } catch {}
    return undefined;
};

const isSafeContent = (_text: string): boolean => true;

// Blank results (empty title/link) dedupe into a single placeholder object
// like {"title":""} — feeding that to the model looks like valid data while
// carrying nothing. Drop them here; an empty array stringifies to "[]" which
// callers treat as "no results".
const sanitizeSearchResults = (arr: Array<{ title?: any; link?: any }>): any[] =>
    arr.filter((it) => String(it?.title || '').trim().length > 0 || String(it?.link || '').trim().length > 0);

// Search engines ignore (or reject) very long, instruction-like queries, and
// models occasionally echo the whole user prompt into the web_search `query`
// argument. Collapse whitespace, strip wrapping quotes and cap the length at
// this single choke point so every search path gets a usable query.
export const sanitizeSearchQuery = (raw: string): string => {
    let q = String(raw ?? '')
        .replace(/\s+/g, ' ')
        .replace(/^["'\u201c\u2018\u300c\u300e]+|["'\u201d\u2019\u300d\u300f]+$/g, '')
        .trim();
    const MAX_QUERY_LENGTH = 100;
    if (q.length > MAX_QUERY_LENGTH) {
        const cut = q.slice(0, MAX_QUERY_LENGTH);
        const sp = cut.lastIndexOf(' ');
        q = (sp > 40 ? cut.slice(0, sp) : cut).trim();
    }
    return q;
};

// Shared TMDB title/season helpers used by the main search stage, the
// query-rewrite second round, AI result resolution and card repair.
const normalizeTmdbTitleKey = (v: any): string =>
    String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

interface TmdbQualifierHints {
    languages?: string[];
    countries?: string[];
}

const tmdbMatchesQualifier = (it: any, qualifier?: TmdbQualifierHints): boolean => {
    const langs = new Set((qualifier?.languages || []).map(x => String(x).toLowerCase()));
    const countries = new Set((qualifier?.countries || []).map(x => String(x).toUpperCase()));
    if (langs.size === 0 && countries.size === 0) return true;
    const itLang = String(it?.original_language || '').toLowerCase();
    const itCountries = Array.isArray(it?.origin_country)
        ? it.origin_country.map((c: any) => String(c).toUpperCase())
        : [];
    // TMDB returned no region metadata — do not reject the candidate on it.
    if (!itLang && itCountries.length === 0) return true;
    const langMatch = langs.size > 0 && !!itLang && langs.has(itLang);
    const countryMatch = countries.size > 0 && itCountries.some(c => countries.has(c));
    return langMatch || countryMatch;
};

const findMatchingTmdbTvShow = (candidates: any[], base: string, qualifier?: TmdbQualifierHints): any | undefined => {
    const bn = normalizeTmdbTitleKey(base);
    if (!bn || !Array.isArray(candidates)) return undefined;
    const nameMatches = (it: any) => typeof it?.id === 'number'
        && [it?.name, it?.title, it?.original_name, it?.original_title].some((v: any) => normalizeTmdbTitleKey(v) === bn);
    const containsMatch = (it: any) => typeof it?.id === 'number'
        && [it?.name, it?.title].some((v: any) => {
            const n = normalizeTmdbTitleKey(v);
            return !!n && (n.includes(bn) || bn.includes(n));
        });
    const exacts = candidates.filter(nameMatches);
    const contains = candidates.filter(containsMatch);
    const hasQualifier = !!qualifier && ((qualifier.languages?.length || 0) > 0 || (qualifier.countries?.length || 0) > 0);
    if (hasQualifier) {
        const qExacts = exacts.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
        if (qExacts.length > 0) return qExacts[0];
        const qContains = contains.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
        if (qContains.length > 0) return qContains[0];
        // Do not silently fall back to a different region when TMDB does
        // expose region metadata on the candidates ("signal Japanese 2"
        // must not resolve to the Korean Signal).
        const hasRegionMeta = candidates.some((c: any) => c?.original_language
            || (Array.isArray(c?.origin_country) && c.origin_country.length > 0));
        if (hasRegionMeta && exacts.length > 0) return undefined;
        return contains[0];
    }
    return exacts[0] || contains[0];
};

const buildTmdbSeasonCard = (show: any, sd: any, season: number, base: string): any | null => {
    if (!show || !sd) return null;
    const hasData = !!(sd.name || sd.air_date || sd.poster_path || typeof sd.episode_count === 'number');
    if (!hasData) return null;
    const showName = show.name || show.title || base;
    const seasonName = sd.name || `${showName} Season ${season}`;
    return {
        id: show.id,
        name: seasonName,
        title: seasonName,
        original_name: show.original_name,
        overview: sd.overview || show.overview || '',
        poster_path: sd.poster_path || show.poster_path || null,
        backdrop_path: show.backdrop_path || null,
        first_air_date: sd.air_date || show.first_air_date || '',
        media_type: 'tv',
        genre_ids: show.genre_ids || [],
        vote_average: show.vote_average || 0,
    };
};

const buildTmdbSeasonCardFromCandidates = async (
    candidates: any[],
    base: string,
    season: number,
    lang: string,
    qualifier?: TmdbQualifierHints
): Promise<any | null> => {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const bn = normalizeTmdbTitleKey(base);
    if (!bn) return null;
    const exacts = candidates.filter((c: any) => typeof c?.id === 'number'
        && [c?.name, c?.title, c?.original_name, c?.original_title].some((v: any) => normalizeTmdbTitleKey(v) === bn));
    const contains = candidates.filter((c: any) => typeof c?.id === 'number'
        && [c?.name, c?.title].some((v: any) => {
            const n = normalizeTmdbTitleKey(v);
            return !!n && (n.includes(bn) || bn.includes(n));
        }));
    const qualifierActive = !!qualifier && ((qualifier.languages?.length || 0) > 0 || (qualifier.countries?.length || 0) > 0);
    let pool: any[] = [];
    if (qualifierActive) {
        const qExacts = exacts.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
        const qContains = contains.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
        pool = [...qExacts, ...qContains];
        if (pool.length === 0) {
            const hasRegionMeta = candidates.some((c: any) => c?.original_language
                || (Array.isArray(c?.origin_country) && c.origin_country.length > 0));
            if (!hasRegionMeta) pool = [...exacts, ...contains];
        }
    } else {
        pool = [...exacts, ...contains];
    }
    const seen = new Set<number>();
    for (const show of pool.slice(0, 6)) {
        if (!show || typeof show.id !== 'number' || seen.has(show.id)) continue;
        seen.add(show.id);
        const sd = await getTMDBSeasonDetails(show.id, season, lang).catch(() => null);
        const card = buildTmdbSeasonCard(show, sd, season, base);
        if (card) return card;
    }
    return null;
};

const resolveTmdbSeasonCardForQuery = async (
    base: string,
    season: number,
    lang: string,
    qualifier?: TmdbQualifierHints
): Promise<any | null> => {
    const baseTv = await searchTMDB(base, 'tv', lang);
    return await buildTmdbSeasonCardFromCandidates(baseTv, base, season, lang, qualifier);
};

// Resolve an AI-suggested TV/movie item to its canonical TMDB entity (and
// season, when the title names one) so cards get real posters and update
// checks stop falling back to unresolvable decorated display titles.
const resolveSearchItemTMDB = async (it: MediaItem, qualifier?: TmdbQualifierHints): Promise<void> => {
    if (!it || it.tmdbId || (it.type !== MediaType.TV_SERIES && it.type !== MediaType.MOVIE)) return;
    if (!it.title) return;
    const lang = tmdbLanguageFromQuery(it.title);
    const targetYear = parseInt(String(it.releaseDate || '').slice(0, 4), 10);
    if (it.type === MediaType.TV_SERIES) {
        const nq = normalizeSearchQuery(it.title, MediaType.TV_SERIES);
        const base = nq.base || parseSeasonSuffix(it.title).base || it.title;
        const season = nq.season ?? parseSeasonSuffix(it.title).season;
        const candidates = await searchTMDB(base, 'tv', lang).catch(() => [] as any[]);
        if (!Array.isArray(candidates) || candidates.length === 0) return;
        const bn = normalizeTmdbTitleKey(base);
        const exactsAll = candidates.filter((c: any) => typeof c?.id === 'number'
            && [c.name, c.title, c.original_name, c.original_title].some((v: any) => normalizeTmdbTitleKey(v) === bn));
        const exacts = exactsAll.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
        if (season != null) {
            for (const show of (exacts.length > 0 ? exacts : (exactsAll.length > 0 && qualifier ? [] : candidates.slice(0, 3)))) {
                const sd = await getTMDBSeasonDetails(show.id, season, lang).catch(() => null);
                if (!sd) continue;
                const hasData = !!(sd.name || sd.air_date || sd.poster_path || typeof sd.episode_count === 'number');
                if (!hasData) continue;
                const sy = parseInt(String(sd.air_date || '').slice(0, 4), 10);
                if (!isNaN(targetYear) && !isNaN(sy) && Math.abs(sy - targetYear) > 1) continue;
                it.tmdbId = show.id;
                it.tmdbMediaType = 'tv';
                const poster = getTMDBPosterUrl(sd.poster_path || show.poster_path) || undefined;
                // A season item must carry the season's own artwork, not the
                // show-level poster ("Signal" vs "Signal Part 2").
                if (poster) it.posterUrl = poster;
                if (sd.air_date && !it.releaseDate) it.releaseDate = sd.air_date;
                if ((!it.description || it.description.trim().length < 40) && (sd.overview || show.overview)) {
                    it.description = sd.overview || show.overview;
                }
                return;
            }
        }
        const pool = exacts.length > 0 ? exacts : candidates.filter((c: any) => typeof c?.id === 'number');
        const show = (!isNaN(targetYear) ? pool.find((c: any) => {
            const cy = parseInt(String(c.first_air_date || c.release_date || '').slice(0, 4), 10);
            return !isNaN(cy) && Math.abs(cy - targetYear) <= 1;
        }) : undefined) || (exacts.length === 1 ? exacts[0] : undefined);
        if (show) {
            it.tmdbId = show.id;
            it.tmdbMediaType = 'tv';
            const poster = getTMDBPosterUrl(show.poster_path) || undefined;
            if (poster && (!it.posterUrl || isPlaceholderPosterUrl(it.posterUrl))) it.posterUrl = poster;
        }
        return;
    }
    // Movie
    const base = normalizeSearchQuery(it.title, MediaType.MOVIE).base || it.title;
    const candidates = await searchTMDB(base, 'movie', lang).catch(() => [] as any[]);
    if (!Array.isArray(candidates) || candidates.length === 0) return;
    const itn = normalizeTmdbTitleKey(it.title);
    const bn = normalizeTmdbTitleKey(base);
    const exacts = candidates.filter((c: any) => typeof c?.id === 'number'
        && [c.title, c.original_title].some((v: any) => {
            const n = normalizeTmdbTitleKey(v);
            return !!n && (n === itn || n === bn);
        }));
    const pool = exacts.length > 0 ? exacts : candidates;
    const best = (!isNaN(targetYear) ? pool.find((c: any) => {
        const cy = parseInt(String(c.release_date || '').slice(0, 4), 10);
        return !isNaN(cy) && Math.abs(cy - targetYear) <= 1;
    }) : undefined) || exacts[0];
    if (best) {
        it.tmdbId = best.id;
        it.tmdbMediaType = 'movie';
        const poster = getTMDBPosterUrl(best.poster_path) || undefined;
        if (poster && (!it.posterUrl || isPlaceholderPosterUrl(it.posterUrl))) it.posterUrl = poster;
    }
};

// Edit distance over normalized titles, used to require a high-confidence
// match before a rewritten candidate may replace the main AI round.
const titleEditDistance = (a: string, b: string): number => {
    const m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) {
            cur[j] = Math.min(
                prev[j] + 1,
                cur[j - 1] + 1,
                prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }
        prev = cur;
    }
    return prev[n];
};
const titleSimilarity = (a: string, b: string): number => {
    if (a === b) return 1;
    const maxLen = Math.max(a.length, b.length);
    if (!maxLen) return 1;
    return 1 - titleEditDistance(a, b) / maxLen;
};

const performClientSideSearchInner = async (
    query: string,
    force: boolean = false,
    preferredType?: MediaType | 'All',
    fastMode: boolean = false,
    failureTracker?: { failed: boolean }
): Promise<string> => {
    const {
        enableSearch,
        searchProvider,
        getDecryptedApiKey,
        getDecryptedVertexKey,
        vertexSearchProject,
        vertexSearchEngine,
        vertexSearchLocation,
        getDecryptedSerperKey,
        getDecryptedYandexKey,
        yandexSearchLogin
    } = useAIStore.getState();

    if (!enableSearch && !force) return "";

    // Web mode has no Rust proxy path, so engines are tried directly: the
    // user's selected engine first, then Vertex, then Serper, with the keyless
    // DuckDuckGo block below as the last resort.
    const vertexReady = !!(getDecryptedVertexKey() || '').trim() && !!(vertexSearchProject || '').trim() && !!(vertexSearchEngine || '').trim();
    const serperReady = !!(getDecryptedSerperKey() || '').trim();
    const serperFirst = searchProvider === 'serper' && serperReady;
    let triedVertex = false;
    let triedSerper = false;

    try {
        const isChinese = i18n.language.startsWith('zh');
        const shortOrNumeric = query.trim().length < 3 || /^[0-9\s]+$/.test(query.trim());
        const base = sanitizeSearchQuery(query);

        const inferType = (): MediaType | 'All' => {
            if (preferredType) return preferredType as MediaType | 'All';
            const l = base.toLowerCase();
            const zhMovieTv = ['电影','电视剧','短剧','第','季','集'];
            const enMovieTv = ['movie','film','tv series','season','episode','s1','s2','s3'];
            const zhBook = ['小说','书','书籍'];
            const enBook = ['novel','book'];
            const zhComic = ['漫画'];
            const enComic = ['comic','manga'];
            const zhMusic = ['专辑','音乐'];
            const enMusic = ['album','music'];
            const hasAny = (arr: string[]) => arr.some(k => l.includes(k));
            if (hasAny(isChinese ? zhMovieTv : enMovieTv)) return MediaType.TV_SERIES; // prefer series when season cues present
            if (hasAny(['movie','film','电影'])) return MediaType.MOVIE;
            if (hasAny(isChinese ? zhBook : enBook)) return MediaType.BOOK;
            if (hasAny(isChinese ? zhComic : enComic)) return MediaType.COMIC;
            if (hasAny(isChinese ? zhMusic : enMusic)) return MediaType.MUSIC;
            return 'All';
        };

        const effType = inferType();
        const domsFromStore = (() => {
            const s = useAIStore.getState();
            if (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) return s.authoritativeDomains.movie_tv || [];
            if (effType === MediaType.BOOK) return s.authoritativeDomains.book || [];
            if (effType === MediaType.COMIC) return s.authoritativeDomains.comic || [];
            if (effType === MediaType.MUSIC) return s.authoritativeDomains.music || [];
            return [];
        })();
        const normalizeDomain = (d: any): string => {
            const raw = String(d || '').trim().replace(/^site:/i, '');
            if (!raw) return '';
            let host = raw.toLowerCase();
            if (host.includes('://')) {
                try {
                    host = new URL(raw).hostname.toLowerCase();
                } catch (e) { console.warn("URL parse failed", e); }
            }
            host = host.replace(/^www\./, '').split('/')[0].trim();
            return host;
        };
        const domsUniq = new Set<string>();
        for (const d of domsFromStore) {
            const nd = normalizeDomain(d);
            if (nd) domsUniq.add(nd);
        }
        const domainOrder = (() => {
            if (effType === MediaType.TV_SERIES) return ['tvmaze.com', 'themoviedb.org', 'imdb.com', 'wikipedia.org', 'zh.wikipedia.org', 'douban.com'];
            if (effType === MediaType.MOVIE) return ['imdb.com', 'themoviedb.org', 'douban.com', 'wikipedia.org', 'zh.wikipedia.org'];
            if (effType === MediaType.BOOK) return ['goodreads.com', 'douban.com', 'wikipedia.org', 'zh.wikipedia.org'];
            if (effType === MediaType.COMIC) return ['bgm.tv', 'bangumi.tv', 'wikipedia.org', 'zh.wikipedia.org'];
            if (effType === MediaType.MUSIC) return ['musicbrainz.org', 'discogs.com', 'wikipedia.org', 'zh.wikipedia.org'];
            return [];
        })();
        const rankDomain = (d: string) => {
            const idx = domainOrder.findIndex(x => d === x || d.endsWith(`.${x}`));
            return idx === -1 ? 999 : idx;
        };
        let domsForSearch = Array.from(domsUniq.values());
        if (effType === MediaType.MOVIE) {
            domsForSearch = domsForSearch.filter(d => d !== 'tvmaze.com');
        }
        domsForSearch.sort((a, b) => rankDomain(a) - rankDomain(b));
        const precisionDomains = domsForSearch.map(d => `site:${d}`);
        const isEnglishUI = (typeof i18n?.language === 'string') && i18n.language.startsWith('en');

        const englishTypeTerm = (t: MediaType | 'All') => {
            switch (t) {
                case MediaType.MOVIE: return 'movie';
                case MediaType.TV_SERIES: return 'tv series';
                case MediaType.BOOK: return 'novel';
                case MediaType.COMIC: return 'comic';
                case MediaType.MUSIC: return 'album';
                case MediaType.SHORT_DRAMA: return 'short drama';
                default: return '';
            }
        };

        const qList = [base]; 
        // Add type-specific query to improve results (especially for DuckDuckGo fallback).
        // fastMode (AI tool calls) skips the expansion: the model's query is
        // already intent-rich, and every extra variant is another network
        // round-trip (real-world case: 16 engine requests / 40s+ per search).
        if (effType !== 'All' && !fastMode) {
            const typeHint = effType === MediaType.SHORT_DRAMA
                ? (isChinese ? '短剧' : 'short drama')
                : englishTypeTerm(effType);
            if (typeHint && !base.toLowerCase().includes(typeHint.toLowerCase())) {
                qList.push(`${base} ${typeHint}`);
            }
        }
        // Short dramas live mostly in scattered web sources, not TMDB/Bangumi:
        // one extra descriptive query improves recall of cast/episode/platform pages.
        if (effType === MediaType.SHORT_DRAMA && !fastMode) {
            qList.push(isChinese
                ? `${base} 短剧 全集 演员 剧情 播出平台`
                : `${base} short drama full episodes cast plot platform`);
        }
        
        // Precision queries disabled to save quota
        const precisionQueries: string[] = [];
        const toEnglishBase = (text: string) => {
            const t = text.trim();
            const aliases = FRANCHISE_ALIASES[t] || [];
            const enAlias = aliases.find(a => /[a-z]/i.test(a));
            return enAlias || t;
        };
        const maxDomainQueries = (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) ? 2 : 1;
        const selectedDomains = domsForSearch.slice(0, maxDomainQueries);
        for (const dRaw of (fastMode ? [] : selectedDomains)) {
            const d = String(dRaw || '').trim().replace(/^site:/i,'').replace(/^www\./i,'').split('/')[0];
            if (!d) continue;
            const englishDomain = d.includes('imdb.com') || d.includes('themoviedb.org') || d.includes('tvmaze.com') || (d.includes('wikipedia.org') && !d.includes('zh.wikipedia.org')) || d.includes('goodreads.com') || d.includes('discogs.com') || d.includes('musicbrainz.org');
            const baseTerm = (englishDomain && !isEnglishUI) ? toEnglishBase(base) : base;
            const typeHint = (englishDomain && effType !== 'All') ? englishTypeTerm(effType) : '';
            const qv = typeHint ? `${baseTerm} ${typeHint}` : baseTerm;
            precisionQueries.push(`site:${d} ${qv}`);
        }

        const normalizeHost = (u: string): string => {
            try {
                return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
            } catch (e) {
                console.warn("Host normalize failed", e);
                const s = String(u || '').toLowerCase();
                const m = s.match(/^https?:\/\/([^\/?#]+)/);
                if (m && m[1]) return m[1].replace(/^www\./, '');
                return s.replace(/^www\./, '').split('/')[0];
            }
        };
        const isMediaCandidate = (title: string, snippet: string, link?: string): boolean => {
            const text = `${title} ${snippet}`.toLowerCase();
            const allKeywords = isChinese
                ? ['电影','电视剧','短剧','漫画','小说','书籍','专辑','音乐','原声','ost','动漫','动画','综艺','纪录片','剧集','番剧']
                : ['movie','film','tv series','season','episode','novel','book','comic','manga','album','music','soundtrack','ost','anime','animation','documentary','drama'];
            const typeKeywords = (() => {
                if (effType === MediaType.MOVIE) return isChinese ? ['电影', '影片'] : ['movie', 'film'];
                if (effType === MediaType.TV_SERIES) return isChinese ? ['电视剧', '剧集', '季', '集', '番剧'] : ['tv series', 'season', 'episode', 'series'];
                if (effType === MediaType.BOOK) return isChinese ? ['小说', '书', '书籍'] : ['novel', 'book'];
                if (effType === MediaType.COMIC) return isChinese ? ['漫画', '番剧'] : ['comic', 'manga', 'anime'];
                if (effType === MediaType.MUSIC) return isChinese ? ['专辑', '音乐', '原声', 'ost'] : ['album', 'music', 'soundtrack', 'ost'];
                if (effType === MediaType.SHORT_DRAMA) return isChinese
                    ? ['短剧', '微短剧', '短剧集']
                    : ['short drama', 'mini drama', 'micro drama', 'vertical drama'];
                return allKeywords;
            })();
            const matchesKeyword = (effType === 'All' ? allKeywords : typeKeywords).some(k => text.includes(k));
            if (matchesKeyword) return true;
            if (link) {
                // Site chrome (homepage, category listings, docs) ranks high on
                // site-scoped queries but carries no work info — reject it
                // before the domain fallback below can let it through.
                let path = '';
                try { path = new URL(link).pathname.toLowerCase(); } catch {}
                const isNavPage = !path || path === '/'
                    || /^\/(movie|tv|shows|films|discover)(\/?(\?.*)?)?$/.test(path)
                    || path.includes('/now-playing') || path.includes('/docs')
                    || path.includes('/developer') || path.endsWith('/cast')
                    || path.includes('/search');
                if (isNavPage) return false;
                const host = normalizeHost(link);
                if (host) {
                    if (effType === 'All') return false;
                    return domsForSearch.some(d => host === d || host.endsWith(`.${d}`));
                }
            }
            return false;
        };

        // Tauri Mode
        if (isTauriEnv) {
            try {
                // Map config to Rust struct naming conventions
                const { useSystemProxy, getProxyUrl } = useAIStore.getState();
                const providerList = resolveTauriSearchProviderList({
                    provider: searchProvider,
                    vertexKey: getDecryptedVertexKey(),
                    vertexProject: vertexSearchProject,
                    vertexEngine: vertexSearchEngine,
                    vertexLocation: vertexSearchLocation,
                    serperKey: getDecryptedSerperKey(),
                    yandexKey: getDecryptedYandexKey(),
                    yandexUser: yandexSearchLogin,
                    deepseekKey: searchProvider === 'deepseek' ? getDecryptedApiKey() : undefined
                });
                const providers = providerList.slice(0, 2);
                
                const topN = (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) ? (shortOrNumeric ? 1 : 2) : 1;
                const ordered = [...precisionQueries.slice(0, topN), ...qList];
                const uniq = new Map<string, any>();
                
                const makeRustConfig = (
                  p: { provider: TauriSearchProvider; apiKey?: string; project?: string; engine?: string; location?: string; user?: string },
                  search_type: 'text' | 'image'
                ) => ({
                  provider: p.provider,
                  api_key: p.apiKey,
                  project: p.project,
                  engine: p.engine,
                  location: p.location,
                  user: p.user,
                  search_type,
                  proxy_url: getProxyUrl(),
                  use_system_proxy: useSystemProxy
                });

                const runTauriSearch = async (
                  p: { provider: TauriSearchProvider; apiKey?: string; cx?: string; user?: string },
                  qv: string
                ): Promise<any[]> => {
                  // Cache removed for Tauri mode as per refactoring requirements
                  // The backend (Rust) handles its own caching if needed, or we rely on fresh results.
                  
                  const rustConfig = makeRustConfig(p, 'text');
                  const start = performance.now();
                  let resultStr = "";
                  await searchLimiter.acquire();
                  try {
                    for (let i = 0; i < 2; i++) {
                      try {
                        resultStr = await invoke<string>("web_search", { query: qv, config: rustConfig });
                        if (resultStr) break;
                      } catch (e: any) {
                        const errStr = e?.message || String(e);
                        if (errStr.includes("429")) {
                          showQuotaError("Quota Exceeded");
                          throw e;
                        }
                        // A retry a second later cannot succeed when the backend
                        // skipped the request because the endpoint is blocking
                        // this IP, so that call ends on its first attempt too.
                        if (i === 1 || /rate-limited/i.test(errStr)) {
                          if (failureTracker) failureTracker.failed = true;
                          try {
                            useAIStore.getState().appendLog({
                              id: uuidv4(),
                              ts: Date.now(),
                              channel: 'search',
                              provider: rustConfig.provider,
                              query: qv,
                              request: { config: { provider: rustConfig.provider, engine: rustConfig.engine, user: rustConfig.user, search_type: rustConfig.search_type } },
                              response: { error: errStr },
                              durationMs: Math.round(performance.now() - start),
                              searchType: 'text'
                            });
                          } catch (e) { console.warn("Log append failed", e); }
                          return [];
                        }
                        await new Promise(r => setTimeout(r, 800));
                      }
                    }
                  } finally {
                    searchLimiter.release();
                  }

                  try {
                    useAIStore.getState().appendLog({
                      id: uuidv4(),
                      ts: Date.now(),
                      channel: 'search',
                      provider: rustConfig.provider,
                      query: qv,
                      request: { config: { provider: rustConfig.provider, engine: rustConfig.engine, user: rustConfig.user, search_type: rustConfig.search_type } },
                      response: resultStr,
                      durationMs: Math.round(performance.now() - start),
                      searchType: 'text'
                    });
                  } catch (e) { console.warn("Log append failed", e); }

                  if (!resultStr) {
                    if (failureTracker) failureTracker.failed = true;
                    return [];
                  }
                  try {
                    const arr = JSON.parse(resultStr);
                    if (Array.isArray(arr)) {
                      // searchCache.set(cacheKey, { ts: Date.now(), data: arr }); // Cache removed
                      return arr;
                    }
                  } catch (e) { console.warn("JSON parse failed", e); }
                  if (failureTracker) failureTracker.failed = true;
                  return [];
                };

                const tasks: Array<{ p: { provider: TauriSearchProvider; apiKey?: string; project?: string; engine?: string; location?: string; user?: string }, qv: string, fallback: boolean }> = [];
                const primary = providers[0] || { provider: 'duckduckgo' as const };
                for (const qv of ordered) tasks.push({ p: primary, qv, fallback: false });
                for (const p of providers.slice(1)) {
                  tasks.push({ p, qv: base, fallback: true });
                  if (qList.length > 1) tasks.push({ p, qv: qList[1], fallback: true });
                }

                const taskUniq = new Map<string, { p: any, qv: string, fallback: boolean }>();
                for (const tsk of tasks) {
                  const k = `${tsk.p.provider}|${tsk.p.engine || ''}|${tsk.p.user || ''}|${tsk.qv}`;
                  if (!taskUniq.has(k)) taskUniq.set(k, tsk);
                }

                const limitedTasks = Array.from(taskUniq.values()).slice(0, shortOrNumeric ? 4 : 5);
                // The requested engine's tasks decide the lookup; the engines
                // behind it in the list (keyless DuckDuckGo last) only add
                // candidates. Once the requested engine has answered with
                // results, a fallback that is still busy gets a short grace
                // period and is left behind; with nothing from the requested
                // engine it is awaited in full.
                const primaryTasks = limitedTasks.filter(t => !t.fallback);
                const fallbackTasks = limitedTasks.filter(t => t.fallback);
                const primaryPromise = Promise.all(primaryTasks.map(t => runTauriSearch(t.p, t.qv)));
                const fallbackPromise = fallbackTasks.length > 0
                  ? Promise.all(fallbackTasks.map(t => runTauriSearch(t.p, t.qv))).catch(() => [] as any[][])
                  : null;
                const primaryArrays: any[][] = await primaryPromise;
                const fallbackArrays: any[][] = fallbackPromise === null
                  ? []
                  : await (primaryArrays.some(arr => arr.length > 0)
                    ? withTimeout(fallbackPromise, FALLBACK_ENGINE_GRACE_MS, [] as any[][])
                    : fallbackPromise);
                const allResults = [...primaryArrays, ...fallbackArrays].flat();

                const candidateStep = (effType === 'All') ? allResults : allResults.filter((it: any) => isMediaCandidate(it.title || '', it.snippet || '', it.link));
                
                // Process and Score Results
                const scoredResults = candidateStep.map((it: any) => {
                    const pr = processSearchResult(it.title || '', it.snippet || '');
                    let score = 0;
                    const tLower = pr.title.toLowerCase();
                    const qLower = base.toLowerCase();
                    
                    // Exact title match bonus
                    if (tLower === qLower) score += 50;
                    else if (tLower.startsWith(qLower)) score += 30;
                    else if (tLower.includes(qLower)) score += 15;
                    
                    // Year presence bonus
                    if (pr.year) score += 10;
                    
                    // Authoritative domain bonus (simple check)
                    if (it.link && precisionDomains.some(d => it.link.includes(d.replace('site:', '')))) score += 20;
                    
                    // Penalty for very short titles if query is long
                    if (tLower.length < qLower.length && qLower.length > 5) score -= 10;

                    return { ...it, processed: pr, score };
                });
                
                // Sort by score descending
                scoredResults.sort((a: any, b: any) => b.score - a.score);

                for (const it of scoredResults) {
                    const pr = it.processed;
                    const key = `${pr.title}|${pr.year}`;
                    if (!uniq.has(key)) uniq.set(key, { title: pr.title, snippet: it.snippet, link: it.link, image: it.image });
                    if (uniq.size >= 8) break;
                }
                
                const out = sanitizeSearchResults(Array.from(uniq.values()));
                if (out.length > 0) return JSON.stringify(out);

                // Fallback to DuckDuckGo if no results. With DuckDuckGo already
                // the primary engine the fallback would repeat a subset of the
                // same queries: the backend answers them from its cache with
                // the same nothing, or — after an error — sends them back to an
                // endpoint that is busy rejecting this IP.
                if (primary.provider === 'duckduckgo') return "";
                const ddgConfig = {
                    provider: 'duckduckgo',
                    api_key: undefined,
                    cx: undefined,
                    user: undefined,
                    search_type: "text",
                    proxy_url: useAIStore.getState().getProxyUrl(),
                    use_system_proxy: useAIStore.getState().useSystemProxy
                };
                
                const ddgPromises = ordered.slice(0, shortOrNumeric ? 2 : 3).map(async (qv) => {
                    const start = performance.now();
                    try {
                        const resultStr = await invoke<string>("web_search", { query: qv, config: ddgConfig });
                         try {
                            useAIStore.getState().appendLog({
                                id: uuidv4(),
                                ts: Date.now(),
                                channel: 'search',
                                provider: 'duckduckgo',
                                query: qv,
                                request: { config: { provider: ddgConfig.provider, search_type: ddgConfig.search_type } },
                                response: resultStr || "",
                                durationMs: Math.round(performance.now() - start),
                                searchType: 'text'
                            });
                        } catch (e) { console.warn("Log append failed", e); }
                        if (resultStr) {
                             const arr = JSON.parse(resultStr);
                             if (Array.isArray(arr)) return arr;
                        }
                    } catch (e) {
                        console.warn("DDG fallback failed", e);
                        if (failureTracker) failureTracker.failed = true;
                    }
                    return [];
                });

                const ddgResultsArrays = await Promise.all(ddgPromises);
                const allDDGResults = ddgResultsArrays.flat();
                
                const filteredDDG = (effType === 'All') ? allDDGResults : allDDGResults.filter((it: any) => isMediaCandidate(it.title || '', it.snippet || '', it.link));
                
                 const scoredDDG = filteredDDG.map((it: any) => {
                    const pr = processSearchResult(it.title || '', it.snippet || '');
                    let score = 0;
                    const tLower = pr.title.toLowerCase();
                    const qLower = base.toLowerCase();

                    if (tLower === qLower) score += 50;
                    else if (tLower.startsWith(qLower)) score += 30;
                    else if (tLower.includes(qLower)) score += 15;

                    if (pr.year) score += 10;
                    
                    return { ...it, processed: pr, score };
                });
                scoredDDG.sort((a: any, b: any) => b.score - a.score);

                const uniqD = new Map<string, any>();
                for (const it of scoredDDG) {
                    const pr = it.processed;
                    const key = `${pr.title}|${pr.year}`;
                    if (!uniqD.has(key)) uniqD.set(key, { title: pr.title, snippet: it.snippet, link: it.link, image: it.image });
                    if (uniqD.size >= 8) break;
                }
                const outD = sanitizeSearchResults(Array.from(uniqD.values()));
                if (outD.length > 0) return JSON.stringify(outD);

            } catch (tauriError) {
                console.error("Tauri search failed:", tauriError);
                if (failureTracker) failureTracker.failed = true;
                showQuotaError(String(tauriError || ''));
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'search',
                        provider: searchProvider,
                        query: base,
                        request: { config: { provider: searchProvider, engine: vertexSearchEngine, user: yandexSearchLogin, search_type: "text" } },
                        response: { error: (tauriError as any)?.message || String(tauriError) },
                        durationMs: undefined,
                        searchType: 'text'
                    });
                } catch {}
                // Fall through to web-mode Wikipedia fallback
                return "";
            }
        }
        
        // Web Mode (Limited) — Vertex AI Search (Agent Search) via the API-key
        // searchLite variant. discoveryengine may not send CORS headers to a
        // browser, so any failure just falls through to the next engine.
        if (vertexReady && (!serperFirst || triedSerper)) {
            const apiKeyStr = getDecryptedVertexKey();
            if (apiKeyStr && vertexSearchProject && vertexSearchEngine) {
            const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);

            // Try each key
            for (const apiKey of apiKeys) {
                let keyFailed = false;
                const topN = (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) ? 3 : 2;
                const ordered = [...precisionQueries.slice(0, topN), ...qList];

                // Execute queries in parallel with semaphore
                const queryPromises = ordered.map(async (qv) => {
                    const start = performance.now();
                    if (keyFailed) return [];
                    const cacheKey = `vertex_${vertexSearchProject}_${vertexSearchEngine}_${qv}`;
                    const cached = searchCache.get(cacheKey);

                    if (cached && (Date.now() - cached.ts < CACHE_TTL)) {
                        return cached.data.items || [];
                    }

                    const host = (!vertexSearchLocation || vertexSearchLocation === 'global')
                        ? 'discoveryengine.googleapis.com'
                        : `${vertexSearchLocation}-discoveryengine.googleapis.com`;
                    const url = `https://${host}/v1/projects/${encodeURIComponent(vertexSearchProject)}/locations/${encodeURIComponent(vertexSearchLocation || 'global')}/collections/default_collection/engines/${encodeURIComponent(vertexSearchEngine)}/servingConfigs/default_search:searchLite?key=${encodeURIComponent(apiKey)}`;

                    try {
                        await apiLimiter.acquire();
                        try {
                            const res = await fetchWithTimeout(url, {
                                timeoutMs: 10000,
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ query: qv, pageSize: 8 })
                            });

                            if (res.status === 429 || res.status === 400 || res.status === 403) {
                                console.warn(`Vertex AI Search Error ${res.status}`);
                                if (res.status === 429) showQuotaError("Quota Exceeded");
                                keyFailed = true;
                                return [];
                            }

                            if (res.ok) {
                                const data = await res.json();
                                const items = (data.results || []).map((r: any) => ({
                                    title: r?.document?.derivedStructData?.title || r?.document?.structData?.fields?.title || '',
                                    snippet: r?.document?.derivedStructData?.snippets?.[0]?.snippet || r?.document?.derivedStructData?.extractive_answers?.[0]?.content || '',
                                    link: r?.document?.derivedStructData?.link || r?.document?.derivedStructData?.uri || r?.document?.structData?.fields?.link || ''
                                })).filter((it: any) => it.title || it.link);
                                searchCache.set(cacheKey, { ts: Date.now(), data: { items } });
                                try {
                                    useAIStore.getState().appendLog({
                                        id: uuidv4(),
                                        ts: Date.now(),
                                        channel: 'search',
                                        provider: 'vertex',
                                        query: qv,
                                        request: { url: `https://${host}/v1/.../engines/${vertexSearchEngine}/servingConfigs/default_search:searchLite` },
                                        response: items.slice(0, 8),
                                        durationMs: Math.round(performance.now() - start),
                                        searchType: 'text'
                                    });
                                } catch {}
                                return items;
                            }
                        } finally {
                            apiLimiter.release();
                        }
                    } catch (e) { }
                    return [];
                });

                const resultsArrays = await Promise.all(queryPromises);
                if (keyFailed) continue;

                let merged = resultsArrays.flat();

                const uniq = new Map<string, any>();
                const filteredStep = merged.filter((it: any) => isMediaCandidate(it.title, it.snippet, it.link));

                for (const it of filteredStep) {
                    const pr = processSearchResult(it.title || '', it.snippet || '');
                    const key = `${pr.title}|${pr.year}`;
                    if (!uniq.has(key)) uniq.set(key, { title: pr.title, snippet: it.snippet, link: it.link });
                }

                const outArray = Array.from(uniq.values());
                const scoredOut = outArray.map((it: any) => {
                    const pr = processSearchResult(it.title || '', it.snippet || '');
                    let score = 0;
                    const tLower = pr.title.toLowerCase();
                    const qLower = base.toLowerCase();
                    if (tLower === qLower) score += 50;
                    else if (tLower.startsWith(qLower)) score += 30;
                    else if (tLower.includes(qLower)) score += 15;
                    if (pr.year) score += 10;
                    if (tLower.length < qLower.length && qLower.length > 5) score -= 10;
                    return { ...it, score };
                });
                scoredOut.sort((a, b) => b.score - a.score);
                const final = sanitizeSearchResults(scoredOut.slice(0, 8));
                if (final.length > 0) return JSON.stringify(final);
            } // end key loop
            }
            triedVertex = true;
        }

    // Serper (Web Mode)
    if (serperReady && (serperFirst || triedVertex || !vertexReady)) {
        const apiKeyStr = getDecryptedSerperKey();
        if (apiKeyStr) {
            const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);
            
            for (const apiKey of apiKeys) {
                let keyFailed = false;
                const topN = (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) ? 3 : 2;
                const ordered = [...precisionQueries.slice(0, topN), ...qList];

                const queryPromises = ordered.map(async (qv) => {
                    const start = performance.now();
                    if (keyFailed) return [];
                    try {
                        const response = await fetchWithTimeout('https://google.serper.dev/search', {
                            method: 'POST',
                            headers: {
                                'X-API-KEY': apiKey,
                                'Content-Type': 'application/json'
                            },
                            body: JSON.stringify({ q: qv, num: 8, safe: "off" })
                        , timeoutMs: 12000 });
                        
                        if (response.status === 429 || response.status === 401 || response.status === 403) {
                            console.warn("Serper Search Error (Too Many Requests/Auth). Stopping.");
                            if (response.status === 429) showQuotaError("Quota Exceeded");
                            keyFailed = true;
                            return [];
                        }
                        
                        if (response.ok) {
                            const data = await response.json();
                            try {
                                useAIStore.getState().appendLog({
                                    id: uuidv4(),
                                    ts: Date.now(),
                                    channel: 'search',
                                    provider: 'serper',
                                    query: qv,
                                    request: { body: { q: qv, num: 8 } },
                                    response: (data.organic || []).slice(0, 8),
                                    durationMs: Math.round(performance.now() - start),
                                    searchType: 'text'
                                });
                            } catch {}

                            if (data.organic) {
                                return data.organic.map((item: any) => ({
                                    title: item.title,
                                    snippet: item.snippet,
                                    link: item.link,
                                    image: undefined
                                }));
                            }
                        }
                    } catch (e) { }
                    return [];
                });

                const resultsArrays = await Promise.all(queryPromises);
                if (keyFailed) continue;

                let merged = resultsArrays.flat();
                
                const uniq = new Map<string, any>();
                const filteredStep = merged.filter((it: any) => isMediaCandidate(it.title, it.snippet, it.link));
                for (const it of filteredStep) {
                    const pr = processSearchResult(it.title || '', it.snippet || '');
                    const key = `${pr.title}|${pr.year}`;
                    if (!uniq.has(key)) uniq.set(key, { title: pr.title, snippet: it.snippet, link: it.link, image: it.image });
                }
                
                const out = sanitizeSearchResults(Array.from(uniq.values()).slice(0, 8));
                if (out.length > 0) return JSON.stringify(out);
            }
            triedSerper = true;
        }
    }

    // DeepSeek Search (Web Mode) — standalone Search API, shares the chat API
    // key. May be CORS-blocked in a browser; failures just fall through.
    const deepseekKeyStr = searchProvider === 'deepseek' ? (getDecryptedApiKey() || '') : '';
    if (deepseekKeyStr.trim()) {
        const apiKeys = deepseekKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);

        for (const apiKey of apiKeys) {
            let keyFailed = false;
            const topN = (effType === MediaType.MOVIE || effType === MediaType.TV_SERIES) ? 3 : 2;
            const ordered = [...precisionQueries.slice(0, topN), ...qList];

            const queryPromises = ordered.map(async (qv) => {
                const start = performance.now();
                if (keyFailed) return [];
                try {
                    const response = await fetchWithTimeout('https://api.deepseek.com/v1/tools/search', {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${apiKey}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify({ query: qv.slice(0, 128), count: 8 })
                    , timeoutMs: 12000 });

                    if (response.status === 429 || response.status === 401 || response.status === 403) {
                        console.warn(`DeepSeek Search Error ${response.status}`);
                        if (response.status === 429) showQuotaError("Quota Exceeded");
                        keyFailed = true;
                        return [];
                    }

                    if (response.ok) {
                        const data = await response.json();
                        try {
                            useAIStore.getState().appendLog({
                                id: uuidv4(),
                                ts: Date.now(),
                                channel: 'search',
                                provider: 'deepseek',
                                query: qv,
                                request: { body: { query: qv.slice(0, 128), count: 8 } },
                                response: (data.results || []).slice(0, 8),
                                durationMs: Math.round(performance.now() - start),
                                searchType: 'text'
                            });
                        } catch {}
                        return (data.results || []).map((item: any) => ({
                            title: item.title || '',
                            snippet: item.snippet || item.summary || '',
                            link: item.url || '',
                            image: undefined
                        })).filter((it: any) => it.title || it.link);
                    }
                } catch (e) { }
                return [];
            });

            const resultsArrays = await Promise.all(queryPromises);
            if (keyFailed) continue;

            const merged = resultsArrays.flat();

            const uniq = new Map<string, any>();
            const filteredStep = merged.filter((it: any) => isMediaCandidate(it.title, it.snippet, it.link));
            for (const it of filteredStep) {
                const pr = processSearchResult(it.title || '', it.snippet || '');
                const key = `${pr.title}|${pr.year}`;
                if (!uniq.has(key)) uniq.set(key, { title: pr.title, snippet: it.snippet, link: it.link, image: it.image });
            }

            const out = sanitizeSearchResults(Array.from(uniq.values()).slice(0, 8));
            if (out.length > 0) return JSON.stringify(out);
        }
    }

    // Fallback: DuckDuckGo (Web Mode Only - Tauri handles this above via Rust to avoid CORS)
    if (!isTauriEnv) {
        try {
            const orderedD = [...precisionQueries.slice(0, 3), ...qList];
            
            const queryPromises = orderedD.map(async (qv) => {
                const start = performance.now();
                let items: any[] = [];
                try {
                    // Note: This often fails due to CORS if not proxied
                    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(qv)}&format=json&no_redirect=1&no_html=1`;
                    const res = await fetchWithTimeout(url, { timeoutMs: 8000 });
                    if (res.ok) {
                        const data = await res.json();
                        const rt = Array.isArray(data?.RelatedTopics) ? data.RelatedTopics : [];
                        const results = Array.isArray(data?.Results) ? data.Results : [];
                        for (const r of results) {
                            const t = r?.Text || '';
                            const u = r?.FirstURL || '';
                            if (t && u) items.push({ title: t, snippet: t, link: u, image: undefined });
                        }
                        for (const r of rt) {
                            const t = r?.Text || '';
                            const u = r?.FirstURL || '';
                            if (t && u) items.push({ title: t, snippet: t, link: u, image: undefined });
                        }
                    }
                } catch {}
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'search',
                        provider: 'duckduckgo',
                        query: qv,
                        request: { url: 'https://api.duckduckgo.com', params: { q: qv } },
                        response: items.slice(0, 8),
                        durationMs: Math.round(performance.now() - start),
                        searchType: 'text'
                    });
                } catch {}
                return items;
            });

            const resultsArrays = await Promise.all(queryPromises);
            let mergedDDG = resultsArrays.flat();
            
            const uniqD = new Map<string, any>();
            const filteredD = (effType === 'All') ? mergedDDG : mergedDDG.filter((it: any) => isMediaCandidate(it.title, it.snippet, it.link));
            for (const it of filteredD) {
                const pr = processSearchResult(it.title || '', it.snippet || '');
                const key = `${pr.title}|${pr.year}`;
                if (!uniqD.has(key)) uniqD.set(key, { title: pr.title, snippet: it.snippet, link: it.link, image: it.image });
            }
            
            const outArray = Array.from(uniqD.values());
            const scoredOut = outArray.map((it: any) => {
                const pr = processSearchResult(it.title || '', it.snippet || '');
                let score = 0;
                const tLower = pr.title.toLowerCase();
                const qLower = base.toLowerCase();
                if (tLower === qLower) score += 50;
                else if (tLower.startsWith(qLower)) score += 30;
                else if (tLower.includes(qLower)) score += 15;
                if (pr.year) score += 10;
                if (tLower.length < qLower.length && qLower.length > 5) score -= 10;
                return { ...it, score };
            });
            scoredOut.sort((a, b) => b.score - a.score);
            const final = sanitizeSearchResults(scoredOut.slice(0, 8));
            if (final.length > 0) return JSON.stringify(final);
        } catch {}
    }
        
        
    } catch (e) {
        console.warn("Search failed", e);
        if (failureTracker) failureTracker.failed = true;
    }
    return "";
};

// Engine health circuit: consecutive failed engine lookups open a short
// circuit so the AI tool loop stops hammering a dead or rate-limited engine.
// The circuit is scoped per purpose + search provider: a background update
// check failing on one engine must not block manual searches, and a failed
// provider must not block a configured fallback engine. Legitimate empty
// results (a working engine that simply matched nothing) do not count.
export type EngineCircuitScope = 'search' | 'update';
interface EngineCircuitBucket {
    failures: number;
    lastFailureAt: number;
    until: number;
    provider: string;
}
const engineCircuits = new Map<string, EngineCircuitBucket>();
const ENGINE_CIRCUIT_FAILURES = 3;
const ENGINE_CIRCUIT_WINDOW_MS = 2 * 60 * 1000;
const ENGINE_CIRCUIT_COOLDOWN_MS = 2 * 60 * 1000;

const currentSearchProvider = (): string => String(useAIStore.getState().searchProvider || 'duckduckgo');
const engineCircuitKey = (scope: EngineCircuitScope, provider: string = currentSearchProvider()): string =>
    `${scope}:${provider}`;

export interface EngineCircuitInfo {
    open: boolean;
    until: number;
    scope: EngineCircuitScope;
    provider: string;
}

export const getEngineCircuitInfo = (scope: EngineCircuitScope = 'search'): EngineCircuitInfo => {
    const provider = currentSearchProvider();
    const bucket = engineCircuits.get(engineCircuitKey(scope, provider));
    const now = Date.now();
    return { open: !!bucket && bucket.until > now, until: bucket?.until || 0, scope, provider };
};

export const resetEngineCircuit = (): void => {
    engineCircuits.clear();
};

const logCircuitSkip = (query: string, scope: EngineCircuitScope, info: EngineCircuitInfo): void => {
    try {
        useAIStore.getState().appendLog({
            id: uuidv4(),
            ts: Date.now(),
            channel: 'search',
            provider: info.provider,
            query,
            request: { scope, circuit: 'open' },
            response: { skipped: 'circuit-open', until: info.until },
            durationMs: 0,
            searchType: 'text'
        });
    } catch {}
};

// Feeds one lookup outcome to the circuit. A usable result closes the bucket;
// a transport/engine failure counts toward opening it. An empty-but-successful
// lookup is neutral (not evidence the engine is down).
const noteEngineResult = (res: string, failed: boolean = false, scope: EngineCircuitScope = 'search'): void => {
    const provider = currentSearchProvider();
    const key = engineCircuitKey(scope, provider);
    const usable = (() => {
        try {
            const arr = JSON.parse(res);
            return Array.isArray(arr) && arr.length > 0;
        } catch {
            return false;
        }
    })();
    if (usable) {
        engineCircuits.delete(key);
        return;
    }
    if (!failed) return;
    const now = Date.now();
    const bucket = engineCircuits.get(key) || { failures: 0, lastFailureAt: 0, until: 0, provider };
    if (bucket.until > now) return;
    bucket.provider = provider;
    bucket.failures = (now - bucket.lastFailureAt <= ENGINE_CIRCUIT_WINDOW_MS ? bucket.failures : 0) + 1;
    bucket.lastFailureAt = now;
    if (bucket.failures >= ENGINE_CIRCUIT_FAILURES) {
        bucket.until = now + ENGINE_CIRCUIT_COOLDOWN_MS;
        bucket.failures = 0;
        try {
            useAIStore.getState().appendLog({
                id: uuidv4(),
                ts: now,
                channel: 'search',
                provider,
                query: '',
                request: { scope, event: 'circuit-open' },
                response: { circuitOpen: true, until: bucket.until },
                durationMs: 0,
                searchType: 'text'
            });
        } catch {}
    }
    engineCircuits.set(key, bucket);
};

export const performClientSideSearch = async (
    query: string,
    force: boolean = false,
    preferredType?: MediaType | 'All',
    fastMode: boolean = false,
    scope: EngineCircuitScope = 'search'
): Promise<string> => {
    const circuit = getEngineCircuitInfo(scope);
    if (circuit.open) {
        logCircuitSkip(query, scope, circuit);
        return "";
    }
    const tracker = { failed: false };
    let res = "";
    try {
        res = await performClientSideSearchInner(query, force, preferredType, fastMode, tracker);
    } catch {
        res = "";
        tracker.failed = true;
    }
    noteEngineResult(res, tracker.failed, scope);
    return res;
};

/**
 * The forced web-context lookup of `performClientSideSearch` without touching
 * the engine circuit, for a caller that may end up not using the result
 * (searchMedia starts it before knowing whether its AI round will happen).
 * Whoever consumes the result calls `noteEngineResult` with it.
 */
const prefetchEngineContext = async (
    query: string,
    preferredType?: MediaType | 'All'
): Promise<{ text: string; failed: boolean }> => {
    const circuit = getEngineCircuitInfo('search');
    if (circuit.open) {
        logCircuitSkip(query, 'search', circuit);
        return { text: "", failed: false };
    }
    const tracker = { failed: false };
    let text = "";
    try {
        text = await performClientSideSearchInner(query, true, preferredType, false, tracker);
    } catch {
        text = "";
        tracker.failed = true;
    }
    return { text, failed: tracker.failed };
};

export const clearSearchCache = async (): Promise<boolean> => {
    try {
        searchCache.clear();
        prefetchedImages.clear();
        testConnectionCache.clear();
        resetEngineCircuit();

        // Clear localStorage search cache
        try {
            const keysToRemove: string[] = [];
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && key.startsWith('media_tracker_search_')) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach(k => localStorage.removeItem(k));
        } catch (e) {
            console.warn("Failed to clear localStorage search cache", e);
            // LocalStorage failure might not be critical enough to fail the whole operation?
            // But let's log it.
        }

        if (isTauriEnv) {
            await invoke('clear_search_cache');
        }
        return true;
    } catch (e) {
        console.error("Failed to clear cache:", e);
        return false;
    }
};

export const testAuthoritativeDomain = async (domain: string, sampleQuery: string = 'test'): Promise<{ ok: boolean; count: number; items: any[]; error?: string }> => {
    const {
        enableSearch,
        searchProvider,
        getDecryptedApiKey,
        getDecryptedVertexKey,
        vertexSearchProject,
        vertexSearchEngine,
        vertexSearchLocation,
        getDecryptedSerperKey,
        getDecryptedYandexKey,
        yandexSearchLogin
    } = useAIStore.getState();
    const normalizeProvider = (sp: any): string => {
        const v = String(sp || '').toLowerCase();
        if (v === 'google') return 'vertex'; // legacy: Custom Search → Vertex AI Search
        return (v === 'vertex' || v === 'serper' || v === 'yandex' || v === 'deepseek') ? v : 'duckduckgo';
    };
    if (!enableSearch) return { ok: false, count: 0, items: [], error: 'search_disabled' };
    const d = domain.trim().toLowerCase().replace(/^site:/,'');
    const query = `site:${d} ${sampleQuery}`;
    try {
        if (isTauriEnv) {
            const { useSystemProxy, getProxyUrl } = useAIStore.getState();

            // Use resolveTauriSearchProviderList to handle multiple keys
            const providerList = resolveTauriSearchProviderList({
                provider: searchProvider,
                vertexKey: getDecryptedVertexKey(),
                vertexProject: vertexSearchProject,
                vertexEngine: vertexSearchEngine,
                vertexLocation: vertexSearchLocation,
                serperKey: getDecryptedSerperKey(),
                yandexKey: getDecryptedYandexKey(),
                yandexUser: yandexSearchLogin,
                deepseekKey: searchProvider === 'deepseek' ? getDecryptedApiKey() : undefined
            });

            let lastError = 'unknown_error';

            // Try each provider configuration until success
            for (const eff of providerList) {
                try {
                    const rustConfig = {
                        provider: eff.provider,
                        api_key: eff.apiKey,
                        project: eff.project,
                        engine: eff.engine,
                        location: eff.location,
                        user: eff.user,
                        search_type: 'text',
                        proxy_url: getProxyUrl(),
                        use_system_proxy: useSystemProxy
                    };

                    const resultStr = await invoke<string>('web_search', { query, config: rustConfig });
                    const arr = JSON.parse(resultStr);
                    const items = Array.isArray(arr) ? arr : [];
                    return { ok: items.length > 0, count: items.length, items };
                } catch (e: any) {
                    lastError = e?.message || String(e);
                    // Continue to next key/provider if error
                    console.warn("Test connection failed with current key, retrying...", lastError);
                }
            }
            return { ok: false, count: 0, items: [], error: lastError };
        }
        if (searchProvider === 'vertex') {
            const apiKeyStr = getDecryptedVertexKey();
            if (apiKeyStr && vertexSearchProject && vertexSearchEngine) {
                const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);
                let lastError = "";

                for (const apiKey of apiKeys) {
                    const cacheKey = `vertex_${vertexSearchProject}_${vertexSearchEngine}_${query}`;
                    const cached = searchCache.get(cacheKey);
                    let items: any[] = [];
                    let fromCache = false;

                    if (cached && (Date.now() - cached.ts < CACHE_TTL)) {
                        items = cached.data.items || [];
                        fromCache = true;
                    } else {
                        const host = (!vertexSearchLocation || vertexSearchLocation === 'global')
                            ? 'discoveryengine.googleapis.com'
                            : `${vertexSearchLocation}-discoveryengine.googleapis.com`;
                        const url = `https://${host}/v1/projects/${encodeURIComponent(vertexSearchProject)}/locations/${encodeURIComponent(vertexSearchLocation || 'global')}/collections/default_collection/engines/${encodeURIComponent(vertexSearchEngine)}/servingConfigs/default_search:searchLite?key=${encodeURIComponent(apiKey)}`;
                        let res;
                        try {
                            await apiLimiter.acquire();
                            res = await fetchWithTimeout(url, {
                                timeoutMs: 12000,
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ query, pageSize: 4 })
                            });
                        } catch(e: any) {
                            lastError = e?.message || "network_error";
                        } finally {
                            apiLimiter.release();
                        }

                        if (res && res.ok) {
                            const data = await res.json();
                            items = (data.results || []).map((r: any) => ({
                                title: r?.document?.derivedStructData?.title || r?.document?.structData?.fields?.title || '',
                                snippet: r?.document?.derivedStructData?.snippets?.[0]?.snippet || r?.document?.derivedStructData?.extractive_answers?.[0]?.content || '',
                                link: r?.document?.derivedStructData?.link || r?.document?.derivedStructData?.uri || r?.document?.structData?.fields?.link || ''
                            })).filter((it: any) => it.title || it.link);
                            searchCache.set(cacheKey, { ts: Date.now(), data: { items } });
                        } else if (res) {
                            lastError = `HTTP ${res.status}`;
                            continue;
                        }
                    }

                    if (!fromCache || items.length > 0) {
                        return { ok: items.length > 0, count: items.length, items };
                    }
                }
                return { ok: false, count: 0, items: [], error: lastError || 'all_keys_failed' };
            }
        }
        if (searchProvider === 'serper') {
            const apiKeyStr = getDecryptedSerperKey();
            if (apiKeyStr) {
                const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);
                let lastError = "";

                for (const apiKey of apiKeys) {
                    try {
                        const response = await fetchWithTimeout('https://google.serper.dev/search', {
                            method: 'POST',
                            headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
                            body: JSON.stringify({ q: query }),
                            timeoutMs: 12000
                        });
                        if (!response.ok) {
                            lastError = String(response.status);
                            if (response.status === 429 || response.status === 403) {
                                if (response.status === 429) lastError = 'Quota Exceeded (429)';
                                continue;
                            }
                            continue;
                        }
                        const data = await response.json();
                        const items = Array.isArray(data.organic) ? data.organic.slice(0, 4).map((item: any) => ({
                            title: item.title,
                            snippet: item.snippet,
                            link: item.link
                        })) : [];
                        return { ok: items.length > 0, count: items.length, items };
                    } catch (e: any) {
                        lastError = e?.message || "error";
                    }
                }
                return { ok: false, count: 0, items: [], error: lastError || 'all_keys_failed' };
            }
        }
        return { ok: false, count: 0, items: [], error: 'unsupported_provider_or_missing_key' };
    } catch (e: any) {
        return { ok: false, count: 0, items: [], error: e?.message || 'error' };
    }
};

export const refreshTrendingCache = async (): Promise<void> => {
    try {
        const trending = await getTrendingMedia();
        if (Array.isArray(trending) && trending.length > 0) {
            try {
                localStorage.setItem('media_tracker_trending_data', JSON.stringify(trending));
                localStorage.setItem('media_tracker_trending_ts', Date.now().toString());
                try {
                    localStorage.setItem('media_tracker_trending_prompt_key', getTrendingPromptKey());
                } catch (e) { console.warn("Prompt key save failed", e); }
            } catch (e) { console.warn("Trending cache save failed", e); }
            useAIStore.getState().setTrendingCache(trending as any[]);
        }
    } catch (e) { console.error("Refresh trending failed", e); }
};

/**
 * Classify a failed AI call so callers can tell "your key/provider is wrong"
 * (needs a config fix) apart from transient or model-side failures.
 */
export const describeAIError = (e: unknown): { auth: boolean; detail: string } => {
    const err: any = e;
    const detail = String(err?.message || e || '').trim();
    const status = Number(err?.status || err?.response?.status || 0) || Number((detail.match(/\((\d{3})\)/) || [])[1] || 0);
    const auth = status === 401 || status === 403 ||
        /unauthorized|invalid api key|authentication fails|api key.*(invalid|incorrect)|missing api key/i.test(detail);
    return { auth, detail };
};

/**
 * Temperature policy per model, learned from the provider at runtime.
 * `value` = only that temperature is accepted, `null` = the parameter is
 * rejected outright. Learned once per session so later calls skip the rejected
 * request instead of paying for it again — this is what makes models the
 * catalog does not know about (custom endpoints, new releases) work.
 */
const learnedTemperaturePolicy = new Map<string, number | null>();

/** Models that reject tool definitions at all (learned the same way). */
const learnedNoTools = new Set<string>();

const modelPolicyKey = (provider: string, model?: string | null): string => `${provider}|${model || ''}`;

/** What a model wants instead of the requested temperature. */
type TemperatureRequirement = { kind: 'value'; value: number } | { kind: 'unsupported' };

/** Read a provider's temperature complaint, e.g. "only 1 is allowed for this model". */
const parseTemperatureRequirement = (e: any): TemperatureRequirement | null => {
    const msg = String(e?.message || e?.error?.message || '');
    if (!/temperature/i.test(msg)) return null;
    const byValue = msg.match(/only\s+(\d+(?:\.\d+)?)\s+is allowed/i)
        || msg.match(/only the default \((\d+(?:\.\d+)?)\)/i)
        || msg.match(/temperature\s*(?:must be|is)\s*(\d+(?:\.\d+)?)/i);
    if (byValue) {
        const value = Number(byValue[1]);
        if (Number.isFinite(value)) return { kind: 'value', value };
    }
    if (/(unsupported|not supported|does not support)/i.test(msg)) return { kind: 'unsupported' };
    return null;
};

/**
 * Text-form tool calls emitted by some thinking models when the tool
 * definitions are absent — e.g. after the search budget closes. Two shapes
 * are seen in the wild:
 * - mimo: `<tool_call><function=web_search><parameter=query>...</parameter></function></tool_call>`
 * - DeepSeek: `<｜｜DSML｜｜ invoke name="web_search"><｜｜DSML｜｜ parameter name="query" string="true">…</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>`
 * Parsing them lets the app run the requested searches and feed the results
 * back, instead of returning the raw tool-call text as the final answer.
 */
const parseTextToolCalls = (content: string): Array<{ name: string; query: string }> => {
    const out: Array<{ name: string; query: string }> = [];
    if (!content) return out;

    if (content.includes('<tool_call>')) {
        const re = /<tool_call>\s*<function\s*=\s*([\w.:-]+)\s*>((?:[\s\S](?!<\/tool_call>))*?)<\/function>\s*<\/tool_call>/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(content)) !== null) {
            const name = String(m[1] || '');
            const body = String(m[2] || '');
            const q = body.match(/<parameter\s*=\s*query\s*>([\s\S]*?)<\/parameter>/i)
                || body.match(/<parameter\s+name\s*=\s*"query"\s*>([\s\S]*?)<\/parameter>/i)
                || body.match(/<parameter\s*=\s*([\w-]+)\s*>([\s\S]*?)<\/parameter>/i);
            const query = q ? (q[2] !== undefined ? q[2] : q[1] || '').trim() : '';
            out.push({ name, query });
        }
    }

    // DeepSeek DSML markup (fullwidth-bar delimiters), emitted as plain text
    // under the same conditions — handled by the same recovery path as mimo's.
    if (content.includes('DSML')) {
        const re = /<｜｜DSML｜｜\s*invoke\s+name\s*=\s*"([\w.:-]+)"\s*>((?:(?!<\/｜｜DSML｜｜\s*invoke>)[\s\S])*?)<\/｜｜DSML｜｜\s*invoke>/gi;
        let m: RegExpExecArray | null;
        while ((m = re.exec(content)) !== null) {
            const name = String(m[1] || '');
            const body = String(m[2] || '');
            const q = body.match(/<｜｜DSML｜｜\s*parameter\s+name\s*=\s*"query"[^>]*>([\s\S]*?)<\/｜｜DSML｜｜\s*parameter>/i);
            out.push({ name, query: q ? q[1].trim() : '' });
        }
    }
    return out;
};

/** Temperature to send: a learned/catalogued value, `undefined` when the model rejects the field. */
const resolveTemperature = (provider: AIProvider, model: string | null | undefined, requested: number): number | undefined => {    const key = modelPolicyKey(provider, model);
    if (learnedTemperaturePolicy.has(key)) {
        const learned = learnedTemperaturePolicy.get(key);
        return learned === null ? undefined : learned;
    }
    return getModelCapabilities(provider, model).fixedTemperature ?? requested;
};

const rememberTemperaturePolicy = (provider: AIProvider, model: string | null | undefined, requirement: TemperatureRequirement): void => {
    learnedTemperaturePolicy.set(modelPolicyKey(provider, model), requirement.kind === 'value' ? requirement.value : null);
};

/** True when the provider rejected the tool/function definitions we sent. */
const isToolsUnsupportedError = (e: any): boolean => {
    const msg = String(e?.message || e?.error?.message || '');
    if (!/\b(tools|tool_choice|functions|function_calling)\b/i.test(msg)) return false;
    return /unsupported|not supported|does not support|unknown (parameter|field|argument)|invalid (parameter|field|argument)/i.test(msg);
};

/** Models that reject a named (forced) tool_choice; learned the same way as learnedNoTools. */
const learnedNoForcedToolChoice = new Set<string>();

/** True when the provider rejected the named tool_choice we force for search. */
const isForcedToolChoiceError = (e: any): boolean => {
    const msg = String(e?.message || e?.error?.message || '');
    if (!/tool_choice/i.test(msg)) return false;
    return /unsupported|not supported|does not support|invalid|unknown|not allowed|only/i.test(msg);
};

/**
 * Read a provider's complaint about the token budget: either its own output
 * limit ("max_tokens must be <= 16384") or the total context window, which the
 * prompt already consumes.
 */
const parseTokenLimitRequirement = (e: any): { limit?: number; shrink?: boolean } | null => {
    const msg = String(e?.message || e?.error?.message || '');
    if (!/max_?tokens|max_?completion_?tokens|context length|output (?:limit|length)/i.test(msg)) return null;
    if (/context length|too many tokens|prompt is too long/i.test(msg)) return { shrink: true };
    const m = msg.match(/(?:must be|should be|less than or equal to|<=|≤)\s*(\d+)/i)
        || msg.match(/maximum (?:output|completion|max_?tokens)[^\d]{0,24}(\d+)/i)
        || msg.match(/(\d+)\s*(?:is the maximum|max(?:imum)? (?:allowed|supported|output))/i);
    if (!m) return null;
    const limit = Number(m[1]);
    return Number.isFinite(limit) && limit > 0 ? { limit } : null;
};

/** Room a thinking model needs before it can write anything: it reasons first, then answers. */
const REASONING_TOKEN_FLOOR = 8000;
const MAX_TOKEN_CEILING = 32000;

/** Providers whose chat-completions endpoint takes tool definitions (used for web search). */
const TOOL_CALLING_PROVIDERS: AIProvider[] = ['moonshot', 'deepseek', 'openai', 'qwen', 'google', 'mistral', 'mimo', 'zhipu'];

export const providerSupportsTools = (provider: AIProvider): boolean => TOOL_CALLING_PROVIDERS.includes(provider);

// True when the model can search the web itself via its provider's native
// search tool — the same condition callAI uses to activate it. Callers use
// this to skip pre-gathering context from the search-engine APIs, so native
// search is preferred and the engines stay a fallback.
export const canUseNativeSearch = (forceSearch: boolean = false): boolean => {
    const s = useAIStore.getState();
    if (!(s.enableSearch || forceSearch) || !s.enableNetworking) return false;
    if (!providerSupportsTools(s.provider)) return false;
    return getModelCapabilities(s.provider, s.model).nativeSearch;
};

export const callAI = async (messages: any[], temperature: number = 0.7, options: { forceSearch?: boolean; disableSearch?: boolean; maxTokens?: number | 'auto'; reasoningEffort?: ReasoningLevel; engineCircuitScope?: EngineCircuitScope; requestTimeoutMs?: number; configOverride?: { baseURL?: string; apiKey?: string; model?: string; provider?: AIProvider } } = {}): Promise<string> => {
    const state = useAIStore.getState();
    const { 
        provider,
        baseUrl: storeBaseURL, 
        model: storeModel, 
        enableSearch,
        enableNetworking,
        reasoningEffort,
        maxTokens,
        searchProvider,
        getDecryptedVertexKey,
        vertexSearchProject,
        vertexSearchEngine,
        vertexSearchLocation,
        getDecryptedSerperKey,
        getDecryptedYandexKey,
        yandexSearchLogin
    } = state;

    const override = options.configOverride || {};
    const circuitScope: EngineCircuitScope = options.engineCircuitScope || 'search';
    const effProvider: AIProvider = (override.provider as AIProvider) ?? (provider as AIProvider);
    const baseURL = override.baseURL ?? storeBaseURL;
    const model = override.model ?? storeModel;

    let apiKey = override.apiKey ?? state.getDecryptedApiKey();

    if (!apiKey) {
        try {
            const envKey = (typeof import.meta !== 'undefined' && (import.meta as any).env && (import.meta as any).env.VITE_MOONSHOT_API_KEY) ? (import.meta as any).env.VITE_MOONSHOT_API_KEY : undefined;
            if (envKey && envKey !== 'undefined') {
                apiKey = String(envKey);
            }
        } catch {}
    }

    const isTauri = typeof window !== 'undefined' && (
        ('__TAURI__' in window) || ('__TAURI_INTERNALS__' in window) ||
        (typeof window.location !== 'undefined' && (
            window.location.protocol === 'tauri:' ||
            (typeof window.location.origin === 'string' && window.location.origin.startsWith('http://tauri.localhost'))
        ))
    );

    // Web Mode (Direct API Call) OR Tauri Mode (Custom Client)
    if (!apiKey) {
        return "";
    }

    let finalBaseURL = (baseURL || "https://api.moonshot.cn/v1")
        .trim()
        .replace(/[\s)]+$/g, "")
        .replace(/[()]/g, "")
        .replace(/^"+|"+$/g, "")
        .replace(/^'+|'+$/g, "");

    const ensureV1IfNeeded = (prov: AIProvider, url: string) => {
        const hasV1 = url.endsWith('/v1') || url.includes('/v1/');
        const isGoogleOpenAI = url.includes('/openai/');
        if (isGoogleOpenAI) return url;
        if (url.includes('api.deepseek.com')) return url;
        if ((prov === 'openai' || prov === 'mistral' || prov === 'moonshot') && !hasV1) {
            return url.endsWith('/') ? `${url}v1` : `${url}/v1`;
        }
        return url;
    };
    finalBaseURL = ensureV1IfNeeded(effProvider as AIProvider, finalBaseURL);

    // Some models accept exactly one temperature value, others reject the field
    // entirely (see modelCatalog + the runtime-learned policy above).
    const caps = getModelCapabilities(effProvider, model);
    let effTemperature = resolveTemperature(effProvider, model, temperature);
    // `'auto'` sends no cap at all (the provider's own maximum applies) — used by
    // callers like distillation that must not be cut short by our setting.
    let effMaxTokens: number | undefined = options.maxTokens === 'auto'
        ? undefined
        : (options.maxTokens ?? maxTokens);

    // Proxy handling for Web Mode to avoid CORS (only in local dev)
    const isLocalDev = typeof window !== 'undefined' && /^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(window.location.origin || '');
    if (!isTauri && isLocalDev && finalBaseURL.includes('api.moonshot.cn')) {
        finalBaseURL = `${window.location.origin}/api/moonshot/v1`;
    } else if (!isTauri && isLocalDev && finalBaseURL.startsWith('/')) {
        finalBaseURL = `${window.location.origin}${finalBaseURL}`;
    }

    // Abstract the "completion" call
    const createCompletion = async (msgs: any[], tools: any[], baseURLOverride?: string, apiKeyOverride?: string, extraBody?: Record<string, any>, toolChoice?: any, timeoutMs?: number) => {
        const effBaseURL = (baseURLOverride || finalBaseURL || '').trim();
        const effApiKey = apiKeyOverride || apiKey;
        
        if (isTauri) {
             const { useSystemProxy, getProxyUrl } = useAIStore.getState();
            const rustConfig = {
                model,
                baseURL: effBaseURL,
                apiKey: effApiKey,
                proxy_url: getProxyUrl(),
                use_system_proxy: useSystemProxy
            };
            // Call Rust
            // Tauri command arguments are camelCase on the JS side
            // (toolChoice/extraBody); snake_case keys are silently ignored for
            // Option<Value> params, dropping reasoning_effort/max_tokens and
            // the forced web_search tool choice.
            const resultJson = await invoke<string>("ai_chat", {
                messages: msgs,
                temperature: effTemperature,
                tools: tools.length > 0 ? tools : undefined,
                toolChoice,
                extraBody: extraBody || {},
                ...(timeoutMs && timeoutMs > 0 ? { timeoutMs } : {}),
                config: rustConfig
            });
            
            // Parse result to match OpenAI structure
            try {
                const response = JSON.parse(resultJson);
                return response;
            } catch(e) {
                console.error("Failed to parse Rust AI response", e);
                throw e;
            }
        } else {
            // Web Mode
             const client = new OpenAI({
                apiKey: effApiKey,
                baseURL: effBaseURL,
                dangerouslyAllowBrowser: true
            });
            
            return await client.chat.completions.create({
                model: model || "gpt-5.6-terra",
                messages: msgs,
                temperature: effTemperature,
                tools: tools.length > 0 ? tools : undefined,
                tool_choice: toolChoice ?? (tools.length > 0 ? "auto" : undefined),
                ...(extraBody || {})
            } as any);
        }
    };

    try {
        const shouldSearch = (enableSearch || !!options.forceSearch) && !options.disableSearch;
        const supportsTools = providerSupportsTools(effProvider);
        const useNativeSearch = shouldSearch && supportsTools && !!enableNetworking && caps.nativeSearch;
        // A model that rejected tool definitions before is called without them.
        let toolsAllowed = !learnedNoTools.has(modelPolicyKey(effProvider, model));
        const externalTools: any[] = (shouldSearch && supportsTools) ? [
                {
                    type: "function",
                    function: {
                        name: "web_search",
                        description: "Search the internet for real-time information. Use this to get the latest media releases, news, and updates.",
                        parameters: {
                            type: "object",
                            properties: {
                                query: {
                                    type: "string",
                                    description: "Short keyword search query, ideally under 64 characters. Extract only the key search terms (titles, genres, dates); do NOT echo the user's full request or instructions. 简短关键词查询（64 字符以内），严禁把用户指令原文作为 query。"
                                }
                            },
                            required: ["query"]
                        }
                    }
                }
            ] : [];
        const nativeSearchTools = getNativeSearchTools(effProvider, { force: !!options.forceSearch });
        let nativeSearchBlocked = false;

        // Handle multiple API keys with retry logic
        const apiKeys = apiKey.split(/[;；]/).map(k => k.trim()).filter(k => k);
        let lastError: any = null;
        let temperatureAdjusted = false;
        
        for (let i = 0; i < apiKeys.length; i++) {
            const currentKey = apiKeys[i];
            
            try {
                let turnCount = 0;
                // How many web_search rounds the model may run before it has to
                // answer; the loop below still allows one final tool-less turn.
                const MAX_SEARCH_ROUNDS = 2;
                // Set once the search rounds are used up: the next request runs
                // without tools so the model has to produce its answer.
                let toolsDisabled = false;
                // Thinking models often close a search round with an empty message
                // when they wanted to search again; ask once more, without tools.
                let emptyAnswerNudged = false;
                // One-shot recovery for models that emit tool calls as TEXT once
                // the tool definitions are gone (see parseTextToolCalls).
                let textToolRecoveryUsed = false;
                // Truncated answers (reasoning ate the whole budget) get a bigger one.
                let budgetRaises = 0;
                // Providers may cap the budget themselves ("max_tokens must be <= N").
                let tokenLimitAdjusted = false;
                let currentMessages = [...messages]; // Clone for each key retry to start fresh conversation state if needed? 
                                                     // Actually we probably want to resume conversation, but if a key fails mid-way, 
                                                     // the conversation state in 'currentMessages' might be dirty if we mutated it?
                                                     // No, 'currentMessages' is only mutated by pushing new messages. 
                                                     // If createCompletion fails, 'currentMessages' is untouched for THAT turn.
                                                     // But wait, the outer loop below modifies 'currentMessages'.
                                                     // So we should reset 'currentMessages' to 'messages' at start of each key attempt?
                                                     // YES.
                currentMessages = [...messages];

                while (turnCount <= MAX_SEARCH_ROUNDS) {
                    let completion;
                    // What was actually sent alongside the messages (reasoning
                    // effort, max_tokens, native-search flags). Logged so the
                    // effective request can be verified from ai_io.jsonl.
                    let lastExtraBody: Record<string, any> = {};
                    const startTs = performance.now();
                    
                    // Retry logic with Semaphore and Exponential Backoff (Per Key)
                    const MAX_RETRIES = 2; // Reduced retries per key since we have multiple keys
                    let attempt = 0;
                    let webBaseURLOverride: string | undefined = undefined;
                    let switchedOffMoonshotProxy = false;
                    let effTools: any[] = externalTools;
                    // Set for the request currently being built: true when we
                    // force the model to call web_search via a named tool_choice.
                    let forcedToolChoice = false;

                    while (attempt < MAX_RETRIES) {
                        try {
                            await apiLimiter.acquire();
                            try {
                                 const nativeActive = useNativeSearch && !nativeSearchBlocked;
                                 effTools = (!toolsAllowed || toolsDisabled) ? [] : (nativeActive ? nativeSearchTools : externalTools);
                                 // Force the first search round: a named tool_choice makes
                                 // the model actually call web_search instead of skipping
                                 // it. Native-search models search server-side already, and
                                 // providers that reject it are remembered and fall back
                                 // to the default "auto" behaviour.
                                 forcedToolChoice = !learnedNoForcedToolChoice.has(modelPolicyKey(effProvider, model))
                                     && !!options.forceSearch
                                     && !nativeActive
                                     && !toolsDisabled
                                     && turnCount === 0
                                     && effTools.some((t: any) => t?.function?.name === 'web_search');
                                 const effToolChoice = forcedToolChoice
                                     ? { type: 'function', function: { name: 'web_search' } }
                                     : undefined;
                                 const extraBody = buildRequestExtras({
                                     provider: effProvider,
                                     model,
                                     reasoningEffort: options.reasoningEffort ?? reasoningEffort,
                                     maxTokens: effMaxTokens,
                                     nativeSearch: nativeActive
                                 });
                                 lastExtraBody = extraBody;
                                 completion = await createCompletion(currentMessages, effTools, webBaseURLOverride, currentKey, extraBody, effToolChoice, options.requestTimeoutMs);
                            } finally {
                                apiLimiter.release();
                            }
                            break; // Success
                        } catch (apiError: any) {
                            console.error(`AI Chat API failed (Key ${i}, Attempt ${attempt + 1}/${MAX_RETRIES})`, apiError);
                            const status = (apiError && typeof apiError.status === 'number') ? apiError.status : (apiError?.response?.status);
                            const msg = String(apiError?.message || '');
                            const is5xx = typeof status === 'number' && status >= 500 && status < 600;
                            const is429 = status === 429;
                            const isConnectionError =
                                apiError?.name === 'APIConnectionError' ||
                                msg.toLowerCase().includes('connection error') ||
                                msg.toLowerCase().includes('failed to fetch') ||
                                msg.toLowerCase().includes('network error');
                            const looksServiceUnavailable = msg.includes('503') || msg.toLowerCase().includes('service unavailable');

                            // Native search params/tools may be rejected by some models:
                            // fall back to the app's external search on the next attempt.
                            if (useNativeSearch && !nativeSearchBlocked && isUnsupportedParamError(apiError)) {
                                nativeSearchBlocked = true;
                                continue;
                            }

                            // A named tool_choice (forced first search round) may be
                            // rejected by some endpoints: remember it and retry with
                            // the default "auto" behaviour — the tools themselves stay.
                            if (forcedToolChoice && isForcedToolChoiceError(apiError)) {
                                learnedNoForcedToolChoice.add(modelPolicyKey(effProvider, model));
                                continue;
                            }

                            // Some endpoints reject tool definitions outright: drop
                            // them for this model and try the request again.
                            if (toolsAllowed && !toolsDisabled && isToolsUnsupportedError(apiError)) {
                                toolsAllowed = false;
                                learnedNoTools.add(modelPolicyKey(effProvider, model));
                                continue;
                            }

                            // The provider may cap the budget we asked for (or the
                            // prompt left no room); retry with a value it accepts.
                            const tokenLimit = parseTokenLimitRequirement(apiError);
                            if (tokenLimit && !tokenLimitAdjusted) {
                                tokenLimitAdjusted = true;
                                effMaxTokens = tokenLimit.shrink
                                    ? Math.max(4000, Math.floor((effMaxTokens ?? MAX_TOKEN_CEILING) / 2))
                                    : Math.min(tokenLimit.limit as number, MAX_TOKEN_CEILING);
                                continue;
                            }

                            // Models may reject the value we picked or the field itself;
                            // learn the rule so the next call sends what they accept.
                            const temperatureRequirement = parseTemperatureRequirement(apiError);
                            if (temperatureRequirement && !temperatureAdjusted) {
                                temperatureAdjusted = true;
                                rememberTemperaturePolicy(effProvider, model, temperatureRequirement);
                                effTemperature = temperatureRequirement.kind === 'value' ? temperatureRequirement.value : undefined;
                                continue;
                            }

                            if (!isTauri && !switchedOffMoonshotProxy && (effProvider === 'moonshot') && isConnectionError) {
                                const usingMoonshotDevProxy = (finalBaseURL || '').includes('/api/moonshot/');
                                if (usingMoonshotDevProxy) {
                                    switchedOffMoonshotProxy = true;
                                    webBaseURLOverride = 'https://api.moonshot.cn/v1';
                                    continue;
                                }
                            }

                            if (is429 || is5xx || looksServiceUnavailable || isConnectionError) {
                                attempt++;
                                if (attempt < MAX_RETRIES) {
                                    const delay = 1000 * Math.pow(2, attempt - 1);
                                    await new Promise(resolve => setTimeout(resolve, delay));
                                    continue;
                                }
                            }
                            // Surface the fatal API error in the I/O log — only
                            // successful completions were logged before, so a failed
                            // call was invisible in ai_io.jsonl and production
                            // failures were undiagnosable from disk.
                            try {
                                useAIStore.getState().appendLog({
                                    id: uuidv4(),
                                    ts: Date.now(),
                                    channel: 'ai',
                                    provider: effProvider,
                                    model,
                                    baseURL: finalBaseURL,
                                    request: { messages: currentMessages, tools: effTools, reasoning: options.reasoningEffort ?? reasoningEffort, extraBody: lastExtraBody },
                                    response: { error: String(apiError?.message || apiError), status: typeof status === 'number' ? status : undefined },
                                    durationMs: Math.round(performance.now() - startTs)
                                });
                            } catch {}
                            throw apiError;
                        }
                    }

                    const normalizeAssistantMessage = (c: any): any => {
                        try {
                            if (!c) return { content: "" };
                            if (typeof c === 'string') return { content: c };
                            // OpenAI/Moonshot style
                            if (Array.isArray(c.choices)) {
                                if (c.choices.length > 0) {
                                    return c.choices[0].message ?? c.choices[0].delta ?? c.choices[0];
                                }
                                return { content: "" };
                            }
                            // Common wrappers
                            if (c.result) return normalizeAssistantMessage(c.result);
                            if (c.data) return normalizeAssistantMessage(c.data);
                            if (c?.message) return c.message;
                            if (typeof c?.output_text === 'string') return { content: c.output_text };
                            if (typeof c?.content === 'string') return { content: c.content };
                            if (Array.isArray(c?.content)) return { content: c.content.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('') };
                            return { content: "" };
                        } catch {
                            return { content: "" };
                        }
                    };
                    const message = normalizeAssistantMessage(completion);
                    try {
                        useAIStore.getState().appendLog({
                            id: uuidv4(),
                            ts: Date.now(),
                            channel: 'ai',
                            provider: effProvider,
                            model,
                            baseURL: finalBaseURL,
                            request: { messages: currentMessages, temperature, tools: effTools, reasoning: options.reasoningEffort ?? reasoningEffort, extraBody: lastExtraBody },
                            response: completion,
                            durationMs: Math.round(performance.now() - startTs)
                        });
                    } catch {}

                    // Explicit outage message when the engine cool-down skipped
                    // the lookup — the model must not read a blocked search as
                    // "this work does not exist".
                    const circuitUnavailableContent = (): string | null => {
                        const info = getEngineCircuitInfo(circuitScope);
                        if (!info.open) return null;
                        return `Web search is temporarily unavailable (provider "${info.provider}" is in cool-down until ${new Date(info.until).toLocaleTimeString()}). Treat this as a search outage, not as evidence that the work does not exist; do not invent recent releases or air dates from memory.`;
                    };

                    // If the model wants to call a tool
                    const toolCalls = (message && (message.tool_calls || (message.function_call ? [{ type: 'function', id: 'fn', function: message.function_call }] : []))) || [];
                    if (toolCalls && toolCalls.length > 0) {
                        currentMessages.push(message); // Add assistant's tool call message
                        
                        // The searches of one round are independent: run them
                        // together (a round used to cost the sum of its
                        // searches), then append the replies in the model's own
                        // call order — providers pair replies with calls by id
                        // and position.
                        const runToolCall = async (toolCall: any): Promise<{ content: string; executed: boolean } | null> => {
                            if (!(toolCall.function && toolCall.function.name === 'web_search')) return null;
                            try {
                                const args = JSON.parse(toolCall.function.arguments || '{}');
                                const q = args.query;
                                if (!q) return { content: "Error: No query provided.", executed: false };
                                // Execute search (forced when the caller asked for it
                                // even though the global search toggle is off).
                                const results = await performClientSideSearch(q, !!options.forceSearch, undefined, true, circuitScope);
                                if (!results) {
                                    const outage = circuitUnavailableContent();
                                    if (outage) return { content: outage, executed: true };
                                }
                                return { content: results || "No relevant search results found.", executed: true };
                            } catch (e) {
                                return { content: "Error: Invalid arguments.", executed: false };
                            }
                        };
                        const toolReplies = await Promise.all(toolCalls.map(runToolCall));
                        let executedAny = false;
                        toolReplies.forEach((reply, index) => {
                            if (!reply) return;
                            executedAny = executedAny || reply.executed;
                            currentMessages.push({
                                role: "tool",
                                tool_call_id: toolCalls[index].id,
                                name: "web_search",
                                content: reply.content
                            });
                        });
                        
                        if (!executedAny) {
                             // Should not happen if we filtered tools correctly
                             break;
                        }
                        turnCount++;
                        // Search budget spent: let the loop run once more without
                        // tools so the model still answers instead of returning "".
                        if (turnCount >= MAX_SEARCH_ROUNDS) toolsDisabled = true;
                    } else {
                        // Final response
                        let content = message.content || "";

                        // mimo-style thinking models keep emitting tool calls as TEXT
                        // once the tool definitions are gone (search budget spent).
                        // Parse them, run the searches once, and let the model answer
                        // with the results in hand instead of returning tool-call text.
                        const textCalls = content ? parseTextToolCalls(content).filter(c => /web_search$/i.test(c.name) && c.query) : [];
                        if (textCalls.length > 0 && !textToolRecoveryUsed) {
                            textToolRecoveryUsed = true;
                            currentMessages.push(message);
                            const parts: string[] = [];
                            const seenQueries = new Set<string>();
                            for (const c of textCalls.slice(0, 3)) {
                                if (seenQueries.has(c.query)) continue;
                                seenQueries.add(c.query);
                                let r = "";
                                try { r = await performClientSideSearch(c.query, !!options.forceSearch, undefined, true, circuitScope); } catch {}
                                const outage = r ? null : circuitUnavailableContent();
                                parts.push(`[web_search "${c.query}"]\n${r || outage || "No relevant search results found."}`);
                            }
                            currentMessages.push({
                                role: "user",
                                content: `Search results for your requested tool calls:\n\n${parts.join("\n\n")}\n\nThe web_search tool is no longer available. Using the results above (and your internal knowledge if needed), output the final answer now in the requested format. Do NOT emit any tool calls.`
                            });
                            continue;
                        }
                        if (textCalls.length > 0) {
                            // Recovery already used and the model still emits tool-call
                            // text: strip it and accept the remainder as the answer, or
                            // force one plain final answer when nothing remains.
                            const stripped = content
                                .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
                                .replace(/<｜｜DSML｜｜\s*calls>[\s\S]*?<\/｜｜DSML｜｜\s*calls>/gi, '')
                                .replace(/<｜｜DSML｜｜\s*invoke[\s\S]*?<\/｜｜DSML｜｜\s*invoke>/gi, '')
                                .trim();
                            if (stripped) {
                                content = stripped;
                            } else if (!emptyAnswerNudged) {
                                emptyAnswerNudged = true;
                                toolsDisabled = true;
                                currentMessages.push(message);
                                currentMessages.push({
                                    role: "user",
                                    content: "Output the final answer now, in the format requested above. Do NOT emit any tool calls."
                                });
                                continue;
                            }
                        }

                        if (content) return content;

                        // Truncated before any output: thinking models can burn the
                        // whole token budget on reasoning (finish_reason=length with
                        // empty content). Raise the budget and ask again.
                        const finishReason = completion?.choices?.[0]?.finish_reason;
                        if (finishReason === 'length' && budgetRaises < 2) {
                            budgetRaises++;
                            effMaxTokens = budgetRaises === 1
                                ? Math.min(Math.max((effMaxTokens ?? 0) * 4, REASONING_TOKEN_FLOOR), MAX_TOKEN_CEILING)
                                : Math.min((effMaxTokens ?? REASONING_TOKEN_FLOOR) * 2, MAX_TOKEN_CEILING);
                            toolsDisabled = true;
                            currentMessages.push({
                                role: "user",
                                content: "Output the final answer now, in the format requested above, without calling any tools."
                            });
                            continue;
                        }

                        if (!turnCount || emptyAnswerNudged) return content;
                        emptyAnswerNudged = true;
                        toolsDisabled = true;
                        currentMessages.push({
                            role: "user",
                            content: "Output the final answer now, in the format requested above, without calling any tools."
                        });
                    }
                } // end while turns

                // If we exit loop without return, return empty string?
                return "";
                
            } catch (err: any) {
                console.warn(`API call failed with key index ${i}:`, err);
                lastError = err;
                
                const errStr = String(err).toLowerCase();
                const isAuthError = errStr.includes("401") || errStr.includes("unauthorized") || errStr.includes("invalid api key");
                const isRateLimit = errStr.includes("429") || errStr.includes("quota") || errStr.includes("rate limit") || errStr.includes("too many requests");
                const isServerOverload = errStr.includes("503") || errStr.includes("500") || errStr.includes("502");
                
                // Retry only on specific errors if there are more keys
                if ((isAuthError || isRateLimit || isServerOverload) && i < apiKeys.length - 1) {
                    continue; // Try next key
                } else {
                    throw err; // Re-throw if it's not a retryable error or last key
                }
            }
        }
        
        throw lastError || new Error("All API keys failed");

    } catch (e: any) {
        console.error("AI Call Final Error:", e);
        throw e;
    }
};

const normalizeMediaItem = (item: any): any => {
    const s = (v: any) => String(v || '').trim();
    
    // Map director/author
    let directorOrAuthor = s(item.directorOrAuthor);
    if (!directorOrAuthor || directorOrAuthor.toLowerCase() === 'unknown') {
        const alt = s(item.director || item.Director || item.author || item.Author || item.creator || item.Creator || item.artist || item.Artist);
        if (alt) directorOrAuthor = alt;
    }
    
    // Map releaseDate
    let releaseDate = s(item.releaseDate);
    if (!releaseDate || releaseDate.toLowerCase() === 'unknown') {
        const alt = s(item.release_date || item.ReleaseDate || item.publishedDate || item.year || item.Year || item.date || item.Date || item.first_air_date);
        if (alt) releaseDate = alt;
    }
    
    // Map description
    let description = s(item.description);
    if (!description || description.toLowerCase() === 'unknown') {
        const alt = s(item.desc || item.Description || item.summary || item.Summary || item.plot || item.Plot || item.overview || item.Overview || item.intro || item.synopsis);
        if (alt) description = alt;
    }
    
    // Map cast
    let cast = item.cast;
    if (!cast || !Array.isArray(cast) || cast.length === 0) {
        const c = item.cast || item.Cast || item.actors || item.Actors || item.starring || item.Starring;
        if (Array.isArray(c)) cast = c;
        else if (typeof c === 'string') cast = c.split(/[,;]/).map((x: string) => x.trim()).filter((x: string) => x);
    }
    
    return {
        ...item,
        directorOrAuthor,
        releaseDate,
        description,
        cast
    };
};

/**
 * Streaming variant of callAI for chat use-cases: forwards each content delta
 * to `onDelta` as it arrives and resolves with the full reply text. Search
 * tools are never injected here — the caller decides via extraBody-free plain
 * messages (character chat disables networking on purpose).
 */
export const callAIStream = async (
    messages: any[],
    temperature: number = 0.7,
    options: { onDelta: (text: string) => void; configOverride?: { baseURL?: string; apiKey?: string; model?: string; provider?: AIProvider }; maxTokens?: number } = { onDelta: () => {} }
): Promise<string> => {
    const { onDelta, maxTokens } = options;
    const state = useAIStore.getState();
    const override = options.configOverride || {};
    const effProvider: AIProvider = (override.provider as AIProvider) ?? (state.provider as AIProvider);
    const baseURL = override.baseURL ?? state.baseUrl;
    const model = override.model ?? state.model;

    let apiKey = override.apiKey ?? state.getDecryptedApiKey();
    if (!apiKey) {
        try {
            const envKey = (typeof import.meta !== 'undefined' && (import.meta as any).env && (import.meta as any).env.VITE_MOONSHOT_API_KEY) ? (import.meta as any).env.VITE_MOONSHOT_API_KEY : undefined;
            if (envKey && envKey !== 'undefined') {
                apiKey = String(envKey);
            }
        } catch {}
    }
    if (!apiKey) return "";

    const keyList = apiKey.split(/[;；]/).map(k => k.trim()).filter(Boolean);

    const isTauri = typeof window !== 'undefined' && (
        ('__TAURI__' in window) || ('__TAURI_INTERNALS__' in window) ||
        (typeof window.location !== 'undefined' && (
            window.location.protocol === 'tauri:' ||
            (typeof window.location.origin === 'string' && window.location.origin.startsWith('http://tauri.localhost'))
        ))
    );

    let finalBaseURL = (baseURL || "https://api.moonshot.cn/v1")
        .trim()
        .replace(/[\s)]+$/g, "")
        .replace(/[()]/g, "")
        .replace(/^"+|"+$/g, "")
        .replace(/^'+|'+$/g, "");

    const ensureV1IfNeeded = (prov: AIProvider, url: string) => {
        const hasV1 = url.endsWith('/v1') || url.includes('/v1/');
        const isGoogleOpenAI = url.includes('/openai/');
        if (isGoogleOpenAI) return url;
        if (url.includes('api.deepseek.com')) return url;
        if ((prov === 'openai' || prov === 'mistral' || prov === 'moonshot') && !hasV1) {
            return url.endsWith('/') ? `${url}v1` : `${url}/v1`;
        }
        return url;
    };
    finalBaseURL = ensureV1IfNeeded(effProvider as AIProvider, finalBaseURL);

    // Same temperature policy as the non-streaming path (catalog + learned).
    let effTemperature = resolveTemperature(effProvider, model, temperature);
    // ...and the same thinking policy: the chat reasoning setting, mapped by
    // the catalog onto this provider's parameter. Without it the streamed reply
    // — the normal chat path — silently ran on the provider default whatever
    // the settings said.
    const reasoningExtras = buildRequestExtras({ provider: effProvider, model, reasoningEffort: state.reasoningEffort });

    let lastError: any = null;
    let temperatureAdjusted = false;
    const streamStartTs = performance.now();

    /** Transient failures worth another try before giving up on the reply. */
    const isTransientStreamError = (e: any): boolean => {
        const status = Number(e?.status || e?.response?.status || 0);
        const msg = String(e?.message || e || '');
        if (status === 429 || (status >= 500 && status < 600)) return true;
        if (e?.name === 'APIConnectionError' || e?.name === 'APIConnectionTimeoutError') return true;
        return /429|rate limit|too many requests|5\d\d|service unavailable|overloaded|timeout|timed out|fetch failed|failed to fetch|connection (error|reset|closed)|network error|econnreset|socket hang up|stream interrupted|error decoding|incomplete message|unexpected eof|broken pipe|aborted/i.test(msg);
    };

    // callAI logs its successful completions; without this mirror a streamed
    // reply never reached the I/O log, so half the chat traffic was invisible
    // when diagnosing provider issues from ai_io.jsonl.
    const logStreamSuccess = (text: string) => {
        try {
            useAIStore.getState().appendLog({
                id: uuidv4(),
                ts: Date.now(),
                channel: 'ai',
                provider: effProvider,
                model,
                baseURL: finalBaseURL,
                request: { messages, temperature: effTemperature, stream: true, reasoning: state.reasoningEffort },
                response: { content: text },
                durationMs: Math.round(performance.now() - streamStartTs),
            });
        } catch {}
    };

    for (let keyIndex = 0; keyIndex < keyList.length; keyIndex++) {
        const effApiKey = keyList[keyIndex];
        // The same key may be retried after the temperature policy is learned or
        // after a transient provider failure (a single-key setup used to fail the
        // whole reply on the first 429/network blip).
        let keyExhausted = false;
        let streamRetries = 0;
        for (let attempt = 0; attempt < 4 && !keyExhausted; attempt++) {
            let streamStarted = false;
            let full = '';

            try {
                if (isTauri) {
                    const { useSystemProxy, getProxyUrl } = useAIStore.getState();
                    const rustConfig = {
                        model,
                        baseURL: finalBaseURL,
                        apiKey: effApiKey,
                        proxy_url: getProxyUrl(),
                        use_system_proxy: useSystemProxy
                    };
                    const { Channel } = await import('@tauri-apps/api/core');
                    const channel = new Channel<any>();
                    let streamError: string | null = null;
                    channel.onmessage = (evt: any) => {
                        const event = typeof evt === 'string' ? JSON.parse(evt) : evt;
                        if (event?.type === 'delta' && event.text) {
                            streamStarted = true;
                            full += event.text;
                            onDelta(event.text);
                        } else if (event?.type === 'error') {
                            streamError = event.message || 'stream error';
                        }
                    };
                    await invoke('ai_chat_stream', {
                        messages,
                        temperature: effTemperature,
                        extraBody: maxTokens ? { max_tokens: maxTokens, ...reasoningExtras } : reasoningExtras,
                        config: rustConfig,
                        onEvent: channel
                    });
                    if (!full) throw new Error(streamError || 'empty-ai-response');
                    logStreamSuccess(full);
                    return full;
                } else {
                    const client = new OpenAI({
                        apiKey: effApiKey,
                        baseURL: finalBaseURL,
                        dangerouslyAllowBrowser: true
                    });
                    const stream = await client.chat.completions.create({
                        model: model || "gpt-5.6-terra",
                        messages,
                        temperature: effTemperature,
                        max_tokens: maxTokens,
                        stream: true,
                        ...reasoningExtras
                    } as any);
                    for await (const chunk of stream as any) {
                        const delta = chunk?.choices?.[0]?.delta?.content || '';
                        if (delta) {
                            streamStarted = true;
                            full += delta;
                            onDelta(delta);
                        }
                    }
                    if (!full) throw new Error('empty-ai-response');
                    logStreamSuccess(full);
                    return full;
                }
            } catch (e: any) {
                lastError = e;
                // Models may reject the temperature value or the field itself; learn
                // the rule and re-issue the request before falling back to another key.
                const temperatureRequirement = streamStarted ? null : parseTemperatureRequirement(e);
                if (temperatureRequirement && !temperatureAdjusted) {
                    temperatureAdjusted = true;
                    rememberTemperaturePolicy(effProvider, model, temperatureRequirement);
                    effTemperature = temperatureRequirement.kind === 'value' ? temperatureRequirement.value : undefined;
                    continue;
                }
                // Transient provider trouble (429 / 5xx / network) gets the same
                // backoff treatment the non-streaming path already had.
                if (!streamStarted && streamRetries < 2 && isTransientStreamError(e)) {
                    streamRetries++;
                    const delay = 1000 * Math.pow(2, streamRetries - 1);
                    console.warn(`AI stream failed (${String(e?.message || e).slice(0, 120)}), retrying in ${delay}ms`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    continue;
                }
                // A key rotation is only safe before the first delta reached the UI;
                // afterwards the consumer already rendered partial output.
                const msg = String(e?.message || e || '');
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'ai',
                        provider: effProvider,
                        model,
                        baseURL: finalBaseURL,
                        request: { messages, temperature: effTemperature, stream: true, reasoning: state.reasoningEffort },
                        response: { error: msg.slice(0, 400) },
                        durationMs: 0,
                    });
                } catch {}
                const retryable = !streamStarted && (msg.includes('401') || msg.includes('429') || msg.includes('API Error'));
                if (retryable && keyIndex < keyList.length - 1) {
                    keyExhausted = true;
                    continue;
                }
                throw e;
            }
        }
    }

    throw lastError || new Error('AI streaming failed');
};

export const searchMedia = async (
  query: string,
  type?: MediaType | 'All',
  onPhase?: (phase: SearchPhase) => void,
  // Progressive rendering: invoked once the structured sources (TMDB /
  // Bangumi / plugins) have answered — usually in 2-3s — with those items
  // ranked by title relevance then rating, and again once the full ranking is
  // known but before the TMDB metadata enrichment finishes. The UI shows them
  // right away while the rest keeps running; the resolved return value still
  // carries the final, enriched list and replaces the partial one.
  onPartial?: (items: MediaItem[]) => void
): Promise<MediaItem[]> => {
  const q = query.trim();
  if (!q) return [];
  // Normalized structured-source view of the query (base title, season, year).
  // The raw query is still tried first; `base` is only a fallback for queries
  // like "signal 2026" / "signal 第2季 第7集" that TMDB cannot match literally.
  const normQuery = normalizeSearchQuery(q, type);

  const diagEnabled = useAIStore.getState().enableSearchDiagnostics;
  const diagStartEpoch = Date.now();
  const diagStartPerf = performance.now();
  const diagSteps: SearchDiagnostics['steps'] = [];
  const diagProviders = new Set<string>();
  const diagQuota: SearchDiagnostics['quota'] = [];

  const addStep = (name: string, startPerf: number, provider?: string, details?: any) => {
    const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
    diagSteps.push({ name, durationMs, provider, details });
    if (provider) diagProviders.add(provider);
  };

  const extractTokenUsage = (resp: any) => {
    const u = resp?.usage;
    if (u && typeof u === 'object') {
      const input = u.prompt_tokens ?? u.input_tokens ?? u.promptTokens;
      const output = u.completion_tokens ?? u.output_tokens ?? u.completionTokens;
      const total = u.total_tokens ?? u.totalTokens ?? (typeof input === 'number' && typeof output === 'number' ? input + output : undefined);
      return { input, output, total };
    }
    const um = resp?.usageMetadata;
    if (um && typeof um === 'object') {
      const input = um.promptTokenCount ?? um.inputTokenCount ?? um.prompt_tokens ?? um.input_tokens;
      const output = um.candidatesTokenCount ?? um.outputTokenCount ?? um.completion_tokens ?? um.output_tokens;
      const total = um.totalTokenCount ?? um.total_tokens ?? (typeof input === 'number' && typeof output === 'number' ? input + output : undefined);
      return { input, output, total };
    }
    return {};
  };

  const finalizeDiagnostics = () => {
    if (!diagEnabled) return;
    const endEpoch = Date.now();
    const logs = (useAIStore.getState().logs || []).filter(l => typeof l?.ts === 'number' && l.ts >= diagStartEpoch && l.ts <= endEpoch);

    const searchLogs = logs.filter(l => l.channel === 'search');
    const bySearchProvider = new Map<string, { count: number; durationMs: number }>();
    for (const l of searchLogs) {
      const p = String(l.provider || 'unknown');
      const cur = bySearchProvider.get(p) || { count: 0, durationMs: 0 };
      cur.count += 1;
      cur.durationMs += typeof l.durationMs === 'number' ? l.durationMs : 0;
      bySearchProvider.set(p, cur);
      diagProviders.add(p);
    }
    for (const [p, v] of bySearchProvider.entries()) {
      diagQuota.push({ provider: p, unit: 'request', amount: v.count, details: { durationMs: v.durationMs } });
    }

    const aiLogs = logs.filter(l => l.channel === 'ai');
    const latestAi = aiLogs.sort((a, b) => (b.ts || 0) - (a.ts || 0))[0];
    if (latestAi) {
      const tok = extractTokenUsage(latestAi.response);
      const total = typeof tok.total === 'number' ? tok.total : undefined;
      if (typeof total === 'number') {
        diagQuota.push({
          provider: String(latestAi.provider || 'ai'),
          unit: 'token',
          amount: total,
          details: { input: tok.input, output: tok.output, model: latestAi.model }
        });
      }
      if (latestAi.provider) diagProviders.add(String(latestAi.provider));
    }

    const diagnostics: SearchDiagnostics = {
      query: q,
      type: String(type || 'All'),
      at: new Date().toISOString(),
      totalDurationMs: Math.max(0, Math.round(performance.now() - diagStartPerf)),
      providers: Array.from(diagProviders.values()),
      steps: diagSteps,
      quota: diagQuota
    };
    try {
      useAIStore.getState().setConfig({ lastSearchDiagnostics: diagnostics });
    } catch {}
  };

  // Result language follows the query language, not the UI language: an
  // English query under a Chinese UI must return English titles/posters.
  // The cache is keyed by query language for the same reason.
  const queryLang = detectQueryLang(q);
  const langKey = queryLang;
  // v4: AI suggestions survive the relevance gate and engine expansion is trimmed (short-fragment containment demoted,
  // confirmed rewrite/alias matches boosted) — pre-v3 entries can pin the old
  // junk ("AOS" → 12 Portuguese films) for the full TTL.
  // v5 invalidates results cached by earlier builds where reasoning/max_tokens
  // never reached the API and season-title queries returned AI-only guesses.
  // v6: All-tab results keep same-title works of different types separate
  // (novel vs TV adaptation) and apply type-diverse top-12 selection.
  // v8: qualifier-aware season parsing, alias/bare-number season resolution,
  // structured season cards skip AI, AI results resolve to TMDB ids/posters.
  const cacheKey = `media_tracker_search_v8_${langKey}_${type || 'All'}_${q.toLowerCase()}`;
  const cacheTsKey = `${cacheKey}_ts`;
  const cacheStepT0 = performance.now();
  try {
    const cachedData = localStorage.getItem(cacheKey);
    const cachedTs = localStorage.getItem(cacheTsKey);
    if (cachedData && cachedTs) {
      const now = Date.now();
      const last = parseInt(cachedTs, 10);
      const ttl = 2 * 60 * 60 * 1000;
      if (now - last < ttl) {
        const parsed = JSON.parse(cachedData);
        if (Array.isArray(parsed)) {
          if (diagEnabled) {
            addStep('缓存命中', cacheStepT0, 'cache', { ttlMs: ttl });
            finalizeDiagnostics();
          }
          return parsed as MediaItem[];
        }
      }
    }
  } catch {}
  if (diagEnabled) addStep('缓存检查', cacheStepT0, 'cache');

  // Live phase reporting: the search page shows which stage is running
  // (sources → rewrite → websearch → verify) so a 2s hit and a 20s AI round
  // both feel deliberate instead of hung.
  onPhase?.('sources');

  // Every language decision below (AI prompt, output-language clause, season
  // search terms) follows the query language — the UI language only matters
  // where there is no query (trending, background refreshes).
  const isChinese = queryLang === 'zh';
  // Date anchor for relative-time resolution ("10 years ago"): without it the
  // model guesses the current date from its training cutoff.
  const todayAnchor = (() => {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  })();
  const enableBangumi = useAIStore.getState().enableBangumi;

  // Parallel Execution: TMDB, Bangumi, Plugins, and AI Search Context
  const parallelT0 = performance.now();
  const timed = async <T,>(name: string, provider: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    const t0 = performance.now();
    try {
      const res = await fn();
      if (diagEnabled) addStep(name, t0, provider, { ok: true });
      return res;
    } catch (e: any) {
      if (diagEnabled) addStep(name, t0, provider, { ok: false, error: e?.message || String(e) });
      return fallback;
    }
  };

  const bangumiSubjectType = (() => {
    if (type === MediaType.BOOK || type === MediaType.COMIC) return 1;
    if (type === MediaType.TV_SERIES) return 2;
    if (type === MediaType.MUSIC) return 3;
    // Bangumi type 6 = real-action (TV/movie/short drama).
    if (type === MediaType.MOVIE || type === MediaType.SHORT_DRAMA) return 6;
    return undefined;
  })();
  const bangumiPromise = enableBangumi
    ? timed(
        'Bangumi 搜索',
        'bangumi',
        async () => {
          const queries: string[] = [];
          const seenQueries = new Set<string>();
          const addQuery = (v?: string) => {
            const str = String(v || '').trim();
            const key = str.toLowerCase();
            if (!str || seenQueries.has(key)) return;
            seenQueries.add(key);
            queries.push(str);
          };
          addQuery(q);
          addQuery(normQuery.base);
          // Multi-token normalized queries ("三体 死神永生") often match the
          // specific volume title better via the distinctive token.
          const tokens = String(normQuery.base || '').split(/[\s,，、;；]+/).map(s => s.trim()).filter(Boolean);
          if (tokens.length > 1) {
            const distinctive = [...tokens].sort((a, b) => b.length - a.length)[0];
            if (distinctive && distinctive.length >= 2) addQuery(distinctive);
          }
          const lists = await Promise.all(queries.slice(0, 3).map(qv =>
            searchBangumi(qv, bangumiSubjectType).catch(() => [] as any[])
          ));
          const seenIds = new Set<number>();
          const merged: any[] = [];
          for (const list of lists) {
            for (const item of (list || [])) {
              const id = item?.id;
              if (typeof id === 'number') {
                if (seenIds.has(id)) continue;
                seenIds.add(id);
              }
              merged.push(item);
            }
          }
          return merged;
        },
        []
      )
    : Promise.resolve([]);

  // A learned alias (recorded when the user explicitly collected the work a
  // previous search surfaced for this query) is searched alongside the raw
  // query. Its results lead the merge, and an alias hit counts as an exact
  // base match so the AI association round-trip is skipped on repeat searches.
  let learnedAliasTitle = '';
  const structuredSeasonCardTitles: string[] = [];

  const [tmdbRes, bangumiRes, pluginRes] = await Promise.all([
    timed(
      'TMDB 搜索',
      'tmdb',
      async () => {
        if (!type || type === 'All' || type === MediaType.MOVIE || type === MediaType.TV_SERIES) {
          const t = (type === MediaType.MOVIE) ? 'movie' : (type === MediaType.TV_SERIES) ? 'tv' : 'multi';
          learnedAliasTitle = getLearnedAlias(q);
          let directResults: any[];
          if (learnedAliasTitle && learnedAliasTitle.toLowerCase() !== q.toLowerCase()) {
            const [primary, aliasRes] = await Promise.all([
              searchTMDB(q, t as any, tmdbLanguageFromQuery(q)),
              searchTMDB(learnedAliasTitle, t as any, tmdbLanguageFromQuery(learnedAliasTitle))
            ]);
            // Alias first: baseUnique dedupe keeps the first occurrence, so
            // the human-confirmed title wins ties against the raw query.
            directResults = [...aliasRes, ...primary];
          } else {
            directResults = await searchTMDB(q, t as any, tmdbLanguageFromQuery(q));
          }

          // Season-named queries ("signal part 2", "Signal Season 2",
          // "某剧 第2季") match no show-level title on TMDB: the season name
          // lives on /tv/{id}/season/{n}. Search the base title, find the
          // matching show and attach its season card.
          // Movie normalization keeps sequel markers ("Part 2"/"第二部") out
          // of the TV season parser; TV/All still resolve season cards.
          const seasonInfo = type === MediaType.MOVIE
            ? { base: normQuery.base, season: null }
            : normQuery.season != null
              ? { base: normQuery.base, season: normQuery.season }
              : parseSeasonSuffix(q);
          // Year / episode-qualified queries ("signal 2026", "signal S2E7"):
          // retry the normalized base title only when the literal query found
          // nothing, so titles like "Blade Runner 2049" keep their year.
          if (!directResults.length && !seasonInfo.season
              && normQuery.base && normQuery.base.toLowerCase() !== q.toLowerCase()) {
            directResults = await searchTMDB(normQuery.base, t as any, tmdbLanguageFromQuery(normQuery.base));
          }
          if (!directResults.length && normQuery.alternates?.length) {
            for (const alt of normQuery.alternates) {
              const altRes = await searchTMDB(alt, t as any, tmdbLanguageFromQuery(alt));
              if (altRes.length > 0) {
                directResults = altRes;
                break;
              }
            }
          }
          if (seasonInfo.season && seasonInfo.base && type !== MediaType.MOVIE) {
            const base = seasonInfo.base;
            const baseLang = tmdbLanguageFromQuery(base);
            const qualifier = {
              languages: normQuery.qualifierLanguages,
              countries: normQuery.qualifierCountries,
            };
            const baseTv = await searchTMDB(base, 'tv', baseLang);
            const seasonCard = await buildTmdbSeasonCardFromCandidates(baseTv, base, seasonInfo.season, baseLang, qualifier);
            if (seasonCard) structuredSeasonCardTitles.push(seasonCard.title || seasonCard.name);
            const merged: any[] = [];
            if (seasonCard) merged.push(seasonCard);
            merged.push(...directResults, ...baseTv);
            return merged;
          }
          return directResults;
        }
        return [];
      },
      []
    ),
    bangumiPromise,
    timed(
      '插件搜索',
      'plugin',
      async () => {
        const { getEnabledPlugins } = usePluginStore.getState();
        const plugins = getEnabledPlugins();
        if (plugins.length === 0) return [];
        const runPlugins = async (queryText: string) => {
          const results = await Promise.all(plugins.map(async p => {
            try {
              const executor = new PluginExecutor(p);
              return await executor.executeSearch(queryText);
            } catch {
              return [];
            }
          }));
          return results.flat();
        };
        const primary = await runPlugins(q);
        if (primary.length > 0) return primary;
        if (normQuery.base && normQuery.base.toLowerCase() !== q.toLowerCase()) {
          return await runPlugins(normQuery.base);
        }
        return primary;
      },
      []
    )
  ]);
  if (diagEnabled) addStep('并行阶段', parallelT0, 'parallel');

  // Convert Plugin Results (shared with the query-rewrite second round below)
  const normalizePluginType = (t: string | undefined): MediaType => {
      const sv = (t || '').toLowerCase();
      if (sv.includes('movie') || sv.includes('film')) return MediaType.MOVIE;
      if (sv.includes('tv') || sv.includes('series')) return MediaType.TV_SERIES;
      if (sv.includes('book') || sv.includes('novel')) return MediaType.BOOK;
      if (sv.includes('comic') || sv.includes('manga')) return MediaType.COMIC;
      if (sv.includes('music') || sv.includes('album')) return MediaType.MUSIC;
      if (sv.includes('short')) return MediaType.SHORT_DRAMA;
      return MediaType.OTHER;
  };
  const toMediaItemFromPlugin = (item: any): MediaItem => ({
      id: uuidv4(),
      title: item.title,
      directorOrAuthor: item.directorOrAuthor || "",
      description: item.description || "",
      releaseDate: item.year || "",
      type: normalizePluginType(item.type),
      isOngoing: false,
      posterUrl: normalizeImageUrl(item.poster),
      rating: item.rating,
      status: 'To Watch',
      addedAt: new Date().toISOString()
  });
  const pluginItems: MediaItem[] = pluginRes.map(toMediaItemFromPlugin);

  // Convert TMDB Results (shared with the query-rewrite second round below)
  const toMediaItemFromTMDB = (item: any): MediaItem => ({
      id: uuidv4(),
      title: item.title || item.name || query,
      directorOrAuthor: "",
      description: item.overview || "",
      releaseDate: item.release_date || item.first_air_date || "",
      type: item.media_type === 'movie' ? MediaType.MOVIE : MediaType.TV_SERIES,
      isOngoing: false,
      posterUrl: getTMDBPosterUrl(item.poster_path) || undefined,
      tmdbId: typeof item.id === 'number' ? item.id : undefined,
      tmdbMediaType: item.media_type === 'movie' || item.media_type === 'tv' ? item.media_type : undefined,
      rating: item.vote_average ? `${item.vote_average.toFixed(1)}/10` : undefined,
      status: 'To Watch',
      addedAt: new Date().toISOString()
  }) as MediaItem;
  const tmdbItems: MediaItem[] = tmdbRes
    .filter((item: any) => item.media_type !== 'person')
    .map(toMediaItemFromTMDB);

  // Convert Bangumi Results (shared with the query-rewrite second round below)
  const pickBangumiTitle = (item: any): string => {
      const cn = String(item.name_cn || '').trim();
      const orig = String(item.name || '').trim();
      if (isChinese) {
          if (!cn) return orig;
          // name_cn can be a generic short title ("三体") while the original
          // name carries the adaptation/volume ("三体漫画 : 第一部"). Keep the
          // specific one so different works don't collapse under one name.
          if (orig && orig !== cn && /[\u4e00-\u9fff]/.test(orig) && orig.includes(cn)
              && /(漫画|卷|册|部|外传|前传|续篇|篇|上|下)/.test(orig)) {
              return orig;
          }
          return cn;
      }
      return orig || cn;
  };
  const toMediaItemFromBangumi = (item: any): MediaItem => {
      let mType = MediaType.OTHER;
      // Bangumi type 1 is books+comics and type 6 is real-action TV/movie;
      // map by the active filter so the result survives the type filter.
      if (item.type === 1) {
          if (type === MediaType.COMIC) mType = MediaType.COMIC;
          else if (type === MediaType.BOOK) mType = MediaType.BOOK;
          else if (/漫画|manga|comic|连环画|画集/i.test(`${item.name_cn || ''} ${item.name || ''}`)) mType = MediaType.COMIC;
          else mType = MediaType.BOOK;
      }
      else if (item.type === 2) mType = MediaType.TV_SERIES;
      else if (item.type === 3) mType = MediaType.MUSIC;
      else if (item.type === 4) mType = MediaType.OTHER; // Bangumi subject type 4 = game
      else if (item.type === 6) {
          mType = type === MediaType.MOVIE ? MediaType.MOVIE
              : type === MediaType.SHORT_DRAMA ? MediaType.SHORT_DRAMA
              : MediaType.TV_SERIES;
      }

      const releaseDate = String(item.date || item.air_date || '').trim();
      const rawPoster = String(item.images?.large || item.images?.common || '').trim();
      const posterUrl = rawPoster ? normalizeImageUrl(rawPoster.replace(/^http:\/\//i, 'https://')) : undefined;
      const score = (typeof item.score === 'number' ? item.score : (typeof item.rating?.score === 'number' ? item.rating.score : undefined));

      return {
          id: uuidv4(),
          // Bangumi is a Chinese database; for a non-Chinese query prefer the
          // original (often Japanese/romaji) name over the Chinese translation
          // so results stay in the language the user searched in.
          title: pickBangumiTitle(item),
          directorOrAuthor: "",
          description: item.summary || "",
          releaseDate,
          type: mType,
          isOngoing: false,
          posterUrl,
          rating: (typeof score === 'number' && !Number.isNaN(score)) ? `${score}/10` : undefined,
          status: 'To Watch',
          addedAt: new Date().toISOString()
      };
  };
  const bangumiItems: MediaItem[] = bangumiRes.map(toMediaItemFromBangumi);

  const baseItems = [...pluginItems, ...tmdbItems, ...bangumiItems];
  const baseItemsForCount = (type && type !== 'All') ? baseItems.filter(it => it.type === type) : baseItems;
  // Identity includes the media type: a novel and its TV/film adaptation
  // share a title but are different rows ("三体" book + "三体" series), while
  // the same work fetched from two providers still merges.
  const mediaIdentityKey = (item: MediaItem): string => {
      const normTitle = item.title.trim().toLowerCase();
      const year = item.releaseDate && item.releaseDate.length >= 4
          ? `|${item.releaseDate.substring(0, 4)}`
          : '';
      return `${item.type}|${normTitle}${year}`;
  };
  const baseUnique = new Map<string, MediaItem>();
  for (const item of baseItemsForCount) {
      const key = mediaIdentityKey(item);
      if (!baseUnique.has(key)) baseUnique.set(key, item);
  }
  const normalizeKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').trim();
  // Score against the cleaned query (type/edition words removed) so
  // "三体 小说 死神永生" gives all-token credit to "三体Ⅲ：死神永生".
  const scoringQuery = normQuery.coreQuery || normQuery.base || q;
  const qKey = normalizeKey(scoringQuery);
  // Containment only counts as a strong (90) match when the shared fragment is
  // substantial: a short Latin query behaves like an acronym and its substring
  // hits are noise ("aos" ⊂ "aviso aos navegantes" matched 12 Portuguese films
  // and — via the four-strong-hits rule — suppressed the AI association for
  // "AOS" entirely). CJK fragments carry more information per character, so
  // two Han characters already qualify.
  const isSubstantialFragment = (a: string, b: string): boolean => {
    const short = a.length <= b.length ? a : b;
    const hasCjk = /[\u4e00-\u9fff]/.test(short);
    return hasCjk ? short.length >= 2 : short.length >= 4;
  };
  // Title relevance vs the query. Providers like Bangumi return loosely-related
  // entries (shared genre/keywords) that would otherwise bury the real match.
  // 100 = exact title, 90 = containment, 70/30 = token overlap, 0 = unrelated.
  const relevanceScore = (title: string): number => {
    const t = normalizeKey(title);
    if (!t || !qKey) return 0;
    if (t === qKey) return 100;
    const qTokens = scoringQuery.toLowerCase().split(/[\s,，.。·:：]+/).map(normalizeKey)
      .filter(w => w.length >= 2 || /^\d+$/.test(w));
    let tokenScore = 0;
    if (qTokens.length >= 2) {
      const hits = qTokens.filter(w => t.includes(w)).length;
      if (hits === qTokens.length) tokenScore = 70;
      else if (hits > 0) tokenScore = 30;
    }
    if ((t.includes(qKey) || qKey.includes(t)) && isSubstantialFragment(t, qKey)) {
      const shorter = t.length <= qKey.length ? t : qKey;
      const longer = t.length <= qKey.length ? qKey : t;
      // With a multi-token query, a short title matching only one part
      // ("三体" against "三体 死神永生") is not a strong containment match;
      // let the all-token match ("三体Ⅲ：死神永生") win. Numeric sequel
      // tokens ("signal 2") must also be present or a shorter "Signal"
      // would outrank "The Second Signal (Signal: Part 2)".
      const coverageOk = qTokens.length < 2 || shorter.length / longer.length >= 0.5;
      const numericTokens = qTokens.filter(w => /^\d+$/.test(w));
      const numericOk = numericTokens.every(n => t.includes(n));
      if (coverageOk && numericOk) return Math.max(90, tokenScore);
    }
    return tokenScore;
  };
  const baseScores = Array.from(baseUnique.values()).map(it => relevanceScore(it.title));
  // An alias hit survives TMDB returning alternate titles ("Marvel's Agents
  // of S.H.I.E.L.D." for a recorded "Agents of S.H.I.E.L.D."), so match by
  // bidirectional containment instead of exact title equality.
  const aliasHit = !!learnedAliasTitle && Array.from(baseUnique.values()).some(it => {
    const t = normalizeKey(it.title);
    const a = normalizeKey(learnedAliasTitle);
    return !!t && !!a && (t.includes(a) || a.includes(t));
  });
  const hasExactBaseMatch = baseScores.some(s => s === 100) || aliasHit;
  // Seasonal works (TV series etc.): detect via the type filter, season/episode
  // wording in the query, or a strong TV hit in the base results. These always
  // consult the AI so the newest season gets surfaced even on an exact match.
  const baseUniqueItems = Array.from(baseUnique.values());

  // Emit the structured-source snapshot before the AI round: API answers are
  // final data (real posters, ratings, ids), so the UI can render them at
  // once — AI candidates then merge into the resolved list. Ordering here is
  // TITLE RELEVANCE first (exact > containment > token overlap); the numeric
  // rating only breaks ties within the same relevance class, it never lifts
  // an unrelated-but-well-rated entry above a relevant one.
  if (onPartial && baseUniqueItems.length > 0) {
      const ratingNum = (r?: string): number => {
          const m = /(\d+(?:\.\d+)?)/.exec(String(r || ''));
          return m ? parseFloat(m[1]) : -1;
      };
      const rankedBase = baseUniqueItems
          .map((it, idx) => ({ it, rel: relevanceScore(it.title), rate: ratingNum(it.rating), idx }))
          .sort((a, b) => b.rel - a.rel || b.rate - a.rate || a.idx - b.idx)
          .map(x => x.it);
      try { onPartial(rankedBase.slice(0, 12)); } catch {}
  }
  const seasonWordingRe = /第\s*[0-9一二三四五六七八九十]+\s*[季部]|最新一?[季集]|季播|番剧|分季/;
  const seasonEnglishRe = /\bseason\s*\d+\b|\bseason\s+(?:one|two|three|four|five|six|seven|eight|nine|ten)\b|\bnew season\b|\bs\d{1,2}\s?[eE]\d{1,2}\b|\b(?:\d{1,2}(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+season\b|\blatest (?:episode|season)\b/i;
  // Explicit season wording disables the fuzzy rewrite (the TMDB season
  // path above handles it). The TV type filter itself must NOT disable the
  // rewrite: a fuzzy description ("a wuxia cartoon with a cat and a rabbit")
  // under the TV filter still needs canonical-title candidates.
  const explicitSeasonQuery = normQuery.season != null || seasonWordingRe.test(q) || seasonEnglishRe.test(q);
  const isSeriesTarget = type === MediaType.TV_SERIES
      || seasonWordingRe.test(q)
      || seasonEnglishRe.test(q)
      || baseUniqueItems.some(it => it.type === MediaType.TV_SERIES && relevanceScore(it.title) >= 70);
  // Consult the AI unless we already have the exact work, or several
  // title-relevant hits (previously any 8+ results suppressed the AI call,
  // which let fuzzy matches bury the real one).
  const seriesTypeHint = normQuery.typeHint === 'Book' || normQuery.typeHint === 'Comic'
      || normQuery.typeHint === 'TV Series' || normQuery.typeHint === 'Short Drama';
  const needsSeriesExpansion = !!normQuery.wantsComplete && (
      seriesTypeHint
      || type === MediaType.BOOK || type === MediaType.COMIC
      || type === MediaType.TV_SERIES || type === MediaType.SHORT_DRAMA
      || /全集|合集|系列|三部曲|全套|全部|complete\s+series|full\s+series/i.test(q)
  );
  const shouldUseAI = isSeriesTarget || (!hasExactBaseMatch && !(baseScores.filter(s => s >= 90).length >= 4));
  let aiNeeded = shouldUseAI || (needsSeriesExpansion && !!useAIStore.getState().getDecryptedApiKey());
  // A TMDB season card already resolves an explicit season query (title,
  // premiere date, season poster); skip the slow AI/web round in that case.
  if (structuredSeasonCardTitles.length > 0) aiNeeded = false;

  // AI query rewrite for "hard" queries: when the AI is about to be consulted
  // anyway and the structured sources found nothing title-relevant (acronyms,
  // loose descriptions, actor names), a short no-search AI call maps the
  // query to canonical title candidates and a second structured round tries
  // them against TMDB, Bangumi and enabled plugins. One confident candidate
  // whose hit matches it back replaces the main AI round entirely (~2s
  // instead of 6-16s); otherwise the candidates ride along in the AI prompt
  // as intent hints. Rewrite-derived results always rank below
  // original-query results — the term is a guess, the query is intent.
  let rewriteTerms: string[] = [];
  let rewriteValidated: string[] = [];
  let rewriteConfirmed: string[] = [];
  let rewriteItems: MediaItem[] = [];
  // When to consult the rewrite (issues found by real-key testing):
  //  - hard queries: the AI is running anyway and nothing title-relevant matched;
  //  - many literal containment hits but no exact title: the query may be a
  //    character/actor name whose work isn't titled like it ("emily dickinson"
  //    surfaced only poet documentaries; the series "Dickinson" never appeared);
  //  - a very short Latin query that equals a literal title is usually an
  //    acronym colliding with an obscure film ("AOS" == the 1964 short "Aos"),
  //    so the exact-match shortcut must not suppress the association.
  const acronymLike = qKey.length >= 2 && qKey.length <= 4
      && /^[a-z0-9]+$/.test(qKey) && /[a-z]/.test(qKey);
  const strongContainmentCount = baseScores.filter(s => s === 90).length;
  const rewriteWanted = !!useAIStore.getState().getDecryptedApiKey() && !explicitSeasonQuery && (
      needsSeriesExpansion ||
      (aiNeeded && !baseScores.some(s => s >= 90)) ||
      (strongContainmentCount >= 2 && !hasExactBaseMatch && !aliasHit) ||
      (acronymLike && baseScores.some(s => s === 100))
  );
  // The web-context prefetch (further down) does not depend on the rewrite, so
  // when both are about to run they start together: the prefetch used to wait
  // for the rewrite's AI call and TMDB round before it even began. It is kept
  // out of the engine circuit until its result is used — a rewrite that
  // resolves the query on its own discards it, and a discarded lookup must not
  // count as a failed one.
  let earlyPrefetch: { promise: Promise<{ text: string; failed: boolean }>; startedAt: number } | null = null;
  if (rewriteWanted && aiNeeded && !canUseNativeSearch(true) && type !== MediaType.SHORT_DRAMA) {
    earlyPrefetch = { promise: prefetchEngineContext(q, type), startedAt: performance.now() };
  }
  if (rewriteWanted) {
    onPhase?.('rewrite');
    const rewriteT0 = performance.now();
    rewriteTerms = getCachedRewrite(q);
    if (rewriteTerms.length === 0) {
      const hintedType = normQuery.typeHint || (type && type !== 'All' ? String(type) : '');
      const rewriteTypeHint = hintedType
        ? (isChinese ? `（用户想找的类型：${hintedType}）` : ` (target type: ${hintedType})`)
        : '';
      const rewritePrompt = isChinese
        ? `用户在媒体搜索中输入："${q}"。${rewriteTypeHint}它可能不是作品的标准标题：可能是缩写、绰号、演员/角色名，或对年代/类型/剧情/角色特征的模糊描述（例如"主角里有猫和兔子的国产武侠动画"）。请推断最可能指向的具体作品，返回 1-3 个候选的标准标题（中文作品用中文名，外国作品给出最广为人知的原名或中文名），按可能性从高到低排列。若描述提到角色或设定特征，请据此推断作品名。若查询要求完整版/全集/三部曲/系列且目标作品确有多部（如小说三部曲），请按顺序返回该系列各部的主要作品名（最多 3 个）；若只是单部作品的剪辑版/完整版，仍只返回该作品名。今天是 ${todayAnchor}，"今年/去年/10年前"等相对时间以该日期为准。只返回 JSON 字符串数组，如 ["Agents of S.H.I.E.L.D."]；无法推断则返回 []。不要解释。`
        : `The user searched for: "${q}" in a media tracker.${rewriteTypeHint} It may not be a work's canonical title: it could be an abbreviation, a nickname, an actor/character name, or a loose description of era/genre/plot/character traits (e.g. "an old Chinese wuxia cartoon with a cat and a rabbit as leads"). Infer the specific work the user most likely wants and return 1-3 canonical title candidates (original or best-known localized title), most likely first. If the description mentions character or setting traits, use them to identify the title. If the query asks for a complete edition/collection/trilogy/series and the work truly has multiple installments (e.g. a novel trilogy), return the main installment titles in order (max 3); if it is just a single work's cut/edition, return only that work's title. Today is ${todayAnchor}; resolve relative time like "10 years ago" against this date. Return ONLY a JSON array of strings, e.g. ["Agents of S.H.I.E.L.D."]; return [] if you cannot infer. No explanations.`;
      try {
        // The rewrite must never think; the 200-token cap and the off level
        // leave no room for it. The UI stops waiting at REWRITE_TIMEOUT_MS,
        // but the request itself is bounded later and a late answer is
        // cached so the next search does not pay for it again.
        const rewriteCall = callAI([
            { role: "system", content: "You are a precise assistant. Respond ONLY with a JSON array of strings, no markdown." },
            { role: "user", content: rewritePrompt }
          ], 0, { disableSearch: true, maxTokens: 200, reasoningEffort: 'off', requestTimeoutMs: REWRITE_REQUEST_TIMEOUT_MS })
          .catch(() => "");
        const raw = await withTimeout(rewriteCall, REWRITE_TIMEOUT_MS, "");
        rewriteTerms = parseRewriteTerms(raw, q);
        if (!raw) {
          // Late result: keep it for the next lookup instead of discarding
          // paid-for tokens. Never overwrite an already-cached rewrite.
          void rewriteCall.then(late => {
            if (!late || getCachedRewrite(q).length > 0) return;
            const lateTerms = parseRewriteTerms(late, q);
            if (lateTerms.length > 0) cacheRewrite(q, lateTerms);
          }).catch(() => {});
        }
      } catch {
        rewriteTerms = [];
      }
      if (rewriteTerms.length > 0) cacheRewrite(q, rewriteTerms);
    }
    // Second structured round with the candidates across TMDB, Bangumi and
    // enabled plugins. Fuzzy descriptions of Chinese animation / novels often
    // resolve better in Bangumi than in TMDB, so all configured structured
    // sources participate.
    if (rewriteTerms.length > 0 && type !== MediaType.OTHER) {
      const tmdbAllowed = !type || type === 'All' || type === MediaType.MOVIE || type === MediaType.TV_SERIES;
      const t = (type === MediaType.MOVIE) ? 'movie' : (type === MediaType.TV_SERIES) ? 'tv' : 'multi';
      const bangumiAllowed = enableBangumi && (!type || type === 'All' || bangumiSubjectType !== undefined);
      const enabledPluginsForRewrite = usePluginStore.getState().getEnabledPlugins();
      const rewriteQualifier = {
        languages: normQuery.qualifierLanguages,
        countries: normQuery.qualifierCountries,
      };
      const searchTmdbRewriteTerm = async (term: string): Promise<any[]> => {
        if (!tmdbAllowed) return [];
        const lang = tmdbLanguageFromQuery(term);
        const direct = await searchTMDB(term, t as any, lang).catch(() => [] as any[]);
        if (t !== 'movie') {
          const si = parseSeasonSuffix(term);
          if (si.season && si.base) {
            const card = await resolveTmdbSeasonCardForQuery(si.base, si.season, lang, rewriteQualifier).catch(() => null);
            if (card) return [card, ...direct];
          }
        }
        return direct;
      };
      const termResults = await Promise.all(rewriteTerms.map(async (term) => {
        const [tmdbTerm, bangumiTerm, pluginTerm] = await Promise.all([
          searchTmdbRewriteTerm(term),
          bangumiAllowed
            ? searchBangumi(term, bangumiSubjectType).catch(() => [] as any[])
            : Promise.resolve([] as any[]),
          enabledPluginsForRewrite.length > 0
            ? Promise.all(enabledPluginsForRewrite.map(async (p) => {
                try { return await new PluginExecutor(p).executeSearch(term); } catch { return []; }
              })).then(rows => rows.flat())
            : Promise.resolve([] as any[]),
        ]);
        return { term, tmdb: tmdbTerm, bangumi: bangumiTerm, plugin: pluginTerm };
      }));
      const tmdbRewriteItems = termResults
        .flatMap(r => r.tmdb)
        .filter((item: any) => item.media_type !== 'person')
        .map(toMediaItemFromTMDB);
      const bangumiRewriteItems = termResults
        .flatMap(r => r.bangumi)
        .map(toMediaItemFromBangumi);
      const pluginRewriteItems = termResults
        .flatMap(r => r.plugin)
        .map(toMediaItemFromPlugin);
      rewriteItems = [...pluginRewriteItems, ...tmdbRewriteItems, ...bangumiRewriteItems];
      // Loose validation keeps candidates ranked above unrelated AI noise;
      // strict validation (exact or >= 0.9 similarity) is required before
      // skipping the main AI round.
      for (const entry of termResults) {
        const tn = normalizeKey(entry.term);
        if (!tn) continue;
        const titles = [
          ...entry.tmdb.filter((it: any) => it.media_type !== 'person').map((it: any) => it.title || it.name || ''),
          ...entry.bangumi.map((it: any) => isChinese ? (it.name_cn || it.name) : (it.name || it.name_cn)),
          ...entry.plugin.map((it: any) => it.title || ''),
        ]
          .map((x: any) => normalizeKey(String(x || '')))
          .filter(Boolean);
        const looseHit = titles.some((itn: string) => itn.includes(tn) || tn.includes(itn));
        const strictHit = titles.some((itn: string) => itn === tn || titleSimilarity(itn, tn) >= 0.9);
        if (looseHit) rewriteValidated.push(entry.term);
        if (strictHit) rewriteConfirmed.push(entry.term);
      }
    }
    // Skip the main AI round only when the model was confident (a single
    // candidate) AND a structured source strictly confirmed it — trusting a
    // multi-candidate or partial guess would turn one wrong guess into the
    // only answer. Explicit season queries never reach this block anyway.
    const rewriteCoversQueryDigits = (term: string): boolean => {
      const digits = String(normQuery.coreQuery || q).match(/\d+/g) || [];
      if (digits.length === 0) return true;
      const tn = normalizeKey(term);
      return digits.every(d => tn.includes(d));
    };
    if (rewriteTerms.length === 1 && rewriteConfirmed.length > 0 && !explicitSeasonQuery
        && type !== MediaType.SHORT_DRAMA && rewriteCoversQueryDigits(rewriteTerms[0])) {
      aiNeeded = false;
    }
    if (diagEnabled) addStep('查询改写', rewriteT0, String(useAIStore.getState().provider || 'ai'), { terms: rewriteTerms, validated: rewriteValidated, confirmed: rewriteConfirmed, aiNeeded });
  }

  // TMDB multi-search person entries (actors/directors) used to be dropped
  // wholesale. A person result embeds `known_for` — the entry's most notable
  // works — which is the only structured source that can answer an actor-name
  // query ("emily dickinson" → the series Dickinson) without the AI round
  // trip. Harvested only when nothing else answered (original-query hits, a
  // learned-alias hit, or validated rewrite candidates), the query reads as
  // a name (2+ tokens), and the credit's title overlaps the query — otherwise
  // the person entry stays noise and an unconnected filmography would flood
  // the results. Deliberately does not feed the AI-skip decision: the AI call
  // behaves as before, this only enriches the candidate pool.
  const personKnownForItems: MediaItem[] = (() => {
    if (baseScores.some(s => s > 0) || aliasHit || rewriteValidated.length > 0) return [];
    const qTokens = q.toLowerCase().split(/[\s,，.。·:：]+/).map(s => s.trim()).filter(Boolean);
    if (qTokens.length < 2) return [];
    if (type && type !== 'All' && type !== MediaType.MOVIE && type !== MediaType.TV_SERIES) return [];
    const seenTitles = new Set<string>();
    const items: MediaItem[] = [];
    for (const person of tmdbRes) {
      if (person.media_type !== 'person' || !Array.isArray(person.known_for)) continue;
      for (const kf of person.known_for) {
        if (!kf || kf.media_type === 'person') continue;
        const title = String(kf.title || kf.name || '').trim();
        if (!title || relevanceScore(title) <= 0) continue; // title-connected only
        const releaseDate = String(kf.release_date || kf.first_air_date || '').trim();
        const key = `${title.toLowerCase()}|${releaseDate.slice(0, 4)}`;
        if (seenTitles.has(key)) continue;
        seenTitles.add(key);
        items.push({
          id: uuidv4(),
          title,
          directorOrAuthor: '',
          description: String(kf.overview || ''),
          releaseDate,
          type: kf.media_type === 'movie' ? MediaType.MOVIE : MediaType.TV_SERIES,
          isOngoing: false,
          posterUrl: getTMDBPosterUrl(kf.poster_path) || undefined,
          tmdbId: typeof kf.id === 'number' ? kf.id : undefined,
          tmdbMediaType: kf.media_type === 'movie' || kf.media_type === 'tv' ? kf.media_type : undefined,
          rating: kf.vote_average ? `${kf.vote_average.toFixed(1)}/10` : undefined,
          status: 'To Watch',
          addedAt: new Date().toISOString()
        } as MediaItem);
        if (items.length >= 5) return items;
      }
    }
    return items;
  })();

  let searchContext = "";
  // Forced web grounding: unless the model can search natively (server-side),
  // always pre-fetch engine results — the user's configured engine first, with
  // the keyless built-in DuckDuckGo as fallback — so the prompt carries real
  // web data even when the model skips the web_search tool.
  if (aiNeeded) onPhase?.('websearch');
  const useSearchContext = aiNeeded && !canUseNativeSearch(true);
  if (useSearchContext && type === MediaType.SHORT_DRAMA) {
      // Short dramas have no reliable central database; gather multiple web
      // angles (original query, rewrite candidates, cast/episode/platform
      // phrases) so the AI has real evidence to work with.
      const searchProviderName = String(useAIStore.getState().searchProvider || 'search');
      const queryList: string[] = [];
      const seenQueries = new Set<string>();
      const addQuery = (rawQ: string) => {
          const v = String(rawQ || '').replace(/\s+/g, ' ').trim();
          const k = v.toLowerCase();
          if (!v || seenQueries.has(k)) return;
          seenQueries.add(k);
          queryList.push(v);
      };
      const addVariants = (term: string) => {
          const t = String(term || '').trim();
          if (!t) return;
          const labelled = /短剧|short\s*drama/i.test(t);
          addQuery(t);
          if (!labelled) addQuery(isChinese ? `${t} 短剧` : `${t} short drama`);
          addQuery(isChinese ? `${t} 短剧 全集 演员 剧情 播出平台` : `${t} short drama full episodes cast plot platform`);
      };
      // Prefer canonical rewrite candidates first; fall back to the raw
      // (often long descriptive) query when there is no rewrite candidate.
      for (const term of rewriteTerms.slice(0, 3)) addVariants(term);
      addVariants(q);
      if (normQuery.base && normQuery.base.toLowerCase() !== q.toLowerCase()) addVariants(normQuery.base);
      const queries = queryList.slice(0, 6);
      const ctxArr = await Promise.all(queries.map(qv => timed(
          '短剧网页搜索',
          searchProviderName,
          async () => await performClientSideSearch(qv, true, MediaType.SHORT_DRAMA, true),
          ""
      )));
      const parseCtx = (s: string): any[] => { try { const arr = JSON.parse(s); return Array.isArray(arr) ? arr : []; } catch { return []; } };
      const seenCtx = new Set<string>();
      const mergedCtx: any[] = [];
      for (const it of ctxArr.flatMap(parseCtx)) {
          const key = `${String(it?.title || '').toLowerCase()}|${String(it?.link || '')}`;
          if (seenCtx.has(key)) continue;
          seenCtx.add(key);
          mergedCtx.push(it);
      }
      searchContext = mergedCtx.length > 0 ? JSON.stringify(mergedCtx.slice(0, 16)) : "";
  } else if (useSearchContext && isSeriesTarget) {
      // Seasonal work: also search for the latest episode/season and merge it in
      // — a plain title query usually surfaces only the show itself or older
      // seasons. The season results lead the context so the model sees them first.
      const seasonQuery = isChinese ? `${q} 最新一季 播出时间 更新集数` : `${q} latest season episodes`;
      // Latest-season info for non-Chinese shows lives mostly in English
      // sources (e.g. "The Simpsons season 38"): also query the curated
      // English alias when one exists.
      // The user's query may carry modifiers ("辛普森一家 最新季"), so match
      // the alias table by containment instead of an exact key lookup.
      const aliasKey = Object.keys(FRANCHISE_ALIASES).find(k => k && q.includes(k));
      const enAlias = aliasKey
          ? (FRANCHISE_ALIASES[aliasKey] || []).find(a => /[a-z]/i.test(a) && !/[一-鿿]/.test(a))
          : undefined;
      const searchProviderName = String(useAIStore.getState().searchProvider || 'search');
      const ctxTasks: Array<Promise<string>> = [
          timed('网页搜索上下文', searchProviderName,
              async () => await performClientSideSearch(q, true, type), ""),
          timed('最新季搜索', searchProviderName,
              async () => await performClientSideSearch(seasonQuery, true, MediaType.TV_SERIES), "")
      ];
      if (enAlias && enAlias.toLowerCase() !== q.toLowerCase()) {
          ctxTasks.push(timed('英文最新季搜索', searchProviderName,
              async () => await performClientSideSearch(`${enAlias} latest season episodes`, true, MediaType.TV_SERIES), ""));
      }
      const ctxArr = await Promise.all(ctxTasks);
      const parseCtx = (s: string): any[] => { try { const arr = JSON.parse(s); return Array.isArray(arr) ? arr : []; } catch { return []; } };
      const seenCtx = new Set<string>();
      const mergedCtx: any[] = [];
      // Season results lead, English results second, base results last.
      const orderedCtx = ctxArr.length >= 3 ? [ctxArr[2], ctxArr[1], ctxArr[0]] : [ctxArr[1], ctxArr[0]];
      for (const it of orderedCtx.flatMap(parseCtx)) {
          const key = `${String(it?.title || '').toLowerCase()}|${String(it?.link || '')}`;
          if (seenCtx.has(key)) continue;
          seenCtx.add(key);
          mergedCtx.push(it);
      }
      searchContext = mergedCtx.length > 0 ? JSON.stringify(mergedCtx.slice(0, 12)) : "";
  } else if (useSearchContext && earlyPrefetch) {
      // Already running since before the rewrite. Only now that its result is
      // used does it count for the engine circuit.
      const prefetched = await earlyPrefetch.promise;
      searchContext = prefetched.text;
      noteEngineResult(searchContext, prefetched.failed, 'search');
      if (diagEnabled) {
        addStep('网页搜索上下文', earlyPrefetch.startedAt, String(useAIStore.getState().searchProvider || 'search'), { ok: searchContext !== "", overlappedRewrite: true });
      }
  } else if (useSearchContext) {
      searchContext = await timed(
        '网页搜索上下文',
        String(useAIStore.getState().searchProvider || 'search'),
        async () => await performClientSideSearch(q, true, type),
        ""
      );
  }

  // Prefetch images from search context
  try {
    if (searchContext) {
      const parsedSC = JSON.parse(searchContext);
      if (Array.isArray(parsedSC)) {
        parsedSC.forEach((item: any) => {
          if (item.title && item.image) {
            const img = normalizeImageUrl(item.image);
            if (!img) return;
            if (img.toLowerCase().includes('tiktok.com/api/img')) return;
            if (img.toLowerCase().includes('m.media-amazon.com')) return;
            prefetchedImages.set(item.title.toLowerCase(), img);
            const { title } = processSearchResult(item.title, item.snippet || "");
            prefetchedImages.set(title.toLowerCase(), img);
          }
        });
      }
    }
  } catch {}
  
  const { systemPrompt, provider } = useAIStore.getState();
  
  let aiItems: MediaItem[] = [];
  if (aiNeeded) {
      let userPrompt = "";

      const toolCallingProviders: AIProvider[] = ['moonshot', 'deepseek', 'openai', 'qwen', 'google', 'mistral', 'mimo', 'zhipu'];
      if (toolCallingProviders.includes(provider as AIProvider)) {
          if (isChinese) {
              userPrompt = `搜索符合以下查询的媒体作品: "${query}"。`;
              if (type && type !== 'All') {
                  userPrompt += ` 严格限制结果类型为: "${type}"。`;
              } else {
                  userPrompt += ` (包括书籍、电影、电视剧、漫画、短剧)`;
              }
              userPrompt += (type === MediaType.OTHER)
                  ? `\n[限制] 返回与查询相关的其他类型媒体作品（如游戏、广播剧、有声书、设定集、画集等），type 字段填写 "Other"。严禁返回新闻、产品评测、对比、参数、价格类条目。`
                  : `\n[限制] 仅返回作品（小说、电影、电视剧、短剧、漫画、音乐专辑）。严禁返回新闻、产品评测、对比、参数、价格、手机/电子产品相关条目。`;
              userPrompt += `\n[系列] 若查询为系列作品（如第一部/第二部/续集），请分别返回各部作品，并给出准确年份。`;
              userPrompt += `\n[最新季] 若目标作品为电视剧/番剧/短剧等分季作品，**必须**检索其最新一季：搜索关键词需同时尝试中文与英文（如"${q} 最新一季"及英文名+season N），并优先采用搜索结果中最新一集/最新播出季的信息反推季数与首播年份。若搜索结果显示存在正在播出或刚官宣的更新季，**必须**返回该最新季（title 写作"《剧名》 第N季"；isOngoing=true，latestUpdateInfo 填播出状态，元数据不全时用搜索结果补全），严禁只返回旧季或仅凭内部知识断言最新季。`;
              userPrompt += `\n[强制] 必须先调用联网搜索工具 (web_search) 核实并获取最新信息，优先基于搜索结果回答；仅当搜索执行失败或无结果时，才基于已有知识返回有效 JSON。`;
              userPrompt += `\n[搜索词] 调用 web_search 时，query 参数必须是简短的搜索关键词（64 字符以内，如作品名+年份），严禁把完整指令或本提示词原文作为 query。`;
              if (searchContext) {
                  userPrompt += `\n应用已获取的联网搜索结果：\n${searchContext}`;
              }
              userPrompt += `\n请尽力补全缺失的元数据（导演、主演、简介（尽量详细，不少于50字）、上映日期）。若无法确认具体日期，可返回年份。`;
          } else {
              userPrompt = `Search for media works matching the query: "${query}".`;
              if (type && type !== 'All') {
                  userPrompt += ` Strictly limit results to type: "${type}".`;
              } else {
                  userPrompt += ` (books, movies, TV series, comics, short dramas)`;
              }
              userPrompt += (type === MediaType.OTHER)
                  ? `\n[Constraint] Return other-type media works related to the query (games, audio dramas, audiobooks, art books, etc.) with type set to "Other". Do NOT include news, product reviews, comparisons, specs, or prices.`
                  : `\n[Constraint] Only return works (novels, movies, TV series, short dramas, comics, music albums). Do NOT include news, product reviews, comparisons, specs, prices, or phone/electronics items.`;
              userPrompt += `\n[LATEST SEASON] If the target is a seasonal work (TV series/anime/short drama), you MUST look up its newest season: search in both the original language and English (e.g. "${q} latest season", "<English title> season N"), ground on the newest episode/season info in the results, and include that season as one returned item (title as "Title Season N" where applicable). If the results show a newer or currently-airing season beyond your internal knowledge, you MUST return it (isOngoing=true, latestUpdateInfo = airing status) even when some metadata is missing. Fill latestUpdateInfo with the current airing state. Do NOT return only older seasons, and do NOT assert the newest season from memory alone.`;
              userPrompt += `\n[REQUIRED] You MUST call the web_search tool first to verify and fetch up-to-date info, and ground your answer in search results; only fall back to internal knowledge if the search fails or returns nothing.`;
              userPrompt += `\n[QUERY FORM] When calling web_search, the query argument must be short keywords (under 64 characters, e.g. title + year). Do NOT echo the full instruction or this prompt as the query.`;
              if (searchContext) {
                  userPrompt += `\nWeb results already fetched by the app:\n${searchContext}`;
              }
              userPrompt += `\nPlease do your best to fill in missing metadata (Director, Cast, Description (detailed, >50 words), Release Date). If exact date is unknown, year is acceptable.`;
          }
      } else {
          if (isChinese) {
              userPrompt = `搜索符合以下查询的媒体作品: "${query}"。`;
              if (type && type !== 'All') {
                  userPrompt += ` 严格限制结果类型为: "${type}"。`;
              } else {
                  userPrompt += ` (包括书籍、电影、电视剧、漫画、短剧)`;
              }
              userPrompt += `\n[系列] 若查询为系列作品（如第一部/第二部/续集），请分别返回各部作品，并给出准确年份。`;
              userPrompt += `\n[最新季] 若目标作品为分季作品（电视剧/番剧/短剧），请从搜索结果中确认其最新一季（季数、首播年份、最新更新集数）并作为一条结果返回（title 写作"《剧名》 第N季"）；搜索时中英文关键词都尝试；若结果显示有正在播出或刚官宣的更新季，必须返回该季（isOngoing=true）；严禁只返回旧季。`;
              userPrompt += `\n请利用你的联网搜索工具或参考以下搜索结果来获取准确信息：\n${searchContext}\n如搜索结果不足，请使用你的内部知识补全信息（导演、主演、简介）。请务必返回有效JSON数组。`;
          } else {
              userPrompt = `Search for media works matching the query: "${query}".`;
              if (type && type !== 'All') {
                  userPrompt += ` Strictly limit results to type: "${type}".`;
              } else {
                  userPrompt += ` (books, movies, TV series, comics, short dramas)`;
              }
              userPrompt += `\n[LATEST SEASON] If the target is a seasonal work (TV series/anime/short drama), confirm its newest season from the search results (season number, premiere year, latest episode) and include it as one returned item (title as "Title Season N"); search both the original language and English; if the results show a newer or currently-airing season, you MUST return it (isOngoing=true); do NOT return only older seasons.`;
              userPrompt += `\nUse your web search tool or refer to the following search results to verify info:\n${searchContext}\nIf search results are insufficient, please use your internal knowledge to complete the metadata (especially detailed description). Return ONLY a valid JSON array.`;
          }
      }

      if (type === MediaType.SHORT_DRAMA) {
          userPrompt += isChinese
              ? `\n[短剧检索] 短剧来源分散（抖音/快手/红果短剧/点众/九州/ReelShort/DramaBox/WeTV/爱奇艺/腾讯视频/优酷/芒果TV/B站/微博/小红书/豆瓣等），TMDB/Bangumi 覆盖很少。必须优先用 web_search 多角度检索：作品名、主演、剧情、播出平台、年份、"短剧 全集 演员表"等，并交叉核实。若查询是模糊描述，先从搜索结果推断短剧名再核实。即使缺少海报/TMDB ID，也要返回准确的短剧名、年份、主演、简介、集数/更新状态与播出平台信息；不要把无关新闻或营销软文当成作品。`
              : `\n[SHORT DRAMA SOURCES] Short dramas are scattered across many platforms (Douyin, Kuaishou, Hongguo, Dianzhong, Jiuzhou, ReelShort, DramaBox, WeTV, iQIYI, Tencent Video, Youku, Mango TV, Bilibili, Weibo, Xiaohongshu, Douban, etc.) and TMDB/Bangumi barely index them. You MUST prefer multiple web_search queries (title, cast, plot, platform, year, "short drama full episodes cast") and cross-check results. If the query is a loose description, infer the drama title from search results first, then verify. Even without a poster or TMDB ID, return the accurate short-drama title, year, cast, description, episode/update status and platform; ignore unrelated news or promotional articles.`;
      }

      if (!type || type === 'All') {
          userPrompt += isChinese
              ? `\n[多类型] 同一作品的原著小说、电视剧、电影、动画、漫画、音乐等是不同类型条目；若查询存在多种改编/原著（例如搜索"三体"时同时存在小说和电视剧），请同时返回相关类型并准确填写 type 字段，不要只返回单一类型。`
              : `\n[MULTI-TYPE] Source works and adaptations are separate entries with different types: if a query matches multiple types (e.g. "The Three-Body Problem" has both a novel and a TV series), return the relevant types too and set the type field accurately; do not return only one type.`;
      }

      // Output language must match the query language (same rule as the TMDB
      // search above): the model otherwise mirrors whatever language the
      // snippets use, producing mixed zh/en titles and descriptions.
      userPrompt += isChinese
          ? `\n[语言] 所有字段（title、directorOrAuthor、cast、description、latestUpdateInfo）必须全部用简体中文填写，外国作品使用通用中文译名。`
          : `\n[LANGUAGE] Fill ALL fields (title, directorOrAuthor, cast, description, latestUpdateInfo) in English; use the common English title for foreign works.`;
      if (!searchContext && getEngineCircuitInfo('search').open) {
          const info = getEngineCircuitInfo('search');
          userPrompt += isChinese
              ? `\n[搜索不可用] 联网搜索引擎 "${info.provider}" 正在冷却（至 ${new Date(info.until).toLocaleTimeString()}），本次没有联网结果。不要凭记忆断言 2026 年的新季/新播出状态或编造首播日期；无法确认的条目请明确标注未核实。`
              : `\n[SEARCH UNAVAILABLE] The web search engine "${info.provider}" is in cool-down until ${new Date(info.until).toLocaleTimeString()}; no web results were fetched. Do NOT assert recent-season/airing status or invent premiere dates from memory; mark anything unconfirmed as unverified.`;
      }
      if (rewriteTerms.length > 0) {
          userPrompt += isChinese
              ? `\n[候选] 查询"${query}"可能指代：${JSON.stringify(rewriteTerms)}${rewriteValidated.length > 0 ? `；其中已在 TMDB 确认存在：${JSON.stringify(rewriteValidated)}` : ''}。请结合这些候选判断用户意图。`
              : `\n[CANDIDATES] The query "${query}" may refer to: ${JSON.stringify(rewriteTerms)}${rewriteValidated.length > 0 ? `; verified on TMDB: ${JSON.stringify(rewriteValidated)}` : ''}. Judge the user's intent against these candidates.`;
      }
      userPrompt += isChinese
          ? `\n[时间] 今天是 ${todayAnchor}，"今年/去年/10年前"等相对时间以该日期为准。`
          : `\n[TIME] Today is ${todayAnchor}; resolve relative time ("last year", "10 years ago") against this date.`;
      userPrompt += isChinese
          ? `\n[广度] 若查询是描述、题材或模糊记忆而非具体作品名（例如"一只猫的故事"），请返回 5-8 部相关或相似的作品（如《穿靴子的猫》《一只猫的奇幻漂流》），并保证每部都有准确的片名与年份；不要只返回一部。`
          : `\n[BREADTH] If the query is a description, a theme, or a half-remembered plot rather than a specific title, return 5-8 related or similar works with accurate titles and years — not just one.`;

      // The engine context is quoted inside the prompt above ("Web results
      // already fetched by the app"). It used to be sent a second time as a
      // message of its own, and the tool loop re-sends the whole history on
      // every round.
      const messages = [
        { role: "system", content: systemPrompt + (isChinese ? " 请务必使用JSON格式返回。不要使用Markdown代码块。只返回JSON数组。" : " Please return strictly valid JSON. Do not use markdown code blocks. Return ONLY a JSON array.") },
        { role: "user", content: userPrompt }
      ];

      try {
        const aiT0 = performance.now();
        const text = await callAI(messages, 0.1, { forceSearch: true, reasoningEffort: useAIStore.getState().searchReasoning });
        if (diagEnabled) addStep('AI 生成候选作品', aiT0, String(provider || 'ai'));
        if (text) {
            let jsonStr = "";
            const jsonArrayMatch = text.match(/\[\s*\{[\s\S]*\}\s*\]/);
            if (jsonArrayMatch) {
                jsonStr = jsonArrayMatch[0];
            } else {
                jsonStr = text.replace(/```json/g, '').replace(/```/g, '').trim();
            }

            let rawData: any[] = [];
            if (jsonStr.startsWith('[') || jsonStr.startsWith('{')) {
                try {
                    rawData = JSON.parse(jsonStr);
                } catch (e) {
                    const lastBracket = jsonStr.lastIndexOf('}');
                    if (lastBracket > 0) {
                        try {
                            rawData = JSON.parse(jsonStr.substring(0, lastBracket + 1) + ']');
                        } catch {}
                    }
                }
            }

            if (rawData.length > 0) {
                 aiItems = rawData.map((rawItem) => {
                    const item = normalizeMediaItem(rawItem);
                    const id = uuidv4();
                    const posterUrl = prefetchedImages.get(item.title.toLowerCase()) || undefined;
                    const normalizeType = (v: any, title: string, desc?: string): MediaType => {
                        const s = String(v || '').toLowerCase();
                        // Word-boundary check: "another"/"brothers" must not match.
                        if (/^other\b/.test(s) || s === '其他') return MediaType.OTHER;
                        if (s.includes('novel') || s.includes('book') || s.includes('小说') || s.includes('书')) return MediaType.BOOK;
                        if (s.includes('album') || s.includes('music') || s.includes('专辑') || s.includes('音乐')) return MediaType.MUSIC;
                        if (s.includes('tv') || s.includes('series') || s.includes('season') || s.includes('电视剧') || s.includes('剧集')) return MediaType.TV_SERIES;
                        if (s.includes('comic') || s.includes('manga') || s.includes('漫画')) return MediaType.COMIC;
                        if (s.includes('short') || s.includes('短剧')) return MediaType.SHORT_DRAMA;
                        if (s.includes('movie') || s.includes('film') || s.includes('电影')) return MediaType.MOVIE;
                        const inferred = processSearchResult(title, desc || '');
                        return inferred.type || MediaType.MOVIE;
                    };
                    const normalizedType = normalizeType((item as any).type, item.title, (item as any).description);
                    return {
                        ...item,
                        type: normalizedType,
                        id,
                        posterUrl: posterUrl,
                        userRating: 0,
                        status: 'To Watch',
                        addedAt: new Date().toISOString()
                    } as MediaItem;
                });
            }
        }
        
        if (aiItems.length === 0) {
            try {
                aiItems = await createFallbackItemsFromContext(searchContext) as MediaItem[];
            } catch {}
        }
      } catch (e) {
          console.error("AI Search Failed", e);
      }
  }

  // AI display titles are often decorated ("Signal: Part 2 (The Second
  // Signal)"); resolve them to canonical TMDB ids/posters before merge so
  // cards get artwork and update checks stay authoritative.
  if (aiItems.length > 0) {
      const toResolve = aiItems
          .filter(it => !it.tmdbId && (it.type === MediaType.TV_SERIES || it.type === MediaType.MOVIE))
          .slice(0, 8);
      if (toResolve.length > 0) {
          const aiQualifier = {
              languages: normQuery.qualifierLanguages,
              countries: normQuery.qualifierCountries,
          };
          await Promise.all(toResolve.map(async (it) => {
              try { await resolveSearchItemTMDB(it, aiQualifier); } catch {}
          }));
      }
  }

  const norm = (v?: string) => String(v || '').trim();
  const isUnknownText = (v?: string) => {
      const s = norm(v);
      if (!s) return true;
      const low = s.toLowerCase();
      return low === 'unknown' || s === '未知' || low === 'n/a' || low === 'na' || s === '-';
  };
  const isFullDate = (v?: string) => /^\d{4}-\d{2}-\d{2}$/.test(norm(v));
  const dateScore = (v?: string) => {
      const s = norm(v);
      if (!s || isUnknownText(s)) return 0;
      if (/^\d{4}$/.test(s)) return 1;
      if (/^\d{4}-\d{2}$/.test(s)) return 2;
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return 3;
      if (s.length >= 10) return 2;
      if (s.length >= 4) return 1;
      return 0;
  };
  const pickBetterDate = (a?: string, b?: string) => {
      const sa = dateScore(a);
      const sb = dateScore(b);
      if (sb > sa) return norm(b);
      return norm(a);
  };
  const pickText = (a?: string, b?: string) => {
      const sa = norm(a);
      const sb = norm(b);
      if (isUnknownText(sa) && !isUnknownText(sb)) return sb;
      if (!isUnknownText(sa) && isUnknownText(sb)) return sa;
      if (!isUnknownText(sa) && !isUnknownText(sb)) {
          if (sb.length > sa.length) return sb;
          return sa;
      }
      return '';
  };
  const pickCast = (a?: string[], b?: string[]) => {
      const ca = Array.isArray(a) ? a.filter(Boolean) : [];
      const cb = Array.isArray(b) ? b.filter(Boolean) : [];
      if (cb.length > ca.length) return cb.slice(0, 5);
      return ca.slice(0, 5);
  };
  const mergeMediaItems = (base: MediaItem, incoming: MediaItem): MediaItem => {
      const merged: MediaItem = { ...base };
      merged.releaseDate = pickBetterDate(base.releaseDate, incoming.releaseDate);
      merged.directorOrAuthor = pickText(base.directorOrAuthor, incoming.directorOrAuthor);

      const incomingIsTMDB = !!incoming.tmdbId || incoming.tmdbMediaType === 'movie' || incoming.tmdbMediaType === 'tv';
      if (incomingIsTMDB && !isUnknownText(incoming.description)) {
          merged.description = isUnknownText(base.description) ? incoming.description : base.description;
      } else {
          merged.description = pickText(base.description, incoming.description);
      }

      const basePoster = norm(base.posterUrl);
      const incomingPoster = norm(incoming.posterUrl);
      const basePosterMissing = isBlockedPosterUrl(basePoster);
      const incomingPosterMissing = isBlockedPosterUrl(incomingPoster);
      merged.posterUrl = (basePosterMissing && !incomingPosterMissing) ? incoming.posterUrl : (base.posterUrl || incoming.posterUrl);
      merged.rating = base.rating || incoming.rating;
      merged.cast = pickCast(base.cast, incoming.cast);
      merged.tmdbId = merged.tmdbId ?? incoming.tmdbId;
      merged.tmdbMediaType = merged.tmdbMediaType ?? incoming.tmdbMediaType;
      return merged;
  };

  // Merge Priority: Plugins > TMDB > rewrite candidates > Bangumi > AI (but
  // fill gaps from lower-priority sources)
  const allItems = [...pluginItems, ...tmdbItems, ...rewriteItems, ...bangumiItems, ...aiItems, ...personKnownForItems];
  const uniqueItems = new Map<string, MediaItem>();

  for (const item of allItems) {
      const key = mediaIdentityKey(item);
      const prev = uniqueItems.get(key);
      if (!prev) uniqueItems.set(key, item);
      else uniqueItems.set(key, mergeMediaItems(prev, item));
  }

  // Stamp the language these results were fetched in; add-to-collection
  // persists it so later update checks keep the item in this language.
  let filtered: MediaItem[] = Array.from(uniqueItems.values()).map(r => ({ ...r, contentLang: queryLang })).filter(r => {
      // OTHER results are noise from untyped sources — except when the user
      // explicitly asked for the Other filter, which would otherwise always
      // return zero rows (the strict type filter below can never match).
      const allowedTypes = new Set<string>(Object.values(MediaType).filter((t) => t !== MediaType.OTHER || type === MediaType.OTHER));
      return allowedTypes.has(r.type);
  });

  // Relevance gate & ranking: when at least one result is title-relevant to the
  // query, drop the zero-relevance noise and put the best matches first. For
  // queries that match no title at all (director/genre searches) keep everything.
  // Items matched by a validated rewrite candidate or by a learned alias carry
  // a confirmed association even when their title shares no characters with the
  // query ("AOS" → "Marvel's Agents of S.H.I.E.L.D."): without the top-rank
  // treatment they would score 0 and be filtered out in favour of substring
  // noise like the Portuguese "aos" films.
  // Order matters: the learned alias is human-confirmed, the rewrite terms
  // carry the model's own confidence ranking (most likely first).
  const confirmedTitles = [...structuredSeasonCardTitles, ...(learnedAliasTitle ? [learnedAliasTitle] : []), ...rewriteValidated];
  // Equality, or the confirmed title makes up at least half of the result
  // title ("Marvel's Agents of S.H.I.E.L.D." for the term "Agents of
  // S.H.I.E.L.D."). Plain containment is not enough: the validated series
  // "Dickinson" would boost every documentary whose long title merely
  // contains the word ("Voices & Visions: Emily Dickinson"), and same-score
  // insertion order then put the documentaries first.
  const confirmedRank = (title: string): number => {
      const t = normalizeKey(title);
      if (!t) return -1;
      for (let i = 0; i < confirmedTitles.length; i++) {
          const cn = normalizeKey(confirmedTitles[i]);
          if (!cn) continue;
          if (t === cn) return i;
          if (!isSubstantialFragment(t, cn)) continue;
          const shorter = t.length <= cn.length ? t : cn;
          const longer = t.length <= cn.length ? cn : t;
          if (longer.includes(shorter) && shorter.length / longer.length >= 0.5) return i;
      }
      return -1;
  };
  // Ranking only — nothing is discarded here any more (the 12-row cap below
  // bounds the list). The old "drop every zero-score item once any positive
  // match exists" rule cut legitimate suggestions: one coincidental title
  // overlap ("猫的故事" inside "一只猫的故事") discarded every other AI work.
  // Ordering already keeps irrelevant rows at the bottom, and providers only
  // return query-related candidates in the first place.
  const aiItemIds = new Set(aiItems.map(i => i.id));
  const ranking = (it: MediaItem): number => {
      const rank = confirmedRank(it.title);
      if (rank >= 0) return 1000 - rank;
      const rel = relevanceScore(it.title);
      // AI works are semantic suggestions: above unverified provider noise,
      // below any literal title match (structured exact/containment hits).
      if (aiItemIds.has(it.id)) {
          return rel >= 90 ? 89 : Math.max(rel, 50);
      }
      return rel;
  };
  const resultTypeHint = (!type || type === 'All') ? normQuery.typeHint : undefined;
  filtered = filtered
      .map((it, i) => ({ it, i, score: ranking(it), hint: resultTypeHint && it.type === resultTypeHint ? 1 : 0 }))
      .sort((a, b) => (b.score - a.score) || (b.hint - a.hint) || (a.i - b.i))
      .map(x => x.it);

  // On the All tab a strong exact/containment match from one type used to be
  // able to fill every top-12 slot (e.g. several TV entries hiding the novel
  // of "三体"). Keep relevance order, but if a type with a strong literal
  // match is absent from the top cap, swap in its best item for a duplicate
  // type's lowest-ranked one.
  const RESULT_CAP = 12;
  const capRelevantResults = (items: MediaItem[]): MediaItem[] => {
      if (items.length <= RESULT_CAP) return items.slice();
      if (type && type !== 'All') return items.slice(0, RESULT_CAP);
      const scoreOf = new Map<MediaItem, number>(items.map(it => [it, ranking(it)]));
      const selected = items.slice(0, RESULT_CAP);
      const presentTypes = new Set<string>(selected.map(it => it.type));
      const strongTypes = new Set<string>();
      for (const it of items) {
          if ((scoreOf.get(it) || 0) >= 90) strongTypes.add(it.type);
      }
      for (const t of Array.from(strongTypes)) {
          if (presentTypes.has(t)) continue;
          const cand = items.find(it => it.type === t && (scoreOf.get(it) || 0) >= 90);
          if (!cand) continue;
          let victimIdx = -1;
          for (let k = selected.length - 1; k >= 0; k--) {
              const count = selected.filter(x => x.type === selected[k].type).length;
              if (count > 1) { victimIdx = k; break; }
          }
          if (victimIdx === -1) victimIdx = selected.length - 1;
          selected.splice(victimIdx, 1);
          selected.push(cand);
          presentTypes.add(t);
      }
      return selected.sort((a, b) => items.indexOf(a) - items.indexOf(b));
  };

  const enrichWithTMDB = async (items: MediaItem[]): Promise<MediaItem[]> => {
      const enrichT0 = performance.now();
      let detailCalls = 0;
      const wantsFullDate = (t: MediaType) => t === MediaType.MOVIE || t === MediaType.TV_SERIES || t === MediaType.SHORT_DRAMA;
      const needsEnrich = (it: MediaItem) => {
          if (!(it.type === MediaType.MOVIE || it.type === MediaType.TV_SERIES)) return false;
          if (!it.tmdbId || !(it.tmdbMediaType === 'movie' || it.tmdbMediaType === 'tv')) return false;
          const dateNeeded = wantsFullDate(it.type) && !isFullDate(it.releaseDate);
          const directorNeeded = isUnknownText(it.directorOrAuthor);
          const descNeeded = isUnknownText(it.description) || norm(it.description).length < 60;
          const castNeeded = !it.cast || it.cast.length === 0;
          return dateNeeded || directorNeeded || descNeeded || castNeeded;
      };
      const toPatch = items.filter(needsEnrich).slice(0, 10);
      if (toPatch.length === 0) return items;

      const byId = new Map(items.map(i => [i.id, i]));
      const queue = [...toPatch];

      const applyTMDBDetails = async (it: MediaItem) => {
          const tmdbId = it.tmdbId;
          const tmdbMediaType: 'movie' | 'tv' = it.tmdbMediaType as any;
          if (!tmdbId) return;

          detailCalls += 1;
          const lang = tmdbLanguageFromQuery(q);
          let details = await getTMDBDetails(tmdbId, tmdbMediaType, lang);
          if (details && isUnknownText(details.overview)) {
              const alt = await getTMDBDetails(tmdbId, tmdbMediaType, lang === 'zh-CN' ? 'en-US' : 'zh-CN');
              if (alt && !isUnknownText(alt.overview)) details = { ...details, overview: alt.overview };
          }
          if (!details) return;

          const next: Partial<MediaItem> = { tmdbId, tmdbMediaType };

          const rel = norm(details.release_date || details.first_air_date);
          if (rel && (isUnknownText(it.releaseDate) || (wantsFullDate(it.type) && !isFullDate(it.releaseDate)) || dateScore(rel) > dateScore(it.releaseDate))) {
              next.releaseDate = rel;
          }

          if (isUnknownText(it.directorOrAuthor)) {
              if (tmdbMediaType === 'movie') {
                  const crew = Array.isArray(details.credits?.crew) ? details.credits.crew : [];
                  const directors = crew.filter((c: any) => c && c.job === 'Director' && c.name).map((c: any) => String(c.name));
                  if (directors.length > 0) next.directorOrAuthor = directors.slice(0, 2).join(' / ');
              } else {
                  const createdBy = Array.isArray(details.created_by) ? details.created_by : [];
                  const creators = createdBy.filter((c: any) => c && c.name).map((c: any) => String(c.name));
                  if (creators.length > 0) next.directorOrAuthor = creators.slice(0, 2).join(' / ');
              }
          }

          const overview = norm(details.overview);
          if (overview && (isUnknownText(it.description) || norm(it.description).length < 60)) {
              next.description = overview;
          }

          if (!it.cast || it.cast.length === 0) {
              const cast = Array.isArray(details.credits?.cast) ? details.credits.cast : [];
              const names = cast.filter((c: any) => c && c.name).map((c: any) => String(c.name)).slice(0, 5);
              if (names.length > 0) next.cast = names;
          }

          const poster = getTMDBPosterUrl(details.poster_path) || undefined;
          if (poster && isPlaceholderPosterUrl(it.posterUrl)) {
              next.posterUrl = poster;
          }

          if (Object.keys(next).length <= 2) return;
          byId.set(it.id, { ...it, ...next });
      };

      const worker = async () => {
          while (queue.length > 0) {
              const it = queue.shift();
              if (!it) return;
              try { await applyTMDBDetails(it); } catch {}
          }
      };

      // Increased concurrency from 3 to 6 to speed up enrichment
      await Promise.all(Array(6).fill(null).map(() => worker()));
      if (diagEnabled) addStep('TMDB 详情补全', enrichT0, 'tmdb', { calls: detailCalls, items: toPatch.length });
      return items.map(i => byId.get(i.id) || i);
  };

  // Type filter before enrichment: TMDB detail calls cost quota and only
  // apply to movie/TV, so don't spend them on items the selected type is
  // about to drop.
  if (type && type !== 'All') {
      filtered = filtered.filter(it => it.type === type);
  }

  onPhase?.('verify');
  // The ranking is final; only the TMDB metadata enrichment below (a few
  // detail calls) is still pending. Show the list now — the enriched one
  // replaces it when the function resolves.
  if (onPartial && filtered.length > 0) {
    try { onPartial(capRelevantResults(filtered)); } catch {}
  }
  filtered = await enrichWithTMDB(filtered);
  if (diagEnabled) finalizeDiagnostics();

  const limited = capRelevantResults(filtered);

  // Empty results must not be cached: a transient failure (missing key,
  // network blip, rate limit) would otherwise pin zero rows for the whole
  // cache TTL and hide every config change or fix behind it.
  if (limited.length > 0) {
    try {
      localStorage.setItem(cacheKey, JSON.stringify(limited));
      localStorage.setItem(cacheTsKey, Date.now().toString());
    } catch {}
  }
  return limited;
};

export const getSearchSnippets = async (query: string): Promise<string> => {
    const {
        enableSearch,
        searchProvider,
        getDecryptedApiKey,
        getDecryptedVertexKey,
        vertexSearchProject,
        vertexSearchEngine,
        vertexSearchLocation,
        getDecryptedSerperKey,
        getDecryptedYandexKey,
        yandexSearchLogin,
        useSystemProxy,
        getProxyUrl
    } = useAIStore.getState();

    if (!enableSearch) return "";

    // Web mode: the user's selected engine first, then Vertex, then Serper,
    // with the keyless DuckDuckGo block as the last resort.
    const vertexReady = !!(getDecryptedVertexKey() || '').trim() && !!(vertexSearchProject || '').trim() && !!(vertexSearchEngine || '').trim();
    const serperReady = !!(getDecryptedSerperKey() || '').trim();
    const serperFirst = searchProvider === 'serper' && serperReady;
    let triedVertex = false;
    let triedSerper = false;

    try {
        if (isTauriEnv) {
            // Tauri Mode
            const updateCircuit = getEngineCircuitInfo('update');
            if (updateCircuit.open) {
                logCircuitSkip(query, 'update', updateCircuit);
                return "";
            }
             const providerList = resolveTauriSearchProviderList({
                provider: searchProvider,
                vertexKey: getDecryptedVertexKey(),
                vertexProject: vertexSearchProject,
                vertexEngine: vertexSearchEngine,
                vertexLocation: vertexSearchLocation,
                serperKey: getDecryptedSerperKey(),
                yandexKey: getDecryptedYandexKey(),
                yandexUser: yandexSearchLogin,
                deepseekKey: searchProvider === 'deepseek' ? getDecryptedApiKey() : undefined
            });

            for (const eff of providerList) {
                const start = performance.now();
                try {
                    const rustConfig = {
                        provider: eff.provider,
                        api_key: eff.apiKey,
                        project: eff.project,
                        engine: eff.engine,
                        location: eff.location,
                        user: eff.user,
                        search_type: 'text',
                        proxy_url: getProxyUrl(),
                        use_system_proxy: useSystemProxy
                    };

                    const resultStr = await invoke<string>('web_search', { query, config: rustConfig });
                    const arr = JSON.parse(resultStr);
                    try {
                        useAIStore.getState().appendLog({
                            id: uuidv4(),
                            ts: Date.now(),
                            channel: 'search',
                            provider: eff.provider,
                            query,
                            request: { config: { provider: eff.provider, engine: eff.engine, user: eff.user, search_type: 'text' } },
                            response: { count: Array.isArray(arr) ? arr.length : 0, source: 'update-snippets' },
                            durationMs: Math.round(performance.now() - start),
                            searchType: 'text'
                        });
                    } catch {}
                    noteEngineResult(resultStr, false, 'update');
                    if (Array.isArray(arr) && arr.length > 0) {
                        return arr.slice(0, 3).map((i: any) => i.snippet || i.title).join('\n');
                    }
                } catch (e) {
                    noteEngineResult("", true, 'update');
                    console.warn("Search snippet fetch failed", e);
                }
            }
        } else {
            // Web Mode
            if (vertexReady && (!serperFirst || triedSerper)) {
                const apiKeyStr = getDecryptedVertexKey();
                if (apiKeyStr && vertexSearchProject && vertexSearchEngine) {
                    const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);
                    for (const apiKey of apiKeys) {
                        const host = (!vertexSearchLocation || vertexSearchLocation === 'global')
                            ? 'discoveryengine.googleapis.com'
                            : `${vertexSearchLocation}-discoveryengine.googleapis.com`;
                        const url = `https://${host}/v1/projects/${encodeURIComponent(vertexSearchProject)}/locations/${encodeURIComponent(vertexSearchLocation || 'global')}/collections/default_collection/engines/${encodeURIComponent(vertexSearchEngine)}/servingConfigs/default_search:searchLite?key=${encodeURIComponent(apiKey)}`;
                        try {
                            await apiLimiter.acquire();
                            try {
                                const res = await fetchWithTimeout(url, {
                                    timeoutMs: 8000,
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ query, pageSize: 3 })
                                });
                                if (res.ok) {
                                    const data = await res.json();
                                    const items = (data.results || []).map((r: any) => ({
                                        title: r?.document?.derivedStructData?.title || r?.document?.structData?.fields?.title || '',
                                        snippet: r?.document?.derivedStructData?.snippets?.[0]?.snippet || r?.document?.derivedStructData?.extractive_answers?.[0]?.content || ''
                                    })).filter((i: any) => i.title || i.snippet);
                                    if (items.length > 0) {
                                        return items.map((i: any) => i.snippet || i.title).join('\n');
                                    }
                                }
                            } finally {
                                // Release exactly once: the old code released here *and*
                                // in the catch, leaking permits and quietly raising the
                                // concurrency limit on every failure.
                                apiLimiter.release();
                            }
                        } catch (e) {
                            console.warn('Search snippet lookup failed', e);
                        }
                    }
                }
                triedVertex = true;
            }
            if (serperReady && (serperFirst || triedVertex || !vertexReady)) {
                 const apiKeyStr = getDecryptedSerperKey();
                 if (apiKeyStr) {
                    const apiKeys = apiKeyStr.split(/[;；]/).map(k => k.trim()).filter(k => k);
                    for (const apiKey of apiKeys) {
                        try {
                            const res = await fetchWithTimeout('https://google.serper.dev/search', {
                                method: 'POST',
                                headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
                                body: JSON.stringify({ q: query, num: 3 }),
                                timeoutMs: 8000
                            });
                            if (res.ok) {
                                const data = await res.json();
                                if (data.organic) {
                                    return data.organic.map((i: any) => i.snippet || i.title).join('\n');
                                }
                            }
                        } catch {}
                    }
                 }
                triedSerper = true;
            }
            // DuckDuckGo: keyless, so it always runs as the final fallback.
            try {
                 const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_redirect=1&no_html=1`;
                 const res = await fetchWithTimeout(url, { timeoutMs: 5000 });
                 if (res.ok) {
                     const data = await res.json();
                     const items = [...(data.Results || []), ...(data.RelatedTopics || [])];
                     return items.slice(0, 3).map((i: any) => i.Text || i.FirstURL).join('\n');
                 }
            } catch {}
        }
    } catch (e) {
        console.warn("getSearchSnippets failed", e);
    }
    return "";
};

let updatesCheckInFlight = false;

// True while an update check (app-mount auto check, dashboard, collection
// toolbar or AI-add) holds the singleton lock. Manual surfaces pre-check
// this so a click during a long background check says "already running"
// instead of silently returning no results.
export const isUpdateCheckBusy = (): boolean => updatesCheckInFlight;

// Results flowing out of checkUpdates are already vetted by the confidence
// guard (src/services/updateGuard.ts): regressed progress is dropped entirely,
// episode counts only change when the source is trustworthy, and unverifiable
// AI entries never reach the caller. The two extra flags are input-side:
export interface UpdateCheckResult extends SafeUpdate {
  // True when the authoritative source only knows the aired-so-far count of
  // the in-progress season (the real season total is still unknown).
  totalEpisodesPartial?: boolean;
  // True when the AI actually confirmed the entry via its search tool or the
  // supplied engine/Wikipedia excerpts; unverified entries are never applied.
  verified?: boolean;
  // Page the counts were read from (persisted as provenance on the item).
  sourceUrl?: string;
}

export const checkUpdates = async (items: MediaItem[]): Promise<UpdateCheckResult[]> => {
  // Singleton guard: update checks are triggered from several surfaces
  // (app mount, collection page, dashboard, media card). Never run them
  // concurrently to avoid duplicate AI calls and conflicting writes.
  if (updatesCheckInFlight) {
    console.warn("checkUpdates skipped: another update check is already running");
    return [];
  }
  updatesCheckInFlight = true;
  try {
  if (items.length === 0) return [];

  const { enableSearch } = useAIStore.getState();
  const isChinese = i18n.language.startsWith('zh');
  const formatEp = (s: number, e: number) => isChinese ? `第${s}季 第${e}集` : `Season ${s} Episode ${e}`;
  
  // Batch processing
  const BATCH_SIZE = 5;
  const allUpdates: UpdateCheckResult[] = [];
  
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const batch = items.slice(i, i + BATCH_SIZE);
      const titleToId = new Map(batch.map(item => [item.title.toLowerCase(), item.id]));
      const norm = (v?: string) => (v || '').trim().toLowerCase();
      const normalize = (s: string) => norm(s).replace(/[^\p{L}\p{N}]+/gu, '');
      const titleNormMap = new Map(batch.map(item => [normalize(item.title), item.id]));
      const editDistance = (a: string, b: string) => {
          const m = a.length, n = b.length;
          if (m === 0) return n;
          if (n === 0) return m;
          const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
          for (let i2 = 0; i2 <= m; i2++) dp[i2][0] = i2;
          for (let j2 = 0; j2 <= n; j2++) dp[0][j2] = j2;
          for (let i2 = 1; i2 <= m; i2++) {
              for (let j2 = 1; j2 <= n; j2++) {
                  const cost = a[i2 - 1] === b[j2 - 1] ? 0 : 1;
                  dp[i2][j2] = Math.min(
                      dp[i2 - 1][j2] + 1,
                      dp[i2][j2 - 1] + 1,
                      dp[i2 - 1][j2 - 1] + cost
                  );
              }
          }
          return dp[m][n];
      };
      const similarity = (a: string, b: string) => {
          const maxLen = Math.max(a.length, b.length);
          if (maxLen === 0) return 1;
          return 1 - editDistance(a, b) / maxLen;
      };

      // Build an authoritative result from TMDB show details: the last aired
      // episode drives the update info, per-season totals drive the grid.
      const buildTmdbUpdate = (id: string, tmdbId: number, details: any): UpdateCheckResult | null => {
          const status = String(details.status || '').toLowerCase();
          const last = details.last_episode_to_air;
          const next = details.next_episode_to_air;
              const seasons: SeasonInfo[] = Array.isArray(details.seasons)
                  ? details.seasons
                        // season_number is capped: some shows use year-numbered
                        // seasons ("Season 2025"), which would leak "第2025季"
                        // into update info and the season grid.
                        .filter((s: any) => typeof s.season_number === 'number' && s.season_number > 0 && s.season_number <= 1000 && typeof s.episode_count === 'number' && s.episode_count > 0)
                    .sort((a: any, b: any) => a.season_number - b.season_number)
                    .map((s: any) => ({ season: s.season_number as number, total: s.episode_count as number }))
              : [];
          if (last && typeof last.season_number === 'number' && typeof last.episode_number === 'number') {
              // Earlier seasons fully aired; the airing season carries
              // its aired episode count; unaired future seasons start at 0.
              const withAirState = seasons.map(s => {
                  if (s.season < last.season_number) return s;
                  if (s.season === last.season_number) return { ...s, released: last.episode_number };
                  return { ...s, released: 0 };
              });
              const info = formatEp(last.season_number, last.episode_number);
              const ongoing = status !== 'ended' && status !== 'canceled' && !!next;
              const latestMeta = withAirState.find(s => s.season === last.season_number);
              return {
                  id,
                  latestUpdateInfo: info,
                  isOngoing: ongoing,
                  totalEpisodes: latestMeta?.total,
                  // When the airing season's TMDB episode_count only covers the
                  // episodes aired so far, the real season total is unknown —
                  // the confidence guard must not shrink stored counts with it.
                  totalEpisodesPartial: ongoing && latestMeta?.total != null && latestMeta.total <= last.episode_number,
                  seasons: withAirState.length > 0 ? withAirState : undefined,
                  tmdbId,
                  tmdbMediaType: 'tv',
                  posterUrl: getTMDBPosterUrl(details.poster_path) || undefined
              };
          }
          if (seasons.length > 0) {
              const maxSeason = seasons[seasons.length - 1];
              const info = formatEp(maxSeason.season, maxSeason.total);
              const ongoing = status !== 'ended' && status !== 'canceled';
              return {
                  id,
                  latestUpdateInfo: info,
                  isOngoing: ongoing,
                  totalEpisodes: maxSeason.total,
                  // No per-episode air data: a running show's count is at best partial.
                  totalEpisodesPartial: ongoing,
                  seasons,
                  tmdbId,
                  tmdbMediaType: 'tv',
                  posterUrl: getTMDBPosterUrl(details.poster_path) || undefined,
                  // Structured provenance: the check compared against this page.
                  sourceUrl: `https://www.themoviedb.org/tv/${tmdbId}`
              };
          }
          return null;
      };
      // Normalized title comparison shared by resolution and stored-id
      // validation. Fraction glyphs are folded ("Ranma½" == "Ranma1/2").
      const normTitle = (v: any): string => normalize(
          String(v || '')
              .replace(/½/g, '1/2').replace(/¼/g, '1/4').replace(/¾/g, '3/4')
              .replace(/⅓/g, '1/3').replace(/⅔/g, '2/3')
      );
      const itemTitleTargets = (rawTitle: string): string[] => {
          const noMarks = String(rawTitle || '').replace(/[《》「」『』]/g, '').trim();
          const noParen = noMarks.replace(/[（(][^（）()]*[)）]/g, ' ').replace(/\s+/g, ' ').trim();
          const out = new Set<string>();
          for (const variant of [noParen, noMarks]) {
              if (!variant) continue;
              const parsed = parseSeasonSuffix(variant);
              const base = (parsed.base || variant).replace(/[（(]\s*\d{4}\s*[）)]/g, '').trim();
              const n = normTitle(base);
              if (n) out.add(n);
          }
          return Array.from(out);
      };
      // A saved tmdbId is only trusted when its TMDB name actually matches
      // the item title; an old fuzzy match ("Signal Season 2" -> 276634
      // Anonymous Signal) is re-resolved instead of kept forever.
      const tmdbNameMatchesItem = (details: any, item: MediaItem): boolean => {
          const targets = itemTitleTargets(item.title);
          if (targets.length === 0) return false;
          const names = [details?.name, details?.original_name, details?.title, details?.original_title]
              .filter((v: any) => typeof v === 'string' && v.trim())
              .map((v: string) => normTitle(String(v).replace(/[（(]\s*\d{4}\s*[）)]\s*$/, '')))
              .filter(Boolean);
          return names.some(n => targets.some(t => n === t || similarity(n, t) >= 0.9));
      };
      // Strict show-level match for items without a trusted TMDB id. The
      // candidate title must match the item's base title nearly exactly — a
      // substring + year-window match used to tie "Signal Season 2" to
      // "Anonymous Signal" (2025) instead of Signal (2016, S2 2026).
      const resolveTmdbTvId = async (it: MediaItem): Promise<number | undefined> => {
          // AI-added titles are decorated and season-suffixed ("《乱马1/2》 第三季
          // （新版动画）"), which TMDB search matches poorly — the counts check
          // then finds nothing and the item never shows an episode grid. Try
          // the raw title first, then progressively cleaned variants (book
          // marks stripped, season tail stripped); first resolved hit wins.
          const cleaned = it.title.replace(/[《》「」『』]/g, '').trim();
          const stripped = cleaned.replace(/第\s*[零一二三四五六七八九十\d]+\s*[季期][^》]*$/, '').trim();
          const attempts: string[] = [it.title, ...(cleaned !== it.title ? [cleaned] : []), ...(stripped && stripped !== cleaned ? [stripped] : [])];
          const itemTargets = itemTitleTargets(it.title);
          const attemptResolve = async (titleVariant: string): Promise<number | undefined> => {
              const nq = normalizeSearchQuery(titleVariant, MediaType.TV_SERIES);
              const parsed = parseSeasonSuffix(titleVariant);
              const base = nq.base || parsed.base || titleVariant;
              const season = nq.season ?? parsed.season;
              const qualifier = { languages: nq.qualifierLanguages, countries: nq.qualifierCountries };
              const candidates = await searchTMDB(base, 'tv', tmdbLanguageForItem(it));
              if (!candidates || candidates.length === 0) return undefined;
              // TMDB titles often carry a disambiguating year ("Ranma½ (2024)");
              // strip it before comparing, it is not part of the work's name.
              const stripYear = (s: string) => String(s || '').replace(/[（(]\s*\d{4}\s*[）)]\s*$/, '');
              const target = normTitle(stripYear(base)) || normTitle(it.title);
              if (!target) return undefined;
              // Localized searches (zh-CN) return translated display names
              // ("怪奇物语"), so an English-titled item can never match the name
              // field alone — original_name/original_title carry the source-language
              // title and must be part of the comparison.
              const candNames = (cand: any): string[] =>
                  [cand?.title, cand?.name, cand?.original_title, cand?.original_name]
                      .filter((v: any) => typeof v === 'string' && v.trim())
                      .map((v: string) => normTitle(stripYear(v)))
                      .filter(Boolean);
              const exactAll = candidates.filter((c: any) => typeof c?.id === 'number' && candNames(c).some(n =>
                  n === target || itemTargets.includes(n) || similarity(n, target) >= 0.9));
              const qualifierActive = (qualifier.languages?.length || 0) > 0 || (qualifier.countries?.length || 0) > 0;
              const exactQual = exactAll.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
              const exactCandidates = qualifierActive && exactQual.length > 0 ? exactQual : exactAll;
              if (exactCandidates.length === 0) return undefined;
              const year = (it.releaseDate || '').slice(0, 4);
              const itemYear = /^\d{4}$/.test(year) ? parseInt(year, 10) : null;
              if (season != null) {
                  // A season-suffixed item's year usually refers to the season
                  // premiere, not the show's first air date ("Signal Season 2"
                  // 2026 vs the 2016 show). Validate against the season page.
                  for (const cand of exactCandidates) {
                      const sd = await getTMDBSeasonDetails(cand.id, season, tmdbLanguageForItem(it));
                      if (!sd) continue;
                      const hasSeasonData = !!(sd.name || sd.air_date || sd.poster_path || typeof sd.episode_count === 'number');
                      if (!hasSeasonData) continue;
                      if (itemYear == null) return cand.id;
                      const sy = parseInt(String(sd.air_date || '').slice(0, 4), 10);
                      if (!isNaN(sy) && Math.abs(sy - itemYear) <= 1) return cand.id;
                  }
                  return undefined;
              }
              if (itemYear != null) {
                  const byYear = exactCandidates.find((c: any) => {
                      const cy = parseInt((c.release_date || c.first_air_date || '').slice(0, 4), 10);
                      return !isNaN(cy) && Math.abs(cy - itemYear) <= 1;
                  });
                  if (byYear) return byYear.id;
              }
              // Exact-title fallback must not let a franchise's older entry win:
              // "乱马1/2" matches the 1989 series and the 2024 remake alike, and
              // the wrong show's counts would corrupt the record. When the item
              // has a year, the candidate's first-air year has to be close to it
              // (±2 tolerates a later season's date on the item); without a year
              // the title match alone is accepted.
              const yearOk = (cand: any) => {
                  if (itemYear == null) return true;
                  const cy = parseInt((cand.release_date || cand.first_air_date || '').slice(0, 4), 10);
                  return !isNaN(cy) && Math.abs(cy - itemYear) <= 2;
              };
              const byTitle = exactCandidates.find((c: any) => yearOk(c));
              return byTitle ? byTitle.id : undefined;
          };
          for (const variant of attempts) {
              const id = await attemptResolve(variant);
              if (id != null) return id;
          }
          return undefined;
      };

      const authoritativeUpdates: UpdateCheckResult[] = [];
      const pendingForAI: MediaItem[] = [];
      for (const it of batch) {
          if (it.type === MediaType.TV_SERIES) {
              try {
                  // Direct hit when the id is known AND its TMDB name matches
                  // this item; otherwise resolve it (re-resolving stale wrong
                  // fuzzy matches from older builds).
                  let tmdbId: number | undefined = undefined;
                  let details: any = null;
                  if (it.tmdbId && it.tmdbMediaType === 'tv') {
                      const known = await getTMDBDetails(it.tmdbId, 'tv', tmdbLanguageForItem(it));
                      if (known && tmdbNameMatchesItem(known, it)) {
                          tmdbId = it.tmdbId;
                          details = known;
                      } else {
                          tmdbId = await resolveTmdbTvId(it);
                          if (tmdbId) {
                              details = await getTMDBDetails(tmdbId, 'tv', tmdbLanguageForItem(it));
                          }
                      }
                  } else {
                      tmdbId = await resolveTmdbTvId(it);
                      if (tmdbId) {
                          details = await getTMDBDetails(tmdbId, 'tv', tmdbLanguageForItem(it));
                      }
                  }
                  if (tmdbId && details) {
                      const result = buildTmdbUpdate(it.id, tmdbId, details);
                      if (result) {
                          // The confidence guard vets even the authoritative
                          // path: regressed progress or a partial airing-season
                          // count means the TMDB match is wrong, not the
                          // stored data, and the update is dropped.
                          const merged = buildUpdatePatch(it, result, true);
                          if (merged) {
                              authoritativeUpdates.push(merged);
                          }
                          continue;
                      }
                  }
              } catch {}
          }
          pendingForAI.push(it);
      }
      if (authoritativeUpdates.length > 0) {
          authoritativeUpdates.forEach(u => allUpdates.push(u));
      }
      if (pendingForAI.length === 0) {
          continue;
      }
      
      let context = "";
      let queryList = "";
      // Whether usable engine snippets exist — all-empty results must not
      // reach the prompt as "No results": tool-capable models read that as
      // "searching is pointless" and answer from stale memory instead of
      // calling their own search tool.
      let includeContext = false;

      // Native-search models fetch their own fresh results; only fall back to
      // engine-API snippets when the model cannot search on its own.
      const useEngineContext = enableSearch && !canUseNativeSearch();

      if (useEngineContext) {
          // Parallel search for the batch
          const searchPromises = pendingForAI.map(async (item) => {
              const typeTerm = isChinese ?
                  (item.type === MediaType.COMIC ? '漫画 最新话' : item.type === MediaType.BOOK ? '小说 最新章节' : '最新集 更新') :
                  (item.type === MediaType.COMIC ? 'latest chapter' : 'latest episode');
              const q = `"${item.title}" ${typeTerm}`;
              const snippets = await getSearchSnippets(q);
              return { title: item.title, snippets };
          });

          const results = await Promise.all(searchPromises);
          includeContext = results.some(r => !!r.snippets && r.snippets.trim().length > 0);
          if (includeContext) {
              context = results.map(r => `Work: ${r.title}\nSearch Results:\n${r.snippets || "No results"}\n---`).join('\n');
          }
          queryList = pendingForAI.map(item => {
              const y = (item.releaseDate || '').slice(0, 4);
              const hasY = !!y && /^\d{4}$/.test(y);
              return hasY ? `"${item.title}" (${y})` : `"${item.title}"`;
          }).join(', ');
      } else {
          queryList = pendingForAI.map(item => {
              const y = (item.releaseDate || '').slice(0, 4);
              const hasY = !!y && /^\d{4}$/.test(y);
              const typeStr = `(${item.type})`;
              return hasY ? `"${item.title}" (${y}) ${typeStr}` : `"${item.title}" ${typeStr}`;
          }).join(', ');
      }

      // Stored state for the old-vs-new comparison the AI must perform, and
      // Wikipedia excerpts as an extra citable source (series article leads
      // usually state the episode/chapter totals). Best-effort: a blocked or
      // offline Wikipedia simply contributes no context.
      const storedList = pendingForAI.map(item => {
          const stored = (item.latestUpdateInfo || '').trim();
          return isChinese
              ? `- "${item.title}": ${stored ? `已存进度 "${stored}"` : '暂无进度记录'}, 状态: ${item.isOngoing ? '连载中' : '已完结'}`
              : `- "${item.title}": ${stored ? `stored progress "${stored}"` : 'no stored progress'}, status: ${item.isOngoing ? 'ongoing' : 'ended'}`;
      }).join('\n');

      try {
          const wikiTexts = await Promise.all(pendingForAI.map(item => getWikiContext(item.title, tmdbLanguageForItem(item) === 'zh-CN' ? 'zh' : 'en')));
          const wikiContext = pendingForAI
              .map((item, i) => wikiTexts[i] ? `Wikipedia (${item.title}):\n${wikiTexts[i]}\n---` : '')
              .join('')
              .trim();
          if (wikiContext) {
              context = context ? `${context}\n${wikiContext}` : wikiContext;
              includeContext = true;
          }
      } catch {}

      // No verification channel at all (no engine snippets, no Wikipedia
      // content, model cannot search): any answer would be unverified memory,
      // and unverifiable results are never applied — skip the call entirely.
      if (!includeContext && !canUseNativeSearch()) {
          console.info("checkUpdates: no verifiable source for this batch (no engine snippets, no Wikipedia, no native search) — skipping AI call");
          continue;
      }

      let userPrompt = "";
      const today = new Date().toISOString().split('T')[0];
      if (isChinese) {
          userPrompt = `今天是 ${today}。请以此日期为基准检查作品的最新更新状态: ${queryList}。

          当前已存储的追踪状态（必须先与新检索结果对比）:
          ${storedList}

          ${includeContext ? `参考检索结果（含 Wikipedia 摘要）:\n${context}\n` : ''}

          请提供截至今天的最新一集/一章信息。
          返回一个包含以下对象的JSON数组:
          - title: 字符串 (完全匹配)
          - latestUpdateInfo: 字符串 (例如 "第4季 第8集" 或 "第1052章")
          - isOngoing: 布尔值 (如果仍在更新则为 true, 完结为 false)
          - verified: 布尔值 (仅当该条信息确实通过搜索工具或上述检索结果核实后才为 true；未经核实必须为 false)
          - totalEpisodes: 数字 (可选；仅当检索结果明确给出该作品当前季或全篇的总集数/总章数时才返回，严禁估算)
          - sourceUrl: 字符串 (可选；信息来源页面的真实链接，必须来自上述搜索结果，严禁编造)

          [注意]
          1. 如果有搜索结果，请优先依据搜索结果判断。
          2. 如果搜索结果显示已完结，isOngoing 应为 false。
          3. 如果你可以调用搜索工具，必须先实际调用工具检索，再依据检索结果回答；只有搜索工具不可用或检索失败时才退回内部知识。
          4. 保持 JSON 格式合法。
          5. 宁可保守，不要编造：无法确认的集数/章节请返回你确信的最近一条信息，不要臆造比已知更新的进度。
          6. 没有明确证据时不要把已完结作品改判为连载中；已放出大结局或最终季完结的作品 isOngoing 必须为 false。
          7. 将检索结果与已存进度逐条对比：只有检索确认存在更新的集数/章节时才返回新进度；无法确认时 latestUpdateInfo 必须原样返回已存进度，且 verified 为 false。
          8. 严禁返回比已存进度更旧的集数/章节；更旧的条目会被直接丢弃。
          9. verified 为 false 的条目不会被采纳，因此无法核实时宁可原样返回已存进度。
          `;
      } else {
          userPrompt = `Today is ${today}. Check the latest status as of this date for: ${queryList}.

          Currently stored tracking state (compare your findings against it first):
          ${storedList}

          ${includeContext ? `Reference sources (incl. Wikipedia excerpts):\n${context}\n` : ''}

          Provide the absolute latest episode/chapter as of today.
          Return a JSON array with objects containing:
          - title: string (exact match)
          - latestUpdateInfo: string (e.g. "Season 4 Episode 8" or "Chapter 1052")
          - isOngoing: boolean (true if still updating, false if ended)
          - verified: boolean (true ONLY if you actually confirmed this entry via your search tool or the reference sources above; otherwise false)
          - totalEpisodes: number (optional; only when the sources explicitly state the season/series total — never estimate it)
          - sourceUrl: string (optional; the real link of the source page — must come from the search results above, never invent one)

          [Note]
          1. Prioritize the provided search results.
          2. If results indicate ended, set isOngoing to false.
          3. If you have a search tool, you must actually call it and answer from its results; fall back to internal knowledge only when the tool is unavailable or fails.
          4. Return strict JSON.
          5. Be conservative: when you cannot verify the latest number, return the most recent entry you are confident about — never fabricate a newer episode/chapter than you know of.
          6. Never relabel an ended work as ongoing without solid evidence; a work whose series finale has aired must have isOngoing: false.
          7. Compare the sources with the stored progress item by item: only return newer progress when the sources confirm it; when unsure, return the stored progress verbatim with verified=false.
          8. Never return progress older than what is stored; older entries are discarded outright.
          9. Entries with verified=false are never applied, so when in doubt echo the stored progress.
          `;
      }

      const messages = [
        { role: "system", content: isChinese ? "你是一个媒体更新追踪助手。仅返回原始JSON数组。不要使用Markdown。" : "You are a media update tracker. Return ONLY raw JSON array. No markdown." },
        { role: "user", content: userPrompt }
      ];

      try {
          const text = await callAI(messages, 0.1, { reasoningEffort: useAIStore.getState().updateReasoning, engineCircuitScope: 'update' });
          if (text) {
              let jsonStr = "";
              const jsonArrayMatch = text.match(/\[\s*\{[\s\S]*\}\s*\]/);
              if (jsonArrayMatch) {
                  jsonStr = jsonArrayMatch[0];
              } else {
                  jsonStr = text.replace(/```json/g, '').replace(/```/g, '').trim();
              }
              
              if (jsonStr.startsWith('[') || jsonStr.startsWith('{')) {
                  let parsed: any[] = [];
                  try {
                      const raw = JSON.parse(jsonStr);
                      parsed = Array.isArray(raw) ? raw : [raw];
                  } catch (parseErr) {
                      // Try to salvage a truncated array up to the last '}'
                      const lastBracket = jsonStr.lastIndexOf('}');
                      if (lastBracket > 0) {
                          try {
                              const recovered = JSON.parse(jsonStr.substring(0, lastBracket + 1) + ']');
                              if (Array.isArray(recovered)) parsed = recovered;
                          } catch {}
                      }
                      if (parsed.length === 0) {
                          console.warn("Failed to parse AI update-check JSON", parseErr);
                      }
                  }
                  // Schema guard: only accept entries that resolve to a batch
                  // item, carry a usable update string, and were actually
                  // verified — an AI answer it could not check against search
                  // results or the supplied excerpts must never be applied.
                  for (const u of parsed) {
                      if (!u || typeof u !== 'object') continue;
                      if (u.verified !== true) continue;
                      const updateText = typeof u.latestUpdateInfo === 'string' ? u.latestUpdateInfo.trim() : '';
                      if (!updateText) continue;
                      let id = titleToId.get(String(u.title || '').toLowerCase());
                      if (!id) {
                          const n = normalize(String(u.title || ''));
                          id = titleNormMap.get(n);
                          if (!id) {
                              const candidates = pendingForAI.map(it => ({ id: it.id, score: similarity(n, normalize(it.title)) }));
                              candidates.sort((a, b) => b.score - a.score);
                              const best = candidates[0];
                              if (best && best.score >= 0.8) id = best.id;
                          }
                      }
                      if (id) {
                          const batchItem = batch.find(b => b.id === id);
                          if (!batchItem) continue;
                          const candidate: UpdateCandidate = {
                              id,
                              latestUpdateInfo: updateText,
                              isOngoing: u.isOngoing === true,
                              verified: true,
                              ...(typeof u.sourceUrl === 'string' && u.sourceUrl.trim() ? { sourceUrl: u.sourceUrl.trim() } : {}),
                              ...(typeof u.totalEpisodes === 'number' && Number.isFinite(u.totalEpisodes) && u.totalEpisodes > 0
                                  ? { totalEpisodes: u.totalEpisodes }
                                  : {})
                          };
                          const merged = buildUpdatePatch(batchItem, candidate, false);
                          if (merged) {
                              allUpdates.push(merged);
                          }
                      }
                  }
              }
          }
      } catch (e) {
          console.error("Batch update check failed", e);
      }
      
      // Small delay between batches to be nice to APIs
      if (enableSearch && i + BATCH_SIZE < items.length) {
          await new Promise(r => setTimeout(r, 1000));
      }
  }

  return allUpdates;
  } finally {
    updatesCheckInFlight = false;
  }
};

export const repairMediaItem = async (item: MediaItem): Promise<Partial<MediaItem> | null> => {
    const norm = (v?: string) => (v || '').trim();
    const isUnknownText = (v?: string) => {
        const s = norm(v);
        if (!s) return true;
        const low = s.toLowerCase();
        return low === 'unknown' || s === '未知' || low === 'n/a' || low === 'na' || s === '-';
    };
    const isFullDate = (v?: string) => /^\d{4}-\d{2}-\d{2}$/.test(norm(v));
    const wantsFullDate = item.type === MediaType.MOVIE || item.type === MediaType.TV_SERIES;

    // A runtime-dead poster (posterFailedAt) is as good as missing: the repair
    // callers (card refresh button, collection sweep) gate on that flag, so this
    // chain must actually re-fetch it — not bail out because the URL still
    // "looks" intact. Custom covers are user-owned and never repaired.
    const isPosterMissing = isBlockedPosterUrl(item.posterUrl)
        || (!item.customPosterUrl && !!item.posterFailedAt);
    const isDateMissing = wantsFullDate ? !isFullDate(item.releaseDate) : isUnknownText(item.releaseDate);
    const isDirectorMissing = isUnknownText(item.directorOrAuthor);
    const currentDesc = norm(item.description);
    const isDescShort = !isUnknownText(currentDesc) && currentDesc.length < 50;
    const isDescMissing = isUnknownText(currentDesc) || isDescShort;
    const isCastMissing = !item.cast || item.cast.length === 0;
    const titleSeasonNumber = item.type === MediaType.TV_SERIES
        ? (normalizeSearchQuery(item.title, MediaType.TV_SERIES).season ?? parseSeasonSuffix(item.title).season)
        : null;
    // Season-titled TV items need the season poster even when a show-level
    // poster is present: "Signal" and "Signal Part 2" have different artwork.
    const needsSeasonPoster = item.type === MediaType.TV_SERIES
        && titleSeasonNumber != null && !item.customPosterUrl;

    if (!isPosterMissing && !isDateMissing && !isDirectorMissing && !isDescMissing && !isCastMissing && !needsSeasonPoster) return null;

    let updates: Partial<MediaItem> = {};

    if (item.type === MediaType.MOVIE || item.type === MediaType.TV_SERIES) {
        try {
            const mapType: 'movie' | 'tv' =
                (item.tmdbMediaType === 'movie' || item.tmdbMediaType === 'tv')
                    ? item.tmdbMediaType
                    : (item.type === MediaType.TV_SERIES ? 'tv' : 'movie');

            let tmdbId = item.tmdbId;
            let tmdbMediaType: 'movie' | 'tv' = mapType;
            let seasonDetailsForItem: any = null;
            const itemLang = tmdbLanguageForItem(item);
            const targetYear = parseInt(norm(item.releaseDate).slice(0, 4), 10);

            if (!tmdbId || needsSeasonPoster) {
                if (mapType === 'tv') {
                    const nq = normalizeSearchQuery(item.title, MediaType.TV_SERIES);
                    const parsedSeason = parseSeasonSuffix(item.title);
                    const base = nq.base || parsedSeason.base || item.title;
                    const season = nq.season ?? parsedSeason.season;
                    const qualifier = { languages: nq.qualifierLanguages, countries: nq.qualifierCountries };
                    const candidates = await searchTMDB(base, 'tv', itemLang);
                    const bn = normalizeTmdbTitleKey(base);
                    const exactsAll = candidates.filter((c: any) => typeof c?.id === 'number'
                        && [c.name, c.title, c.original_name, c.original_title].some((v: any) => normalizeTmdbTitleKey(v) === bn));
                    const exacts = exactsAll.filter((c: any) => tmdbMatchesQualifier(c, qualifier));
                    const qualifierActive = (qualifier.languages?.length || 0) > 0 || (qualifier.countries?.length || 0) > 0;
                    let best: any = undefined;
                    if (season != null) {
                        const seasonPool = exacts.length > 0
                            ? exacts
                            : (qualifierActive && exactsAll.length > 0 ? [] : candidates.slice(0, 3));
                        for (const cand of seasonPool) {
                            const sd = await getTMDBSeasonDetails(cand.id, season, itemLang);
                            if (!sd) continue;
                            const hasData = !!(sd.name || sd.air_date || sd.poster_path || typeof sd.episode_count === 'number');
                            if (!hasData) continue;
                            const sy = parseInt(String(sd.air_date || '').slice(0, 4), 10);
                            if (!isNaN(targetYear) && !isNaN(sy) && Math.abs(sy - targetYear) > 1) continue;
                            best = cand;
                            seasonDetailsForItem = sd;
                            break;
                        }
                    }
                    if (!best) {
                        const pool = exacts.length > 0 ? exacts : (qualifierActive && exactsAll.length > 0 ? [] : candidates);
                        best = (!isNaN(targetYear) ? pool.find((c: any) => {
                            const cy = parseInt(String(c.first_air_date || c.release_date || '').slice(0, 4), 10);
                            return !isNaN(cy) && Math.abs(cy - targetYear) <= 1;
                        }) : undefined) || (exacts.length === 1 ? exacts[0] : undefined);
                    }
                    if (best && typeof best.id === 'number') {
                        tmdbId = best.id;
                        tmdbMediaType = 'tv';
                    }
                } else {
                    const base = normalizeSearchQuery(item.title, item.type).base || item.title;
                    const candidates = await searchTMDB(base, 'movie', itemLang);
                    const bn = normalizeTmdbTitleKey(base);
                    const exacts = candidates.filter((c: any) => typeof c?.id === 'number'
                        && [c.title, c.original_title].some((v: any) => normalizeTmdbTitleKey(v) === bn));
                    const pool = exacts.length > 0 ? exacts : candidates;
                    const best = (!isNaN(targetYear) ? pool.find((c: any) => {
                        const cy = parseInt(String(c.release_date || '').slice(0, 4), 10);
                        return !isNaN(cy) && Math.abs(cy - targetYear) <= 1;
                    }) : undefined) || exacts[0];
                    if (best && typeof best.id === 'number') {
                        tmdbId = best.id;
                        tmdbMediaType = 'movie';
                    }
                }
            }

            if (tmdbId) {
                // Repair in the language the item was found in (contentLang),
                // not the current UI language — a saved English item stays
                // English through repairs.
                let details = await getTMDBDetails(tmdbId, tmdbMediaType, itemLang);
                if (details && isUnknownText(details.overview)) {
                    const alt = await getTMDBDetails(tmdbId, tmdbMediaType, itemLang === 'zh-CN' ? 'en-US' : 'zh-CN');
                    if (alt && !isUnknownText(alt.overview)) details = { ...details, overview: alt.overview };
                }
                if (details) {
                    updates.tmdbId = tmdbId;
                    updates.tmdbMediaType = tmdbMediaType;

                    const rel = norm(details.release_date || details.first_air_date);
                    if (rel && (!isFullDate(item.releaseDate) || isUnknownText(item.releaseDate))) {
                        updates.releaseDate = rel;
                    }

                    if (isUnknownText(item.directorOrAuthor)) {
                        if (tmdbMediaType === 'movie') {
                            const crew = Array.isArray(details.credits?.crew) ? details.credits.crew : [];
                            const directors = crew
                                .filter((c: any) => c && c.name && (c.job === 'Director' || String(c.job || '').toLowerCase().includes('director')))
                                .map((c: any) => String(c.name));
                            if (directors.length > 0) updates.directorOrAuthor = directors.slice(0, 2).join(' / ');
                        } else {
                            const createdBy = Array.isArray(details.created_by) ? details.created_by : [];
                            const creators = createdBy.filter((c: any) => c && c.name).map((c: any) => String(c.name));
                            if (creators.length > 0) updates.directorOrAuthor = creators.slice(0, 2).join(' / ');
                            else {
                                const crew = Array.isArray(details.credits?.crew) ? details.credits.crew : [];
                                const directors = crew
                                    .filter((c: any) => c && c.name && String(c.job || '').toLowerCase().includes('director'))
                                    .map((c: any) => String(c.name));
                                if (directors.length > 0) updates.directorOrAuthor = directors.slice(0, 2).join(' / ');
                            }
                        }
                    }

                    const overview = norm(details.overview);
                    if (overview && (isUnknownText(item.description) || currentDesc.length < 60)) {
                        updates.description = overview;
                    }

                    if (!item.cast || item.cast.length === 0) {
                        const cast = Array.isArray(details.credits?.cast) ? details.credits.cast : [];
                        const names = cast.filter((c: any) => c && c.name).map((c: any) => String(c.name)).slice(0, 5);
                        if (names.length > 0) updates.cast = names;
                    }

                    if (isPosterMissing || needsSeasonPoster) {
                        const posterCandidates: string[] = [];
                        if (tmdbMediaType === 'tv') {
                            const seasonNumber = titleSeasonNumber ?? (() => {
                                const nq = normalizeSearchQuery(item.title, MediaType.TV_SERIES);
                                return nq.season ?? parseSeasonSuffix(item.title).season;
                            })();
                            let sd = seasonDetailsForItem;
                            if (!sd && seasonNumber != null) {
                                try { sd = await getTMDBSeasonDetails(tmdbId, seasonNumber, itemLang); } catch {}
                            }
                            const seasonPoster = getTMDBPosterUrl(sd?.poster_path || null) || undefined;
                            if (seasonPoster) posterCandidates.push(seasonPoster);
                        }
                        if (isPosterMissing || !needsSeasonPoster) {
                            const showPoster = getTMDBPosterUrl(details.poster_path) || undefined;
                            if (showPoster) posterCandidates.push(showPoster);
                        }
                        for (const poster of posterCandidates) {
                            if (await checkImage(poster)) {
                                if (isPosterMissing || poster !== item.posterUrl) {
                                    updates.posterUrl = poster;
                                }
                                break;
                            }
                        }
                    }
                }
            }
        } catch {}
    }

    // Engine image search is the fallback, not the primary: it is how
    // hotlink-protected scrapes (e.g. doubanio) got saved in the first place,
    // while a TMDB hit is a stable CDN URL. Only pay for a search when TMDB
    // could not supply a poster.
    if (isPosterMissing && !updates.posterUrl) {
        const year = !isUnknownText(item.releaseDate) ? item.releaseDate.split('-')[0] : '';
        const { picked } = await fetchPosterFromSearch(item.title, year, item.type);
        if (picked && !isPlaceholderPosterUrl(picked) && await checkImage(picked)) {
            updates.posterUrl = picked;
        }
    }

    const effective = { ...item, ...updates } as MediaItem;

    const shouldSearch =
        (wantsFullDate ? !isFullDate(effective.releaseDate) : isUnknownText(effective.releaseDate)) ||
        isUnknownText(effective.directorOrAuthor) ||
        isUnknownText(effective.description) ||
        (norm(effective.description).length > 0 && norm(effective.description).length < 50) ||
        (!effective.cast || effective.cast.length === 0) ||
        (isPosterMissing && !updates.posterUrl);

    if (shouldSearch) {
        try {
            const results = await searchMedia(item.title, item.type);
            const exact = results.find(r => r.title.toLowerCase() === item.title.toLowerCase());
            const match = exact || results[0];
            if (match) {
                if ((wantsFullDate ? !isFullDate(effective.releaseDate) : isUnknownText(effective.releaseDate)) && !isUnknownText(match.releaseDate)) {
                    updates.releaseDate = match.releaseDate;
                }
                if ((isPosterMissing && !updates.posterUrl) && match.posterUrl && !isPlaceholderPosterUrl(match.posterUrl)
                    && await checkImage(match.posterUrl)) {
                    updates.posterUrl = match.posterUrl;
                }
                if (isUnknownText(effective.directorOrAuthor) && !isUnknownText(match.directorOrAuthor)) {
                    updates.directorOrAuthor = match.directorOrAuthor;
                }
                if ((isUnknownText(effective.description) || norm(effective.description).length < 60) && !isUnknownText(match.description)) {
                    updates.description = match.description;
                }
                if ((!effective.cast || effective.cast.length === 0) && match.cast && match.cast.length > 0) {
                    updates.cast = match.cast;
                }
            }
        } catch {}
    }

    // A repaired poster also clears the runtime load-failure flag, so the
    // item leaves the repair sweeps until its image breaks again.
    if (updates.posterUrl) updates.posterFailedAt = undefined;

    return Object.keys(updates).length > 0 ? updates : null;
};



// New Helper: Fetch Poster from Search
export const fetchPosterFromSearch = async (title: string, year: string, type: string = 'movie'): Promise<PosterSearchResult> => {
    const {
        enableSearch,
        searchProvider,
        getDecryptedApiKey,
        getDecryptedVertexKey,
        vertexSearchProject,
        vertexSearchEngine,
        vertexSearchLocation,
        getDecryptedSerperKey,
        getDecryptedYandexKey,
        yandexSearchLogin
    } = useAIStore.getState();
    const normalizeProvider = (sp: any): string => {
        const v = String(sp || '').toLowerCase();
        if (v === 'google') return 'vertex'; // legacy: Custom Search → Vertex AI Search
        return (v === 'vertex' || v === 'serper' || v === 'yandex' || v === 'deepseek') ? v : 'duckduckgo';
    };
    const yearToken = (() => {
        const y = String(year || '').trim().slice(0, 4);
        return /^\d{4}$/.test(y) ? y : '';
    })();
    const cacheKey = makePosterCacheKey(title, yearToken, type);
    const cachedPreferred = getPreferredPoster(cacheKey);
    const cachedCandidates = getPosterCandidates(cacheKey);
    if (cachedPreferred && await checkImage(cachedPreferred)) return { picked: cachedPreferred, candidates: cachedCandidates.length > 0 ? cachedCandidates : [cachedPreferred] };
    if (cachedCandidates.length > 0) {
        for (const url of cachedCandidates) {
            if (url && await checkImage(url)) { setPreferredPoster(cacheKey, url); return { picked: url, candidates: cachedCandidates }; }
        }
    }

    // Bilibili video search: Douyin-native short dramas (AI漫剧 etc.) are
    // routinely mirrored there under the same title, often by the original
    // creator, and the cover is available without an API key or login. This is
    // the keyless source for titles TMDB/Douban/OMDb don't index.
    const tryBilibiliCover = async (searchTitle: string): Promise<string | undefined> => {
        if (!isTauriEnv) return undefined;
        const kindLc = String(type || '').toLowerCase();
        // Short dramas and "Other" (games, audio dramas, art books) both have
        // strong Bilibili coverage; title matching in the backend keeps
        // unrelated uploads out.
        if (!/short\s*drama|短剧|^short$|^other$/.test(kindLc)) return undefined;
        if (detectQueryLang(searchTitle) !== 'zh') return undefined;
        try {
            const t0 = performance.now();
            const outB = await invoke<string>('bilibili_cover', { title: searchTitle, kind: kindLc });
            try {
                useAIStore.getState().appendLog({
                    id: uuidv4(),
                    ts: Date.now(),
                    channel: 'search',
                    provider: 'bilibili',
                    query: searchTitle,
                    request: { title: searchTitle, kind: kindLc },
                    response: outB,
                    durationMs: Math.round(performance.now() - t0),
                    searchType: 'image'
                });
            } catch {}
            const v = JSON.parse(outB || '{}');
            if (v?.ok && v?.image && await checkImage(v.image)) return v.image;
        } catch {}
        return undefined;
    };

    if (!enableSearch) {
        const biliOffline = await tryBilibiliCover(title);
        if (biliOffline) {
            setPreferredPoster(cacheKey, biliOffline);
            updatePosterCandidates(cacheKey, [biliOffline], biliOffline);
            return { picked: biliOffline, candidates: [biliOffline] };
        }
        const omdb = await fetchPosterFromOMDB(title, year);
        if (omdb) {
            setPreferredPoster(cacheKey, omdb);
            updatePosterCandidates(cacheKey, [omdb], omdb);
            return { picked: omdb, candidates: [omdb] };
        }
        // OMDb is English-first: a Chinese title gets one retry in English.
        const enTitleOffline = await translateTitleToEnglish(title);
        if (enTitleOffline) {
            const omdbEn = await fetchPosterFromOMDB(enTitleOffline, year);
            if (omdbEn) {
                setPreferredPoster(cacheKey, omdbEn);
                updatePosterCandidates(cacheKey, [omdbEn], omdbEn);
                return { picked: omdbEn, candidates: [omdbEn] };
            }
        }
        return { candidates: cachedCandidates };
    }

    // API-direct sources first: a structured API response naming the poster
    // (TMDB / Douban / OMDb / Wikipedia) is far higher confidence than scoring
    // engine results — the engine search below only runs when all of them miss.
    const tryApiSources = async (searchTitle: string, wikiEn: boolean = false): Promise<string | undefined> => {
        // 1. TMDB: structured poster_path for the matched movie/series.
        const tmdb = await fetchPosterFromTMDB(searchTitle, yearToken, type);
        if (tmdb) return tmdb;
        // 2. Douban covers (Tauri backend; strong for zh titles, covers all types).
        // Douban artwork is always Chinese-sourced, so skip it for non-Chinese
        // titles — the gate follows the searched title, not the UI language,
        // so an English search under a Chinese UI doesn't get a Chinese poster.
        if (isTauriEnv && detectQueryLang(searchTitle) === 'zh') {
            try {
                const kind = String(type || '').toLowerCase();
                const t0 = performance.now();
                const outD = await invoke<string>("douban_cover", { title: searchTitle, kind });
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'search',
                        provider: 'douban',
                        query: searchTitle,
                        request: { title: searchTitle, kind },
                        response: outD,
                        durationMs: Math.round(performance.now() - t0),
                        searchType: 'image'
                    });
                } catch {}
                const v = JSON.parse(outD || '{}');
                if (v?.image && await checkImage(v.image)) return v.image;
            } catch {}
        }
        // 2a. Bilibili covers for short dramas (see tryBilibiliCover).
        const bili = await tryBilibiliCover(searchTitle);
        if (bili) return bili;
        // 2b. iTunes album art (music; keyless, global coverage). For Latin
        // titles it leads — Bangumi's Western album matching is loose; CJK
        // titles try Bangumi first instead (block 2d below).
        const kindLc = String(type || '').toLowerCase();
        const titleIsZh = detectQueryLang(searchTitle) === 'zh';
        const tryItunes = async (): Promise<string | undefined> => {
            try {
                const res = await fetchWithTimeout(`https://itunes.apple.com/search?term=${encodeURIComponent(searchTitle)}&entity=album&limit=3`, { timeoutMs: 8000 });
                if (res.ok) {
                    const data = await res.json();
                    const hit = Array.isArray(data?.results) ? data.results.find((r: any) => r?.artworkUrl100) : null;
                    if (hit) {
                        const art = normalizeImageUrl(String(hit.artworkUrl100).replace('100x100bb', '600x600bb'));
                        if (art && await checkImage(art)) return art;
                    }
                }
            } catch {}
            return undefined;
        };
        if (kindLc === 'music' && !titleIsZh) {
            const art = await tryItunes();
            if (art) return art;
        }
        // 2c. Bangumi covers (books/comics/music/anime-adjacent series; keyless,
        // strong for CJK — OMDb/TMDB are English-first and mostly miss these).
        // "Other" also lives here: games, audio dramas and art books are Bangumi
        // subjects even though they have no TMDB/OMDb entry.
        if (kindLc === 'book' || kindLc === 'comic' || kindLc === 'music' || kindLc === 'tv series' || kindLc === 'other') {
            try {
                const bType = kindLc === 'comic' ? 1 : kindLc === 'music' ? 3 : kindLc === 'book' ? 1 : kindLc === 'other' ? undefined : 2;
                const bg = await searchBangumi(searchTitle, bType);
                const normKey = (v: any) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
                const qk = normKey(searchTitle);
                const titleMatches = (x: any) => {
                    if (kindLc !== 'other') return true;
                    return [x?.name_cn, x?.name].some((n: any) => {
                        const k = normKey(n);
                        return !!k && (k === qk || k.includes(qk) || (qk.includes(k) && k.length >= 2));
                    });
                };
                const hit = Array.isArray(bg)
                    ? bg.find((x: any) => (x?.images?.large || x?.images?.common) && titleMatches(x))
                    : null;
                const cov = hit ? normalizeImageUrl(String(hit.images.large || hit.images.common || '').replace(/^http:\/\//i, 'https://')) : undefined;
                if (cov && await checkImage(cov)) return cov;
            } catch {}
        }
        // 2c2. iTunes audiobook art for "Other" (audiobooks / audio dramas).
        // Bangumi covers some of these, but Apple's catalog is stronger for
        // Western audiobooks; title matching keeps unrelated hits out.
        if (kindLc === 'other') {
            try {
                const res = await fetchWithTimeout(`https://itunes.apple.com/search?term=${encodeURIComponent(searchTitle)}&entity=audiobook&limit=5`, { timeoutMs: 8000 });
                if (res.ok) {
                    const data = await res.json();
                    const normKey = (v: any) => String(v || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
                    const qk = normKey(searchTitle);
                    const hit = Array.isArray(data?.results)
                        ? data.results.find((r: any) => {
                            if (!r?.artworkUrl100) return false;
                            const k = normKey(r.collectionName || r.trackName);
                            return !!k && (k === qk || k.includes(qk) || (qk.includes(k) && k.length >= 2));
                        })
                        : null;
                    if (hit) {
                        const art = normalizeImageUrl(String(hit.artworkUrl100).replace('100x100bb', '600x600bb'));
                        if (art && await checkImage(art)) return art;
                    }
                }
            } catch {}
        }
        // 2d. iTunes for CJK music titles that Bangumi missed.
        if (kindLc === 'music' && titleIsZh) {
            const art = await tryItunes();
            if (art) return art;
        }
        // 3. OMDb (movies/series; English-first — the cross-language retry
        // below gives Chinese titles a second chance through it).
        const omdb = await fetchPosterFromOMDB(searchTitle, year);
        if (omdb) return omdb;
        // 4. Wikipedia page image (API; Tauri command or REST). Try the
        // searched title's language first, then the other one — per-season
        // articles for western shows usually exist only on en.wikipedia.
        try {
            const firstZh = wikiEn ? false : detectQueryLang(searchTitle) === 'zh';
            for (const langZh of [firstZh, !firstZh]) {
                if (isTauriEnv) {
                    const jsonStr = await invoke<string>('wiki_pageimages', { title: searchTitle, lang_zh: langZh });
                    const data = JSON.parse(jsonStr);
                    if (data?.query?.pages) {
                        const pages = Object.values(data.query.pages);
                        if (pages.length > 0) {
                            const p: any = pages[0];
                            const img = p?.thumbnail?.source || p?.original?.source;
                            if (!p?.missing && typeof img === 'string' && img.length > 0 && await checkImage(img)) return img;
                        }
                    }
                } else {
                    const api = langZh ? 'https://zh.wikipedia.org/w/api.php' : 'https://en.wikipedia.org/w/api.php';
                    const res = await fetchWithTimeout(`${api}?action=query&prop=pageimages&piprop=thumbnail|original&pithumbsize=1024&format=json&origin=*&titles=${encodeURIComponent(searchTitle)}`, { timeoutMs: 8000 });
                    if (res.ok) {
                        const data = await res.json();
                        if (data?.query?.pages) {
                            const pages = Object.values(data.query.pages);
                            if (pages.length > 0) {
                                const p: any = pages[0];
                                const img = p?.thumbnail?.source || p?.original?.source;
                                if (!p?.missing && typeof img === 'string' && img.length > 0 && await checkImage(img)) return img;
                            }
                        }
                    }
                }
            }
        } catch {}
        // 4b. Google Books covers (books; keyless, en+zh — the tail Bangumi
        // misses for Western titles).
        if (kindLc === 'book') {
            try {
                const res = await fetchWithTimeout(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(searchTitle)}&maxResults=3`, { timeoutMs: 8000 });
                if (res.ok) {
                    const data = await res.json();
                    const hit = Array.isArray(data?.items) ? data.items.find((i: any) => i?.volumeInfo?.imageLinks) : null;
                    const thumb = hit?.volumeInfo?.imageLinks?.thumbnail || hit?.volumeInfo?.imageLinks?.smallThumbnail;
                    if (thumb) {
                        const cov = normalizeImageUrl(String(thumb).replace(/^http:\/\//i, 'https://').replace(/zoom=\d/, 'zoom=2'));
                        if (cov && await checkImage(cov)) return cov;
                    }
                }
            } catch {}
        }
        return undefined;
    };

    const apiPicked = await tryApiSources(title);
    if (apiPicked) {
        setPreferredPoster(cacheKey, apiPicked);
        updatePosterCandidates(cacheKey, [apiPicked], apiPicked);
        return { picked: apiPicked, candidates: [apiPicked] };
    }

    // Cross-language retry: OMDb/TMDB/Wikipedia are English-first — when a
    // Chinese title missed every API source, run the whole chain once more
    // with the English title (Wikipedia flips to en in this pass).
    // Short dramas don't benefit from this (and the AI translation round-trip
    // would cost a call per card), so skip it for them.
    const enTitle = /short\s*drama|短剧/.test(String(type || '').toLowerCase())
        ? undefined
        : await translateTitleToEnglish(title);
    if (enTitle) {
        const retryPicked = await tryApiSources(enTitle, true);
        if (retryPicked) {
            setPreferredPoster(cacheKey, retryPicked);
            updatePosterCandidates(cacheKey, [retryPicked], retryPicked);
            return { picked: retryPicked, candidates: [retryPicked] };
        }
    }

    // Yandex stays API-only for posters (its XML API has no image search and
    // its text results never carried poster pages well).
    if (searchProvider === 'yandex') return { candidates: [] };

    // Construct a more specific query — localized terms follow the searched
    // title's language, not the UI language.
    const isChinese = detectQueryLang(title) === 'zh';
    const typeLc = String(type || '').toLowerCase();
    const isShortDramaType = /short\s*drama|短剧/.test(typeLc);
    const isOtherType = typeLc === 'other' || typeLc === '其他';
    let query = "";

    if (isChinese) {
        // Localized query for better results with Chinese titles
        // Simplified queries to reduce latency and noise
        let typeTerm = "海报 竖版";
        switch(type.toLowerCase()) {
            case 'movie': case '电影': typeTerm = "电影海报 竖版"; break;
            case 'tv series': case '电视剧': typeTerm = "电视剧海报 竖版"; break;
            case 'book': case '书籍': typeTerm = "书封面"; break;
            case 'comic': case '漫画': typeTerm = "漫画封面"; break;
            case 'music': case '音乐': typeTerm = "专辑封面"; break;
            case 'short drama': case '短剧': typeTerm = "短剧海报 竖版"; break;
        }
        query = `${title} ${yearToken ? `${yearToken} ` : ''}${typeTerm}`;
    } else {
        query = `"${title}" ${yearToken ? `${yearToken} ` : ''}${type} poster`;
    }

    // Image-search query variants. Short dramas live on Douyin/Kuaishou/
    // Hongguo etc. with little text indexing, so try "短剧 海报", plain
    // "海报" and "封面"; "Other" works (games, audio dramas, art books) have
    // no single authoritative source, so generic cover/poster wording is used.
    const imageQueryVariants = (() => {
        const yearPart = yearToken ? `${yearToken} ` : '';
        const raw = title.trim();
        let variants: string[];
        if (isChinese) {
            if (isShortDramaType) {
                variants = [`${raw} ${yearPart}短剧 海报`, `${raw} ${yearPart}海报`, `${raw} ${yearPart}封面`];
            } else if (isOtherType) {
                variants = [`${raw} ${yearPart}封面`, `${raw} ${yearPart}海报`, `${raw} ${yearPart}图片`];
            } else {
                variants = [query];
            }
        } else if (isShortDramaType) {
            variants = [`"${raw}" short drama poster`, `"${raw}" poster`, query];
        } else if (isOtherType) {
            variants = [`"${raw}" cover`, `"${raw}" poster`, query];
        } else {
            variants = [query];
        }
        return Array.from(new Set(variants.filter(Boolean))).slice(0, 3);
    })();

    // ...

    try {
        const posterDomains = (() => {
            const s = useAIStore.getState();
            const arr = (s as any)?.authoritativeDomains?.poster;
            if (Array.isArray(arr) && arr.length > 0) return arr;
            return ['moviepostersgallery.com', 'impawards.com', 'goldposter.com'];
        })();
        // Site-restricted poster queries (`X 海报 site:poster-site`) returned
        // empty results in every logged production session — drop them and
        // keep only the generic query; posterDomains still score result links
        // below.
        const queryVariants = [query];

        const normalizeHost = (u: string): string => {
            try {
                return new URL(u).hostname.toLowerCase().replace(/^www\./, '');
            } catch {
                const s = String(u || '').toLowerCase();
                const m = s.match(/^https?:\/\/([^\/?#]+)/);
                if (m && m[1]) return m[1].replace(/^www\./, '');
                return s.replace(/^www\./, '').split('/')[0];
            }
        };
        const isImageUrl = (u: string) => {
            const normalized = normalizeImageUrl(u);
            if (!normalized) return false;
            return /\.(jpg|jpeg|png|webp|gif)(\?.*)?$/i.test(normalized);
        };
        const isStrictPosterDetailLink = (u: string): boolean => {
            const host = normalizeHost(u);
            if (!host) return false;
            if (u.toLowerCase().includes('douban.com/subject/')) return true;
            // Per-season Wikipedia articles (e.g. "The Simpsons season 38")
            // expose their poster as og:image — they are detail pages too.
            if (host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) return true;
            return posterDomains.some(d => {
                const dom = String(d || '').toLowerCase().replace(/^www\./, '').split('/')[0];
                return host === dom || host.endsWith(`.${dom}`) || u.toLowerCase().includes(dom);
            });
        };
        const isPosterDetailLink = (u: string): boolean => {
            if (isStrictPosterDetailLink(u)) return true;
            const host = normalizeHost(u);
            if (!host) return false;
            // Chinese short dramas and "Other" works (games, audio dramas) are
            // discussed on platform/encyclopedia pages whose og:image is the
            // only poster-sized image. These are content pages, not nav/search
            // pages (filtered below), and this path only runs after every
            // direct image source missed.
            const mediaPageHosts = [
                'douyin.com', 'iesdouyin.com', 'bilibili.com', 'kuaishou.com',
                'baike.baidu.com', 'v.qq.com', 'iqiyi.com', 'youku.com', 'mgtv.com',
                'bangumi.tv', 'bgm.tv', 'douban.com'
            ];
            return mediaPageHosts.some(d => host === d || host.endsWith(`.${d}`));
        };

        const hasBannedImageKeyword = (value: string) => {
            const s = String(value || '').toLowerCase();
            return /(^|[\/_\-])(social|logo|site|default)([\/_\-]|$)/.test(s);
        };
        const pickFromResults = async (arr: any[], opts: { requireTitleMatch?: boolean } = {}): Promise<{ picked?: string; candidates: string[] }> => {
            if (!Array.isArray(arr) || arr.length === 0) return { candidates: [] };
            const norm = (v: any) => String(v ?? '').toLowerCase().trim();
            const normalizeMatch = (v: any) => norm(v).replace(/[^\p{L}\p{N}]+/gu, '');
            const hasChinese = (v: any) => /[\u4e00-\u9fff]/.test(String(v || ''));
            const tokenizeLatin = (v: any) => {
                const stop = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'movie', 'film', 'tv', 'series', 'poster', 'cover']);
                return norm(v)
                    .split(/[^a-z0-9]+/g)
                    .filter(x => x.length > 1 && !stop.has(x));
            };
            const qTitle = String(title || '');
            const qNorm = normalizeMatch(qTitle);
            const qTokens = tokenizeLatin(qTitle);
            const qHasChinese = hasChinese(qTitle);
            const scoreDomain = (u: string) => {
                const url = u.toLowerCase();
                if (url.includes('image.tmdb.org') || url.includes('themoviedb.org')) return 100;
                if (url.includes('doubanio.com') || url.includes('douban.com')) return 90;
                if (url.includes('wikimedia.org') || url.includes('wikipedia.org')) return 85;
                if (url.includes('goldposter.com')) return 82;
                if (url.includes('impawards.com')) return 80;
                if (url.includes('moviepostersgallery.com')) return 55;
                if (url.includes('imdb.com')) return 78;
                if (url.includes('pinterest.com')) return 40;
                // Chinese short-drama platforms: a direct artwork CDN is a
                // strong signal even though the page itself may be a video.
                if (url.includes('douyinpic.com') || url.includes('douyinvod.com') || url.includes('bytedance.com')) return 85;
                if (url.includes('hdslb.com') || url.includes('biliimg.com')) return 82;
                if (url.includes('kwimgs.com') || url.includes('kuaishou.com')) return 80;
                if (url.includes('qpic.cn') || url.includes('gtimg.com')) return 80;
                if (url.includes('iqiyipic.com')) return 80;
                if (url.includes('ykimg.com') || url.includes('youku.com')) return 80;
                if (url.includes('hitv.com') || url.includes('mgtv.com')) return 80;
                return 50;
            };
            const scoreSizeHint = (u: string) => {
                const url = u.toLowerCase();
                if (url.includes('image.tmdb.org/t/p/original')) return 60;
                if (url.includes('/t/p/w780')) return 40;
                if (url.includes('/t/p/w500')) return 25;
                if (url.includes('doubanio.com') && (url.includes('/l/') || url.includes('large'))) return 35;
                const wm = url.match(/\/(\d{3,5})px\-/);
                if (url.includes('wikimedia.org') && wm) {
                    const n = parseInt(wm[1], 10);
                    if (!isNaN(n) && n >= 1080) return 45;
                }
                const am = url.match(/UY(\d{3,4})/i);
                if (url.includes('m.media-amazon.com') && am) {
                    const n = parseInt(am[1], 10);
                    if (!isNaN(n) && n >= 1080) return 40;
                }
                return 0;
            };
            const scoreMatch = (r: any) => {
                let score = 0;
                const rt = String(r?.title || r?.snippet || '').trim();
                const pr = processSearchResult(rt || '', r?.snippet || '');
                const tRaw = pr?.title || rt || '';
                const tNorm = normalizeMatch(tRaw);
                if (tNorm && qNorm) {
                    if (tNorm === qNorm) score += 70;
                    else if (tNorm.startsWith(qNorm) || qNorm.startsWith(tNorm)) score += 45;
                    else if (tNorm.includes(qNorm) || qNorm.includes(tNorm)) score += 25;
                }
                if (!qHasChinese && qTokens.length > 0) {
                    const tTokens = tokenizeLatin(tRaw);
                    if (tTokens.length > 0) {
                        const inter = tTokens.filter(t => qTokens.includes(t));
                        const ratio = inter.length / Math.max(1, qTokens.length);
                        if (ratio >= 0.7) score += 25;
                        else if (ratio >= 0.45) score += 15;
                    }
                }
                if (yearToken) {
                    if (pr?.year && pr.year === yearToken) score += 15;
                    else if (pr?.year && pr.year !== yearToken) score -= 10;
                }
                const combined = `${r?.image || ''} ${r?.link || ''} ${r?.title || ''}`.toLowerCase();
                if (/soundtrack|ost|logo|icon|wallpaper|banner|background|album|cd/.test(combined)) score -= 25;
                if (hasBannedImageKeyword(combined)) score -= 40;
                if (/原声|配乐|壁纸|图标|徽标|专辑/.test(combined)) score -= 25;
                return score;
            };

            const candidates = arr
                .flatMap((r: any) => {
                    const match = scoreMatch(r);
                    // Keyless engines (Bing) can return completely unrelated
                    // images for obscure titles; without a title/snippet
                    // connection the result is more likely wrong than useful.
                    if (opts.requireTitleMatch && match <= 0) return [];
                    const out: Array<{ url: string; score: number }> = [];
                    if (typeof r?.image === 'string') out.push({ url: r.image, score: match });
                    const l = r?.link;
                    if (typeof l === 'string' && isImageUrl(l)) out.push({ url: l, score: match });
                    return out;
                })
                .filter((u: any) => typeof u?.url === 'string')
                .filter((u: { url: string }) => {
                    const url = u.url.toLowerCase();
                    if (url.includes('instagram.com') || url.includes('facebook.com') || url.includes('twitter.com') || url.includes('x.com')) return false;
                    if (url.includes('tiktok.com/api/img')) return false;
                    if (url.includes('m.media-amazon.com')) return false;
                    if (url.includes('i.ebayimg.com') || url.includes('ebayimg.com')) return false;
                    if (hasBannedImageKeyword(url)) return false;
                    return true;
                })
                .map((u: { url: string; score: number }) => ({
                    url: u.url,
                    score: u.score + scoreDomain(u.url) + scoreSizeHint(u.url)
                }))
                .sort((a: { url: string; score: number }, b: { url: string; score: number }) => b.score - a.score);

            if (candidates.length === 0) return { candidates: [] };

            const seen = new Set<string>();
            const ordered = candidates
                .map(c => normalizeImageUrl(c.url))
                .filter((u): u is string => !!u);
            const uniqueOrdered = ordered.filter(u => {
                if (seen.has(u)) return false;
                seen.add(u);
                return true;
            });
            for (const url of uniqueOrdered) {
                if (url && await checkImage(url)) return { picked: url, candidates: uniqueOrdered };
            }
            return { candidates: uniqueOrdered };
        };

        const tryPickOgImageFromPages = async (arr: any[], allowMediaPages = false): Promise<string | undefined> => {
            if (!isTauriEnv) return undefined;
            if (!Array.isArray(arr) || arr.length === 0) return undefined;
            const isContentPage = (l: string) => {
                try {
                    const u = new URL(l);
                    const p = u.pathname.toLowerCase();
                    // Search/home pages expose the site logo as og:image, not
                    // the work's poster.
                    if (!p || p === '/' || p.includes('/search')) return false;
                    return true;
                } catch {
                    return false;
                }
            };
            const pages = Array.from(new Set(
                arr
                    .map((r: any) => r?.link)
                    .filter((l: any) => typeof l === 'string')
                    .filter((l: string) => !isImageUrl(l))
                    .filter((l: string) => isContentPage(l))
                    .filter((l: string) => allowMediaPages ? isPosterDetailLink(l) : isStrictPosterDetailLink(l))
                    .slice(0, 3)
            ));

            for (const pageUrl of pages) {
                try {
                    const t0 = performance.now();
                    const out = await invoke<string>('fetch_og_image', { url: pageUrl });
                    try {
                        useAIStore.getState().appendLog({
                            id: uuidv4(),
                            ts: Date.now(),
                            channel: 'search',
                            provider: 'og_image',
                            query: pageUrl,
                            request: { url: pageUrl },
                            response: out,
                            durationMs: Math.round(performance.now() - t0),
                            searchType: 'image'
                        });
                    } catch {}
                    let parsed: any = null;
                    try { parsed = JSON.parse(out); } catch {}
                    const img = parsed?.ok ? parsed?.image : undefined;
                    if (typeof img === 'string' && img.length > 0) {
                        if (hasBannedImageKeyword(img)) continue;
                        if (await checkImage(img)) return img;
                    }
                } catch {}
            }
            return undefined;
        };

        if (isTauriEnv) {
            const { useSystemProxy, getProxyUrl } = useAIStore.getState();
            const vertexKey = getDecryptedVertexKey();
            const serperKey = getDecryptedSerperKey();
            const yandexKey = getDecryptedYandexKey();
            const yandexUser = yandexSearchLogin;
            const deepseekKey = searchProvider === 'deepseek' ? getDecryptedApiKey() : '';

            const baseConfig = {
                proxy_url: getProxyUrl(),
                use_system_proxy: useSystemProxy
            };

            const providerList = (() => {
                const out: Array<{ provider: TauriSearchProvider; api_key?: string; project?: string; engine?: string; location?: string; user?: string }> = [];
                if (vertexKey && vertexSearchProject && vertexSearchEngine) out.push({ provider: 'vertex', api_key: vertexKey, project: vertexSearchProject, engine: vertexSearchEngine, location: vertexSearchLocation || 'global' });
                if (serperKey) out.push({ provider: 'serper', api_key: serperKey });
                if (yandexKey && yandexUser) out.push({ provider: 'yandex', api_key: yandexKey, user: yandexUser });
                // DeepSeek's Search API gained text_to_image on 2026-12-25;
                // it is a paid engine, so it only runs when selected.
                if (deepseekKey) out.push({ provider: 'deepseek', api_key: deepseekKey });
                out.push({ provider: 'duckduckgo' });
                return out;
            })();

            // Vertex AI Search and DuckDuckGo have no image-search endpoint;
            // posters come from Serper/DeepSeek here, the keyless Bing fallback
            // below, and the API chain / wiki fallbacks above.
            const imageProviders = providerList.filter(p => p.provider === 'serper' || p.provider === 'deepseek');

            const runWebSearch = async (qv: string, p: { provider: TauriSearchProvider; api_key?: string; project?: string; engine?: string; location?: string; user?: string }, search_type: 'image' | 'text') => {
                const rustConfig = {
                    provider: p.provider,
                    api_key: p.api_key,
                    project: p.project,
                    engine: p.engine,
                    location: p.location,
                    user: p.user,
                    search_type,
                    ...baseConfig
                };
                const start = performance.now();
                const resultStr = await invoke<string>("web_search", { query: qv, config: rustConfig });
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'search',
                        provider: rustConfig.provider,
                        query: qv,
                        request: { config: { provider: rustConfig.provider, engine: rustConfig.engine, user: rustConfig.user, search_type: rustConfig.search_type } },
                        response: resultStr,
                        durationMs: Math.round(performance.now() - start),
                        searchType: search_type
                    });
                } catch {}
                let parsed: any[] = [];
                try {
                    const v = JSON.parse(resultStr);
                    if (Array.isArray(v)) parsed = v;
                } catch {}
                return parsed;
            };

            for (const qv of imageQueryVariants) {
                for (const p of imageProviders) {
                    try {
                        const parsed = await runWebSearch(qv, p, 'image');
                        const { picked, candidates } = await pickFromResults(parsed, { requireTitleMatch: p.provider === 'deepseek' });
                        if (candidates && candidates.length > 0) updatePosterCandidates(cacheKey, candidates, picked);
                        if (picked) { setPreferredPoster(cacheKey, picked); return { picked, candidates }; }
                        const ogPicked = await tryPickOgImageFromPages(parsed, isShortDramaType || isOtherType);
                        if (ogPicked) { setPreferredPoster(cacheKey, ogPicked); return { picked: ogPicked, candidates }; }
                    } catch {}
                }
            }

            // Keyless fallback: Bing image search needs no API key and works
            // from mainland China. It is less precise than the paid engines, so
            // it only runs after they produced nothing.
            const runBingImageSearch = async (qv: string): Promise<any[]> => {
                const start = performance.now();
                const out = await invoke<string>('bing_image_search', {
                    query: qv,
                    config: { proxy_url: getProxyUrl(), use_system_proxy: useSystemProxy }
                });
                try {
                    useAIStore.getState().appendLog({
                        id: uuidv4(),
                        ts: Date.now(),
                        channel: 'search',
                        provider: 'bing',
                        query: qv,
                        request: { query: qv },
                        response: out,
                        durationMs: Math.round(performance.now() - start),
                        searchType: 'image'
                    });
                } catch {}
                try {
                    const v = JSON.parse(out);
                    return Array.isArray(v) ? v : [];
                } catch {
                    return [];
                }
            };
            for (const qv of imageQueryVariants) {
                try {
                    const parsed = await runBingImageSearch(qv);
                    // Bing's index is noisy for obscure Chinese short dramas;
                    // require a title/snippet match so junk images are never
                    // saved as the poster.
                    const { picked, candidates } = await pickFromResults(parsed, { requireTitleMatch: true });
                    if (candidates && candidates.length > 0) updatePosterCandidates(cacheKey, candidates, picked);
                    if (picked) { setPreferredPoster(cacheKey, picked); return { picked, candidates }; }
                } catch {}
            }

            const textQueryVariants = (() => {
                const base = isChinese ? `${title} 海报` : `"${title}" poster`;
                const all = [base, ...queryVariants, ...imageQueryVariants];
                return Array.from(new Set(all)).slice(0, 5);
            })();

            // The DuckDuckGo Instant Answer API is not a web search — poster
            // queries through it came back empty in every logged session while
            // costing 2-8s per candidate. Skip it here; the keyless API ladder
            // (TMDB/Douban/Bangumi/iTunes/OMDb/Wikipedia/Google Books) covers
            // the no-paid-provider case.
            const textProviders = providerList.filter(p => p.provider !== 'duckduckgo');
            for (const qv of textQueryVariants) {
                for (const p of textProviders) {
                    try {
                        const parsed = await runWebSearch(qv, p, 'text');
                        const { picked, candidates } = await pickFromResults(parsed);
                        if (candidates && candidates.length > 0) updatePosterCandidates(cacheKey, candidates, picked);
                        if (picked) { setPreferredPoster(cacheKey, picked); return { picked, candidates }; }
                        const ogPicked = await tryPickOgImageFromPages(parsed, isShortDramaType || isOtherType);
                        if (ogPicked) { setPreferredPoster(cacheKey, ogPicked); return { picked: ogPicked, candidates }; }
                    } catch {}
                }
            }
        }
        else {
            for (const qv of imageQueryVariants) {
                let results: any[] = [];

                // Vertex AI Search has no image-search endpoint; web mode relies
                // on Serper images when configured, then the wiki/OMDb fallbacks.

                if (results.length === 0 && searchProvider === 'serper') {
                    const apiKey = getDecryptedSerperKey();
                    if (apiKey) {
                        try {
                            const response = await fetchWithTimeout('https://google.serper.dev/images', {
                                method: 'POST',
                                headers: {
                                    'X-API-KEY': apiKey,
                                    'Content-Type': 'application/json'
                                },
                                body: JSON.stringify({ q: qv, num: 6 })
                            , timeoutMs: 12000 });
                            if (response.status === 403) {
                                console.error("Serper API 403 Forbidden: Invalid API Key or Quota Exceeded.");
                            } else if (response.status === 429) {
                                console.warn("Serper API 429 (Too Many Requests).");
                                showQuotaError("Quota Exceeded");
                            } else if (response.ok) {
                                const data = await response.json();
                                if (data.images) {
                                    results = data.images.map((img: any) => ({ image: img.imageUrl, link: img?.link, title: img?.title, snippet: img?.snippet }));
                                }
                            }
                        } catch (e) {
                            console.warn("Client-side Serper image search failed", e);
                        }
                    }
                }

                const { picked, candidates } = await pickFromResults(results);
                if (candidates && candidates.length > 0) updatePosterCandidates(cacheKey, candidates, picked);
                if (picked) { setPreferredPoster(cacheKey, picked); return { picked, candidates }; }
            }
        }
    } catch (e) {
        console.warn(`Failed to fetch poster from search for ${title}`, e);
    }

    return { candidates: [] };
};

export const testSearchConnection = async (
    provider?: string,
    configOverride?: {
        vertexSearchApiKey?: string;
        vertexSearchProject?: string;
        vertexSearchEngine?: string;
        vertexSearchLocation?: string;
        serperApiKey?: string;
        yandexSearchApiKey?: string;
        yandexSearchLogin?: string;
    }
): Promise<{ ok: boolean; latency_ms?: number; provider?: string; count?: number; error?: string }> => {
    const s = useAIStore.getState();
    const effProvider = provider || s.searchProvider;
    const normalizeProvider = (sp: any): string => {
        const v = String(sp || '').toLowerCase();
        if (v === 'google') return 'vertex'; // legacy: Custom Search → Vertex AI Search
        return (v === 'vertex' || v === 'serper' || v === 'yandex' || v === 'deepseek') ? v : 'duckduckgo';
    };
    const effVertexKey = configOverride?.vertexSearchApiKey || s.getDecryptedVertexKey();
    const effVertexProject = configOverride?.vertexSearchProject || s.vertexSearchProject;
    const effVertexEngine = configOverride?.vertexSearchEngine || s.vertexSearchEngine;
    const effVertexLocation = configOverride?.vertexSearchLocation || s.vertexSearchLocation || 'global';
    const effSerperKey = configOverride?.serperApiKey || s.getDecryptedSerperKey();
    const effYandexKey = configOverride?.yandexSearchApiKey || s.getDecryptedYandexKey();
    const effYandexLogin = configOverride?.yandexSearchLogin || s.yandexSearchLogin;
    // DeepSeek's Search API shares the chat API key (same Bearer token).
    const effDeepseekKey = s.getDecryptedApiKey();
    const effUseSystemProxy = s.useSystemProxy;

    // Helper to split keys
    const splitKeys = (k?: string) => (k || '').split(/[;；]/).map(x => x.trim()).filter(x => x);

    // Check cache (only if single key or we accept cache for any key match - simplified for now)
    // Actually for test connection we might want to bypass cache to really test?
    // But existing logic uses cache. Let's keep cache logic simple: if inputs match exactly.
    const cacheKey = `test_conn:${effProvider}:${effVertexKey || ''}:${effVertexProject || ''}:${effVertexEngine || ''}:${effSerperKey || ''}:${effYandexKey || ''}:${effYandexLogin || ''}:${effDeepseekKey || ''}`;
    const cached = testConnectionCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts < TEST_CACHE_TTL)) {
        return cached.res;
    }

    if (isTauriEnv) {
        let apiKeys: string[] = [];
        let singleKeyProvider = false;

        switch (effProvider) {
            case 'vertex':
                apiKeys = splitKeys(effVertexKey);
                break;
            case 'serper':
                apiKeys = splitKeys(effSerperKey);
                break;
            case 'yandex':
                apiKeys = splitKeys(effYandexKey);
                break;
            case 'deepseek':
                apiKeys = splitKeys(effDeepseekKey);
                break;
            default:
                singleKeyProvider = true;
                break;
        }

        if (singleKeyProvider) {
             const rustConfig = {
                provider: normalizeProvider(effProvider),
                api_key: undefined,
                project: effVertexProject,
                engine: effVertexEngine,
                location: effVertexLocation,
                user: effYandexLogin,
                search_type: 'text',
                proxy_url: s.getProxyUrl(),
                use_system_proxy: effUseSystemProxy
            };
            try {
                const out = await invoke<string>('test_search_provider', { config: rustConfig });
                const res = JSON.parse(out);
                if (res.ok) testConnectionCache.set(cacheKey, { ts: Date.now(), res });
                return res;
            } catch (e: any) {
                return { ok: false, error: e?.message || String(e) };
            }
        }

        // Multi-key loop for Tauri
        let lastRes: any = { ok: false, error: 'no_keys_provided' };
        if (apiKeys.length === 0) return { ok: false, error: 'missing_api_key' };

        for (const apiKey of apiKeys) {
            const rustConfig = {
                provider: normalizeProvider(effProvider),
                api_key: apiKey,
                project: effVertexProject,
                engine: effVertexEngine,
                location: effVertexLocation,
                user: effYandexLogin,
                search_type: 'text',
                proxy_url: s.getProxyUrl(),
                use_system_proxy: effUseSystemProxy
            };
            try {
                const out = await invoke<string>('test_search_provider', { config: rustConfig });
                const res = JSON.parse(out);
                if (res.ok) {
                    testConnectionCache.set(cacheKey, { ts: Date.now(), res });
                    return res; // Return immediately on success
                }
                lastRes = res;
                // If 429/Quota, try next. Else maybe stop? Let's try all for robustness in test.
            } catch (e: any) {
                lastRes = { ok: false, error: e?.message || String(e) };
            }
        }
        return lastRes;

    } else {
        // Web Mode
        try {
            if (effProvider === 'vertex') {
                if (!effVertexKey || !effVertexProject || !effVertexEngine) return { ok: false, error: 'missing_vertex_config' };
                const apiKeys = splitKeys(effVertexKey);
                let lastError = 'no_keys';

                for (const apiKey of apiKeys) {
                    const host = (!effVertexLocation || effVertexLocation === 'global')
                        ? 'discoveryengine.googleapis.com'
                        : `${effVertexLocation}-discoveryengine.googleapis.com`;
                    const url = `https://${host}/v1/projects/${encodeURIComponent(effVertexProject)}/locations/${encodeURIComponent(effVertexLocation || 'global')}/collections/default_collection/engines/${encodeURIComponent(effVertexEngine)}/servingConfigs/default_search:searchLite?key=${encodeURIComponent(apiKey)}`;
                    try {
                        const res = await fetchWithTimeout(url, {
                            timeoutMs: 15000,
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ query: 'test', pageSize: 1 })
                        });
                        if (res.ok) {
                            return { ok: true, provider: 'vertex' };
                        }
                        if (res.status === 429) {
                            lastError = 'Quota Exceeded (429)';
                            continue; // Try next key
                        }
                        lastError = `HTTP ${res.status}`;
                    } catch(e: any) {
                        lastError = e?.message || String(e);
                    }
                }
                return { ok: false, provider: 'vertex', error: lastError };
            }
            
            if (effProvider === 'serper') {
                if (!effSerperKey) return { ok: false, error: 'missing_serper_key' };
                const apiKeys = splitKeys(effSerperKey);
                let lastError = 'no_keys';

                for (const apiKey of apiKeys) {
                    try {
                        const res = await fetchWithTimeout('https://google.serper.dev/search', { 
                            method: 'POST', 
                            headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' }, 
                            body: JSON.stringify({ q: 'test' }), 
                            timeoutMs: 15000 
                        });
                        if (res.ok) return { ok: true, provider: 'serper' };
                        if (res.status === 429) {
                            lastError = 'Quota Exceeded (429)';
                            continue;
                        }
                        lastError = `HTTP ${res.status}`;
                    } catch(e: any) {
                        lastError = e?.message || String(e);
                    }
                }
                return { ok: false, provider: 'serper', error: lastError };
            }

            if (effProvider === 'yandex') {
                return { ok: false, error: 'web_preview_not_supported' };
            }
            return { ok: false, error: 'unsupported_provider' };
        } catch (e: any) {
             return { ok: false, error: e?.message || String(e) };
        }
    }
};

export const testOmdbConnection = async (apiKeyOverride?: string): Promise<{ ok: boolean; status?: number; latency_ms?: number; poster?: string; error?: string }> => {
    const s = useAIStore.getState();
    const key = apiKeyOverride || (s.getDecryptedOmdbKey && s.getDecryptedOmdbKey()) || OMDB_API_KEY;
    if (!key) return { ok: false, error: 'missing_omdb_key' };
    if (isTauriEnv) {
        try {
            const out = await invoke<string>('test_omdb', { apiKey: key });
            return JSON.parse(out);
        } catch (e: any) {
            return { ok: false, error: e?.message || String(e) };
        }
    } else {
        try {
            const start = performance.now();
            const res = await fetchWithTimeout(`https://www.omdbapi.com/?t=${encodeURIComponent('Inception')}&y=2010&apikey=${key}`, { timeoutMs: 8000 });
            const latency = Math.round(performance.now() - start);
            const ok = res.ok;
            const status = res.status;
            let poster = '';
            if (ok) {
                const v = await res.json();
                poster = v?.Poster || '';
            }
            return { ok, status, latency_ms: latency, poster };
        } catch (e: any) {
            return { ok: false, error: e?.message || String(e) };
        }
    }
};
// Helper to clean title and extract year from search result
export const processSearchResult = (title: string, snippet: string): { title: string, year: string, type: MediaType } => {
    let cleanTitle = title
        .replace(/ - .*$/, '')
        .replace(/ \| .*$/, '')
        // Em/en dash suffixes used by result titles like
        // "标题 — The Movie Database (TMDB)" — the ASCII rule above misses them.
        .replace(/\s+[—–]\s+.*$/, '')
        .replace(/_.*$/, '') // Remove underscores common in file names or titles
        .replace(/\.\.\.$/, '') // Remove trailing dots
        .trim();

    // Extract year (prioritize title, then snippet)
    let year = ""; // Default to empty string to allow broader search if year not found
    const yearMatch = title.match(/\b(19\d{2}|20\d{2})\b/) || snippet.match(/\b(19\d{2}|20\d{2})\b/);
    if (yearMatch) {
        year = yearMatch[1];
        // Remove year from title if present in parentheses to clean it up
        cleanTitle = cleanTitle.replace(new RegExp(`\\(${year}\\)`), '').trim();
    }

    // Infer type
    let type: MediaType = MediaType.MOVIE; // Default
    const lowerText = (title + " " + snippet).toLowerCase();
    if (lowerText.includes('season') || lowerText.includes('series') || lowerText.includes('episode') || lowerText.includes('tv show') || lowerText.includes('电视剧') || lowerText.includes('剧集')) {
        type = MediaType.TV_SERIES;
    } else if (lowerText.includes('game') || lowerText.includes('游戏')) {
        type = MediaType.OTHER; // Games might be "Other" or new type, but let's stick to existing types
    } else if (lowerText.includes('book') || lowerText.includes('novel') || lowerText.includes('书籍') || lowerText.includes('小说')) {
        type = MediaType.BOOK;
    }

    return { title: cleanTitle, year, type };
};

// Plausibility gate for titles that end up cached, excluded or recommended:
// search-result fragments ("Episode 199", "Season 4"), site names and empty
// strings used to slip through and pollute the trending history — every later
// round then carried them in the prompt's exclude list.
export const isPlausibleMediaTitle = (t: string): boolean => {
    const s = String(t || '').trim();
    if (s.length < 2 || s.length > 120) return false;
    if (!/[\p{L}\p{N}]/u.test(s)) return false;
    if (/^ep(isode)?\s*\d+/i.test(s)) return false;
    if (/episode guide|第\s*\d+\s*[集期]|^season\s*\d+$|^第[一二三四五六七八九十\d]+季$|full cast|cast & crew|cast list/i.test(s)) return false;
    if (/movie database|tv database|imdb|wikipedia|维基|豆瓣|douban|baike|百科/i.test(s)) return false;
    return true;
};

const createFallbackItemsFromContext = async (searchContext: string, limit: number = 10): Promise<MediaItem[]> => {
    try {
        if (!searchContext || typeof searchContext !== 'string') return [];
        const trimmed = searchContext.trim();
        if (!trimmed || !(trimmed.startsWith('[') || trimmed.startsWith('{'))) return [];
        const arr = JSON.parse(trimmed);
        if (!Array.isArray(arr) || arr.length === 0) return [];
        
        const uniqueMap = new Map();
        arr.forEach((item: any) => {
            const { title, year } = processSearchResult(item.title || '', item.snippet || '');
            const key = `${title}|${year}`;
            if (!uniqueMap.has(key)) {
                uniqueMap.set(key, item);
            }
        });
        
        // Fallback items are the last line of defense when the model returned
        // nothing usable — hold them to a media-relevance bar as well, or the
        // junk that ranked on the search page becomes a "recommended work"
        // and then pollutes the exclude history for every later round.
        const mediaKeyword = /(movie|film|tv|series|season|episode|novel|book|comic|manga|album|anime|documentary|drama|电影|电视剧|剧集|影视|动漫|动画|小说|漫画|专辑|纪录|综艺)/i;
        const pick = Array.from(uniqueMap.values())
            .filter((r: any) => {
                const cleaned = processSearchResult(r.title || '', r.snippet || '').title;
                return isPlausibleMediaTitle(cleaned)
                    && mediaKeyword.test(`${r.title || ''} ${r.snippet || ''} ${r.link || ''}`);
            })
            .slice(0, limit);

        return pick.map((r: any) => {
            const { title, year, type } = processSearchResult(r.title || '', r.snippet || '');
            const id = uuidv4();
            return {
                id,
                title,
                directorOrAuthor: '',
                cast: [],
                description: r.snippet || '',
                releaseDate: year,
                type,
                isOngoing: type === MediaType.TV_SERIES,
                latestUpdateInfo: '',
                rating: '',
                userRating: 0,
                status: 'To Watch',
                addedAt: new Date().toISOString()
            } as MediaItem;
        });
    } catch (e) {
        console.debug("Fallback creation failed", e);
        return [];
    }
};

// ---- Trending recommendation helpers -------------------------------------
// Every recommendation round must surface different works: previously
// recommended titles are remembered here and injected into the prompt's
// exclude list on the next round.
const TRENDING_HISTORY_KEY = 'media_tracker_trending_history';
const TRENDING_HISTORY_CAP = 60;

const normalizeTitleKey = (t: string) => String(t || '').trim().toLowerCase();

export const getTrendingHistory = (): string[] => {
    try {
        const raw = localStorage.getItem(TRENDING_HISTORY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
        return [];
    }
};

export const appendTrendingHistory = (titles: string[]): void => {
    try {
        const existing = getTrendingHistory();
        const seen = new Set(existing.map(normalizeTitleKey));
        const merged = [...existing];
        for (const t of titles) {
            const k = normalizeTitleKey(t);
            if (!k || seen.has(k)) continue;
            seen.add(k);
            merged.push(t);
        }
        localStorage.setItem(TRENDING_HISTORY_KEY, JSON.stringify(merged.slice(-TRENDING_HISTORY_CAP)));
    } catch {}
};

export const clearTrendingHistory = (): void => {
    try { localStorage.removeItem(TRENDING_HISTORY_KEY); } catch {}
};

// Centralized cache key: switching language, mode or the custom prompt (and,
// in preference mode, a changed collection) invalidates the 7-day cache.
// Provider/model/search engine matter too: the same prompt lands very
// differently depending on what actually fetched the data.
export const getTrendingPromptKey = (): string => {
    const s = useAIStore.getState();
    const langKey = i18n.language.split('-')[0];
    const mode: TrendingMode = s.trendingMode || 'recent';
    const parts: string[] = [langKey, mode, String(s.provider || ''), String(s.model || ''), String(s.searchProvider || '')];
    if (mode === 'custom') parts.push((s.trendingPrompt || '').trim() || i18n.t('search_page.default_prompt'));
    if (mode === 'preference') {
        const titles = useCollectionStore
            .getState()
            .collection.map((i) => normalizeTitleKey(i.title || ''))
            .filter(Boolean)
            .sort();
        parts.push(String(titles.length), titles.join('|').slice(0, 500));
    }
    return parts.join('::');
};

export const getTrendingMedia = async (excludeItems: MediaItem[] = []): Promise<MediaItem[]> => {
  const { systemPrompt, trendingPrompt, provider, trendingMode } = useAIStore.getState();
  const mode: TrendingMode = trendingMode || 'recent';
  // An empty stored prompt means "follow the localized default", so the
  // custom recommendation prompt switches language together with the UI.
  // Only an explicitly saved custom text is pinned to its own language.
  const effectiveTrendingPrompt = (trendingPrompt || '').trim() || i18n.t('search_page.default_prompt');
  const dateObj = new Date();
  const today = dateObj.toISOString().split('T')[0];
  const currentYear = dateObj.getFullYear();
  const currentMonth = dateObj.getMonth() + 1;
  const monthStr = `${currentYear}年${currentMonth}月`;

  const isChinese = i18n.language.startsWith('zh');

  // Reliability: the prompts below demand a web_search tool call. When the
  // provider has no tool support (e.g. custom/OpenAI-compatible endpoints) or
  // search is disabled, instruct the model to fall back to its own knowledge
  // instead of fabricating “trending” data.
  const { enableNetworking: trendingEnableNetworking } = useAIStore.getState();

  // Forced web grounding: the app itself runs a built-in web search first and
  // injects the results, so recommendations rest on real data even when the
  // model skips the web_search tool. Native-search models search server-side
  // and need no pre-fetch. The user's configured engine runs first, with the
  // keyless built-in DuckDuckGo as fallback (see performClientSideSearch).
  const canNativeSearch = canUseNativeSearch(true);
  let searchContext = "";
  if (trendingEnableNetworking && !canNativeSearch) {
      const preQuery = mode === 'preference'
          ? (isChinese ? `${currentYear} 高分热门电影 电视剧 小说 推荐` : `best rated popular movies tv series books ${currentYear}`)
          // The custom template is an instruction, not a search query — slicing
          // it used to search "[任务] 使用联网搜索工具…" and ground the round on
          // SEO articles. The model's own web_search rounds carry the template's
          // specifics; the pre-fetch only needs fresh generic candidates.
          : (isChinese ? `最热门电影电视剧 动漫 ${monthStr}` : `most popular movies tv series anime ${currentYear}-${currentMonth}`);
      try {
          searchContext = await performClientSideSearch(preQuery, true);
      } catch { searchContext = ""; }
  }

  // The knowledge-fallback note applies whenever there is genuinely no web
  // data to lean on: no native-search model AND no pre-fetched results. A
  // tool-calling provider whose search engine returned nothing used to pass
  // this check and then hallucinate "searched" recommendations.
  const searchUnavailableNote = (canNativeSearch || searchContext) ? '' : (isChinese
      ? `\n\n[重要] 联网搜索当前不可用或未返回任何结果：请直接基于你的已有知识完成推荐，只推荐你确信真实存在的具体作品；不要虚构确切的上映日期（不确定时 releaseDate 返回年份），不要臆造 latestUpdateInfo。仍须返回严格合法的 JSON 数组。`
      : `\n\n[IMPORTANT] Web search is currently unavailable or returned no results: base your recommendations on your own knowledge and only recommend specific works you are confident actually exist. Do NOT fabricate exact release dates (return the year when unsure) or latestUpdateInfo. Still return a strictly valid JSON array.`);

  // Exclusion list: what is on screen right now + everything recommended in
  // previous rounds + (in preference mode) the user's own collection. This is
  // what guarantees each round recommends different works.
  const history = getTrendingHistory();
  const collectionTitles = mode === 'preference'
      ? useCollectionStore.getState().collection.map((i) => i.title || '').filter(Boolean)
      : [];
  const excludeSet = new Set<string>();
  for (const t of [...excludeItems.map((i) => i.title || ''), ...history, ...collectionTitles]) {
      const k = normalizeTitleKey(t);
      if (k) excludeSet.add(k);
  }
  const excludeList = Array.from(excludeSet).slice(0, TRENDING_HISTORY_CAP);
  const excludeReason = mode === 'preference'
      ? (isChinese ? '（含用户已收藏的作品）' : ' (including works already in the user\'s collection)')
      : '';
  const excludeStr = excludeList.length > 0
      ? (isChinese ? `\n\n[排除列表] 以下作品最近展示过或此前已推荐过${excludeReason}，严禁再次推荐，必须推荐其他不同的作品：${excludeList.join('、')}。`
                   : `\n\n[Exclude List] The following works were shown recently or recommended before${excludeReason}. Do NOT include them again; you MUST recommend DIFFERENT works: ${excludeList.join(', ')}.`)
      : "";

  let userPrompt = "";

  if (mode === 'custom') {
      userPrompt = effectiveTrendingPrompt;
      userPrompt += excludeStr;
      userPrompt += isChinese
        ? `\n\n[系统提示] 当前日期: ${today}。
        1. 你拥有一个 'web_search' 工具。**你必须先使用该工具进行联网搜索**，获取满足上述要求的最新的影视作品信息。
        2. 不要直接编造数据。请根据搜索结果进行推荐。
        3. 请务必严格遵守上述提示词中的所有要求，**特别是关于时间/日期的限制**。如果提示词包含具体日期（如”2024-01-01之后”），**必须**严格过滤掉在此日期之前的作品。
        4. 返回的数据必须准确，releaseDate 需尽量精确到年月日。
        5. 务必返回严格合法的JSON数组，不要包含Markdown格式（如 \`\`\`json）。
        6. 严禁返回任何笼统的平台名称（如”iQIYI”、”Netflix”）、国家类别（如”美国电视剧”）或非具体作品。必须是具体的电影、电视剧或动漫名称。
        7. 严禁返回任何形式的“合集”、“盘点”、“推荐列表”类文章标题（如“2025必看美剧合集”）。必须是单个的具体作品名称。
        8. 调用 web_search 时，query 参数必须是简短的搜索关键词（64 字符以内），严禁把完整指令或提示词原文作为 query。`
        : `\n\n[System Note] Today's Date: ${today}.
        1. You have a 'web_search' tool. **You MUST use this tool first** to search for the latest media works matching the requirements.
        2. Do NOT fabricate data. Recommend based on search results.
        3. You MUST strictly follow all requirements in the prompt above, **especially regarding time/date limits**. If the prompt contains specific dates (e.g. “after 2024-01-01”), you MUST strictly filter out works released before that date.
        4. Ensure returned data is accurate; releaseDate should be as specific as possible.
        5. Return STRICTLY valid JSON array, do NOT use Markdown format (like \`\`\`json).
        6. Do NOT return generic platform names (e.g. “iQIYI”, “Netflix”) or categories (e.g. “US TV Series”). Must be specific movie/series/anime titles.
        7. Do NOT return collection/compilation titles (e.g. “Top 10 Movies”, “Best Series List”). Must be single, specific work titles.
        8. When calling web_search, the query argument must be short keywords (under 64 characters). Do NOT echo the full instruction or prompt as the query.`;
  } else if (mode === 'preference') {
     // Taste-based preset: summarize the user's collection, let the model
     // infer preferences, then recommend related works they don't own yet.
     const collection = useCollectionStore.getState().collection;
     const summary = collection.slice(0, 40).map((i) => {
         const bits = [i.title, i.type].filter(Boolean);
         if (i.category) bits.push(String(i.category));
         return `- ${bits.join('｜')}`;
     }).join('\n');
     if (isChinese) {
         userPrompt = `今天是 ${today}。请先分析下面这份用户媒体收藏列表，总结用户的喜好（偏爱的题材、类型、风格、地区等），然后推荐 4 部与该喜好高度相关的作品。

         [用户收藏列表]（共 ${collection.length} 项${collection.length > 40 ? '，仅列出前 40 项' : ''}）
         ${summary || '（收藏为空，请按大众热门口味推荐）'}
         ${excludeStr}

         **重要执行步骤：**
         1. 先从收藏列表归纳用户的口味画像（例如：偏好科幻悬疑类剧集、日式漫画等）。
         2. **调用 web_search 工具**搜索与该画像匹配的候选作品，核实其真实存在及信息准确。
         3. 整理信息，以 JSON 格式返回推荐列表。

         要求：
         1. 优先推荐与收藏中反复出现的题材/类型相同或强相关的其他作品。
         2. 严禁推荐[用户收藏列表]或[排除列表]中已出现的任何作品。
         3. 新作与经典均可，不限于最近上映，但优先推荐口碑好、评分高的作品。
         4. releaseDate 字段必须准确。如果是电视剧，请填写 **最新一季** 的首播日期；不确定时填写年份。
         5. latestUpdateInfo 仅在确定时填写（例如 “第2季 第5集” 或 “已完结”）。
         6. 严禁返回任何笼统的平台名称（如”iQIYI”、”Netflix”）、国家类别（如”美国电视剧”）或非具体作品。
         7. 严禁返回任何形式的“合集”、“盘点”、“推荐列表”类文章标题。必须是单个的具体作品名称。`;
     } else {
         userPrompt = `Today is ${today}. First analyze the user's media collection below, infer their taste (favorite genres, types, styles, regions), then recommend 4 works strongly related to that taste.

         [User Collection] (${collection.length} items${collection.length > 40 ? ', first 40 listed' : ''})
         ${summary || '(collection is empty — recommend by general popularity)'}
         ${excludeStr}

         **Execution Steps:**
         1. Derive a taste profile from the collection (e.g. prefers sci-fi mystery series, Japanese comics).
         2. **Call the web_search tool** to find candidate works matching the profile and verify they exist.
         3. Return the list in JSON format.

         Requirements:
         1. Prioritize works of the same or closely related genres/types that recur in the collection.
         2. Do NOT recommend anything already in [User Collection] or [Exclude List].
         3. New and classic works are both fine — not limited to recent releases — but favor well-reviewed, highly rated works.
         4. releaseDate MUST be accurate. For TV series use the premiere date of the **LATEST SEASON**; use just the year when unsure.
         5. Only fill latestUpdateInfo when you are sure.
         6. Do NOT return generic platform names or categories. Must be specific titles.
         7. Do NOT return collection/compilation titles. Must be single, specific work titles.`;
     }
  } else {
     // 'recent' — time-based preset: hottest / highest-rated of the last 3 months.
     if (isChinese) {
         userPrompt = `今天是 ${today}。请推荐 4 部最近 3 个月内更新、上映或完结的最热门、评分最高的电影、电视剧或动漫。
         ${excludeStr}

         **重要执行步骤：**
         1. **调用 web_search 工具**，搜索关键词: “最热门电影电视剧 ${monthStr}” 或 “${currentYear} 高分影视排行榜”。
         2. 阅读搜索结果，筛选出在 **最近 3 个月内** 有更新、上映或完结的高热度、高评分作品。
         3. 整理信息，以 JSON 格式返回推荐列表。

         要求：
         1. 必须是 **最近 3 个月内** 有更新、上映或完结的作品，且优先选择热度最高、评分最高的。
         2. **必须** 基于联网搜索结果进行推荐。
         3. 严禁推荐几年前的老片，除非它最近有新季度更新。
         4. releaseDate 字段必须准确。如果是电视剧，请填写 **最新一季** 的首播日期。
         5. 返回字段中的 latestUpdateInfo 必须准确（例如 “第2季 第5集” 或 “已完结”）。
         6. 确保上映日期真实准确，不要捏造未来的日期，除非确有官方定档信息。
         7. 严禁返回任何笼统的平台名称（如”iQIYI”、”Netflix”）、国家类别（如”美国电视剧”）或非具体作品。
         8. 严禁返回任何形式的“合集”、“盘点”、“推荐列表”类文章标题。必须是单个的具体作品名称。`;
     } else {
         userPrompt = `Today is ${today}. Recommend 4 of the most popular and highest-rated movies, TV series, or anime that were updated, released, or completed within the last 3 months.
         ${excludeStr}

         **Execution Steps:**
         1. **Call the web_search tool** with queries like: “trending movies tv series ${monthStr}” or “best rated shows ${currentYear}”.
         2. Analyze the results and select the hottest, highest-rated works updated, released, or completed within the **last 3 months**.
         3. Return the list in JSON format.

         Requirements:
         1. Must have been updated, released, or completed within the **last 3 months**; prefer the most popular and highest rated.
         2. **MUST** prioritize selection from web search results.
         3. Do NOT recommend old content unless it has a very recent new season.
         4. releaseDate MUST be accurate. For TV Series, use the premiere date of the **LATEST SEASON**.
         5. Ensure latestUpdateInfo is accurate.
         6. Ensure release dates are factual.
         7. Do NOT return generic platform names (e.g. “iQIYI”, “Netflix”) or categories. Must be specific titles.
         8. Do NOT return collection/compilation titles. Must be single, specific work titles.`;
     }
  }

  // Models with an earlier training cutoff sometimes treat the injected date
  // as hypothetical (observed with DeepSeek reasoning: "this is a hypothetical
  // future date") and then ignore the time constraints. State its provenance
  // up front for every mode.
  userPrompt += isChinese
      ? `\n\n[重要] 当前日期 ${today} 由应用系统注入，真实可信，请以此为基准执行所有时间/日期过滤；不要因你的训练数据截止时间而怀疑或修改该日期。`
      : `\n\n[IMPORTANT] Today's date ${today} is injected by the app itself and is real and trustworthy. Apply all time/date filters against it; do not doubt or adjust it because of your training cutoff.`;

  // Inject the app-fetched web results so the recommendation is grounded in
  // real data even if the model never calls the web_search tool itself.
  if (searchContext) {
      userPrompt += isChinese
          ? `\n\n[联网搜索结果] 以下是应用通过联网搜索获取的最新结果，**必须**优先基于这些结果推荐，并可用 web_search 工具进一步核实：\n${searchContext}`
          : `\n\n[Web Search Results] These results were fetched by the app via web search. You MUST base your recommendations primarily on them; you may verify further with the web_search tool:\n${searchContext}`;
  }

  // Fallback instructions if search fails
  userPrompt += searchUnavailableNote;
  // Output language must match the UI language: the model otherwise copies
  // whatever language the search snippets happened to use, producing mixed
  // zh/en details (e.g. English details under Chinese posters).
  userPrompt += isChinese
      ? `\n[语言] 所有字段（title、directorOrAuthor、cast、description、latestUpdateInfo）必须全部用简体中文填写，外国作品使用通用中文译名。`
      : `\n[LANGUAGE] Fill ALL fields (title, directorOrAuthor, cast, description, latestUpdateInfo) in English; use the common English title for foreign works.`;
  userPrompt += `\n\nIMPORTANT: ALWAYS return a valid JSON array, even if empty or with fewer items. Do NOT return markdown text or explanations outside the JSON.`;

  const messages = [
    { role: "system", content: systemPrompt + (isChinese ? " 请务必使用JSON格式返回。不要使用Markdown代码块。只返回JSON数组。" : " Please return strictly valid JSON. Do not use markdown code blocks. Return ONLY a JSON array.") },
    { role: "user", content: userPrompt }
  ];

  const parseTrending = async (text: string): Promise<Omit<MediaItem, 'id' | 'posterUrl'>[]> => {
      if (!text) return [];
      let jsonStr = "";
      // Try to find the first '[' and last ']' to extract JSON array
      const firstBracket = text.indexOf('[');
      const lastBracket = text.lastIndexOf(']');
      
      if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
          jsonStr = text.substring(firstBracket, lastBracket + 1);
      } else {
          // Fallback to regex or cleanup
          const jsonArrayMatch = text.match(/\[\s*\{[\s\S]*\}\s*\]/);
          if (jsonArrayMatch) {
              jsonStr = jsonArrayMatch[0];
          } else {
              jsonStr = text.replace(/```json/g, '').replace(/```/g, '').trim();
          }
      }

      if (!jsonStr.startsWith('[') && !jsonStr.startsWith('{')) return [];
      
      try {
          const parsed = JSON.parse(jsonStr);
          return Array.isArray(parsed) ? parsed : [];
      } catch (e) {
          console.warn("Initial JSON parse failed, trying recovery", e);
          const lastBracket = jsonStr.lastIndexOf('}');
          if (lastBracket > 0) {
              try {
                  const recovered = jsonStr.substring(0, lastBracket + 1) + ']';
                  const parsed = JSON.parse(recovered);
                  return Array.isArray(parsed) ? parsed : [];
              } catch {
                  return [];
              }
          }
          return [];
      }
  };

  const text = await callAI(messages, 0.3, { forceSearch: true, reasoningEffort: useAIStore.getState().searchReasoning });
  let rawData = await parseTrending(text || "");
  // Drop empty titles and duplicates before anything else — the model
  // occasionally repeats an entry or returns blank placeholders.
  const seenTrendingTitles = new Set<string>();
  rawData = rawData.filter(item => {
      const t = String(item?.title || '').trim();
      if (!t) return false;
      const k = t.toLowerCase();
      if (seenTrendingTitles.has(k)) return false;
      seenTrendingTitles.add(k);
      return true;
  });

  // Filter out generic titles
  const isGenericTitle = (title: string) => {
      const t = title.toLowerCase();
      // 1. Generic Categories/Platforms (Only filter if title is short/almost exact match)
      const genericCategories = [
          'iqiyi', 'netflix', 'amazon', 'hulu', 'disney', 'hbo', 'apple tv', 'peacock', 'paramount',
          'us tv', 'uk tv', 'korean drama', 'japanese anime', 'chinese drama',
          '美国电视剧', '英剧', '韩剧', '日剧', '国产剧', '电视剧', '电影', '动漫',
          'top 10', 'trending', 'hot movies', 'new releases',
          '热门电影', '最新电影', '排行榜'
      ];
      
      if (genericCategories.some(g => t.includes(g) && t.length < g.length + 5)) return true;

      // 2. Banned Phrases (Filter if contained anywhere, usually indicating non-content)
      const bannedPhrases = [
          '合集', '盘点', '推荐', '必看', '片单', 
          'collection', 'compilation', 'list', 'recommendation', 'must watch',
          'ending explained', 'plot breakdown', 'full review', 'season review', 'episode review',
          '结局解析', '剧情分析', '全集解析', '深度解析', '观后感', '评价', '讨论',
          'douban', 'reddit', 'zhihu', 'discussion', 'thoughts on'
      ];
      
      if (bannedPhrases.some(g => t.includes(g))) return true;

      return false;
  };

  rawData = rawData.filter(item => item && item.title && !isGenericTitle(item.title));
  // Junk titles (search-result fragments, site names) must not reach the
  // cache or the exclude history — once stored they poison every later round.
  rawData = rawData.filter(item => isPlausibleMediaTitle(String(item?.title || '')));

  // Enforce the exclude list locally too: the model sometimes ignores it, and
  // dropping those entries here is what guarantees every round differs.
  rawData = rawData.filter(item => !excludeSet.has(normalizeTitleKey(String(item?.title || ''))));

  if (rawData.length > 4) rawData = rawData.slice(0, 4);
  // Remember what we are about to serve so the next round excludes it.
  if (rawData.length > 0) appendTrendingHistory(rawData.map((item) => String(item.title || '')));

  if (rawData.length < 4 && searchContext) {
      try {
          const fb = await createFallbackItemsFromContext(searchContext, 4);
          const uniq = new Map<string, Omit<MediaItem, 'id' | 'posterUrl'>>();
          for (const it of rawData) {
              if (it && (it as any).title) uniq.set(String((it as any).title).toLowerCase(), it);
          }
            for (const it of fb) {
                if (!it || !it.title) continue;
                if (!isPlausibleMediaTitle(String(it.title))) continue;
                const k = it.title.toLowerCase();
              if (!uniq.has(k)) {
                  const { id, posterUrl, ...rest } = it as any;
                  uniq.set(k, rest as any);
              }
              if (uniq.size >= 4) break;
          }
          rawData = Array.from(uniq.values()).slice(0, 4);
      } catch {}
  }

  // Enhance with IDs and Posters
  // Strategy: 
  // 1. Map rawData to MediaItems with no poster yet (the card shows its own
  //    empty state — no placeholder image is ever stored on the item).
  // 2. Fetch posters in parallel (TMDB details first, then engine search) with
  //    a strict timeout so the UI isn't blocked; items that find nothing simply
  //    stay posterless, which keeps the poster backfill/repair paths eligible.
  
  const results = rawData.map((item) => {
    const id = uuidv4();
    return {
      ...item,
      id,
      userRating: 0,
      status: 'To Watch',
      addedAt: new Date().toISOString()
    } as MediaItem;
  });

  if (results.length === 0) {
      return await createFallbackItemsFromContext(searchContext);
  }
  const norm = (v?: string) => String(v || '').trim();
  const isUnknownText = (v?: string) => {
      const s = norm(v);
      if (!s) return true;
      const low = s.toLowerCase();
      return low === 'unknown' || s === '未知' || low === 'n/a' || low === 'na' || s === '-';
  };
  const isFullDate = (v?: string) => /^\d{4}-\d{2}-\d{2}$/.test(norm(v));
  const shouldEnrich = (it: MediaItem) => {
      if (!(it.type === MediaType.MOVIE || it.type === MediaType.TV_SERIES)) return false;
      const dateNeeded = !isFullDate(it.releaseDate);
      const directorNeeded = isUnknownText(it.directorOrAuthor);
      const descNeeded = isUnknownText(it.description) || norm(it.description).length < 60;
      const castNeeded = !it.cast || it.cast.length === 0;
      const posterNeeded = !it.posterUrl || isPlaceholderPosterUrl(it.posterUrl);
      return dateNeeded || directorNeeded || descNeeded || castNeeded || posterNeeded;
  };

  const toPatch = results.filter(shouldEnrich);
  if (toPatch.length === 0) return results;

  const byId = new Map(results.map(r => [r.id, r]));
  const queue = [...toPatch];

  const applyTMDBDetails = async (it: MediaItem) => {
      const tmdbType: 'movie' | 'tv' = it.type === MediaType.TV_SERIES ? 'tv' : 'movie';
      // Search the season-stripped base title — TMDB search does not handle
      // "第X季"/"Season N" suffixes, and later seasons live under the show entry.
      const parsedTitle = it.type === MediaType.TV_SERIES
          ? parseSeasonSuffix(it.title)
          : { base: normalizeSearchQuery(it.title, it.type).base || it.title, season: null };
      const { base, season } = parsedTitle;
      const candidates = await searchTMDB(base, tmdbType);
      if (!candidates || candidates.length === 0) return;

      const year = norm(it.releaseDate).slice(0, 4);
      let best: any = undefined;

      if (year && /^\d{4}$/.test(year)) {
          // Strict year match (+/- 1 year tolerance). Later seasons air years
          // after the show's first_air_date, so fall through to title matching
          // when no candidate lines up with the season's year.
          const yNum = parseInt(year, 10);
          best = candidates.find(c => {
              const cDate = c.release_date || c.first_air_date || '';
              const cYear = parseInt(cDate.slice(0, 4), 10);
              return !isNaN(cYear) && Math.abs(cYear - yNum) <= 1;
          });
      }
      if (!best) {
          // Exact title match against the full and the stripped base title
          const ln = (c: any) => (c.title || c.name || '').toLowerCase();
          best = candidates.find(c => ln(c) === it.title.toLowerCase())
              || candidates.find(c => ln(c) === base.toLowerCase());
      }

      if (!best || typeof best.id !== 'number') return;

      const uiLang = tmdbLanguageFromUI();
      let details = await getTMDBDetails(best.id, tmdbType, uiLang);
      if (details && isUnknownText(details.overview)) {
          const alt = await getTMDBDetails(best.id, tmdbType, uiLang === 'zh-CN' ? 'en-US' : 'zh-CN');
          if (alt && !isUnknownText(alt.overview)) details = { ...details, overview: alt.overview };
      }
      if (!details) return;

      const patch: Partial<MediaItem> = {
          tmdbId: best.id,
          tmdbMediaType: tmdbType
      };

      const rel = norm(details.release_date || details.first_air_date);
      if (rel && !isFullDate(it.releaseDate)) patch.releaseDate = rel;

      if (isUnknownText(it.directorOrAuthor)) {
          if (tmdbType === 'movie') {
              const crew = Array.isArray(details.credits?.crew) ? details.credits.crew : [];
              const directors = crew
                  .filter((c: any) => c && c.name && (c.job === 'Director' || String(c.job || '').toLowerCase().includes('director')))
                  .map((c: any) => String(c.name));
              if (directors.length > 0) patch.directorOrAuthor = directors.slice(0, 2).join(' / ');
          } else {
              const createdBy = Array.isArray(details.created_by) ? details.created_by : [];
              const creators = createdBy.filter((c: any) => c && c.name).map((c: any) => String(c.name));
              if (creators.length > 0) patch.directorOrAuthor = creators.slice(0, 2).join(' / ');
          }
      }

      const overview = norm(details.overview);
      if (overview && (isUnknownText(it.description) || norm(it.description).length < 60)) patch.description = overview;

      if (!it.cast || it.cast.length === 0) {
          const cast = Array.isArray(details.credits?.cast) ? details.credits.cast : [];
          const names = cast.filter((c: any) => c && c.name).map((c: any) => String(c.name)).slice(0, 5);
          if (names.length > 0) patch.cast = names;
      }

      // Prefer the season-specific poster for later seasons; the show-level
      // poster_path is usually season 1's artwork.
      let poster: string | undefined;
      if (season && tmdbType === 'tv') {
          poster = (await getTMDBSeasonPoster(best.id, season)) || undefined;
      }
      if (!poster) poster = getTMDBPosterUrl(details.poster_path) || undefined;
      if (poster && isPlaceholderPosterUrl(it.posterUrl)) {
          patch.posterUrl = poster;
      }

      if (Object.keys(patch).length <= 2) return;
      byId.set(it.id, { ...it, ...patch });
  };

  const worker = async () => {
      while (queue.length > 0) {
          const it = queue.shift();
          if (!it) return;
          try { await applyTMDBDetails(it); } catch {}
      }
  };

  await Promise.all([worker(), worker()]);

  const afterTmdb = results.map(r => byId.get(r.id) || r);
  const isPosterPlaceholder = (u?: string) => isPlaceholderPosterUrl(u);

  const typeToPosterQuery = (t: MediaType) => {
      switch (t) {
          case MediaType.TV_SERIES: return 'tv series';
          case MediaType.SHORT_DRAMA: return 'short drama';
          case MediaType.BOOK: return 'book';
          case MediaType.COMIC: return 'comic';
          case MediaType.MUSIC: return 'music';
          case MediaType.MOVIE:
          default:
              return 'movie';
      }
  };

  const withTimeout = async <T,>(p: Promise<T>, ms: number): Promise<T | undefined> => {
      let timer: any = null;
      try {
          return await Promise.race([
              p,
              new Promise<T | undefined>((resolve) => {
                  timer = setTimeout(() => resolve(undefined), ms);
              })
          ]);
      } finally {
          if (timer) clearTimeout(timer);
      }
  };

  const needPoster = afterTmdb.filter(it => isPosterPlaceholder(it.posterUrl));
  if (needPoster.length === 0) return afterTmdb;

  const patched = new Map(afterTmdb.map(r => [r.id, r]));
  await Promise.all(
      needPoster.map(async (it) => {
          try {
              const year = norm(it.releaseDate).slice(0, 4);
              const posterRes = await withTimeout(
                  fetchPosterFromSearch(it.title, year, typeToPosterQuery(it.type)),
                  9000
              );
              if (posterRes?.picked) patched.set(it.id, { ...it, posterUrl: posterRes.picked });
          } catch {}
      })
  );

  return afterTmdb.map(r => patched.get(r.id) || r);
};

export const getAIDate = async (): Promise<string> => {
    const today = new Date().toISOString().split('T')[0];
    const currentLang = i18n.language.split('-')[0]; // 'en' or 'zh'
    const cacheKeyDate = `media_tracker_ai_date_${currentLang}`;
    const cacheKeyContent = `media_tracker_ai_date_content_${currentLang}`;
    
    const cachedDate = localStorage.getItem(cacheKeyDate);
    const cachedContent = localStorage.getItem(cacheKeyContent);

    if (cachedDate === today && cachedContent) {
        console.log("[getAIDate] Using cached date:", cachedContent);
        return cachedContent;
    }

    const isChinese = currentLang === 'zh';
    const systemPrompt = isChinese ? "你是一个报时助手。" : "You are a time announcement assistant.";
    const userPrompt = isChinese 
        ? `今天是 ${today}。请告诉我今天的日期，并附带一句简短的关于电影或生活的美好寄语（20字以内）。格式：YYYY年MM月DD日 | 寄语`
        : `Today is ${today}. Please tell me today's date followed by a very short inspiring quote about movies or life (max 10 words). Format: YYYY-MM-DD | Quote`;

    const messages = [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
    ];

    try {
        console.log("[getAIDate] Calling AI...");
        const text = await callAI(messages, 0.7, { reasoningEffort: 'off' });
        if (text) {
            const cleanText = text.replace(/"/g, '').trim();
            console.log("[getAIDate] Success:", cleanText);
            localStorage.setItem(cacheKeyDate, today);
            localStorage.setItem(cacheKeyContent, cleanText);
            return cleanText;
        }
    } catch (e) {
        console.warn("[getAIDate] Failed to get AI date", e);
    }
    
    return today;
};
