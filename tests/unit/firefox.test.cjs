const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extension } = require('../helpers/harness.cjs');

const root = path.resolve(__dirname, '../..');

test('Firefox manifest uses an event background and the matching add-on ID', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/firefox/manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.background, { scripts: ['background.js'] });
  assert.equal(manifest.browser_specific_settings.gecko.id, 'browser-tunnel@rashidi.amirmahmoud');
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '140.0');
  assert.deepEqual(manifest.browser_specific_settings.gecko.data_collection_permissions, {
    required: ['authenticationInfo', 'websiteContent'],
  });
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.ok(manifest.permissions.includes('declarativeNetRequest'));
  assert.ok(manifest.permissions.includes('webRequestBlocking'));
});

test('Firefox background uses moz-extension origin and avoids Chrome-only extraHeaders', async () => {
  const e = await extension({ firefox: true, bothGlobals: true });
  const headersListener = e.chrome.webRequest.onHeadersReceived.registrations[0];
  assert.deepEqual(Array.from(headersListener.args[1]), ['responseHeaders']);
  assert.equal(e.get('EXTENSION_ORIGIN'), 'moz-extension://test-extension-uuid');

  const capture = e.call('beginCapture', 'GET', 'https://example.test/');
  await e.chrome.webRequest.onBeforeRequest.emit({
    originUrl: 'moz-extension://test-extension-uuid/_generated_background_page.html',
    method: 'GET',
    url: 'https://example.test/',
    requestId: 'firefox-request',
  });
  assert.equal(capture.requestId, 'firefox-request');

  const rule = await e.call('acquireCookieRule', 'https://example.test/', 'sid=test', 'xmlhttprequest');
  const installedRule = e.chrome.declarativeNetRequest.sessionRules.get(rule.id);
  assert.deepEqual(Array.from(installedRule.condition.initiatorDomains), ['test-extension-uuid']);
  await e.call('releaseCookieRule', rule);
});

test('Chrome background retains its original origin and response-header options', async () => {
  const e = await extension({ bothGlobals: true });
  const headersListener = e.chrome.webRequest.onHeadersReceived.registrations[0];
  assert.deepEqual(Array.from(headersListener.args[1]), ['responseHeaders', 'extraHeaders']);
  assert.equal(e.get('EXTENSION_ORIGIN'), 'chrome-extension://browsertunnel-test');
  const rule = await e.call('acquireCookieRule', 'https://example.test/', 'sid=test', 'xmlhttprequest');
  const installedRule = e.chrome.declarativeNetRequest.sessionRules.get(rule.id);
  assert.deepEqual(Array.from(installedRule.condition.initiatorDomains), ['browsertunnel-test']);
  await e.call('releaseCookieRule', rule);
});

test('Firefox permissions use the Firefox-specific native-messaging registration path', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'native-host/local.browsertunnel.firefox.host.template.json'), 'utf8'));
  const extensionManifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/firefox/manifest.json'), 'utf8'));
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(root, 'native-host/local.browsertunnel.chrome.host.template.json'), 'utf8'));
  const chromeExtensionManifest = JSON.parse(fs.readFileSync(path.join(root, 'extension/chrome/manifest.json'), 'utf8'));
  const firefoxBackground = fs.readFileSync(path.join(root, 'extension/firefox/background.js'), 'utf8');
  const chromeBackground = fs.readFileSync(path.join(root, 'extension/chrome/background.js'), 'utf8');
  const installScript = fs.readFileSync(path.join(root, 'native-host/install-firefox.ps1'), 'utf8');
  const chromeInstallScript = fs.readFileSync(path.join(root, 'native-host/install-chrome.ps1'), 'utf8');
  const buildScript = fs.readFileSync(path.join(root, 'packaging/firefox/build.ps1'), 'utf8');
  const addonId = extensionManifest.browser_specific_settings.gecko.id;
  assert.equal(extensionManifest.name, 'Browser Tunnel');
  assert.equal(chromeExtensionManifest.name, 'Browser Tunnel');
  assert.deepEqual(manifest.allowed_extensions, []);
  assert.equal(manifest.name, 'com.rashidi.browsertunnel');
  assert.equal(chromeManifest.name, 'com.rashidi.browsertunnel');
  assert.match(firefoxBackground, /const NATIVE_HOST_NAME = "com\.rashidi\.browsertunnel"/);
  assert.match(chromeBackground, /const NATIVE_HOST_NAME = "com\.rashidi\.browsertunnel"/);
  assert.ok(installScript.includes(`[string]$AddonId = "${addonId}"`));
  assert.ok(buildScript.includes(`[string]$AddonId = "${addonId}"`));
  assert.ok(installScript.includes('local.browsertunnel.firefox.host.template.json'));
  assert.ok(chromeInstallScript.includes('local.browsertunnel.chrome.host.template.json'));
  assert.match(installScript, /Software\\Mozilla\\NativeMessagingHosts\\com\.rashidi\.browsertunnel/);
  assert.match(chromeInstallScript, /Software\\Google\\Chrome\\NativeMessagingHosts\\com\.rashidi\.browsertunnel/);
  assert.match(installScript, /\[switch\]\$Uninstall/);
});
