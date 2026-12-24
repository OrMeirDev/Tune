const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

async function component(file, standInHooks = false) {
  const result = await esbuild.build({
    entryPoints: [path.join(__dirname, '..', 'src', 'features', 'onboarding', file)],
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', logLevel: 'silent',
    external: ['react', 'react/jsx-runtime', 'lucide-react'],
    plugins: standInHooks ? [{ name:'standin-hooks', setup(b) {
      b.onResolve({filter:/^react$/}, a=>({path:a.path,namespace:'standin'}));
      b.onResolve({filter:/i18n\.js$/}, a=>({path:a.path,namespace:'standin'}));
      b.onLoad({filter:/.*/,namespace:'standin'}, a=>({contents:a.path==='react'
        ? "exports.useState=v=>[v,x=>globalThis.__obState.push(x)]; exports.useRef=v=>({current:v}); exports.useId=()=> 'synthetic'; exports.useEffect=()=>{};"
        : "exports.useT=()=>Object.assign(k=>k,{lang:'en'});",loader:'js'}));
    }}] : [],
  });
  const m = new Module(path.join(__dirname,'onboarding-ui-bundle.cjs'), module);
  m.filename = path.join(__dirname,'onboarding-ui-bundle.cjs');
  m.paths = Module._nodeModulePaths(__dirname);
  m._compile(result.outputFiles[0].text,m.filename);
  return m.exports;
}
const allOn = {scanSummaries:true,deviceName:true,hardwareList:true,analytics:true};
const markup = (Component, onboarding) => renderToStaticMarkup(React.createElement(Component,{settings:{onboarding},onDecision:()=>{},onRerun:()=>{}}));
const radioTags = html=>html.match(/<input[^>]*type="radio"[^>]*>/g)||[];
const switches = html=>html.match(/<button[^>]*role="switch"[^>]*>/g)||[];

test('Settings uses native unselected ownership radios and disables unknown/stale/customer sharing', async () => {
  const { PrivacySection } = await component('PrivacySection.jsx');
  for (const onboarding of [undefined,{status:'completed',policyVersion:99,ownership:'mine',consent:allOn}]) {
    const html = markup(PrivacySection,onboarding);
    assert.equal(radioTags(html).length,2);
    assert.ok(radioTags(html).every(s=>!s.includes('checked')));
    assert.equal(switches(html).length,4);
    assert.ok(switches(html).every(s=>s.includes('disabled') && s.includes('aria-checked="false"')));
  }
  const customer = markup(PrivacySection,{status:'completed',policyVersion:1,ownership:'customer',consent:allOn});
  assert.ok(radioTags(customer).some(s=>s.includes('value="customer"') && s.includes('checked')));
  assert.ok(switches(customer).every(s=>s.includes('disabled') && s.includes('aria-checked="false"')));
  const mine = markup(PrivacySection,{status:'completed',policyVersion:1,ownership:'mine',consent:allOn});
  assert.ok(switches(mine).every(s=>!s.includes('disabled') && s.includes('aria-checked="true"')));
});

function elements(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(n=>elements(n,predicate));
  if (!React.isValidElement(node)) return [];
  return [...(predicate(node)?[node]:[]),...elements(node.props.children,predicate)];
}
test('a pending onboarding decision cannot be dismissed or duplicated; rejected save does not close', async () => {
  globalThis.__obState=[];
  try {
    const { OnboardingDialog } = await component('OnboardingDialog.jsx', true);
    let reject, count=0, closed=0;
    const promise=new Promise((_,r)=>{reject=r;});
    const root = OnboardingDialog({settings:{},onLang:async()=>{},onDecision:()=>{count++;return promise;},onClose:()=>closed++});
    const skip=elements(root,x=>x.props['data-onboarding-skip']!==undefined)[0];
    assert.ok(skip);
    const first=skip.props.onClick();
    root.props.onClose(); skip.props.onClick();
    assert.equal(count,1); assert.equal(closed,0);
    reject(new Error('save failed')); await first;
    assert.equal(closed,0);
    assert.equal(globalThis.__obState.at(-2),true,'save failure visible');
    assert.equal(globalThis.__obState.at(-1),false,'busy cleared');
  } finally {delete globalThis.__obState;}
});
