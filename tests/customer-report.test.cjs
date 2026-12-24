// Synthetic tests; no live scans, Windows service, file writes beyond the test's throwaway folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { customerReport, buildCustomerReport } = require('../electron/customer-report.cjs');
const { createMeasureStore } = require('../electron/measure-store.cjs');
const { record, compare } = require('../electron/domain/measurement-policy.cjs');
const at = min => new Date(Date.UTC(2026,11,23,0,min)).toISOString();
const end = at(60*24);
const action = (min, action, detail = {}, id = String(min)) => ({ at: at(min), action, id, detail });
const disk = (min, phase, value, actionId = '100', drive = 'C:') => record({ metric:'diskFreeBytes', at:at(min), value, method:'fileSystem', conditions:{drive}, phase, actionId });
const rest = (min, metric, value, loadBand='rest', seconds=20) => record({ metric, value, at:at(min), method:'restSampling', conditions:{loadBand,seconds,samples:10} });
const boot = (min, metric, value, bootType='full') => record({ metric, value, at:at(min+1), method:'windowsBootLog', conditions:{bootType,startedAt:at(min)} });
const model = (actions, records, generatedAt=end) => buildCustomerReport({actions,records,generatedAt});
const first = (a, r) => model(a,r).actions[0].results[0];

test('disk pair uses original policy; better, worse, same and zero are not misrepresented', () => {
  const a = [action(100,'clean')];
  for (const value of [15e9,5e9,10e9,10e9+100]) {
    const b = disk(98,'before',10e9), later = disk(99,'after',value);
    const r = first(a,[b,later]);
    assert.equal(r.state,compare(b,later).state);
    assert.equal(r.delta,r.state==='same'?null:value-10e9);
  }
  const zero = first(a,[disk(98,'before',0),disk(99,'after',0)]);
  assert.equal(zero.before.value,0);
  assert.equal(zero.state,'same');
  assert.equal(zero.delta,null);
});

test('missing half, unavailable reading, empty pair, mismatched drive and duplicate pair never earn credit', () => {
  const a = [action(100,'clean')];
  const b = disk(98,'before',10e9), after = disk(99,'after',20e9);
  for (const [records,state] of [
    [[b],'missing'],
    [[b,disk(99,'after',null)],'missing'],
    [[], 'missing'],
    [[b,disk(99,'after',20e9,'100','D:')],'notComparable'],
    [[b,b,after], 'notComparable'],
    [[disk(99,'before',10e9),disk(98,'after',20e9)],'notComparable']
  ]) {
    const r = first(a,records);
    assert.equal(r.state,state);
    assert.equal(r.delta,null);
  }
});

test('boot starts must be comparable, boot after logon not measured remains explicit', () => {
  const a = [action(100,'startup',{enabled:false})];
  const b = boot(95,'bootToDesktopMs',40000), later = boot(120,'bootToDesktopMs',28000);
  const c = model(a,[b,later]).actions[0];
  assert.equal(c.name,'startupOff');
  assert.equal(c.results.find(x=>x.metric==='bootToDesktopMs').state,'better');
  assert.equal(c.results.find(x=>x.metric==='bootAfterLogonMs').state,'waiting');
  assert.equal(model(a,[b,boot(120,'bootToDesktopMs',28000,'fastStartup')]).actions[0].results[1].state,'notComparable');
});

test('non-measurable settings, driver/service activity and unknown outcomes are not presented as successes', () => {
  const actions = [
    action(100,'setting',{key:'gamemode'}),action(110,'drivers'),action(120,'serviceOperation',{operationState:'unknown'}),
    action(130,'clean',{operationState:'failed'}),action(140,'restore',{operationState:'interrupted'}),
  ];
  const r = model(actions, [disk(129,'before',10e9,'130'),disk(129,'after',40e9,'130')]).actions;
  assert.deepEqual(r.map(x=>x.state),['notConfirmed',null,'notConfirmed','notMeasured','notMeasured']);
  assert.equal(r[1].results[0].state,'notConfirmed'); assert.equal(r[1].results[0].delta,null);
  assert.equal(r[4].note,'notMeasurableAtRest');
});

test('activity boundary and simultaneous ambiguous changes never lend credit to the wrong change', () => {
  const rec = [boot(95,'bootToDesktopMs',40000),boot(120,'bootToDesktopMs',28000)];
  const boundary = model([action(100,'startup'),action(110,'drivers')],rec).actions.find(x=>x.name==='startup');
  assert.equal(boundary.results.find(x=>x.metric==='bootToDesktopMs').state,'notComparable');
  const collision = model([action(100,'startup'),action(100,'setting',{key:'power'},'other')],rec).actions.find(x=>x.name==='startup');
  assert.equal(collision.results.find(x=>x.metric==='bootToDesktopMs').state,'notComparable');
});

test('at-rest comparisons keep existing semantics and reject different sample durations or unknown methods', () => {
  const a = [action(100,'setting',{key:'power'})];
  const b=rest(90,'restCpuLoad',15), later=rest(110,'restCpuLoad',5);
  const load = rec => model(a,rec).actions[0].results.find(x=>x.metric==='restCpuLoad');
  assert.equal(load([b,later]).state,'better');
  assert.equal(load([b,rest(110,'restCpuLoad',5,'busy')]).state,'notComparable');
  assert.equal(load([b,rest(110,'restCpuLoad',5,'rest',30)]).state,'notComparable');
  assert.equal(load([{...b,method:'other'},{...later,method:'other'}]).state,'notComparable');
  assert.equal(load([{...b,conditions:{...b.conditions,samples:2}},later]).state,'notComparable');
});

