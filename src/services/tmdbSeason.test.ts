// Plain-assert tests for season-title parsing and category-aware query normalization.
// Run: npx tsx src/services/tmdbSeason.test.ts
import assert from 'node:assert';
import { parseSeasonSuffix, normalizeSearchQuery } from './seasonSuffix';

const cases: Array<[string, string, number | null]> = [
    ['Signal Part 2', 'Signal', 2],
    ['Signal Part Two', 'Signal', 2],
    ['Signal Part II', 'Signal', 2],
    ['Signal Pt. 2', 'Signal', 2],
    ['Signal Season 2', 'Signal', 2],
    ['Signal Season Two', 'Signal', 2],
    ['Signal 2nd Season', 'Signal', 2],
    ['Signal Second Season', 'Signal', 2],
    ['Signal S2', 'Signal', 2],
    ['Signal S2E7', 'Signal', 2],
    ['Signal Season 2 Episode 7', 'Signal', 2],
    ['signal part 2', 'signal', 2],
    ['某剧 第2季', '某剧', 2],
    ['某剧 第2部', '某剧', 2],
    ['某剧 第2季 第7集', '某剧', 2],
    ['某剧 第2季 最新一集', '某剧', 2],
    ['某剧 最新一集', '某剧', null],
    ['某剧 EP07', '某剧', null],
    ['Signal', 'Signal', null],
    ['The Signal', 'The Signal', null],
    ['Signal 2', 'Signal 2', null],
];
for (const [input, base, season] of cases) {
    assert.deepStrictEqual(parseSeasonSuffix(input), { base, season }, `parseSeasonSuffix(${JSON.stringify(input)})`);
}

assert.deepStrictEqual(normalizeSearchQuery('signal 2026'), {
    raw: 'signal 2026', base: 'signal', season: null, year: 2026, coreQuery: 'signal 2026',
});
assert.deepStrictEqual(normalizeSearchQuery('signal (2026)'), {
    raw: 'signal (2026)', base: 'signal', season: null, year: 2026, coreQuery: 'signal (2026)',
});
assert.deepStrictEqual(normalizeSearchQuery('signal S2E7'), {
    raw: 'signal S2E7', base: 'signal', season: 2, year: null, coreQuery: 'signal S2E7',
});
assert.deepStrictEqual(normalizeSearchQuery('signal 第2季 第7集'), {
    raw: 'signal 第2季 第7集', base: 'signal', season: 2, year: null, coreQuery: 'signal 第2季 第7集',
});
assert.deepStrictEqual(normalizeSearchQuery('signal 2026 season 2'), {
    raw: 'signal 2026 season 2', base: 'signal', season: 2, year: 2026, coreQuery: 'signal 2026 season 2',
});
assert.deepStrictEqual(normalizeSearchQuery('很多年前的武侠动漫，国产的，主角里有猫和兔子'), {
    raw: '很多年前的武侠动漫，国产的，主角里有猫和兔子',
    base: '很多年前的武侠动漫，国产的，主角里有猫和兔子',
    season: null,
    year: null,
    coreQuery: '很多年前的武侠动漫，国产的，主角里有猫和兔子',
});

