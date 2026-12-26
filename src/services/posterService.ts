import { invoke } from '@tauri-apps/api/core';
import { MediaItem } from '../types/types';
import { isPlaceholderPosterUrl, fetchPosterFromSearch } from './aiService';

/**
 * Posters are cached as local files (app_data/posters/{id}.img) by the Rust
 * backend so rendered posters survive URL decay, offline use and censored
 * networks. The webview reads them back as data URIs through get_poster_base64;
 * keeping the bytes out of collection.json keeps the sync payload sane while
 * the sync itself carries the files alongside the metadata.
 */

const localMemo = new Map<string, string>();
const inFlight = new Map<string, Promise<string | null>>();

const isTauri = typeof window !== 'undefined' && (('__TAURI__' in window) || ('__TAURI_INTERNALS__' in window));

/** Returns a data URI for the locally cached poster, or null when absent. */
export const getLocalPoster = async (id: string): Promise<string | null> => {
    const memo = localMemo.get(id);
    if (memo) return memo;
    const running = inFlight.get(id);
    if (running) return running;
    const task = (async () => {
        try {
            if (!isTauri) return null;
            const res = await invoke<{ b64: string; mime: string } | null>('get_poster_base64', { id });
            if (!res?.b64) return null;
            const uri = `data:${res.mime};base64,${res.b64}`;
            localMemo.set(id, uri);
            return uri;
        } catch {
            return null;
        } finally {
            inFlight.delete(id);
        }
    })();
    inFlight.set(id, task);
    return task;
};

export const invalidateLocalPoster = (id: string): void => {
    localMemo.delete(id);
    inFlight.delete(id);
};

/** Downloads url into the local poster cache (proxy-aware on desktop). */
export const cachePoster = async (id: string, url: string): Promise<boolean> => {
    try {
        if (!isTauri || !url) return false;
        await invoke('cache_poster', { id, url });
        // The in-memory memo may still hold the previous poster's bytes.
        invalidateLocalPoster(id);
        const uri = await getLocalPoster(id);
        return !!uri;
    } catch {
        return false;
    }
};

/** Replaces the cached poster file for an item (used when a repair picks a
 *  new poster URL). Removes the old file first so a stale/black cached image
 *  can never mask the fresh remote one. */
export const replaceLocalPoster = async (id: string, url: string): Promise<boolean> => {
    invalidateLocalPoster(id);
    if (!isTauri || !url) return false;
    try { await invoke('remove_poster', { id }); } catch {}
    return await cachePoster(id, url);
};

/**
 * Backfills the local cache for every tracked item that has a remote poster
 * but no local copy. Idempotent: already-cached items only cost one memoized
 * lookup. Fire-and-forget by design; call it after the collection loads and
 * whenever items are added or synced.
 */
export const sweepPosterCache = (items: MediaItem[], updateItem: (id: string, updates: Partial<MediaItem>) => void) => {
    (async () => {
        for (const item of items) {
            try {
                if (!item.posterUrl || isPlaceholderPosterUrl(item.posterUrl)) continue;
                if (item.posterLocalAt) continue;
                const local = await getLocalPoster(item.id);
                if (local) {
                    updateItem(item.id, { posterLocalAt: Date.now() });
                    continue;
                }
                const ok = await cachePoster(item.id, item.posterUrl);
                if (ok) updateItem(item.id, { posterLocalAt: Date.now() });
                await sleep(250); // gentle pacing so a cold sweep doesn't hammer the network
            } catch {
                // network misses are expected on unproxied devices; the sync
                // backfill will deliver the file instead
            }
        }
    })();
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const retryAt = new Map<string, number>();
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
// Automatic placeholder recovery can run for every visible card at once;
// bound concurrency so a big collection doesn't burst the poster sources.
const RETRY_MAX_CONCURRENCY = 3;
let retryActive = 0;
const retryQueue: Array<() => void> = [];
const acquireRetrySlot = (): Promise<void> => new Promise((resolve) => {
    if (retryActive < RETRY_MAX_CONCURRENCY) {
        retryActive++;
        resolve();
    } else {
        retryQueue.push(() => { retryActive++; resolve(); });
    }
});
const releaseRetrySlot = () => {
    retryActive = Math.max(0, retryActive - 1);
    const next = retryQueue.shift();
    if (next) next();
};

/**
 * Re-searches an alternative poster for an item whose image failed to load
 * (missing / placeholder / all-black). A per-item cooldown prevents fetch
 * loops when every source is unreachable. Returns a usable URL or undefined.
 */
export const resolvePosterRetry = async (item: MediaItem): Promise<string | undefined> => {
    if (item.customPosterUrl || !item.title) return undefined;
    const now = Date.now();
    if (now - (retryAt.get(item.id) || 0) < RETRY_COOLDOWN_MS) return undefined;
    retryAt.set(item.id, now);
    await acquireRetrySlot();
    try {
        const year = (item.releaseDate || '').split('-')[0] || '';
        const { picked } = await fetchPosterFromSearch(item.title, year, item.type);
        return picked || undefined;
    } catch {
        return undefined;
    } finally {
        releaseRetrySlot();
    }
};