test('last 24h is honest: no historical/future values and no fake baseline from earlier records', () => {
  const b = boot(-10,'bootToDesktopMs',40000), later=boot(20,'bootToDesktopMs',28000);
  const history=[action(-5,'startup'),action(5,'startup'),action(1441,'drivers')];
  const m = model(history,[b,later,boot(1442,'bootToDesktopMs',1000)]);
  assert.equal(m.actions.length,1);
  const r=m.actions[0].results.find(x=>x.metric==='bootToDesktopMs');
  assert.equal(r.before,null); assert.equal(r.state,'missing'); assert.equal(r.after.value,28000);
  assert.equal(r.delta,null);
  assert.equal(m.latest.find(x=>x.metric==='bootToDesktopMs').reading.value,28000);
});

test('malformed records and prototype-like keys fail safely; no false comparisons or HTML injection', () => {
  const malicious = '<script>alert("leak")</script>';
  const good = disk(98,'before',10e9), invalid = {...disk(99,'after',20e9),unit:'bogus'};
  const acts=[action(100,'clean',{cats:[malicious],operationId:malicious}), action(110,'constructor',{name:malicious}), action(120,'serviceOperation',{operationState:malicious})];
  const records=[good,invalid,{metric:'constructor',at:at(99),value:1,method:'x'}, {metric:{toString:false},at:at(99),value:1,method:'x'}, {...good,at:{toString:false}}, null];
  const m=model(acts,records); assert.equal(m.omitted,5);
  assert.equal(m.actions.find(x=>x.name==='other').state,'notMeasured');
  const html=customerReport({actions:acts,records,generatedAt:end});
  assert.ok(!html.includes(malicious)); assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('operationId')); assert.ok(!html.includes('C:'));
  assert.ok(html.includes('Content-Security-Policy'));
  assert.ok(html.includes('default-src'));
  assert.ok(!/https?:\/\//.test(html));
});

test('en/he output and RTL, explicit unavailable, no-change, worse and reasons, all safely formatted', () => {
  const actions=[action(100,'clean'),action(200,'clean'),action(300,'clean'),action(400,'clean')];
  const records=[
    disk(98,'before',10e9,'100'),disk(99,'after',10e9,'100'),
    disk(198,'before',10e9,'200'),disk(199,'after',9e9,'200'),
    disk(298,'before',10e9,'300'),disk(299,'after',null,'300'),
    disk(398,'before',10e9,'400'),disk(399,'after',11e9,'400','D:')
  ];
  const en=customerReport({actions,records,generatedAt:end},'en');
  const he=customerReport({actions,records,generatedAt:end},'he');
  for(const text of ['No measurable change','Worse','Unavailable / missing measurement','Not comparable','Different or unknown drives','No effect attributed']) assert.ok(en.includes(text), text);
  for(const text of ['ללא שינוי מדיד','גרוע יותר','מדידה חסרה או לא זמינה','לא ניתן להשוות','כוננים שונים או לא ידועים','לא מיוחסת השפעה']) assert.ok(he.includes(text), text);
  assert.ok(en.includes('lang="en" dir="ltr"')); assert.ok(he.includes('lang="he" dir="rtl"'));
  assert.ok(he.includes('<bdi dir="ltr">'));
  assert.equal((en.match(/Observed difference:/g)||[]).length,1);
});

test('store entry point uses persisted records, does not mutate them, remains offline and empty-safe', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tune-customer-report-test-'));
  const file=path.join(dir,'measurements.json');
  const store=createMeasureStore({file});
  store.add([disk(98,'before',10e9),disk(99,'after',15e9)]);
  const before=fs.readFileSync(file,'utf8');
  const html=store.customerReport([action(100,'clean')],{lang:'en',generatedAt:end});
  assert.ok(html.includes('Better')); assert.ok(html.includes('Observed difference'));
  assert.equal(fs.readFileSync(file,'utf8'),before);
  const empty=store.customerReport([],{lang:'he',generatedAt:end});
  assert.ok(empty.includes('לא נרשמה פעילות'));
});

test('raw count/from are ignored; duplicate timestamps and unresolved or unknown operations reject attribution', () => {
  const a=action(100,'setting',{key:'power'});
  const b=rest(90,'restCpuLoad',15), later=rest(110,'restCpuLoad',5);
  const load = (acts,recs) => model(acts,recs).actions.find(x=>x.name==='power').results.find(x=>x.metric==='restCpuLoad');
  const poisoned={...b,count:3,from:[at(90),at(15),at(5)]};
  const single=load([a],[poisoned,later]);
  assert.equal(single.state,'better');
  assert.equal(single.before.count,null,'a raw record cannot claim to be a policy-created median');
  assert.equal(load([a],[b,b,later]).state,'notComparable');
  assert.equal(load([a,action(30,'serviceOperation',{operationState:'unknown'})],[b,later]).state,'notComparable');
  assert.equal(load([a,action(105,'futureMutatingKind')],[b,later]).state,'notComparable');
});

test('rest timestamps cannot be repositioned by fabricated boot metadata; overlapping cleanups cannot double claim', () => {
  const a=action(100,'setting',{key:'power'});
  const b=rest(90,'restCpuLoad',15), later=rest(110,'restCpuLoad',5);
  assert.equal(model([a],[b,{...later,conditions:{...later.conditions,startedAt:at(80)}}]).actions[0].results.find(x=>x.metric==='restCpuLoad').state,'better');
  const first=action(100,'clean'), second=action(110,'clean');
  const readings=[disk(80,'before',10e9,'100'),disk(99,'after',12e9,'100'),disk(90,'before',10e9,'110'),disk(109,'after',12e9,'110')];
  for(const change of model([first,second],readings).actions) {
    assert.equal(change.results[0].state,'notComparable');
    assert.equal(change.results[0].reason,'overlappingChanges');
    assert.equal(change.results[0].delta,null);
  }
});