// Movie: edition noise stripped, sequel number preserved, variants generated
assert.deepStrictEqual(normalizeSearchQuery('流浪地球 2019 导演剪辑版', 'Movie'), {
    raw: '流浪地球 2019 导演剪辑版',
    base: '流浪地球',
    season: null,
    year: 2019,
    coreQuery: '流浪地球',
});
assert.deepStrictEqual(normalizeSearchQuery('沙丘 第二部', 'Movie'), {
    raw: '沙丘 第二部',
    base: '沙丘 第二部',
    season: null,
    year: null,
    coreQuery: '沙丘 第二部',
    alternates: ['沙丘2', '沙丘 第2部'],
});
// Leading English type words that are part of a title must be preserved.
assert.strictEqual(normalizeSearchQuery('Movie 43', 'Movie').base, 'Movie 43');
// Book: edition/source noise stripped without touching volume words
assert.deepStrictEqual(normalizeSearchQuery('三体 全集 精校版 TXT', 'Book'), {
    raw: '三体 全集 精校版 TXT',
    base: '三体',
    season: null,
    year: null,
    coreQuery: '三体',
    wantsComplete: true,
});
assert.deepStrictEqual(normalizeSearchQuery('三体 第2部 完整版', 'Book'), {
    raw: '三体 第2部 完整版',
    base: '三体 第2部',
    season: null,
    year: null,
    coreQuery: '三体 第2部',
    wantsComplete: true,
});
// Music: carrier/edition noise stripped; Part 2 is NOT parsed as a TV season
assert.deepStrictEqual(normalizeSearchQuery('周杰伦 2003 专辑', 'Music'), {
    raw: '周杰伦 2003 专辑',
    base: '周杰伦',
    season: null,
    year: 2003,
    coreQuery: '周杰伦',
    typeHint: 'Music',
});
assert.deepStrictEqual(normalizeSearchQuery('Album Part 2 Deluxe Edition', 'Music'), {
    raw: 'Album Part 2 Deluxe Edition',
    base: 'Album Part 2',
    season: null,
    year: null,
    coreQuery: 'Album Part 2',
});
// Short drama: collection/episode suffixes stripped, quotes removed
assert.deepStrictEqual(normalizeSearchQuery('《某短剧》 全集 1-80集 完整版', 'Short Drama'), {
    raw: '《某短剧》 全集 1-80集 完整版',
    base: '某短剧',
    season: null,
    year: null,
    coreQuery: '某短剧',
    wantsComplete: true,
});

// All-tab category words: "三体 小说 完整版" -> core query 三体 + Book hint + complete flag
assert.deepStrictEqual(normalizeSearchQuery('三体 小说 完整版', 'All'), {
    raw: '三体 小说 完整版',
    base: '三体',
    season: null,
    year: null,
    coreQuery: '三体',
    typeHint: 'Book',
    wantsComplete: true,
});
// All-tab specificity: "三体 小说 死神永生" -> core query keeps both title tokens
assert.deepStrictEqual(normalizeSearchQuery('三体 小说 死神永生', 'All'), {
    raw: '三体 小说 死神永生',
    base: '三体 死神永生',
    season: null,
    year: null,
    coreQuery: '三体 死神永生',
    typeHint: 'Book',
});
// English trailing modifiers are stripped repeatedly
assert.deepStrictEqual(normalizeSearchQuery('The Three-Body Problem novel complete edition', 'All'), {
    raw: 'The Three-Body Problem novel complete edition',
    base: 'The Three-Body Problem',
    season: null,
    year: null,
    coreQuery: 'The Three-Body Problem',
    typeHint: 'Book',
    wantsComplete: true,
});
console.log('tmdbSeason tests passed');

// Qualifier-aware season queries: "signal Korean part 2" / "signal Korean 2"
assert.deepStrictEqual(normalizeSearchQuery('signal Korean part 2', 'All'), {
    raw: 'signal Korean part 2',
    base: 'signal',
    season: 2,
    year: null,
    coreQuery: 'signal part 2',
    qualifierLanguages: ['ko'],
    qualifierCountries: ['KR'],
});
assert.deepStrictEqual(normalizeSearchQuery('signal Korean 2', 'All'), {
    raw: 'signal Korean 2',
    base: 'signal',
    season: 2,
    year: null,
    coreQuery: 'signal 2',
    qualifierLanguages: ['ko'],
    qualifierCountries: ['KR'],
});
assert.deepStrictEqual(normalizeSearchQuery('signal 2', 'All'), {
    raw: 'signal 2',
    base: 'signal',
    season: 2,
    year: null,
    coreQuery: 'signal 2',
});
assert.deepStrictEqual(normalizeSearchQuery('signal Japanese 2', 'All'), {
    raw: 'signal Japanese 2',
    base: 'signal',
    season: 2,
    year: null,
    coreQuery: 'signal 2',
    qualifierLanguages: ['ja'],
    qualifierCountries: ['JP'],
});
// Trailing alias after a season marker
assert.deepStrictEqual(parseSeasonSuffix('Signal: Part 2 (The Second Signal)'), {
    base: 'Signal', season: 2,
});
// Region/language words are kept when they are part of a title (not a season query)
assert.strictEqual(normalizeSearchQuery('Korean War', 'Movie').base, 'Korean War');
console.log('signal season/alias tests passed');

// Season marker inside trailing alias parentheses
assert.deepStrictEqual(parseSeasonSuffix('The Second Signal (Signal: Part 2)'), {
    base: 'Signal', season: 2,
});
console.log('paren season tests passed');
