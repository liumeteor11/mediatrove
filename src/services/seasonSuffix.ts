// Season-suffix parsing shared by TMDB search, poster lookup and update checks.
// TMDB's search endpoint matches show titles only, so a query like
// "Signal Part 2" must be split into { base: "Signal", season: 2 } before the
// show is looked up and its /tv/{id}/season/{n} details are fetched.

const CJK_DIGITS: Record<string, number> = { '零': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
const parseCjkNumber = (s: string): number | null => {
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    if (CJK_DIGITS[s] !== undefined) return CJK_DIGITS[s];
    if (s === '十') return 10;
    const mTeens = s.match(/^十([一二三四五六七八九])$/); if (mTeens) return 10 + CJK_DIGITS[mTeens[1]];
    const mTens = s.match(/^([一二三四五六七八九])十$/); if (mTens) return CJK_DIGITS[mTens[1]] * 10;
    const mTensOnes = s.match(/^([一二三四五六七八九])十([一二三四五六七八九])$/); if (mTensOnes) return CJK_DIGITS[mTensOnes[1]] * 10 + CJK_DIGITS[mTensOnes[2]];
    return null;
};

// Split a season suffix off a title: "终极名单 第二季" / "The Witcher Season 5" /
// "Title S2" / "Title S2E7" / "Signal Part Two" / "Title（第2季）" → { base, season }.
// TMDB search does not handle season suffixes (and matches only show-level
// entries), so callers search the stripped base title and can then fetch
// season-specific artwork/details.
// Anime cour numbering ("第3期") and season info buried in a trailing
// parenthesized segment ("乱马1/2（2024年重制版动画·第3期）") are stripped too —
// otherwise those titles never resolve on TMDB and their episode counts stay
// at the mercy of free-text update info.
const ROMAN_SEASON_NUMBERS: Record<string, number> = {
    i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10
};

const WORD_SEASON_NUMBERS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
    eighteen: 18, nineteen: 19, twenty: 20,
    first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
    eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16,
    seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
};

const parseNumberToken = (raw: string): number | null => {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return null;
    const ordinal = s.match(/^(\d{1,3})(?:st|nd|rd|th)$/);
    if (ordinal) return parseInt(ordinal[1], 10);
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const roman = ROMAN_SEASON_NUMBERS[s];
    if (roman) return roman;
    const word = WORD_SEASON_NUMBERS[s];
    if (word) return word;
    return parseCjkNumber(s);
};

const splitInnerSeason = (prefix: string): { base: string; season: number | null } => {
    const p = String(prefix || '').trim();
    const parsed = parseSeasonSuffix(p);
    return parsed.base ? parsed : { base: p, season: null };
};

const cleanSeasonBase = (base: string): string =>
    String(base || '').trim().replace(/[\s:：\-–—,，]+$/, '').trim();

