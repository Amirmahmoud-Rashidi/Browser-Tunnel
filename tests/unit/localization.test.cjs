const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('each supported language covers every UI text, timer label and help entry', () => {
  const context = vm.createContext({});
  const source = fs.readFileSync(path.join(__dirname, '../../extension/ui/translations.js'), 'utf8');
  const entries = vm.runInContext(`${source}; ({ keys: TEXT_KEYS, timers: TIMEOUT_KEYS, translations: TRANSLATIONS })`, context);
  assert.deepEqual(Object.keys(entries.translations).sort(), ['de', 'en', 'es', 'fa', 'fr', 'zh']);
  for (const [language, entry] of Object.entries(entries.translations)) {
    assert.equal(entry.text.length, entries.keys.length, language);
    assert.equal(entry.labels.length, entries.timers.length, language);
    assert.equal(entry.help.length, entries.timers.length, language);
    for (const value of [...entry.text, ...entry.labels, ...entry.help]) assert.ok(value.trim(), language);
  }
});
