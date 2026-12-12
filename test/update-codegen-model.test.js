const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('update syncs all translations separately and preserves other languages on a scoped refresh', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'medol-update-i18n-'));
    try {
        const mock = path.join(cwd, 'mock-fetch.cjs');
        fs.writeFileSync(mock, `
            const assert = require('node:assert/strict');
            const hash = process.env.TEST_MODEL_HASH;
            global.fetch = async (url) => {
                assert.equal(url.searchParams.get('translationBundle'), 'true');
                const locale = url.searchParams.get('locale');
                const translations = hash === 'empty' ? {} : hash === 'empty-language'
                    ? {'zh-CN': {}, 'ja-JP': {Order: '注文'}} : locale
                    ? {'ja-JP': {Order: '注文書'}}
                    : {'zh-CN': {Order: '订单'}, 'ja-JP': {Order: '注文'}};
                return Response.json({
                    model: {slices: [], metadata: {source: {sha256: hash}}},
                    translationBundle: {sourceHash: hash, translations}
                });
            };
        `);
        const update = (hash, ...args) => spawnSync(process.execPath, [
            '--require', mock, path.join(__dirname, '../update-codegen-model.js'),
            '--base-url', 'http://example.invalid', '--output', '.medol/codegen-model.json', '--no-source', ...args
        ], {cwd, env: {...process.env, CODEGEN_MODEL_LOCALE: '', MEDOL_LOCALE: '', TEST_MODEL_HASH: hash}, encoding: 'utf8'});
        const read = (file) => JSON.parse(fs.readFileSync(path.join(cwd, '.medol', file), 'utf8'));
        const untranslated = update('empty');
        assert.equal(untranslated.status, 0, untranslated.stderr);
        assert.deepEqual(read('model-translations.json').locales, []);
        const initial = update('source-1');
        assert.equal(initial.status, 0, initial.stderr);
        assert.equal(read('codegen-model.json').translations, undefined);
        assert.deepEqual(read('model-translations.json').locales, ['zh-CN', 'ja-JP']);
        fs.writeFileSync(path.join(cwd, '.medol/translations.json'), '{}');

        const refresh = update('source-1', '--locale', 'ja-JP');
        assert.equal(refresh.status, 0, refresh.stderr);
        assert.deepEqual(read('model-translations.json').translations, {
            'zh-CN': {Order: '订单'}, 'ja-JP': {Order: '注文書'}
        });
        assert.deepEqual(read('translations.json'), {});
        for (const args of [[], ['--locale', 'ja-JP']]) {
            const empty = update('empty', ...args);
            assert.equal(empty.status, 1);
            assert.match(empty.stderr, /Refusing to overwrite/);
            assert.equal(read('model-translations.json').translations['ja-JP'].Order, '注文書');
            assert.equal(read('codegen-model.json').metadata.source.sha256, 'source-1');
        }
        assert.equal(update('empty-language').status, 1);
        assert.equal(read('model-translations.json').translations['zh-CN'].Order, '订单');
        const stale = update('source-2', '--locale', 'ja-JP');
        assert.equal(stale.status, 1);
        assert.match(stale.stderr, /Source changed/);
        assert.equal(read('codegen-model.json').metadata.source.sha256, 'source-1');
    } finally {
        fs.rmSync(cwd, {recursive: true, force: true});
    }
});