export const parseSeasonSuffix = (title: string): { base: string; season: number | null } => {
    const t = String(title || '').trim();
    // Trailing alias parentheses after a season marker:
    // "Signal: Part 2 (The Second Signal)" -> parse "Signal: Part 2".
    const alias = t.match(/^(.+?)\s*[（(][^（）()]{1,100}[)）]\s*$/);
    if (alias && alias[1] && /(?:\bpart\b|\bseason\b|第\s*[零一二三四五六七八九十\d]+\s*[季部期])/i.test(alias[1])) {
        const inner = parseSeasonSuffix(alias[1].trim());
        if (inner.season != null && inner.base) return inner;
    }
    let m = t.match(/^(.+?)[（(]([^（）()]*第[零一二三四五六七八九十\d]+[期季][^（）()]*)[)）]\s*$/);
    if (m && m[1]) {
        const base = m[1].trim();
        const inner = m[2].match(/第([零一二三四五六七八九十\d]+)[期季]/);
        const n = inner ? parseCjkNumber(inner[1]) : null;
        if (base && n && n > 0) return { base: cleanSeasonBase(base), season: n };
    }
    m = t.match(/^(.+?)\s*[（(]?\s*第([零一二三四五六七八九十\d]+)[期季]\s*[)）]?\s*$/);
    if (m && m[1]) {
        const n = parseCjkNumber(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    // Trailing parenthetical alias that carries the season marker:
    // "The Second Signal (Signal: Part 2)" -> parse the parenthetical.
    const paren = t.match(/^(.+?)\s*[（(]([^（）()]{1,100})[)）]\s*$/);
    if (paren && paren[2]) {
        const inner = parseSeasonSuffix(paren[2].trim());
        if (inner.season != null && inner.base) return inner;
    }
    // Episode-qualified season forms (must run before the standalone S2 /
    // Season 2 patterns; "Signal S2E7" and "Signal 第2季 第7集" keep season 2).
    m = t.match(/^(.+?)\s+s(\d{1,2})\s*[eE](\d{1,4})\s*$/i);
    if (m && m[1]) {
        const n = parseInt(m[2], 10);
        if (n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s+season\s+([a-z]+|\d{1,2}|[零一二三四五六七八九十]+)\s+(?:episode|ep\.?)\s*\d{1,4}\s*$/i);
    if (m && m[1]) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s*第\s*([零一二三四五六七八九十\d]+)\s*[季期]\s*第\s*[零一二三四五六七八九十\d]+\s*[集话話]\s*$/);
    if (m && m[1]) {
        const n = parseCjkNumber(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    // "Signal Part 2" / "Signal Part Two" / "X Pt. 2" / "某剧 第2部":
    // TMDB names a season this way (Signal S2 is literally "Signal Part 2"),
    // but its search endpoint matches show titles only.
    m = t.match(/^(.+?)\s*[（(]?\s*(?:part|pt\.?)\s*([ivx]+|\d{1,3}(?:st|nd|rd|th)?|[a-z]+|[零一二三四五六七八九十]+)\s*[)）]?\s*$/i);
    if (m && m[1]) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s*第([零一二三四五六七八九十\d]+)(?:部|部分)\s*$/);
    if (m && m[1]) {
        const n = parseCjkNumber(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s+(?:season\s*)?s(\d{1,2})\s*$/i);
    if (m) {
        const n = parseInt(m[2], 10);
        if (n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s+season\s+([a-z]+|\d{1,2}|[零一二三四五六七八九十]+)\s*$/i);
    if (m) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s+(\d{1,2}(?:st|nd|rd|th))\s+season\s*$/i);
    if (m) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    m = t.match(/^(.+?)\s+([a-z]+)\s+season\s*$/i);
    if (m) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) return { base: cleanSeasonBase(m[1]), season: n };
    }
    // Episode / freshness qualifiers without a season number: strip them so
    // the remaining base title can be searched ("Signal S3E1" handled above,
    // "Signal 最新一集", "Signal EP07", "Signal 第7集").
    m = t.match(/^(.+?)\s+(?:episode|ep\.?)\s*\d{1,4}\s*$/i);
    if (m && m[1]) return splitInnerSeason(m[1]);
    m = t.match(/^(.+?)\s*第\s*[零一二三四五六七八九十\d]+\s*[集话話]\s*$/);
    if (m && m[1]) return splitInnerSeason(m[1]);
    m = t.match(/^(.+?)\s+(?:最新一?[集话話]|最新一?季|最新更新|更新至.*|latest\s+(?:episode|season)|new\s+episode)\s*$/i);
    if (m && m[1]) return splitInnerSeason(m[1]);
    return { base: t, season: null };
};

export interface NormalizedSearchQuery {
    raw: string;
    base: string;
    season: number | null;
    year: number | null;
    /** Cleaned query used for relevance scoring/token matching: category words
     *  and edition noise removed, while season/series words stay intact
     *  ("signal part 2" keeps "part 2"). */
    coreQuery: string;
    /** Media type hinted by words in the query (小说/电影/电视剧...). */
    typeHint?: string;
    /** Query asks for a complete series/collection (完整版/全集/三部曲...). */
    wantsComplete?: boolean;
    /** Alternative title forms to try when the literal/base lookup misses
     *  (e.g. "沙丘 第二部" -> "沙丘2"). */
    alternates?: string[];
    /** Language/country constraints extracted from qualifier words
     *  ("signal Korean 2" -> languages ["ko"], countries ["KR"]). */
    qualifierLanguages?: string[];
    qualifierCountries?: string[];
}

const extractTrailingYear = (input: string): { text: string; year: number | null } => {
    const m = input.match(/^(.*?)(?:\s*[（(]\s*(19\d{2}|20\d{2})\s*[)）]|\s+(19\d{2}|20\d{2}))\s*$/);
    if (!m) return { text: input, year: null };
    const rest = (m[1] || '').trim();
    const y = parseInt(m[2] || m[3], 10);
    if (!rest || !isFinite(y)) return { text: input, year: null };
    return { text: rest, year: y };
};

const cleanCategoryNoise = (input: string, labels: string[], opts: { stripQuotes?: boolean; stripAuthor?: boolean; stripLeadingLabel?: boolean } = {}): string => {
    let t = String(input || '').trim();
    if (!labels.length) return t;
    const group = labels.join('|');
    const bracketRe = new RegExp(`[（(\\[【]\\s*(?:${group})\\s*[)）\\]】]`, 'gi');
    const suffixRe = new RegExp(`\\s+(?:${group})\\s*$`, 'gi');
    const leadingRe = new RegExp(`^(?:${group})\\s+`, 'gi');
    if (opts.stripQuotes) {
        t = t.replace(/^[《「『"“'‘]+|[》」』"”'’]+$/g, '').trim();
    }
    for (let i = 0; i < 4; i++) {
        const prev = t;
        if (opts.stripQuotes) t = t.replace(/^[《「『"“'‘]+|[》」』"”'’]+$/g, '').trim();
        t = t.replace(bracketRe, ' ').replace(/\s+/g, ' ').trim();
        t = t.replace(suffixRe, '').trim();
        if (opts.stripLeadingLabel) t = t.replace(leadingRe, '').trim();
        if (t === prev) break;
    }
    if (opts.stripAuthor) {
        t = t.replace(/\s*作者[:：]\s*.*$/u, '').trim();
        t = t.replace(/\s+\S{1,12}\s*著$/u, '').trim();
    }
    return t.replace(/\s+/g, ' ').trim();
};

const MOVIE_NOISE_LABELS = [
    '导演剪辑版', '导演版', '加长版', '加长剪辑版', '未删减版', '无删减版', '完整版',
    '蓝光版?', '4K修复版?', '4k修复版?', '高清版?', '国语版?', '粤语版?', '中字版?', '正片',
];
const ALL_NOISE_LABELS = [
    ...MOVIE_NOISE_LABELS,
    '高清', '超清', '全集', '合集', '精校版', '校对版', '修订版', '无广告版?', '在线观看', '免费观看',
];
const BOOK_NOISE_LABELS = [
    '精校版', '校验版', '校对版', '完整版', '完结版', '修订版', '全集', '全本', '新版',
    'TXT', 'EPUB', 'MOBI', 'PDF', '在线完整版', '无删减', '插图版', '典藏版', '纪念版', '套装',
];
const MUSIC_NOISE_LABELS = [
    '专辑', '原声带', '原声音乐', 'OST', '原声', '单曲', 'EP', 'Single',
    'Deluxe\\s+Edition', 'Deluxe', 'Remastered', 'Complete\\s+Edition', 'Complete',
    '无损', '试听', '完整版', 'MP3', 'FLAC', 'Hi-?Res', '初回限定盘?', '通常盘', '期间限定盘?',
];
const SHORT_DRAMA_NOISE_LABELS = [
    '短剧', '微短剧', '合集', '全集', '完整版', '未删减', '无删减', '无广告版?',
    '在线观看', '免费观看', '高清', '超清', '已完结',
    '第\\s*\\d+\\s*[-~到至]\\s*\\d+\\s*集', '全\\s*\\d+\\s*集', '\\d{1,3}\\s*[-~]\\s*\\d{1,3}\\s*集',
    '第\\s*\\d+\\s*集', '更新至.*',
];

const QUERY_TYPE_WORDS: Array<[string, string[]]> = [
    ['Short Drama', ['短剧', '微短剧']],
    ['Comic', ['漫画']],
    ['Book', ['小说', '原著', '书籍', '图书', '电子书', '有声书']],
    ['Movie', ['电影', '影片']],
    ['Music', ['音乐', '歌曲', '专辑', '原声带', '原声', '单曲', 'ost']],
    ['TV Series', ['电视剧', '剧集', '连续剧', '美剧', '韩剧', '日剧', '英剧', '国产剧', '动画', '动漫', '动画片', '番剧']],
];
const QUERY_TYPE_WORD_MAP: Record<string, string> = (() => {
    const map: Record<string, string> = {};
    for (const [hint, words] of QUERY_TYPE_WORDS) {
        for (const w of words) map[w.toLowerCase()] = hint;
    }
    return map;
})();
const COMPLETE_WORDS = new Set([
    '完整版', '全集', '合集', '全系列', '全套', '全部', '系列', '三部曲',
    'complete edition', 'complete series', 'full series', 'trilogy', 'complete collection',
]);

const stripQueryModifiers = (input: string): { text: string; typeHint?: string; wantsComplete: boolean } => {
    let text = String(input || '');
    let typeHint: string | undefined;
    let wantsComplete = false;
    const setHint = (hint: string) => { if (!typeHint) typeHint = hint; };

    // English type/edition words are only stripped when trailing: titles like
    // "Movie 43" or "Book of Eli" must keep their leading word.
    const englishEndGroups: Array<[RegExp, string]> = [
        [/\b(?:short\s+drama|mini\s+drama|micro\s+drama|vertical\s+drama)\s*$/i, 'hint:Short Drama'],
        [/\b(?:complete\s+edition|complete\s+series|full\s+series|trilogy|complete\s+collection)\s*$/i, 'complete'],
        [/\b(?:(?:tv\s+)?series|tv\s+show|tv|drama|anime|animation)\s*$/i, 'hint:TV Series'],
        [/\b(?:novels?|books?|ebooks?|audiobooks?)\s*$/i, 'hint:Book'],
        [/\b(?:comics?|manga)\s*$/i, 'hint:Comic'],
        [/\b(?:movies?|films?|cinema)\s*$/i, 'hint:Movie'],
        [/\b(?:albums?|music|songs?|soundtrack|ost)\s*$/i, 'hint:Music'],
    ];
    for (let pass = 0; pass < 3; pass++) {
        let changed = false;
        for (const [re, action] of englishEndGroups) {
            if (!re.test(text)) continue;
            const next = text.replace(re, '').trim();
            if (!next) continue;
            text = next;
            if (action === 'complete') wantsComplete = true;
            else setHint(action.slice('hint:'.length));
            changed = true;
            break;
        }
        if (!changed) break;
    }

    const tokens = text.split(/\s+/).map(s => s.trim()).filter(Boolean);
    const kept: string[] = [];
    for (let token of tokens) {
        const lower = token.toLowerCase();
        if (COMPLETE_WORDS.has(lower)) { wantsComplete = true; continue; }
        const hinted = QUERY_TYPE_WORD_MAP[lower];
        if (hinted) { setHint(hinted); continue; }
        // Adjacent Chinese modifiers without spaces ("三体小说", "三体完整版").
        const m = token.match(/^(.+?)(短剧|电视剧|剧集|连续剧|漫画|小说|原著|电影|音乐|专辑|完整版|全集|合集|三部曲)$/);
        if (m && m[1].trim().length >= 2) {
            const mod = m[2];
            if (COMPLETE_WORDS.has(mod)) wantsComplete = true;
            else {
                const h = QUERY_TYPE_WORD_MAP[mod.toLowerCase()];
                if (h) setHint(h);
            }
            token = m[1].trim();
        }
        if (token) kept.push(token);
    }
    return { text: kept.join(' ').trim(), typeHint, wantsComplete };
};

const QUALIFIER_HINTS: Record<string, { languages?: string[]; countries?: string[] }> = {
    korean: { languages: ['ko'], countries: ['KR'] },
    korea: { languages: ['ko'], countries: ['KR'] },
    japanese: { languages: ['ja'], countries: ['JP'] },
    japan: { languages: ['ja'], countries: ['JP'] },
    chinese: { languages: ['zh'], countries: ['CN', 'TW', 'HK'] },
    china: { languages: ['zh'], countries: ['CN', 'TW', 'HK'] },
    american: { languages: ['en'], countries: ['US'] },
    usa: { languages: ['en'], countries: ['US'] },
    british: { languages: ['en'], countries: ['GB'] },
    uk: { languages: ['en'], countries: ['GB'] },
    thai: { languages: ['th'], countries: ['TH'] },
    thailand: { languages: ['th'], countries: ['TH'] },
    hongkong: { languages: ['zh', 'cn'], countries: ['HK'] },
    taiwanese: { languages: ['zh'], countries: ['TW'] },
    taiwan: { languages: ['zh'], countries: ['TW'] },
    '韩剧': { languages: ['ko'], countries: ['KR'] },
    '韩国': { languages: ['ko'], countries: ['KR'] },
    '日剧': { languages: ['ja'], countries: ['JP'] },
    '日本': { languages: ['ja'], countries: ['JP'] },
    '美剧': { languages: ['en'], countries: ['US'] },
    '美国': { languages: ['en'], countries: ['US'] },
    '英剧': { languages: ['en'], countries: ['GB'] },
    '英国': { languages: ['en'], countries: ['GB'] },
    '泰剧': { languages: ['th'], countries: ['TH'] },
    '泰国': { languages: ['th'], countries: ['TH'] },
    '港剧': { languages: ['zh', 'cn'], countries: ['HK'] },
    '台剧': { languages: ['zh'], countries: ['TW'] },
    '国产': { languages: ['zh'], countries: ['CN'] },
    '国产剧': { languages: ['zh'], countries: ['CN'] },
    '中国大陆': { languages: ['zh'], countries: ['CN'] },
    '内地': { languages: ['zh'], countries: ['CN'] },
    tvn: { languages: ['ko'], countries: ['KR'] },
    jtbc: { languages: ['ko'], countries: ['KR'] },
    mbc: { languages: ['ko'], countries: ['KR'] },
    sbs: { languages: ['ko'], countries: ['KR'] },
    kbs: { languages: ['ko'], countries: ['KR'] },
    ocn: { languages: ['ko'], countries: ['KR'] },
};
const QUERY_QUALIFIER_WORDS = new Set([
    ...Object.keys(QUALIFIER_HINTS),
    'netflix', 'hbo', 'disney+', 'hulu', 'viki', 'kocowa', 'wavve', 'tving',
    'iqiyi', 'tencent', 'youku', 'mgtv',
    '爱奇艺', '腾讯视频', '优酷', '芒果tv', '哔哩哔哩', 'b站',
]);

const extractQueryQualifiers = (input: string): { text: string; languages: string[]; countries: string[] } => {
    const tokens = String(input || '').split(/\s+/).filter(Boolean);
    if (tokens.length <= 1) return { text: input, languages: [], countries: [] };
    const languages = new Set<string>();
    const countries = new Set<string>();
    const kept = tokens.filter(tok => {
        const key = tok.toLowerCase().replace(/[,.，。]+$/g, '');
        if (!QUERY_QUALIFIER_WORDS.has(key)) return true;
        const hint = QUALIFIER_HINTS[key];
        if (hint) {
            (hint.languages || []).forEach(l => languages.add(l));
            (hint.countries || []).forEach(c => countries.add(c));
        }
        return false;
    });
    const out = kept.join(' ').trim();
    return { text: out || input, languages: Array.from(languages), countries: Array.from(countries) };
};

const movieSequelVariants = (base: string): string[] => {
    const out = new Set<string>();
    let m = base.match(/^(.+?)\s*第\s*([零一二三四五六七八九十\d]+)\s*部$/);
    if (m && m[1]) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) {
            out.add(`${m[1].trim()}${n}`);
            out.add(`${m[1].trim()} 第${n}部`);
        }
    }
    m = base.match(/^(.+?)\s+(?:part|pt\.?)\s*([ivx]+|\d{1,3}|[a-z]+)$/i);
    if (m && m[1]) {
        const n = parseNumberToken(m[2]);
        if (n && n > 0) {
            out.add(`${m[1].trim()}${n}`);
            out.add(`${m[1].trim()} Part ${n}`);
        }
    }
    m = base.match(/^(.+?)\s+(\d{1,2})$/);
    if (m && m[1]) {
        // "沙丘 2" also try the common localized spelling "沙丘2".
        out.add(`${m[1].trim()}${m[2]}`);
    }
    out.delete(base);
    return Array.from(out);
};

// Normalized view of a search query for structured sources. Category-aware:
// generic type words (小说/电影/电视剧...) and edition noise are stripped while
// remaining tokens keep the title terms; the TV/all branch keeps the season
// parser, Movie keeps sequel markers, Book/Comic keep volume numbers, Music
// never treats "Part 2" as a season, and Short Drama strips collection noise.
export const normalizeSearchQuery = (raw: string, type?: string): NormalizedSearchQuery => {
    const original = String(raw ?? '').trim();
    const category = String(type || '');
    const isMovie = category === 'Movie';
    const isBook = category === 'Book' || category === 'Comic';
    const isMusic = category === 'Music';
    const isShortDrama = category === 'Short Drama';
    const mods = stripQueryModifiers(original);
    let text = mods.text || original;
    let year: number | null = null;

    const clean = (input: string): string => {
        if (isMovie) return cleanCategoryNoise(input, MOVIE_NOISE_LABELS);
        if (isBook) return cleanCategoryNoise(input, BOOK_NOISE_LABELS, { stripAuthor: true, stripLeadingLabel: true });
        if (isMusic) return cleanCategoryNoise(input, MUSIC_NOISE_LABELS, { stripLeadingLabel: true });
        if (isShortDrama) return cleanCategoryNoise(input, SHORT_DRAMA_NOISE_LABELS, { stripQuotes: true, stripLeadingLabel: true });
        return cleanCategoryNoise(input, ALL_NOISE_LABELS);
    };
    const cleanWithYear = (input: string): { text: string; year: number | null } => {
        let cur = clean(input);
        const y = extractTrailingYear(cur);
        if (y.year != null) {
            cur = clean(y.text);
            return { text: cur, year: y.year };
        }
        return { text: cur, year: null };
    };

    const baseExtras = {
        ...(mods.typeHint ? { typeHint: mods.typeHint } : {}),
        ...(mods.wantsComplete ? { wantsComplete: true } : {}),
    };

    if (isMovie || isBook || isMusic || isShortDrama) {
        const cleaned = cleanWithYear(text);
        text = cleaned.text;
        year = cleaned.year;
        const baseOut = text.trim() || original;
        const alternates = isMovie ? movieSequelVariants(baseOut) : [];
        return {
            raw: original,
            base: baseOut,
            season: null,
            year,
            coreQuery: baseOut,
            ...baseExtras,
            ...(alternates.length > 0 ? { alternates } : {}),
        };
    }

    // TV / All: keep season/episode parsing, but still strip generic type /
    // edition words so "三体 小说 完整版" reaches structured sources as "三体"
    // and "三体 小说 死神永生" as "三体 死神永生". coreQuery keeps season
    // wording ("signal part 2") so exact-match scoring is unaffected.
    let tvText = clean(text) || original;
    // Region/language/platform qualifiers ("signal Korean part 2", "韩剧 x 第二季")
    // sit between the title and the season marker; strip them only when the
    // query actually looks like a season/sequel query so titles such as
    // "Korean War" are not damaged.
    const looksSeasonLike = /(?:\bpart\b|\bpt\.?|\bseason\b|\bs\d{1,2}\s*e\d{1,2}\b|第\s*[零一二三四五六七八九十\d]+\s*[季部集]?|\s+\d{1,2}\s*$)/i.test(tvText);
    let qualifierLanguages: string[] = [];
    let qualifierCountries: string[] = [];
    if (looksSeasonLike) {
        const q = extractQueryQualifiers(tvText);
        tvText = q.text;
        qualifierLanguages = q.languages;
        qualifierCountries = q.countries;
    }
    let coreForScore = tvText.trim() || original;
    const first = extractTrailingYear(tvText);
    if (first.year != null) {
        tvText = first.text;
        year = first.year;
    }
    let parsed = parseSeasonSuffix(tvText);
    // Bare numeric sequel: "Signal 2" / "signal Korean 2" -> base "signal", season 2.
    // Only for small season-like numbers (2..30); "Blade Runner 2049" is
    // untouched (4 digits) and direct title lookups still run first.
    if (parsed.season == null) {
        const bare = tvText.match(/^(.+?)\s+(\d{1,2})$/);
        if (bare && cleanSeasonBase(bare[1]).length >= 2) {
            const n = parseInt(bare[2], 10);
            if (n >= 2 && n <= 30) parsed = { base: cleanSeasonBase(bare[1]), season: n };
        }
    }
    let base = parsed.base || tvText;
    const season = parsed.season;
    if (year == null) {
        const second = extractTrailingYear(base);
        if (second.year != null) {
            base = second.text;
            year = second.year;
        }
    }
    return {
        raw: original,
        base: base.trim(),
        season,
        year,
        coreQuery: coreForScore,
        ...baseExtras,
        ...(qualifierLanguages.length > 0 ? { qualifierLanguages } : {}),
        ...(qualifierCountries.length > 0 ? { qualifierCountries } : {}),
    };
};
