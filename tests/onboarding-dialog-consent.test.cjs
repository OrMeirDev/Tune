// Exercise the actual dialog, radio and switch event handlers without a real
// browser, Electron, service or filesystem settings. A tiny state recorder
// simulates React's rerender between interactions (as the Windows smoke does).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

async function fixture(initial = null) {
  const root = path.join(__dirname, '..');
  const react = `
    const slots = []; let index = 0;
    exports.reset = () => { index = 0; };
    exports.useState = (initial) => { const i = index++; if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; };
    exports.useRef = (initial) => { const i = index++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; };
    exports.useId = () => 'fixture-id';
  `;
  const output = await esbuild.build({
    stdin: { contents: "export { OnboardingDialog } from './src/features/onboarding/OnboardingDialog.jsx'; export { reset } from 'react';",
      resolveDir: root, loader: 'js' },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
    plugins: [{ name: 'synthetic-ui', setup(b) {
      const stubs = [
        [/^react$/, react],
        [/^react\/jsx-runtime$/, "exports.jsx = exports.jsxs = (type, props) => ({ type, props }); exports.Fragment = 'fragment';"],
        [/^lucide-react$/, "exports.Check = exports.ShieldCheck = () => null;"],
        [/i18n\.js$/, "exports.useT = () => Object.assign((k) => k, {lang:'en'});"],
        [/DialogFrame\.jsx$/, "exports.DialogFrame = ({children}) => children;"],
      ];
      b.onResolve({filter: /.*/}, a => { const match = stubs.find(([p]) => p.test(a.path)); return match ? {path:a.path, namespace:'synthetic', pluginData:match[1]} : undefined; });
      b.onLoad({filter: /.*/, namespace:'synthetic'}, a => ({contents:a.pluginData, loader:'js'}));
    }}],
  });
  const m = new Module('onboarding-dialog-consent-fixture');
  m.paths = Module._nodeModulePaths(root);
  m._compile(output.outputFiles[0].text, path.join(root, 'tests/onboarding-dialog-consent.test.cjs'));
  const { OnboardingDialog, reset } = m.exports;
  const {applyOnboardingDecision} = await import('../src/domain/onboarding.mjs');
  let persisted = initial;
  const decisions = [];
  const render = () => {
    reset();
    const tree = OnboardingDialog({settings:{onboarding:persisted}, onLang:()=>{}, onClose:()=>{},
      onDecision: async (action,ownership,consent) => {
        decisions.push({action,ownership,consent});
        persisted = applyOnboardingDecision(persisted, {action,ownership,consent});
      }});
    const nodes=[];
    function visit(n) {
      if(Array.isArray(n)) { n.forEach(visit); return; }
      if(!n || typeof n!=='object' || !n.props) return;
      if(typeof n.type==='function') { visit(n.type(n.props)); return; }
      nodes.push(n);
      visit(n.props.children);
    }
    visit(tree);
    return nodes;
  };
  const find = predicate => {const n=render().find(predicate); assert.ok(n,'expected actual component control');return n.props;};
  const click = async p => { assert.equal(!!p.disabled,false); await p.onClick(); };
  return {
    next:()=>click(find(n=>'data-onboarding-next' in n.props)),
    back:()=>click(find(n=>n.type==='button' && n.props.children==='ob.back')),
    choose:owner=>{const p=find(n=>n.type==='input'&&n.props.value===owner);assert.equal(!!p.disabled,false);p.onChange();},
    toggle:i=>click(render().filter(n=>n.props.role==='switch')[i].props),
    switches:()=>render().filter(n=>n.props.role==='switch').map(n=>[n.props.disabled,n.props['aria-checked']]),
    confirm:()=>click(find(n=>'data-onboarding-confirm' in n.props)),
    decisions, persisted:()=>persisted,
  };
}
const offMine = [[false,false],[false,false],[false,false],[false,false]];
const offCustomer = [[true,false],[true,false],[true,false],[true,false]];
test('radio exploration alone preserves local toggles, explicit Next to customer clears them before returning to mine', async () => {
  const f=await fixture();
  await f.next(); f.choose('mine'); await f.next();
  assert.deepEqual(f.switches(),offMine);
  await f.toggle(0); await f.back();
  f.choose('customer'); f.choose('mine'); await f.next();
  assert.deepEqual(f.switches(),[[false,true],...offMine.slice(1)],'uncommitted radio exploration does not erase draft');
  assert.deepEqual(f.decisions,[]);
  await f.back(); f.choose('customer'); await f.next();
  assert.deepEqual(f.switches(),offCustomer);
  await f.back(); f.choose('mine'); await f.next();
  assert.deepEqual(f.switches(),offMine,'explicit customer Next must not revive old mine consent');
  assert.deepEqual(f.decisions,[]);
  await f.confirm();
  assert.equal(f.persisted().ownership,'mine');
  assert.ok(Object.values(f.persisted().consent).every(v=>v===false));
});
test('customer Next clears local draft only; Confirm persists customer with all sharing off', async () => {
  const prior={status:'completed',policyVersion:1,completed:true,ownership:'mine',
    consent:{scanSummaries:true,deviceName:true,hardwareList:false,analytics:true}};
  const f=await fixture(prior);
  await f.next(); f.choose('customer'); await f.next();
  assert.deepEqual(f.switches(),offCustomer);
  assert.deepEqual(f.persisted(),prior,'explicit Next is draft-only, no persistence');
  assert.deepEqual(f.decisions,[]);
  await f.confirm();
  assert.equal(f.decisions.length,1);
  assert.ok(Object.values(f.decisions[0].consent).every(v=>v===false),'the emitted draft also contains no stale opt-ins');
  assert.equal(f.persisted().ownership,'customer');
  assert.ok(Object.values(f.persisted().consent).every(v=>v===false));
});
