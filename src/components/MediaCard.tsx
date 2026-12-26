import React, { useState, useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { Star, Clock, Calendar, Heart, Check, Bookmark, MoreVertical, Info, Image as ImageIcon, Bell, BellOff, RefreshCw, Edit, Trash2, User, Users, ChevronsUp, Tags, Layers, FolderPlus, ChevronDown, ChevronUp } from 'lucide-react';
import { MediaItem, CollectionCategory, MediaType } from '../types/types';
import clsx from 'clsx';
import { useThemeStore } from '../store/useThemeStore';
import { useCollectionStore } from '../store/useCollectionStore';
import { EditMediaModal } from './EditMediaModal';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import { toast } from 'react-toastify';
import { checkUpdates, repairMediaItem, FALLBACK_POSTER, isPlaceholderPosterUrl, isUpdateCheckBusy, withTimeout, checkPosterUsable } from '../services/aiService';
import { getLocalPoster, cachePoster, resolvePosterRetry, replaceLocalPoster } from '../services/posterService';
import { parseSeasonSuffix } from '../services/seasonSuffix';

// Episode-grid helpers. The app's progress convention is "the last number in
// the string is the episode counter" for flat progress ("E30", "第 680 话"),
// while season-aware progress uses "S{n}E{m}".
//
// Free-text update info routinely carries dates and years ("2025年放送中",
// "第3期（2025）", "2026-10-03 起每周播出"), and blindly taking the last
// digit-group rendered those as "已更新至 2025 集". A digit-group therefore
// only counts as an episode when it is not date-shaped, and a bare 4-digit
// 1900–2100 number is treated as a year unless an explicit episode marker
// ("第N集" / "更新至N集") claims it.
// Manual per-card refresh wait cap: repair + update check are search/AI
// round-trips that normally finish within this window. Beyond it the button
// releases with a timeout toast while the backend check continues under the
// global singleton lock.
const REFRESH_WAIT_MS = 45000;

const isEpisodeCandidate = (n: number, before: string, after: string, hasUnit: boolean): boolean => {
    // Date separators ("-03", "10/03") glue digit-groups into dates just like
    // 年/月/日 do; a trailing 期/季 marks a cour or season, not an episode.
    if (/[年月日/-]$/.test(before) || /^[年月日期季/-]/.test(after)) return false;
    if (!hasUnit && n >= 1900 && n <= 2100) return false;
    return n > 0;
};

const lastNumber = (str?: string): number | null => {
    if (!str) return null;
    let best: number | null = null;
    // Explicit episode markers win over any bare trailing number. "期"/"季"
    // are deliberately absent from the unit class — 第3期 is a cour, not an
    // episode count.
    const marker = /(?:更新至|已更新至|更新到|已更新到)\s*(?<verb>\d+)|第\s*(?<unit>\d+)\s*[集话話章]|episode\s*(?<ep>\d+)|chapter\s*(?<chap>\d+)|\be(?:p)?\s*\.?\s*(?<e>\d+)\b/gi;
    for (const m of str.matchAll(marker)) {
        const raw = m.groups?.verb ?? m.groups?.unit ?? m.groups?.ep ?? m.groups?.chap ?? m.groups?.e;
        if (!raw) continue;
        const n = parseInt(raw, 10);
        if (!Number.isFinite(n)) continue;
        const rawStart = m.index! + m[0].indexOf(raw);
        const after = str.slice(rawStart + raw.length, rawStart + raw.length + 1);
        // "更新至2025年10月" — the verb marker promises an episode, but a date
        // unit glued to the number means it is part of a date, not a count.
        if (/^[年月日期季]/.test(after)) continue;
        best = n;
    }
    if (best != null) return best;
    for (const m of str.matchAll(/\d+/g)) {
        const n = parseInt(m[0], 10);
        if (!Number.isFinite(n)) continue;
        const before = m.index! > 0 ? str.slice(m.index! - 1, m.index!) : '';
        const after = str.slice(m.index! + m[0].length, m.index! + m[0].length + 1);
        // Date separators glue digit-groups into dates ("2026-10-03").
        if (!isEpisodeCandidate(n, before, after, false)) continue;
        best = n;
    }
    return best;
};

const withLastNumber = (str: string, n: number): string => {
    const match = str.match(/(\d+)(?!.*\d)/);
    if (!match) return `E${n}`;
    return str.substring(0, match.index!) + String(n).padStart(match[0].length, '0') + str.substring(match.index! + match[0].length);
};

interface MediaCardProps {
  item: MediaItem;
  onAction?: (item: MediaItem, category: CollectionCategory) => void;
  showActions?: boolean;
  index?: number;
  layoutId?: string;
  onClick?: () => void;
  className?: string;
  variant?: 'search' | 'collection';
  isSelectionMode?: boolean;
  isSelected?: boolean;
  onStartCollection?: () => void;
  /** Start on the back (metadata) face — the detail overlay on mobile does
   *  this so Edit/actions stay reachable without a hover interaction. */
  defaultFlipped?: boolean;
  /** Render an explicit flip toggle on both faces (touch surfaces without
   *  hover, e.g. the mobile detail overlay). */
  showFlipToggle?: boolean;
  /** Provided when the card is rendered inside a fullscreen detail overlay:
   *  completing an interaction (pin/unpin) calls it to close the overlay
   *  instead of just flipping back. */
  onRequestClose?: () => void;
}

export const MediaCard: React.FC<MediaCardProps> = ({
  item,
  onAction,
  showActions = true,
  index = 0,
  layoutId,
  onClick,
  className,
  variant = 'search',
  isSelectionMode,
  isSelected,
  onStartCollection,
  onRequestClose,
  defaultFlipped = false,
  showFlipToggle = false
}) => {
  const [isFlipped, setIsFlipped] = useState(defaultFlipped);
  const [isExpanded, setIsExpanded] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const { t } = useTranslation();
  const [imgLoading, setImgLoading] = useState(true);
  const [imgFailed, setImgFailed] = useState(false);
  const [isBackRefreshing, setIsBackRefreshing] = useState(false);
  // Episode list defaults to collapsed; only actively-following works start
  // expanded.
  const [gridExpanded, setGridExpanded] = useState(item.isOngoing);

  useEffect(() => {
    const checkMobile = () => setIsMobile(window.matchMedia('(max-width: 768px)').matches);
    checkMobile();
    const resizeObserver = new ResizeObserver(() => checkMobile());
    resizeObserver.observe(document.body);
    return () => resizeObserver.disconnect();
  }, []);
  
  const { theme } = useThemeStore();
  const { updateItem, removeFromCollection, moveCategory, bumpToFront } = useCollectionStore();

  const getCategoryLabel = (cat: CollectionCategory) => {
    switch (cat) {
      case CollectionCategory.TO_WATCH:
        return t('dashboard.to_watch');
      case CollectionCategory.WATCHED:
        return t('dashboard.status_watched');
      case CollectionCategory.FAVORITES:
        return t('dashboard.status_favorites');
      default:
        return String(cat);
    }
  };

  const getNextCategory = (cat?: CollectionCategory) => {
    const order: CollectionCategory[] = [
      CollectionCategory.TO_WATCH,
      CollectionCategory.WATCHED,
      CollectionCategory.FAVORITES
    ];
    const current = cat && order.includes(cat) ? cat : CollectionCategory.TO_WATCH;
    const idx = order.indexOf(current);
    return order[(idx + 1) % order.length];
  };

  const normalizeImgSrc = (value?: string): string | undefined => {
    let s = String(value ?? '').trim();
    if (!s) return undefined;
    s = s
      .replace(/^[<("'“‘\[]+/g, '')
      .replace(/[>"'”’\].,;:)]+$/g, '')
      .trim();
    if (!s) return undefined;
    const lower = s.toLowerCase();
    if (lower === 'n/a' || lower === 'na' || lower === 'null' || lower === 'undefined') return undefined;
    if (lower.includes('m.media-amazon.com/')) return undefined;
    if (lower.includes('i.ebayimg.com/') || lower.includes('ebayimg.com/')) return undefined;
    if (lower.startsWith('data:') || lower.startsWith('blob:')) return s;
    if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
    if (s.startsWith('//')) return `https:${s}`;
    if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(s)) return `https://${s}`;
    return s;
  };

  const getCategoryIcon = (category?: CollectionCategory) => {
    switch (category) {
      case CollectionCategory.FAVORITES: return <Heart className="w-4 h-4 fill-current text-red-500" />;
      case CollectionCategory.WATCHED: return <Check className="w-4 h-4 text-green-500" />;
      case CollectionCategory.TO_WATCH: return <Bookmark className="w-4 h-4 text-blue-500" />;
      default: return null;
    }
  };

  const fallbackPoster = FALLBACK_POSTER;
  const [imgSrc, setImgSrc] = useState(normalizeImgSrc(item.customPosterUrl || item.posterUrl) || fallbackPoster);
  const imgRef = useRef<HTMLImageElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // customPosterUrl is the user's explicit choice; the local cache wins
      // over the remote posterUrl (URL decay / censored networks / offline).
      if (item.customPosterUrl) {
        setImgSrc(normalizeImgSrc(item.customPosterUrl) || fallbackPoster);
        return;
      }
      // A local cache file may belong to an old/broken poster URL. Trust it
      // only when posterLocalAt marks it as freshly cached; after a repair
      // replaces posterUrl, posterLocalAt is cleared and the new remote URL
      // is shown immediately while the new file is cached in the background.
      const local = item.posterLocalAt ? await getLocalPoster(item.id) : null;
      if (cancelled) return;
      if (local) {
        setImgSrc(local);
        return;
      }
      setImgSrc(normalizeImgSrc(item.posterUrl) || fallbackPoster);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.customPosterUrl, item.posterUrl, item.posterLocalAt]);

  // A cached image can be fully loaded before React attaches onLoad, which
  // would leave the poster hidden behind the loading state forever.
  useEffect(() => {
    const el = imgRef.current;
    if (!el?.complete) return;
    if (el.naturalWidth === 0) handleImageError();
    else setImgLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imgSrc]);

  // Cards whose poster was never resolved (for example AI-only short dramas
  // added before a keyless cover source existed) self-heal once per cooldown
  // instead of sitting on the fallback black card until a manual refresh.
  // Only collection cards do this: search results are already hydrated by the
  // search page, so this avoids duplicate lookups on the same title.
  useEffect(() => {
    if (variant !== 'collection' || item.isCollection || item.customPosterUrl) return;
    if (!isPlaceholderPosterUrl(item.posterUrl) || !item.title) return;
    let cancelled = false;
    const delay = 600 + Math.min(index, 8) * 220;
    const timer = setTimeout(async () => {
      try {
        const alt = await resolvePosterRetry(item);
        if (cancelled || !alt) return;
        const ok = await cachePoster(item.id, alt);
        const uri = ok ? await getLocalPoster(item.id) : null;
        if (cancelled) return;
        updateItem(item.id, {
          posterUrl: alt,
          posterFailedAt: undefined,
          ...(uri ? { posterLocalAt: Date.now() } : { posterLocalAt: undefined })
        });
      } catch {}
    }, delay);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.posterUrl, item.customPosterUrl, variant]);

  // Recovery ladder for a broken poster (missing image, dead host, censored
  // network, or an all-black frame): local cache → backend proxy download of
  // the current URL → re-search an alternative via TMDB/OMDb/image search.
  const recoverPoster = async () => {
      const local = await getLocalPoster(item.id);
      if (local && local !== imgSrc) {
          setImgSrc(local);
          setImgFailed(false);
          setImgLoading(false);
          if (item.posterFailedAt) updateItem(item.id, { posterFailedAt: undefined });
          return;
      }
      // The webview may not reach the image host while the desktop backend
      // can (proxy-aware download) — caching the current URL locally often
      // fixes "posters never load" without changing the item.
      if (item.posterUrl && !item.customPosterUrl && !isPlaceholderPosterUrl(item.posterUrl)) {
          const ok = await cachePoster(item.id, item.posterUrl);
          if (ok) {
              const uri = await getLocalPoster(item.id);
              if (uri && uri !== imgSrc) {
                  setImgSrc(uri);
                  setImgFailed(false);
                  setImgLoading(false);
                  updateItem(item.id, { posterFailedAt: undefined, posterLocalAt: Date.now() });
                  return;
              }
          }
      }
      const alt = await resolvePosterRetry(item);
      if (alt) {
          await cachePoster(item.id, alt);
          const uri = await getLocalPoster(item.id);
          setImgSrc(uri || alt);
          setImgFailed(false);
          setImgLoading(false);
          updateItem(item.id, {
              posterUrl: alt,
              posterFailedAt: undefined,
              ...(uri ? { posterLocalAt: Date.now() } : { posterLocalAt: undefined })
          });
          return;
      }
      setImgSrc(FALLBACK_POSTER);
      setImgFailed(true);
      setImgLoading(false);
      if (item.posterUrl && !item.customPosterUrl && !isPlaceholderPosterUrl(item.posterUrl) && !item.posterFailedAt) {
          updateItem(item.id, { posterFailedAt: Date.now() });
      }
  };

  const handleImageError = () => {
      void recoverPoster();
  };

  // A "loaded" image can still be useless: some CDNs answer broken requests
  // with an all-black frame. Probe a CORS-enabled copy off-screen (canvas
  // readback needs CORS; non-clean hosts fail the probe and are treated as
  // fine rather than flagged incorrectly).
  const probeAllBlack = (src: string): Promise<boolean> => new Promise((resolve) => {
      try {
          const probe = new Image();
          probe.crossOrigin = 'anonymous';
          probe.onload = () => {
              try {
                  const canvas = document.createElement('canvas');
                  canvas.width = 8;
                  canvas.height = 8;
                  const ctx = canvas.getContext('2d');
                  if (!ctx) return resolve(false);
                  ctx.drawImage(probe, 0, 0, 8, 8);
                  const { data } = ctx.getImageData(0, 0, 8, 8);
                  let sum = 0;
                  for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
                  resolve(sum / (data.length / 4) / 3 < 6);
              } catch {
                  resolve(false);
              }
          };
          probe.onerror = () => resolve(false);
          probe.src = src;
      } catch {
          resolve(false);
      }
  });

  const handleImageLoad = () => {
      setImgLoading(false);
      // The fallback SVG also fires onLoad right after an error switched to it
      // — only a real poster rendering clears the failure flag.
      if (imgSrc !== FALLBACK_POSTER && item.posterFailedAt) {
          updateItem(item.id, { posterFailedAt: undefined });
      }
      if (imgSrc === FALLBACK_POSTER || item.customPosterUrl) return;
      void probeAllBlack(imgSrc).then((black) => {
          if (black) void recoverPoster();
      });
  };

  const norm = (v?: string) => (v || '').trim();
  const isUnknownText = (v?: string) => {
      const s = norm(v);
      if (!s) return true;
      const low = s.toLowerCase();
      return low === 'unknown' || s === '未知' || low === 'n/a' || low === 'na' || s === '-';
  };
  const notificationEnabled = item.notificationEnabled !== false;

  // Episode grid data. Structured seasons (from TMDB checks) render one block
  // per season; otherwise a flat grid derives from totalEpisodes or a "全N集"
  // style latestUpdateInfo, falling back to the released-to count (two states:
  // watched vs released). Long runs are windowed around the current progress.
  const isEpisodicItem = item.type === MediaType.TV_SERIES || item.type === MediaType.COMIC || item.type === MediaType.BOOK || item.type === MediaType.SHORT_DRAMA;
  const epUnitKey = item.type === MediaType.COMIC ? 'media_card.unit_hua' : item.type === MediaType.BOOK ? 'media_card.unit_zhang' : 'media_card.unit_ji';
  const EP_GRID_CAP = 60;

  const progressMatch = /S(\d+)\s*E(\d+)/i.exec(item.userProgress || '');
  const progressSeason = progressMatch ? parseInt(progressMatch[1], 10) : null;
  const progressEp = progressMatch ? parseInt(progressMatch[2], 10) : null;
  const flatWatched = lastNumber(item.userProgress);

  interface SeasonBlock {
    season: number; // 0 = flat (no season info)
    total: number;
    released: number;
    watched: number;
    start: number;
    end: number;
    windowed: boolean;
    list: number[];
  }

  const makeBlock = (season: number, total: number, released: number, watched: number): SeasonBlock => {
    const windowed = total > EP_GRID_CAP;
    const start = windowed ? Math.max(1, Math.min(watched - 30, total - EP_GRID_CAP + 1)) : 1;
    const end = windowed ? start + EP_GRID_CAP - 1 : total;
    return {
      season, total, released, watched, windowed, start, end,
      list: Array.from({ length: Math.max(0, end - start + 1) }, (_, i) => start + i)
    };
  };

  const epCaptionFor = (total: number, released: number) =>
      released < total
          ? t('media_card.episodes_partial', { released, total, unit: t(epUnitKey) })
          : t('media_card.episodes_total', { count: total, unit: t(epUnitKey) });

  const seasonBlocks: SeasonBlock[] | null = item.seasons && item.seasons.length > 0
      ? item.seasons.map(info => {
          const released = Math.min(info.released ?? info.total, info.total);
          let watched = 0;
          if (progressSeason != null && progressEp != null) {
              // "S{n}E{m}" implies linear progress: everything before the
              // marked season is finished.
              if (info.season < progressSeason) watched = info.total;
              else if (info.season === progressSeason) watched = Math.min(progressEp, info.total);
          } else if (info.season === item.seasons![0].season) {
              // Flat progress ("E8") predates multi-season knowledge: markWatched
              // writes season-prefixed progress once several seasons are known,
              // so an un-prefixed count belongs to the first season. Attributing
              // it to the newest season made the watched count jump around every
              // time an update check discovered a new season.
              watched = Math.min(flatWatched ?? 0, info.total);
          }
          return makeBlock(info.season, info.total, released, watched);
      })
      : null;

  const epReleased = lastNumber(item.latestUpdateInfo);
  const epTotalMatch = /全\s*(\d+)/.exec(item.latestUpdateInfo || '');
  const epTotal = item.totalEpisodes ?? (epTotalMatch ? parseInt(epTotalMatch[1], 10) : null);
  const flatMax = epTotal ?? epReleased ?? 0;
  const flatReleased = epTotal != null ? Math.min(epReleased ?? epTotal, epTotal) : flatMax;
  const flatBlock: SeasonBlock | null = !seasonBlocks && flatMax > 0
      ? makeBlock(0, flatMax, flatReleased, Math.min(flatWatched ?? 0, flatMax))
      : null;
  const flatCaption = epTotal != null && epReleased != null && epReleased < epTotal
      ? t('media_card.episodes_partial', { released: epReleased, total: epTotal, unit: t(epUnitKey) })
      : epTotal != null
          ? t('media_card.episodes_total', { count: epTotal, unit: t(epUnitKey) })
          : epReleased != null
              ? t('media_card.episodes_ongoing', { count: epReleased, unit: t(epUnitKey) })
              : '';

  const blocks: SeasonBlock[] = seasonBlocks ?? (flatBlock ? [flatBlock] : []);
  const hasGrid = blocks.length > 0;
  const gridSummary = seasonBlocks
      ? `${t('media_card.episodes_seasons', { count: seasonBlocks.length })} · ${epCaptionFor(seasonBlocks[seasonBlocks.length - 1].total, seasonBlocks[seasonBlocks.length - 1].released)}`
      : flatCaption;

  const markWatched = (block: SeasonBlock, n: number) => {
      const newProgress = seasonBlocks
          ? (item.seasons!.length > 1 ? `S${block.season}E${n}` : `E${n}`)
          : (item.userProgress ? withLastNumber(item.userProgress, n) : `E${n}`);
      updateItem(item.id, {
          userProgress: newProgress,
          ...(n >= block.released && block.released > 0 ? { hasNewUpdate: false } : {})
      });
  };

  const handleBackRefresh = async (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (isBackRefreshing) return;
      // The global singleton lock (aiService) means a check launched from the
      // dashboard/app mount is already running: a manual check would be
      // silently skipped and report "no changes" while nothing was checked.
      if (isUpdateCheckBusy()) {
          toast.info(t('media_card.check_busy'));
          return;
      }

      setIsBackRefreshing(true);
      try {
          const now = Date.now();

          // Validate the current poster too: a black/blank frame can load
          // "successfully" without raising onError, so the stored poster is
          // treated as missing and the repair path is triggered.
          let currentPosterOk = false;
          if (item.customPosterUrl) {
              currentPosterOk = true;
          } else if (item.posterUrl && !isPlaceholderPosterUrl(item.posterUrl)) {
              currentPosterOk = await checkPosterUsable(item.posterUrl);
          }
          const isPosterMissing = !currentPosterOk || !!item.posterFailedAt;
          // Season-titled TV items need refresh even when the poster loads,
          // to switch a show-level poster to the season-specific artwork.
          const needsSeasonPoster = item.type === MediaType.TV_SERIES
              && parseSeasonSuffix(item.title).season != null
              && !item.customPosterUrl;
          const isInfoMissing =
              isPosterMissing ||
              needsSeasonPoster ||
              isUnknownText(item.releaseDate) ||
              isUnknownText(item.directorOrAuthor) ||
              isUnknownText(item.description) ||
              (!item.cast || item.cast.length === 0);

          let repaired = false;
          let updated = false;
          let timedOut = false;
          // Keep a working copy so the update check sees the metadata (tmdbId,
          // season poster, etc.) that the repair step just resolved — it used
          // to run against the stale item and repeat the same lookups.
          let working: MediaItem = { ...item };
          if (!currentPosterOk && working.posterUrl && !working.customPosterUrl) {
              working.posterFailedAt = working.posterFailedAt || Date.now();
              updateItem(item.id, { posterFailedAt: working.posterFailedAt });
          }

          if (isInfoMissing) {
              // Repair is search + AI and can stall; cap the wait so the
              // button recovers instead of spinning for the backend's full
              // timeout window. A capped-out repair is simply skipped.
              const patch = await withTimeout(repairMediaItem(working), REFRESH_WAIT_MS, null);
              if (patch) {
                  // Never write a placeholder/all-black/blank poster from the
                  // repair path; repairMediaItem validates, this is a final
                  // guard for stale cached choices.
                  if (patch.posterUrl && !(await checkPosterUsable(patch.posterUrl))) {
                      delete (patch as Partial<MediaItem>).posterUrl;
                  }
                  if (Object.keys(patch).length > 0) {
                      const newPoster = patch.posterUrl && patch.posterUrl !== item.posterUrl ? patch.posterUrl : undefined;
                      if (newPoster) (patch as Partial<MediaItem>).posterLocalAt = undefined;
                      updateItem(item.id, patch);
                      working = { ...working, ...patch };
                      if (newPoster) {
                          void replaceLocalPoster(item.id, newPoster)
                              .then(ok => { if (ok) updateItem(item.id, { posterLocalAt: Date.now() }); })
                              .catch(() => {});
                      }
                      repaired = true;
                  }
              }
          }

          const isEpisodic =
              working.type === MediaType.TV_SERIES ||
              working.type === MediaType.COMIC ||
              working.type === MediaType.BOOK ||
              working.type === MediaType.SHORT_DRAMA;

          // Always check updates for episodic content on manual refresh, or if ongoing
          const shouldCheckUpdates = working.isOngoing || isEpisodic;

          if (shouldCheckUpdates) {
              const updates = await withTimeout(checkUpdates([working]), REFRESH_WAIT_MS, null);
              if (updates === null) {
                  // The check itself keeps running in the background (the
                  // singleton lock releases when it finishes); the button just
                  // stops pretending the wait is bounded.
                  timedOut = true;
              } else {
                  const update = updates.find(u => u.id === working.id);
                  if (update) {
                      const changed = update.latestUpdateInfo !== working.latestUpdateInfo;
                      let usableUpdatePoster: string | undefined;
                      if (update.posterUrl && !isPlaceholderPosterUrl(update.posterUrl)
                          && await checkPosterUsable(update.posterUrl)) {
                          usableUpdatePoster = update.posterUrl;
                      }
                      const updatePatch: Partial<MediaItem> = {
                          latestUpdateInfo: update.latestUpdateInfo,
                          ...(update.episodeSource ? { episodeSource: update.episodeSource } : {}),
                          ...(update.updateConflict !== undefined ? { updateConflict: update.updateConflict } : {}),
                          isOngoing: update.isOngoing,
                          ...(update.totalEpisodes ? { totalEpisodes: update.totalEpisodes } : {}),
                          ...(update.seasons ? { seasons: update.seasons } : {}),
                          ...(update.tmdbId ? { tmdbId: update.tmdbId, tmdbMediaType: update.tmdbMediaType } : {}),
                          ...(usableUpdatePoster ? { posterUrl: usableUpdatePoster, posterFailedAt: undefined } : {}),
                          lastCheckedAt: now,
                          hasNewUpdate: changed ? true : working.hasNewUpdate
                      };
                      const posterChanged = !!usableUpdatePoster && usableUpdatePoster !== working.posterUrl;
                      if (posterChanged) updatePatch.posterLocalAt = undefined;
                      updateItem(working.id, updatePatch);
                      working = { ...working, ...updatePatch };
                      if (usableUpdatePoster && posterChanged) {
                          void replaceLocalPoster(working.id, usableUpdatePoster)
                              .then(ok => { if (ok) updateItem(working.id, { posterLocalAt: Date.now() }); })
                              .catch(() => {});
                      }
                      // New content floats the work to the front (not a pin).
                      if (changed && update.isOngoing) {
                          bumpToFront(working.id);
                      }
                      updated = true;
                  } else {
                      updateItem(working.id, { lastCheckedAt: now });
                      working = { ...working, lastCheckedAt: now };
                  }

                  // The update may have just supplied the tmdbId (or a fresh
                  // season link) while the poster is still missing/black —
                  // run one final metadata/poster repair on the updated item.
                  if ((isPlaceholderPosterUrl(working.posterUrl) || !!working.posterFailedAt)
                      && !working.customPosterUrl && working.tmdbId) {
                      const fix = await withTimeout(repairMediaItem(working), 15000, null);
                      if (fix?.posterUrl && !isPlaceholderPosterUrl(fix.posterUrl)
                          && await checkPosterUsable(fix.posterUrl)) {
                          if (fix.posterUrl !== working.posterUrl) fix.posterLocalAt = undefined;
                          updateItem(working.id, fix);
                          if (fix.posterUrl !== working.posterUrl) {
                              void replaceLocalPoster(working.id, fix.posterUrl)
                                  .then(ok => { if (ok) updateItem(working.id, { posterLocalAt: Date.now() }); })
                                  .catch(() => {});
                          }
                          repaired = true;
                      }
                  }
              }
          }

          if (timedOut) {
              toast.info(t('media_card.refresh_timeout'));
          } else if (repaired || updated) {
              toast.success(t('media_card.refresh_success'));
          } else {
              toast.info(t('media_card.refresh_no_changes'));
          }
      } catch (err) {
          console.error(err);
          toast.error(t('media_card.refresh_error'));
      } finally {
          setIsBackRefreshing(false);
      }
  };

  return (
    <>
      <motion.div
        layoutId={layoutId}
        initial={layoutId ? undefined : { opacity: 0, y: 20 }}
        animate={layoutId ? undefined : { opacity: 1, y: 0 }}
        transition={{ delay: layoutId ? 0 : index * 0.1, duration: 0.5 }}
        className={clsx(
          "group relative w-full h-full perspective-1000",
          // Elevate above grid siblings while flipped/scaling, but stay below
          // the sticky navbar (z-50) so the flipped card can never cover the
          // top button bars.
          "md:hover:z-20",
          className
        )}
        onMouseEnter={() => !isMobile && !isEditModalOpen && setIsFlipped(true)}
        onMouseLeave={() => !isMobile && !isEditModalOpen && setIsFlipped(false)}
        onClick={() => {
            if (item.hasNewUpdate) {
                updateItem(item.id, { hasNewUpdate: false });
            }
            onClick?.();
        }}
      >
        <motion.div
          className={clsx(
            "relative w-full aspect-[1/1.48] transition-all duration-300 ease-out transform-style-3d cursor-pointer shadow-theme rounded-theme",
            // Hardware acceleration hints
            "will-change-transform backface-visibility-hidden",
            isFlipped ? "rotate-y-180" : "",
            // Depth only — no scale on hover: scaling plus the 3D flip makes
            // the card project past its grid cell onto the bars above.
            !isMobile && !isEditModalOpen && "md:group-hover:shadow-2xl",
            // Cyberpunk specific glow
            theme === 'cyberpunk' && "border border-transparent hover:border-theme-accent hover:shadow-[0_0_20px_var(--accent-primary)]"
          )}
        >
          {/* Front Side */}
          <div className={clsx(
            "absolute inset-0 backface-hidden rounded-theme overflow-hidden border-2 border-theme-border bg-theme-surface",
            // In the preserve-3d flip context, front-face children that create
            // their own compositing layers (backdrop-blur badges) escape the
            // parent's backface culling: when flipped they stay hit-testable
            // and — mirrored to the top-right — intercept clicks meant for the
            // back face's refresh button (the pinned-card bug). Silence the
            // hidden face entirely instead of relying on culling.
            isFlipped && "pointer-events-none"
          )}>
            <div className="relative h-full w-full">
              {item.isCollection && (
                  <div className="absolute top-2 left-2 z-20 bg-black/60 backdrop-blur-md p-1.5 rounded-md text-white border border-white/10 shadow-lg">
                      <Layers className="w-4 h-4" />
                  </div>
              )}

              {item.isPinned && (
                  <div className={clsx(
                      "absolute top-2 z-20 bg-theme-accent/80 backdrop-blur-md p-1.5 rounded-md text-theme-bg border border-theme-accent/40 shadow-lg",
                      item.isCollection ? "left-10" : "left-2"
                  )}>
                      <ChevronsUp className="w-4 h-4" />
                  </div>
              )}

              {/* Selection Overlay */}
              {isSelectionMode && (
                  <div className={clsx(
                      "absolute inset-0 z-30 flex items-center justify-center transition-all duration-200",
                      isSelected ? "bg-theme-accent/20 backdrop-blur-[2px]" : "bg-black/40 hover:bg-black/20"
                  )}>
                       <div className={clsx(
                           "w-12 h-12 rounded-full border-2 flex items-center justify-center transition-all duration-200 shadow-xl",
                           isSelected ? "bg-theme-accent border-theme-accent scale-110" : "border-white/50 bg-black/20 scale-100 hover:scale-105"
                       )}>
                           {isSelected && <Check className="w-6 h-6 text-white" />}
                       </div>
                  </div>
              )}

              {/* Explicit flip toggle (touch surfaces without hover, e.g. the
                  mobile detail overlay): flip to the metadata face. */}
              {showFlipToggle && (
                <div className="absolute top-2 left-2 z-20">
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsFlipped(!isFlipped);
                    }}
                    className="bg-black/60 backdrop-blur-md p-1.5 rounded-full border border-white/10 text-white active:scale-95 transition-transform"
                    aria-label={t('media_card.flip_card')}
                  >
                    <Info className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              <img
                key={imgSrc}
                ref={imgRef}
                src={imgSrc}
                alt={item.title}
                onError={handleImageError}
                onLoad={handleImageLoad}
                className={clsx(
                  "w-full h-full object-cover transition-transform duration-700 group-hover:scale-110",
                  imgLoading ? "opacity-0" : "opacity-100",
                  isFlipped ? "scale-x-[-1]" : ""
                )}
                loading="lazy"
                referrerPolicy="no-referrer"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/40 to-transparent" />
              
              {/* Category Badge */}
              {item.category && (
                <div className="absolute top-2 right-2 md:top-3 md:right-3 bg-black/60 backdrop-blur-md p-1 md:p-1.5 rounded-full border border-white/10">
                  {getCategoryIcon(item.category)}
                </div>
              )}

              {/* New Update Red Dot */}
              {item.isOngoing && item.hasNewUpdate && (
                <div className="absolute top-3 right-10 w-3 h-3 bg-red-500 rounded-full border border-white animate-pulse shadow-lg z-10" />
              )}

              {/* Content Overlay */}
              <div className="absolute bottom-0 left-0 right-0 p-2.5 md:p-4 transform transition-transform duration-300 group-hover:translate-y-[-10px]">
                {(imgLoading && !imgFailed) && (
                  <p className="text-xs text-yellow-300 mb-1">{t('media_card.image_loading')}</p>
                )}
                {imgFailed && (
                  <p className="text-xs text-red-400 mb-1">{t('media_card.image_failed')}</p>
                )}
                <div className="flex items-center gap-2 mb-1 md:mb-2">
                  <span className="px-1.5 py-0.5 md:px-2 text-[10px] font-bold uppercase tracking-wider bg-theme-accent text-theme-bg rounded-sm ring-1 ring-theme-accent/50 shadow-md">
                    {item.type}
                  </span>
                </div>
                <h3 className="text-sm md:text-lg font-bold text-white leading-tight line-clamp-1 mb-0.5 md:mb-1 font-sans text-shadow-gold">
                  {item.title}
                </h3>
                <p className="text-[10px] md:text-xs text-gray-300 line-clamp-1">
                  {item.releaseDate} • {item.directorOrAuthor}
                </p>
              </div>
            </div>
          </div>

          {/* Back Side */}
          <div className={clsx(
            "absolute inset-0 backface-hidden rotate-y-180 rounded-theme overflow-hidden flex flex-col border-2 bg-theme-surface border-theme-border text-theme-text",
            // Mirror of the front-face guard: while showing the poster, the
            // metadata face must not intercept clicks.
            !isFlipped && "pointer-events-none"
          )}>
            {/* Spotlight Effect */}
            <div className="absolute inset-0 pointer-events-none bg-gradient-to-tr from-theme-accent/5 via-transparent to-transparent opacity-50" />
            
            {/* Background Image (Added for visual appeal) */}
            <div className="absolute inset-0 z-0 opacity-25 pointer-events-none select-none overflow-hidden">
                <img src={imgSrc} className="w-full h-full object-cover filter blur-sm scale-105" alt="" />
                <div className="absolute inset-0 bg-gradient-to-t from-theme-surface via-transparent to-theme-surface/50" />
            </div>

            {/* Flip toggle on the back face: return to the poster (overlay). */}
            {showFlipToggle && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setIsFlipped(false);
                }}
                className="absolute top-2 right-9 md:top-3 md:right-11 z-20 p-1.5 md:p-2 rounded-full border transition-colors bg-theme-bg/60 backdrop-blur-md border-theme-border text-theme-subtext hover:text-theme-text hover:border-theme-accent"
                aria-label={t('media_card.show_poster')}
                title={t('media_card.show_poster')}
              >
                <ImageIcon className="w-4 h-4" />
              </button>
            )}

            {variant === 'collection' && (
              <button
                type="button"
                onClick={handleBackRefresh}
                disabled={isBackRefreshing}
                className={clsx(
                  "absolute top-2 right-2 md:top-3 md:right-3 z-20 flex items-center justify-center p-1.5 md:p-2 rounded-full border transition-colors",
                  "bg-theme-bg/60 backdrop-blur-md border-theme-border text-theme-subtext hover:text-theme-text hover:border-theme-accent",
                  isBackRefreshing && "opacity-60 cursor-not-allowed"
                )}
                aria-label={t('media_card.refresh')}
                title={isBackRefreshing ? t('media_card.refreshing') : t('media_card.refresh_tooltip')}
              >
                <RefreshCw className={clsx("w-4 h-4", isBackRefreshing && "animate-spin")} />
              </button>
            )}

            <div className="relative z-10 flex flex-col h-full p-2 md:p-4">
            <h3 className="text-xs md:text-lg 2xl:text-xl font-bold mb-1.5 md:mb-3 text-theme-accent">
              {item.title}
            </h3>

            <div className="flex-1 overflow-y-auto no-scrollbar relative pr-1">
              {/* Metadata Section */}
               <div className="mb-2 md:mb-3 space-y-1 text-[11px] md:text-xs text-theme-subtext">
                 {!isUnknownText(item.releaseDate) && (
                   <div className="flex items-center gap-2">
                     <Calendar className="w-3.5 h-3.5 flex-shrink-0 opacity-70" />
                     <span>{item.releaseDate}</span>
                   </div>
                 )}
                 
                 {!isUnknownText(item.directorOrAuthor) && (
                   <div className="flex items-center gap-2">
                     <User className="w-3.5 h-3.5 flex-shrink-0 opacity-70" />
                     <span className="line-clamp-1">{item.directorOrAuthor}</span>
                   </div>
                 )}

                 {item.cast && item.cast.length > 0 && (
                   <div className="flex items-start gap-2">
                     <Users className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 opacity-70" />
                     <span className="line-clamp-2 leading-tight">
                       {item.cast.join(', ')}
                     </span>
                   </div>
                 )}
               </div>

               <div className="w-full h-px mb-2 md:mb-3 bg-theme-border" />

              {!isUnknownText(item.description) && (
                <div className={clsx(
                  "text-[11px] md:text-sm leading-relaxed mb-2 md:mb-4 transition-all duration-300 text-theme-text",
                  !isExpanded && "line-clamp-6"
                )}>
                  {item.description}
                </div>
              )}

              {!isUnknownText(item.description) && item.description.length > 150 && (
                <button
                  onClick={(e) => { e.stopPropagation(); setIsExpanded(!isExpanded); }}
                  className="text-[10px] md:text-xs font-medium mb-2 md:mb-3 hover:underline text-theme-accent"
                >
                  {isExpanded ? t('media_card.show_less') : t('media_card.view_more')}
                </button>
              )}

              {variant === 'collection' && !isSelectionMode && (
                <div className="flex justify-end gap-1.5 md:gap-2 mb-2 md:mb-3">
                    {(!item.isCollection && onStartCollection) && (
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                onStartCollection();
                            }}
                            className="p-1.5 md:p-2 rounded-lg bg-theme-bg border border-theme-border text-theme-subtext hover:text-theme-accent hover:border-theme-accent transition-colors"
                            title={t('collection.create_collection', { defaultValue: "Create Collection" })}
                        >
                            <FolderPlus className="w-3.5 h-3.5 md:w-4 md:h-4" />
                        </button>
                    )}
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            updateItem(item.id, { isPinned: !item.isPinned });
                            // Pin/unpin completes the interaction: inside a
                            // fullscreen overlay, close it and return to the
                            // collection; on an inline grid card, flip back to
                            // the front face instead of staying open while the
                            // (deferred) re-sort moves it into place.
                            if (onRequestClose) onRequestClose();
                            else setIsFlipped(false);
                            // Tell the collection grid to defer the re-sort for
                            // a moment: the re-sort moves cards under the pointer.
                            window.dispatchEvent(new CustomEvent('collection-pin-toggled', { detail: { id: item.id, value: !item.isPinned } }));
                        }}
                        className={clsx(
                          "p-1.5 md:p-2 rounded-lg border transition-colors",
                          item.isPinned
                            ? "bg-theme-accent text-theme-bg border-theme-accent"
                            : "bg-theme-bg border-theme-border text-theme-subtext hover:text-theme-accent hover:border-theme-accent"
                        )}
                        title={item.isPinned ? t('media_card.unpin') : t('media_card.pin')}
                    >
                        <ChevronsUp className="w-3.5 h-3.5 md:w-4 md:h-4" />
                    </button>
                </div>
              )}

              {/* User Review Snippet (Collection Mode) */}
              {variant === 'collection' && item.userReview && (
                <div className="mb-2 md:mb-3 p-1.5 md:p-2 rounded border bg-theme-bg border-theme-border text-theme-subtext overflow-hidden max-h-24 prose prose-sm max-w-none prose-p:text-xs prose-p:text-theme-subtext prose-p:m-0 prose-p:leading-relaxed prose-headings:text-xs prose-headings:text-theme-subtext prose-headings:m-0 prose-ul:m-0 prose-li:m-0 prose-li:text-theme-subtext">
                   <ReactMarkdown>{item.userReview}</ReactMarkdown>
                </div>
              )}
              
              {item.isOngoing && (
                <div className="flex items-center gap-2 text-xs 2xl:text-sm font-medium text-theme-accent mb-3">
                  <Clock className="w-3 h-3 2xl:w-4 2xl:h-4" />
                  <span>{t('media_card.ongoing')}</span>
                </div>
              )}

              {/* Tracking Section for Episodic Series in Collection */}
              {isEpisodicItem && item.category && (
                <div className="mt-1.5 md:mt-2 p-2 md:p-3 2xl:p-4 rounded-lg mb-2 md:mb-3 border bg-theme-bg/50 border-theme-border">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-[10px] 2xl:text-xs font-bold uppercase tracking-wider text-theme-accent">{t('media_card.tracking')}</span>

                    <div className="flex gap-2">
                        <button
                        onClick={(e) => {
                            e.stopPropagation();
                            updateItem(item.id, { notificationEnabled: !notificationEnabled });
                        }}
                        className={clsx(
                            "transition-colors",
                            notificationEnabled
                            ? "text-theme-accent"
                            : "text-theme-subtext"
                        )}
                        title={t('media_card.toggle_updates')}
                        >
                        {notificationEnabled ? <Bell className="w-3.5 h-3.5 2xl:w-4 2xl:h-4" /> : <BellOff className="w-3.5 h-3.5 2xl:w-4 2xl:h-4" />}
                        </button>
                    </div>
                  </div>

                  {/* Episode grid: one button per episode. Click marks
                      "watched up to here" (this episode and all before it).
                      Colors adapt to the active theme via theme tokens:
                      watched = accent, released = surface, unreleased = dimmed.
                      Collapsed by default; only following works start open. */}
                  {hasGrid && (
                    <div>
                      <button
                        onClick={(e) => { e.stopPropagation(); setGridExpanded(!gridExpanded); }}
                        className="w-full flex items-center justify-between gap-2 text-[10px] text-theme-subtext hover:text-theme-text transition-colors"
                        title={gridExpanded ? t('media_card.episodes_hide') : t('media_card.episodes_show')}
                      >
                        <span className="truncate">{gridSummary}</span>
                        {gridExpanded ? <ChevronUp className="w-3.5 h-3.5 flex-shrink-0" /> : <ChevronDown className="w-3.5 h-3.5 flex-shrink-0" />}
                      </button>
                      {gridExpanded && (
                        <div className="mt-1.5 space-y-2.5">
                          {blocks.map(block => (
                            <div key={block.season}>
                              <div className="text-[10px] text-theme-subtext mb-1">
                                {seasonBlocks ? `S${block.season} · ` : ''}
                                {block.windowed ? `${t('media_card.episodes_window', { start: block.start, end: block.end })} · ` : ''}
                                {seasonBlocks ? epCaptionFor(block.total, block.released) : ''}
                              </div>
                              <div className="grid grid-cols-5 gap-1.5">
                                {block.list.map(n => {
                                  const isWatched = n <= block.watched;
                                  const isReleased = n <= block.released;
                                  return (
                                    <button
                                      key={n}
                                      onClick={(e) => {
                                          e.stopPropagation();
                                          markWatched(block, n);
                                      }}
                                      className={clsx(
                                        "py-1 rounded text-[10px] font-medium text-center transition-colors",
                                        isWatched
                                          ? "bg-theme-accent text-theme-bg border-theme-accent"
                                          : isReleased
                                              ? "bg-theme-surface text-theme-text border-theme-border hover:border-theme-accent"
                                              : "bg-theme-bg text-theme-subtext border-theme-border opacity-50",
                                        n === block.watched ? "border-2" : "border"
                                      )}
                                      title={t('media_card.episode_mark', { n })}
                                    >
                                      {String(n).padStart(2, '0')}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Update-source disagreement (provenance conflict or a
                      manual total a source tried to overwrite): kept stored
                      by the update guard, shown so the count refusing to
                      change is never silent. */}
                  {item.updateConflict && (
                    <p className="mt-2 text-[10px] leading-relaxed text-yellow-600 dark:text-yellow-500 bg-yellow-500/10 border border-yellow-500/20 rounded px-2 py-1">
                      {item.updateConflict}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Actions */}
            {variant === 'collection' ? (
              <div className="mt-1.5 md:mt-4 flex gap-1.5 md:gap-2 relative z-10">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setIsEditModalOpen(true);
                  }}
                  className="flex-1 flex items-center justify-center gap-1 md:gap-2 py-1 md:py-2 rounded-lg text-[10px] md:text-sm font-medium transition-colors bg-theme-accent text-theme-bg hover:bg-theme-accent-hover border md:border-2 border-theme-accent focus:outline-none focus:ring-2 focus:ring-theme-accent"
                >
                  <Edit className="w-3.5 h-3.5 md:w-4 md:h-4" />
                  {t('media_card.edit')}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    const next = getNextCategory(item.category);
                    if (onAction) {
                      onAction(item, next);
                    } else {
                      moveCategory(item.id, next);
                      toast.success(t('collection.moved_toast', { title: item.title, category: getCategoryLabel(next) }));
                    }
                  }}
                  className="flex items-center justify-center px-1.5 py-1 md:px-3 md:py-2 rounded-lg font-medium transition-colors bg-theme-bg text-theme-text hover:bg-theme-bg-hover border md:border-2 border-theme-border focus:outline-none focus:ring-2 focus:ring-theme-accent"
                  title={t('media_card.change_category')}
                >
                  {getCategoryIcon(item.category) ?? <Tags className="w-3.5 h-3.5 md:w-4 md:h-4" />}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setShowDeleteConfirm(true);
                  }}
                  className="flex items-center justify-center px-1.5 py-1 md:px-3 md:py-2 rounded-lg font-medium transition-colors bg-theme-accent-warm text-theme-bg hover:bg-theme-accent-warm-2 border md:border-2 border-theme-accent-warm focus:outline-none focus:ring-2 focus:ring-theme-accent"
                  title={t('media_card.delete')}
                >
                  <Trash2 className="w-3.5 h-3.5 md:w-4 md:h-4" />
                </button>
              </div>
            ) : (
              showActions && onAction && (
                <div className="mt-4 grid grid-cols-3 gap-2">
                <button 
                  onClick={(e) => { e.stopPropagation(); onAction(item, CollectionCategory.FAVORITES); }}
                  className="flex flex-col items-center justify-center p-2 rounded-lg transition-colors hover:bg-theme-bg text-theme-subtext hover:text-red-500 border-2 border-theme-border focus:outline-none focus:ring-2 focus:ring-theme-accent"
                  title={t('media_card.action_favorite_title')}
                >
                  <Heart className="w-5 h-5 mb-1" />
                  <span className="text-[10px]">{t('media_card.action_like')}</span>
                </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); onAction(item, CollectionCategory.TO_WATCH); }}
                    className="flex flex-col items-center justify-center p-2 rounded-lg transition-colors hover:bg-theme-bg text-theme-subtext hover:text-blue-500 border-2 border-theme-border focus:outline-none focus:ring-2 focus:ring-theme-accent"
                    title={t('media_card.action_towatch_title')}
                  >
                    <Bookmark className="w-5 h-5 mb-1" />
                    <span className="text-[10px]">{t('media_card.action_save')}</span>
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); onAction(item, CollectionCategory.WATCHED); }}
                    className="flex flex-col items-center justify-center p-2 rounded-lg transition-colors hover:bg-theme-bg text-theme-subtext hover:text-green-500 border-2 border-theme-border focus:outline-none focus:ring-2 focus:ring-theme-accent"
                    title={t('media_card.action_watched_title')}
                  >
                    <Check className="w-5 h-5 mb-1" />
                    <span className="text-[10px]">{t('media_card.action_done')}</span>
                  </button>
                </div>
              )
            )}
            </div>
          </div>
        </motion.div>
      </motion.div>

      {/* Edit Modal */}
      {isEditModalOpen && (
        <EditMediaModal 
          item={item} 
          onClose={() => setIsEditModalOpen(false)} 
          onDelete={() => removeFromCollection(item.id)}
        />
      )}

      {showDeleteConfirm && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="max-w-sm w-full rounded-2xl shadow-2xl border p-6 relative z-10 transition-colors duration-300 bg-theme-surface border-theme-border">
            <div className="text-center mb-4">
              <h3 className="text-lg font-bold text-theme-text">{t('media_card.delete')}</h3>
              <p className="mt-2 text-sm text-theme-subtext">{t('edit_modal.delete_confirm')}</p>
            </div>
            <div className="flex gap-3 justify-end">
              <button
                type="button"
                className="px-4 py-2 rounded-lg font-medium transition-colors bg-theme-surface text-theme-text border border-theme-border hover:bg-theme-bg"
                onClick={() => setShowDeleteConfirm(false)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="px-4 py-2 rounded-lg font-medium transition-colors bg-theme-accent-warm text-theme-bg hover:bg-theme-accent-warm-2"
                onClick={() => { removeFromCollection(item.id); setShowDeleteConfirm(false); }}
              >
                {t('media_card.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
