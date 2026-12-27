import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/utils/search-ranking.ts', import.meta.url), 'utf8');
const exported = {};
new Function('exports', ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText)(exported);
const { createSearchPriorityLookup, rankGames, rankGeneratedGames } = exported;

const game = (id, name, extra = {}) => ({ id, name, aliases: [], executables: [], ...extra });
const names = games => games.map(item => item.name);
const lookup = createSearchPriorityLookup([
    { name: 'Star Rail', normalized_name: 'star rail', rank: 1, score: 900, source: 'test' },
]);
const games = [
    game('10', 'Zeta Star'),
    game('2', 'Star Rail'),
    game('3', 'Star Demo'),
    game('4', 'Alpha', { executables: [{ name: 'bin/starter.exe', os: 'win32' }] }),
    game('5', 'Beta', { aliases: ['Moon Rail Star'] }),
    game('6', 'Unrelated'),
];

test('search ranks prefixes first, keeps aliases and exe names, and drops the rest', () => {
    assert.deepEqual(names(rankGames(games, 'star', 'az', lookup)), [
        'Star Rail', 'Star Demo', 'Zeta Star', 'Beta', 'Alpha',
    ]);
    assert.deepEqual(names(rankGames(games, 'rail star', 'az', lookup)), ['Beta', 'Star Rail']);
    assert.deepEqual(names(rankGames(games, 'nothing', 'az', lookup)), []);
});

test('letter case never hides a name with a capital I', () => {
    const list = [game('1', 'Genshin Impact'), game('2', 'INVOKERS')];
    for (const query of ['genshin impact', 'GENSHIN IMPACT', 'Impact']) {
        assert.deepEqual(names(rankGames(list, query, 'az', lookup)), ['Genshin Impact'], query);
    }
    assert.deepEqual(names(rankGames(list, 'invokers', 'az', lookup)), ['INVOKERS']);
});

test('empty search keeps every game in the chosen order', () => {
    assert.deepEqual(names(rankGames(games, '', 'az', lookup)), [
        'Alpha', 'Beta', 'Star Demo', 'Star Rail', 'Unrelated', 'Zeta Star',
    ]);
    assert.equal(rankGames(games, '', 'popular', lookup)[0].name, 'Star Rail');
    assert.deepEqual(rankGames(games, '', 'id', lookup).map(item => item.id), ['2', '3', '4', '5', '6', '10']);
});

test('a new popularity list is not answered from the old one', () => {
    const other = createSearchPriorityLookup([
        { name: 'Unrelated', normalized_name: 'unrelated', rank: 1, score: 900, source: 'test' },
    ]);
    assert.equal(rankGames(games, '', 'popular', other)[0].name, 'Unrelated');
});

test('generated games can still be searched by their extra names', () => {
    const generated = [{ app_id: '1', name: null }, { app_id: '2', name: 'Gamma' }];
    assert.deepEqual(rankGeneratedGames(generated, 'launcher', 'az', lookup, item =>
        item.app_id === '1' ? ['launcher.exe'] : []), [generated[0]]);
});

test('every page shares one game list, and it is not deeply reactive', () => {
    const list = readFileSync(new URL('../src/composables/fetch-gamelist.ts', import.meta.url), 'utf8');
    assert.match(list, /useFetchGameList = createGlobalState\(/);
    assert.match(list, /gameDB = shallowRef</);
});
