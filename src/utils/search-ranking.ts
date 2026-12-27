import type { Game } from '@/types/types';

export type GameSortMode = 'az' | 'popular' | 'id';

export interface SearchPriorityItemLike {
    name: string;
    normalized_name: string;
    rank: number;
    score: number;
    source: string;
}

interface PriorityEntry {
    normalizedName: string;
    score: number;
}

export interface SearchPriorityLookup {
    byName: Map<string, PriorityEntry>;
    byToken: Map<string, PriorityEntry[]>;
    /** Popularity never changes for the same names, so it is worked out once. */
    scoreCache: Map<string, number>;
}

export function createSearchPriorityLookup(items: SearchPriorityItemLike[]): SearchPriorityLookup {
    const byName = new Map<string, PriorityEntry>();
    const byToken = new Map<string, PriorityEntry[]>();

    for (const item of items) {
        const normalizedName = normalizeSearchValue(item.normalized_name || item.name);
        if (!normalizedName) continue;
        const entry = { normalizedName, score: item.score };
        byName.set(normalizedName, entry);

        const tokens = normalizedName.split(' ').filter(token => token.length > 2);
        const keys = new Set<string>(tokens);
        if (tokens.length > 1) {
            keys.add(tokens.slice(0, 2).join(' '));
        }

        for (const key of keys) {
            const bucket = byToken.get(key) ?? [];
            if (bucket.length < 80) {
                bucket.push(entry);
                byToken.set(key, bucket);
            }
        }
    }

    return {
        byName,
        byToken,
        scoreCache: new Map(),
    };
}

