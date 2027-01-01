const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

for (const browser of ['chrome', 'firefox']) test(`${browser}: each language covers every UI text, timer label and help entry`, () => {
  const context = vm.createContext({});
  const source = fs.readFileSync(path.join(__dirname, '../../extension', browser, 'ui/translations.js'), 'utf8');
  const entries = vm.runInContext(`${source}; ({ keys: TEXT_KEYS, timers: TIMEOUT_KEYS, translations: TRANSLATIONS })`, context);
  assert.deepEqual(Object.keys(entries.translations).sort(), ['de', 'en', 'es', 'fa', 'fr', 'zh']);
  for (const [language, entry] of Object.entries(entries.translations)) {
    assert.equal(entry.text.length, entries.keys.length, language);
    assert.equal(entry.labels.length, entries.timers.length, language);
    assert.equal(entry.help.length, entries.timers.length, language);
    for (const value of [...entry.text, ...entry.labels, ...entry.help]) {
      assert.ok(value.trim(), language);
      assert.doesNotMatch(value, browser === 'chrome' ? /Firefox|فایرفاکس/i : /Chrome|کروم/i, language);
    }
  }
});

for (const browser of ['chrome', 'firefox']) test(`${browser}: popup uses its own browser and labels when both API globals exist`, () => {
  const chrome = { runtime: {} };
  const firefox = { runtime: {} };
  const context = vm.createContext({ chrome, browser: firefox });
  const directory = path.join(__dirname, '../../extension', browser, 'ui');
  const translations = fs.readFileSync(path.join(directory, 'translations.js'), 'utf8');
  const popup = fs.readFileSync(path.join(directory, 'popup.js'), 'utf8');
  vm.runInContext(translations, context);
  vm.runInContext(popup.slice(0, popup.indexOf('function makeHelp')), context);
  assert.equal(vm.runInContext('extensionApi', context), browser === 'chrome' ? chrome : firefox);
  assert.match(vm.runInContext('t("viaChrome")', context), browser === 'chrome' ? /Chrome/ : /Firefox/);
  assert.match(vm.runInContext('t("directNote")', context), browser === 'chrome' ? /کروم/ : /فایرفاکس/);
});
