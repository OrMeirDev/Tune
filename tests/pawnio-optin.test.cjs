const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChannels } = require('../electron/ipc/channels.cjs');
const { dispatch, INVALID, REFUSED } = require('../electron/ipc/guard.cjs');

const root = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const manifest = { version: '11', files: { 'TuneService.exe': 'A'.repeat(64), 'ops.ps1': 'B'.repeat(64) } };
const src = "C:\\Users\\Synthetic\\Tune\\service";

test('setup and update never download or execute the optional driver; rollback remains unchanged', () => {
  const svc = require('../electron/privilege/service.cjs');
  for (const m of [manifest, { ...manifest, signer: 'C'.repeat(40) }]) {
    const script = svc.installScript(src, m);
    assert.doesNotMatch(script, /Invoke-WebRequest|Start-Process|PawnIO\.Setup|phase\s*=\s*'pawnio'|-silent|Uninstall\\PawnIO/);
    assert.match(script, /pawnio\s*=\s*'notRequested'/);
    assert.match(script, /Test-ServiceAnswers '11' 30/);
    assert.match(script, /binPath= \$previous/);
  }
  assert.doesNotMatch(svc.uninstallScript(), /PawnIO|Invoke-WebRequest|Start-Process/);
  assert.match(read('build/installer.nsh'), /\$\{ifNot\} \$\{isUpdated\}[\s\S]*?--install-service/);
  assert.doesNotMatch(read('build/installer.nsh'), /PawnIO|pawnio-info/);
  assert.match(read('electron/main.cjs'), /install \? await sys\.installService\(serviceDir\(\)\)/);
});

test('review is a fixed HTTPS publisher page, accepts no renderer-supplied values, and runs no installation', async () => {
  const seen = [];
  const channels = createChannels({ sys: {}, entitlements: { featureOf: () => null }, shell: { openExternal: async url => seen.push(url) } });
  const route = channels['service:pawnio-info'];
  assert.ok(route);
  for (const extra of [['https://example.invalid/setup.exe'], [true], [{ consent: true }]]) {
    assert.deepEqual(await dispatch(route, {}, extra, () => true), INVALID);
  }
  assert.deepEqual(await dispatch(route, {}, [], () => false), REFUSED);
  assert.deepEqual(seen, []);
  await dispatch(route, {}, [], () => true);
  assert.deepEqual(seen, ['https://github.com/namazso/PawnIO.Setup/releases']);
  assert.deepEqual(channels['service:install'].args, []);
  assert.match(read('electron/preload.cjs'), /openPawnioInfo: call\('service:pawnio-info'\)/);
});

test('optional review cannot silently install or imply successful monitoring; both languages have explicit copy', async () => {
  const { STRINGS } = await import('../src/i18n.js');
  for (const lang of ['en', 'he']) {
    for (const k of ['se.svc.pawnUnknown', 'se.pawnOptional', 'se.pawnOptionalNote', 'se.pawnReviewNote', 'se.pawnReview', 'se.pawnReviewFailed', 'msg.pawnNotRequested']) {
      assert.ok(STRINGS[lang][k], lang + ': ' + k);
    }
    assert.doesNotMatch(STRINGS[lang]['cpuNote.pawnio'], /reinstall|התקן מחדש/);
  }
  const commands = read('src/app/useCommands.js');
  assert.match(commands, /t\('msg\.svcInstalled'\) \+ t\('msg\.pawnNotRequested'\)/);
  assert.doesNotMatch(commands, /msg\.pawnInstalled|msg\.pawnReboot/);
});

test('actual Settings renderer shows review choice independently and never upgrades unknown registration to working', () => {
  const { buildSync } = require('esbuild');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const Module = require('module');
  const built = buildSync({
    stdin: { contents: "export { SettingsPage } from './src/features/settings/SettingsPage.jsx'; export { LangContext, makeT } from './src/i18n.js';", resolveDir: root },
    write: false, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', external: ['react', 'react-dom', 'react-dom/server'],
  });
  const synthetic = new Module(__filename, module);
  synthetic.filename = __filename;
  synthetic.paths = module.paths;
  const previous = global.window;
  let calls = 0;
  global.window = { tune: { openPawnioInfo: () => { calls++; return Promise.resolve(); } } };
  try {
    synthetic._compile(built.outputFiles[0].text, __filename);
    const { SettingsPage, LangContext, makeT } = synthetic.exports;
    for (const lang of ['en', 'he']) {
      const t = makeT(lang);
      for (const [service, state] of [
        [{ running: true, current: true, installed: true, pawnio: null }, 'se.svc.pawnMissing'],
        [{ running: true, current: true, installed: true, pawnio: '2.2.0' }, 'se.svc.pawnOk'],
        [{ running: true, current: false, installed: true }, 'se.svc.pawnUnknown'],
        [{ running: false, current: false, installed: false }, null],
      ]) {
        const html = renderToStaticMarkup(React.createElement(LangContext.Provider, { value: t }, React.createElement(SettingsPage, { service, settings: {}, status: {state:'none'}, prog: {}, busy: false })));
        assert.ok(html.includes(t('se.pawnOptional')), lang);
        assert.ok(html.includes(t('se.pawnOptionalNote')), lang);
        assert.ok(html.includes(t('se.pawnReview')), lang);
        if (state) assert.ok(html.includes(t(state, { v: '2.2.0' })), lang + ' ' + state);
      }
    }
    assert.equal(calls, 0, 'rendering and existing registration never opens a page');
  } finally {
    if (previous === undefined) delete global.window;
    else global.window = previous;
  }
});