export function normalizeSearchValue(value: string | null | undefined) {
    return (value ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[©®™]/g, '')
        .replace(/&/g, ' and ')
        .toLocaleLowerCase('tr-TR')
        // Turkish lowercases "I" to "ı", which hid "Genshin Impact" from "impact".
        .replace(/ı/g, 'i')
        .replace(/[^a-z0-9ğüşöçıİ\s]+/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Takes an already normalized value: this runs for every game on every search. */
function getCandidateSearchScore(value: string, query: string, queryTokens: string[], isPrimary: boolean) {
    // Every match below needs each query word somewhere in the value.
    if (!value || !queryTokens.every(token => value.includes(token))) return Number.NEGATIVE_INFINITY;

    const primaryBonus = isPrimary ? 6000 : 0;
    const lengthBonus = Math.max(0, 3000 - value.length * 15);
    const noisePenalty = getNoisePenalty(value);

    if (value === query) return 120000 + primaryBonus + lengthBonus - noisePenalty;
    if (value.startsWith(query)) return 95000 + primaryBonus + lengthBonus - noisePenalty;
    if (value.split(' ').some(word => word.startsWith(query))) {
        return 76000 + primaryBonus + lengthBonus - noisePenalty;
    }
    if (value.includes(query)) return 60000 + primaryBonus + lengthBonus - noisePenalty;

    return 48000 + primaryBonus + lengthBonus - noisePenalty;
}

function getNoisePenalty(value: string) {
    const noisyWords = ['demo', 'beta', 'teaser', 'prologue', 'episode', 'soundtrack', 'dlc', 'trailer'];
    return noisyWords.some(word => value.includes(word)) ? 18000 : 0;
}

function getBestSearchScore(values: string[], query: string, queryTokens: string[]) {
    if (!query) return 0;

    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < values.length; index++) {
        bestScore = Math.max(bestScore, getCandidateSearchScore(values[index], query, queryTokens, index === 0));
    }
    return bestScore;
}

export function getPopularityScore(candidates: string[], lookup: SearchPriorityLookup) {
    const cacheKey = candidates.join('\u0001');
    let score = lookup.scoreCache.get(cacheKey);
    if (score === undefined) {
        score = computePopularityScore(candidates, lookup);
        lookup.scoreCache.set(cacheKey, score);
    }
    return score;
}

function computePopularityScore(candidates: string[], lookup: SearchPriorityLookup) {
    let bestScore = 0;
    const normalizedCandidates = candidates
        .map(candidate => normalizeSearchValue(candidate))
        .filter(Boolean);

    for (const candidate of normalizedCandidates) {
        const checkedPriorityNames = new Set<string>();
        const exact = lookup.byName.get(candidate);
        if (exact) {
            bestScore = Math.max(bestScore, exact.score);
            continue;
        }

        const tokens = candidate.split(' ').filter(token => token.length > 2);
        const keys = new Set<string>(tokens);
        if (tokens.length > 1) {
            keys.add(tokens.slice(0, 2).join(' '));
        }

        for (const key of keys) {
            const priorities = lookup.byToken.get(key) ?? [];
            for (const priority of priorities) {
                const priorityName = priority.normalizedName;
                if (!priorityName || checkedPriorityNames.has(priorityName)) continue;
                checkedPriorityNames.add(priorityName);

                if (candidate === priorityName || candidate.includes(priorityName) || priorityName.includes(candidate)) {
                    bestScore = Math.max(bestScore, priority.score * 0.82);
                }
            }
        }

        const firstTokenBucket = tokens[0] ? lookup.byToken.get(tokens[0]) ?? [] : [];
        for (const priority of firstTokenBucket.slice(0, 12)) {
            const priorityName = priority.normalizedName;
            if (!priorityName || checkedPriorityNames.has(priorityName)) continue;
            checkedPriorityNames.add(priorityName);
            if (candidate === priorityName || candidate.includes(priorityName) || priorityName.includes(candidate)) {
                bestScore = Math.max(bestScore, priority.score * 0.82);
            }
        }
    }

    return bestScore;
}

// A shared collator is far cheaper than calling localeCompare with options per pair.
const textCollator = new Intl.Collator('tr', { numeric: true, sensitivity: 'base' });

function compareText(a: string, b: string) {
    return textCollator.compare(a, b);
}

interface RankedEntry<T> {
    item: T;
    name: string;
    id: string;
    searchScore: number;
    popularity: number;
}

function compareBySortMode<T>(a: RankedEntry<T>, b: RankedEntry<T>, sortMode: GameSortMode) {
    if (sortMode === 'popular') {
        return (b.popularity - a.popularity) || compareText(a.name, b.name) || compareText(a.id, b.id);
    }

    if (sortMode === 'id') {
        return compareText(a.id, b.id) || compareText(a.name, b.name);
    }

    return compareText(a.name, b.name) || compareText(a.id, b.id);
}

interface RankSource<T> {
    item: T;
    name: string;
    id: string;
    searchValues: () => string[];
    popularityNames: () => string[];
}

function rankEntries<T>(
    sources: Iterable<RankSource<T>>,
    queryText: string,
    sortMode: GameSortMode,
    lookup: SearchPriorityLookup,
) {
    const query = normalizeSearchValue(queryText);
    const queryTokens = query.split(' ').filter(Boolean);
    const needsPopularity = Boolean(query) || sortMode === 'popular';
    const ranked: RankedEntry<T>[] = [];

    for (const source of sources) {
        const searchScore = query ? getBestSearchScore(source.searchValues(), query, queryTokens) : 0;
        if (!Number.isFinite(searchScore)) continue;
        ranked.push({
            item: source.item,
            name: source.name,
            id: source.id,
            searchScore,
            popularity: needsPopularity ? getPopularityScore(source.popularityNames(), lookup) : 0,
        });
    }

    ranked.sort((a, b) => (b.searchScore - a.searchScore)
        || (query ? b.popularity - a.popularity : 0)
        || compareBySortMode(a, b, sortMode));

    return ranked.map(entry => entry.item);
}

const gameSearchValues = new WeakMap<Game, string[]>();

/** Normalized name, id, aliases and exe names. Built once per catalog entry. */
function getGameSearchValues(game: Game) {
    let values = gameSearchValues.get(game);
    if (!values) {
        values = [
            game.name,
            game.id,
            ...(game.aliases ?? []),
            ...game.executables.map(executable => executable.name),
        ].map(normalizeSearchValue);
        gameSearchValues.set(game, values);
    }
    return values;
}

/** Prepares the search in short slices, so the first search does not wait for it. */
export function warmGameSearch(games: Game[]) {
    let index = 0;
    const step = () => {
        const sliceEnd = performance.now() + 8;
        while (index < games.length && performance.now() < sliceEnd) {
            getGameSearchValues(games[index++]);
        }
        if (index < games.length) setTimeout(step, 0);
    };
    setTimeout(step, 0);
}

export function rankGames(
    games: Game[],
    queryText: string,
    sortMode: GameSortMode,
    lookup: SearchPriorityLookup,
) {
    return rankEntries(games.map(game => ({
        item: game,
        id: game.id,
        name: game.name,
        searchValues: () => getGameSearchValues(game),
        popularityNames: () => [game.name, ...(game.aliases ?? [])],
    })), queryText, sortMode, lookup);
}

export function rankGeneratedGames<T extends { app_id: string; name: string | null }>(
    games: T[],
    queryText: string,
    sortMode: GameSortMode,
    lookup: SearchPriorityLookup,
    getExtraCandidates: (game: T) => string[] = () => [],
) {
    return rankEntries(games.map(game => {
        const name = game.name || game.app_id;
        return {
            item: game,
            id: game.app_id,
            name,
            searchValues: () => [name, game.app_id, ...getExtraCandidates(game)].map(normalizeSearchValue),
            popularityNames: () => [name],
        };
    }), queryText, sortMode, lookup);
}
