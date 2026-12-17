import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const source = readFileSync(new URL('../src/composables/state.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;

function loadState(storedValue) {
    const storage = new Map();
    if (storedValue !== undefined) storage.set('search-priority-target-count', storedValue);
    const exports = {};
    const fakeRequire = id => {
        if (id === './i18n') return { TRANSLATIONS: { en: {}, tr: {} } };
        if (id === './theme') return { isAppTheme: () => false, applyAppTheme: () => {} };
        if (id === '@vueuse/core') return { createGlobalState: factory => factory };
        if (id === 'vue') return { shallowRef: value => ({ value }) };
        throw new Error(`Unexpected import: ${id}`);
    };
    globalThis.localStorage = {
        getItem: key => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
    };
    new Function('exports', 'module', 'require', code)(exports, { exports }, fakeRequire);
    return { exports, state: exports.useGlobalState() };
}

test('search priority defaults to 100 and keeps a stored 2000', () => {
    const withoutRecord = loadState();
    assert.equal(withoutRecord.exports.SEARCH_PRIORITY_TARGET_DEFAULT, 100);
    assert.equal(withoutRecord.state.searchPriorityTargetCount.value, 100);

    const withRecord = loadState('2000');
    assert.equal(withRecord.state.searchPriorityTargetCount.value, 2000);

    const atMinimum = loadState('100');
    assert.equal(atMinimum.state.searchPriorityTargetCount.value, 100);

    const backend = readFileSync(new URL('../src-tauri/src/lib.rs', import.meta.url), 'utf8');
    assert.match(backend, /const SEARCH_PRIORITY_TARGET_DEFAULT_COUNT: u32 = 100;/);
    assert.match(backend, /const SEARCH_PRIORITY_TARGET_MIN_COUNT: u32 = 100;/);
    assert.match(backend, /const SEARCH_PRIORITY_TARGET_MAX_COUNT: u32 = 5000;/);
});
