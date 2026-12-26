// Offline, customer-shareable before/after summary. No system calls, file paths, or network.
// The existing measurement policy makes the comparisons; this report never estimates an effect.
// Only the last 24 hours are exported. All retained actions still bound the policy's windows.
const { METRICS, EFFECTS, BOUNDARIES, MIN_REST_SAMPLES, actionComparisons, latestByMetric, validRecord } = require('./domain/measurement-policy.cjs');

const own = (obj, key) => Object.hasOwn(obj, key);
const number = (v) => typeof v === 'number' && Number.isFinite(v);
const time = (v) => typeof v === 'string' ? Date.parse(v) : NaN;
const iso = (t) => new Date(t).toISOString();
const inRange = (v, from, to) => Number.isFinite(time(v)) && time(v) >= from && time(v) <= to;
const DAY = 24 * 60 * 60 * 1000;
const STATES = ['better', 'worse', 'same', 'missing', 'waiting', 'notComparable', 'notMeasured', 'notConfirmed'];
const OUTCOMES = ['running', 'completed', 'failed', 'unknown', 'interrupted'];
const ACTIONS = ['clean', 'startup', 'setting', 'drivers', 'enable', 'service', 'serviceOperation', 'gpu', 'bios', 'restore'];
const METHOD = { rest: 'restSampling', boot: 'windowsBootLog', disk: 'fileSystem' };

const labels = {
  en: {
    title: 'PC maintenance · measured results', eyebrow: 'TUNE / Local maintenance report',
    scope: 'Recorded activity and measurements in the last 24 hours (UTC). This is a local summary, not a comprehensive hardware assessment or proof of an intervention’s causation.',
    privacy: 'No machine identifiers, personal profile data, application names, hardware IDs, or raw logs are included. Tune does not upload this report. Review it before sharing; shared or synced export folders may make it visible to others.',
    method: 'Comparable readings use the same measurement method and conditions. Differences inside normal variation are reported as no measurable change. Observations are not guarantees of speed, stability, gaming FPS, or future gains.',
    generated: 'Generated', window: 'Reporting period', changes: 'Recorded activities and measured effects',
    latest: 'Latest recorded observations (not attributed to a change)', metric: 'Measurement', before: 'Before', after: 'After', outcome: 'Result', reading: 'Latest reading',
    noActions: 'No activity was recorded in this period. No effect can be claimed.',
    unavailable: 'Unavailable', noRecord: 'No reading in this period', noDelta: 'No effect attributed',
    delta: 'Observed difference', median: 'Median readings', incomplete: 'Local histories are bounded and may be incomplete; malformed records are omitted. Not a service or audit log.',
    omitted: 'Invalid records omitted',
    status: { better: 'Better', worse: 'Worse', same: 'No measurable change', missing: 'Unavailable / missing measurement', waiting: 'Waiting for a comparable later reading', notComparable: 'Not comparable', notMeasured: 'Not measured for this activity', notConfirmed: 'Operation outcome not confirmed' },
    reasons: { differentMetric: 'Different measurements', missing: 'One side is missing', differentMethod: 'Different measurement methods', notAtRest: 'At least one reading was not taken at rest', differentBootType: 'Different or unknown restart types', differentDrive: 'Different or unknown drives', beforeTooOld: 'Baseline is over a week old', anotherChange: 'Another change prevents attribution', notRecorded: 'No pair was recorded', noBefore: 'No baseline in the reporting period', notRead: 'Drive reading unavailable', unverifiedMethod: 'Unverified measurement metadata', overlappingChanges: 'Overlapping / ambiguous changes', duplicatePair: 'Ambiguous or reversed measurement pair', notMeasurableAtRest: 'This setting’s effect is not measured at rest (game frame times not measured)', unknownReason: 'Comparison cannot be verified' },
    metrics: { diskFreeBytes: 'Drive free space', restCpuLoad: 'CPU load at rest', restCpuTempC: 'CPU temperature at rest', restRamUsedBytes: 'Memory in use at rest', bootToDesktopMs: 'Windows startup to desktop', bootAfterLogonMs: 'Desktop until ready' },
    actions: { clean: 'Cleanup', startup: 'Startup setting changed', startupOn: 'Startup entry enabled', startupOff: 'Startup entry disabled', setting: 'Windows setting changed', power: 'Power plan changed', gamemode: 'Game Mode changed', hags: 'GPU scheduling changed', drivers: 'Driver installation recorded', enable: 'Device enable recorded', service: 'Background service change', serviceOperation: 'Service operation recorded', gpu: 'Official installer download recorded', bios: 'BIOS file download recorded', restore: 'Restore-point request recorded', other: 'Other recorded activity' },
    operation: { running: 'Running — not confirmed', completed: 'Recorded as completed', failed: 'Recorded as failed', unknown: 'Result unknown', interrupted: 'Interrupted — not confirmed' },
    drivers: { installed: 'installed', partial: 'partially installed', failed: 'failed', aborted: 'aborted', unknown: 'outcome unknown' },
    restore: { created: 'A new restore point was created before this change', recent: 'A verified recent restore point existed before this change', unavailable: 'No restore point was available for this change', unknown: 'Restore-point outcome unknown' },
    reboot: 'A restart was recorded as required', skipped: 'Some items were skipped', adminFailed: 'An administrator step failed',
    methods: { fileSystem: 'File-system reading', windowsBootLog: 'Windows startup event log', restSampling: 'At-rest sampling' }, gb: 'GB', seconds: 's', points: 'pp',
  },
  he: {
    title: 'תחזוקת מחשב · תוצאות שנמדדו', eyebrow: 'TUNE / דוח תחזוקה מקומי',
    scope: 'פעולות ומדידות שנרשמו ב־24 השעות האחרונות (UTC). זהו סיכום מקומי, לא בדיקת חומרה מקיפה או הוכחת קשר סיבתי בין פעולה לשיפור.',
    privacy: 'הדוח אינו כולל מזהי מחשב, פרטי פרופיל אישיים, שמות יישומים, מזהי חומרה או יומנים גולמיים. Tune אינה מעלה את הדוח לרשת. יש לבדוק אותו לפני שיתוף; תיקייה משותפת או מסונכרנת עלולה להפוך אותו לזמין לאחרים.',
    method: 'מדידות מושוות רק באותה שיטת מדידה ובתנאים תואמים. הבדל בטווח התנודתיות הרגילה מוצג ללא שינוי מדיד. המדידות אינן התחייבות למהירות, יציבות, קצב תמונות במשחקים או שיפור עתידי.',
    generated: 'נוצר בתאריך', window: 'תקופת הדוח', changes: 'פעולות שנרשמו והשפעות שנמדדו',
    latest: 'מדידות אחרונות שנרשמו (אינן מיוחסות לפעולה)', metric: 'מדידה', before: 'לפני', after: 'אחרי', outcome: 'תוצאה', reading: 'מדידה אחרונה',
    noActions: 'לא נרשמה פעילות בתקופה זו. לא ניתן לייחס השפעה.',
    unavailable: 'לא זמין', noRecord: 'אין מדידה בתקופה זו', noDelta: 'לא מיוחסת השפעה',
    delta: 'הפרש שנמדד', median: 'חציון מדידות', incomplete: 'ההיסטוריה המקומית מוגבלת וייתכן שאינה מלאה; רשומות לא תקינות הושמטו. הדוח אינו יומן שירות או ביקורת.',
    omitted: 'רשומות לא תקינות שהושמטו',
    status: { better: 'טוב יותר', worse: 'גרוע יותר', same: 'ללא שינוי מדיד', missing: 'מדידה חסרה או לא זמינה', waiting: 'ממתין למדידה מאוחרת שניתן להשוות', notComparable: 'לא ניתן להשוות', notMeasured: 'לא נמדד עבור פעולה זו', notConfirmed: 'תוצאת הפעולה לא אומתה' },
    reasons: { differentMetric: 'מדידות מסוגים שונים', missing: 'אחת המדידות חסרה', differentMethod: 'שיטות מדידה שונות', notAtRest: 'לפחות מדידה אחת לא בוצעה במנוחה', differentBootType: 'סוגי אתחול שונים או לא ידועים', differentDrive: 'כוננים שונים או לא ידועים', beforeTooOld: 'מדידת הבסיס ישנה ביותר משבוע', anotherChange: 'שינוי נוסף מונע ייחוס השפעה', notRecorded: 'לא נשמרו מדידות זוגיות', noBefore: 'לא נמצאה מדידת בסיס בתקופת הדוח', notRead: 'קריאת הכונן לא זמינה', unverifiedMethod: 'נתוני שיטת המדידה לא אומתו', overlappingChanges: 'פעולות חופפות או לא חד משמעיות', duplicatePair: 'זוג מדידות לא חד משמעי או בסדר הפוך', notMeasurableAtRest: 'השפעת ההגדרה אינה נמדדת במנוחה (זמני תמונות במשחק טרם נמדדים)', unknownReason: 'לא ניתן לאמת את ההשוואה' },
    metrics: { diskFreeBytes: 'שטח פנוי בכונן', restCpuLoad: 'עומס מעבד במנוחה', restCpuTempC: 'טמפרטורת מעבד במנוחה', restRamUsedBytes: 'זיכרון בשימוש במנוחה', bootToDesktopMs: 'אתחול Windows עד שולחן העבודה', bootAfterLogonMs: 'משולחן העבודה עד למוכנות' },
    actions: { clean: 'ניקוי קבצים', startup: 'שינוי הגדרת אתחול יישום', startupOn: 'הפעלת יישום באתחול', startupOff: 'הסרת יישום מהאתחול', setting: 'שינוי הגדרת Windows', power: 'שינוי תוכנית צריכת חשמל', gamemode: 'שינוי מצב משחק', hags: 'שינוי תזמון מעבד גרפי', drivers: 'נרשמה התקנת מנהלי התקנים', enable: 'נרשמה הפעלת התקן', service: 'שינוי שירות הרקע', serviceOperation: 'נרשמה פעולת שירות', gpu: 'נרשמה הורדת מתקין רשמי', bios: 'נרשמה הורדת קובץ BIOS', restore: 'נרשמה בקשה לנקודת שחזור', other: 'פעילות אחרת שנרשמה' },
    operation: { running: 'בתהליך — לא אומת', completed: 'נרשם כהושלם', failed: 'נרשם ככשל', unknown: 'תוצאה לא ידועה', interrupted: 'הופסק — לא אומת' },
    drivers: { installed: 'הותקנו', partial: 'הותקנו חלקית', failed: 'נכשלו', aborted: 'הופסקו', unknown: 'תוצאה לא ידועה' },
    restore: { created: 'נוצרה נקודת שחזור חדשה לפני השינוי', recent: 'הייתה נקודת שחזור אחרונה מאומתת לפני השינוי', unavailable: 'לא הייתה נקודת שחזור זמינה לשינוי זה', unknown: 'תוצאת נקודת השחזור לא ידועה' },
    reboot: 'נרשם שנדרש אתחול', skipped: 'חלק מהפריטים דולגו', adminFailed: 'שלב מנהל מערכת נכשל',
    methods: { fileSystem: 'קריאת מערכת קבצים', windowsBootLog: 'יומן אירועי אתחול Windows', restSampling: 'מדידה במנוחה' }, gb: 'GB', seconds: 'שנ׳', points: 'נק׳ %',
  },
};

// Local history may be stale or manually edited. Do not turn malformed values into measurements.
// Unknown method/conditions are retained for display as observations, but never credited.
function usableRecord(r) {
  if (!r || typeof r.metric !== 'string' || !own(METRICS, r.metric) || !Number.isFinite(time(r.at)) || !validRecord(r) || r.unit !== METRICS[r.metric].unit) return false;
  if (r.value === null) return true;
  if (r.metric === 'restCpuTempC') return r.value >= -50 && r.value <= 200;
  return r.value >= 0 && (r.metric !== 'restCpuLoad' || r.value <= 100);
}

// Discard raw history metadata that the policy itself, rather than the disk file, should create
// (particularly combined readings' count/from). Preserve unknown methods/conditions as unknown.
function normalizedRecord(r) {
  if (!usableRecord(r)) return null;
  const raw = r.conditions && typeof r.conditions === 'object' ? r.conditions : {};
  const conditions = {
    drive: typeof raw.drive === 'string' && /^[A-Za-z]:$/.test(raw.drive) ? raw.drive : null,
    bootType: ['full','fastStartup','hibernate'].includes(raw.bootType) ? raw.bootType : 'unknown',
    startedAt: METRICS[r.metric].kind === 'boot' && Number.isFinite(time(raw.startedAt)) ? iso(time(raw.startedAt)) : null,
    loadBand: ['rest','busy'].includes(raw.loadBand) ? raw.loadBand : null,
    seconds: number(raw.seconds) ? raw.seconds : null,
    samples: Number.isInteger(raw.samples) ? raw.samples : null,
  };
  return { metric: r.metric, unit: r.unit, value: r.value, at: iso(time(r.at)),
    method: r.method.length <= 80 ? r.method : 'unknown', conditions,
    actionId: typeof r.actionId === 'string' && r.actionId.length <= 128 ? r.actionId : null,
    phase: ['before','after'].includes(r.phase) ? r.phase : null };
}

const DRIVER_CODE = new Map([[2, 'installed'], [3, 'partial'], [4, 'failed'], [5, 'aborted']]);
const OPS = ['drivers', 'enable', 'clean', 'startup', 'hags', 'restore'];
const plain = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : null;
const cappedStr = (v, max) => typeof v === 'string' && v.length <= max ? v : null;

function normalizedAction(a) {
  if (!plain(a) || !Number.isFinite(time(a.at)) || typeof a.action !== 'string' || a.action.length > 64) return null;
  const action = ACTIONS.includes(a.action) ? a.action : 'other';
  const d = plain(a.detail) || {};
  // Actual producer shapes:
  // - recorded history (ipc/channels.cjs): drivers detail {items,reboot,restore,results[{id,title,code}]},
  //   clean {cats,completed,freed,skipped,busy,adminError?}, restore {restore} (legacy {} means created).
  // - recovered journal (privilege/service.cjs operationHistoryView): action 'serviceOperation',
  //   detail {operationId, op, operationState, result:{ok,data,error?,code?}|null}; data for drivers is
  //   {results,restore,reboot}, clean {freed,skipped,busy,adminError?}, restore data is the outcome.
  const op = OPS.includes(d.op) ? d.op : null;
  const result = 'result' in d ? plain(d.result) : null;
  const resultMalformed = 'result' in d && d.result != null && (!result || typeof result.ok !== 'boolean');
  const data = result ? result.data : undefined;
  const dataObj = plain(data);
  const pick = (key) => d[key] !== undefined ? d[key] : dataObj ? dataObj[key] : undefined;
  let operationState = d.operationState == null ? null : OUTCOMES.includes(d.operationState) ? d.operationState : 'unknown';
  if (result && (result.code === 'noAnswer' || result.stopped === false)) {
    if (operationState !== 'interrupted') operationState = 'unknown';
  } else if (!operationState && result && typeof result.ok === 'boolean') operationState = result.ok ? 'completed' : 'failed';
  if (resultMalformed) operationState = 'unknown';
  // Categorical outcome counts only; own numeric Map so prototype keys never map. Fail closed:
  // malformed/empty/over-limit results count as unknown, never as confirmed success.
  const rawResults = pick('results');
  const driverCounts = { installed: 0, partial: 0, failed: 0, aborted: 0, unknown: 0 };
  let hasDriverResults = false;
  if (rawResults !== undefined) {
    hasDriverResults = true;
    if (!Array.isArray(rawResults) || rawResults.length === 0) driverCounts.unknown++;
    else {
      if (rawResults.length > 500) driverCounts.unknown++;
      for (const r of rawResults.slice(0, 500)) {
        const code = plain(r) && Number.isInteger(r.code) ? r.code : null;
        driverCounts[code !== null && DRIVER_CODE.has(code) ? DRIVER_CODE.get(code) : 'unknown']++;
      }
    }
  } else if (op === 'drivers' || action === 'drivers') {
    // A driver operation with no per-driver results cannot be confirmed.
    if (operationState === 'completed' || resultMalformed) { hasDriverResults = true; driverCounts.unknown++; }
  }
  const rawRestore = pick('restore');
  let restore = ['created', 'recent', 'unavailable'].includes(rawRestore) ? rawRestore
    : rawRestore == null ? null : 'unknown';
  if (d.restore !== undefined && dataObj?.restore !== undefined && d.restore !== dataObj.restore) restore = 'unknown';
  if (action === 'restore' || op === 'restore') {
    if ((operationState && operationState !== 'completed') || result?.ok === false) restore = 'unknown';
    else if (typeof data === 'string') {
      restore = result?.ok === true && ['created','recent','unavailable'].includes(data) && (!restore || restore === data)
        ? data : 'unknown';
    } else if (!restore) {
      // Older entries with no explicit field were recorded only for a new point.
      restore = action === 'restore' && !('result' in d) && !('restore' in d) ? 'created' : 'unknown';
    }
  }
  const unsettled = ['running','unknown','interrupted'].includes(operationState);
  const skippedRaw = pick('skipped');
  const adminRaw = pick('adminError');
  return { action, at: iso(time(a.at)), id: cappedStr(a.id, 128),
    detail: { key: ['power', 'gamemode', 'hags'].includes(d.key) ? d.key : op === 'hags' ? 'hags' : null,
      enabled: typeof d.enabled === 'boolean' ? d.enabled : null, operationState, op,
      malformed: resultMalformed,
      failed: !unsettled && (result?.ok === false || (hasDriverResults && driverCounts.installed + driverCounts.partial === 0 && driverCounts.failed + driverCounts.aborted > 0)),
      driverCounts: hasDriverResults ? driverCounts : null, restore,
      reboot: pick('reboot') === true,
      skipped: number(skippedRaw) && skippedRaw > 0 && skippedRaw <= 1e9,
      skippedCount: Number.isSafeInteger(skippedRaw) && skippedRaw > 0 && skippedRaw <= 1e9 ? skippedRaw : null,
      busy: Array.isArray(pick('busy')) && pick('busy').length > 0,
      adminFailed: !unsettled && typeof adminRaw === 'string' && adminRaw.length > 0 } };
}

const reading = (r) => r ? {
  value: number(r.value) ? r.value : null,
  at: Number.isFinite(time(r.at)) ? iso(time(r.at)) : null,
  method: Object.values(METHOD).includes(r.method) ? r.method : null,
  count: Number.isInteger(r.count) && r.count >= 2 && r.count <= 3 ? r.count : null,
} : null;

function verifiedMetadata(r, metric) {
  if (!r || !number(r.value) || r.method !== METHOD[METRICS[metric].kind]) return false;
  const c = r.conditions || {};
  if (METRICS[metric].kind === 'rest') return c.loadBand === 'rest' && number(c.seconds) && c.seconds > 0
    && Number.isInteger(c.samples) && c.samples >= MIN_REST_SAMPLES;
  if (METRICS[metric].kind === 'boot') return ['full', 'fastStartup', 'hibernate'].includes(c.bootType)
    && Number.isFinite(time(c.startedAt)) && time(c.startedAt) <= time(r.at);
  return typeof c.drive === 'string' && /^[A-Za-z]:$/.test(c.drive);
}

function modelResult(r, a, records, actions, from, to) {
  let state = STATES.includes(r.state) ? r.state : 'notMeasured';
  let reason = r.reason || null;
  const observed = ['better', 'worse', 'same'].includes(state);
  if (a.detail.failed || a.detail.malformed || a.detail.adminFailed || a.detail.skipped || a.detail.busy || (a.detail.driverCounts && a.detail.driverCounts.failed + a.detail.driverCounts.aborted + a.detail.driverCounts.partial + a.detail.driverCounts.unknown > 0) || (a.detail.operationState && a.detail.operationState !== 'completed')) {
    state = 'notConfirmed'; reason = null;
  } else if (state === 'notComparable' && (!r.before || !r.after) && r.reason === 'differentMetric') {
    // Original policy reports differentMetric for a missing half of a paired cleanup.
    state = 'missing'; reason = 'missing';
  } else if (observed) {
    // The policy uses the full action history as boundaries. A duplicate action ID or timestamp
    // cannot safely be ordered. Compared values with unverified metadata are observations only.
    const t = time(a.at);
    const ambiguous = (a.id && actions.filter(x => x.id === a.id).length > 1)
      || (!EFFECTS[a.action]?.paired && actions.some(x => x !== a && BOUNDARIES.includes(x.action) && time(x.at) === t));
    const pair = a.id && EFFECTS[a.action]?.paired ? records.filter(x => x.actionId === a.id && x.metric === r.metric) : null;
    const pairInvalid = pair && (pair.filter(x => x.phase === 'before').length !== 1 || pair.filter(x => x.phase === 'after').length !== 1
      || time(r.before?.at) > time(r.after?.at));
    // All readings combined into medians must have trusted metadata. Conditions must remain
    // equivalent beyond mere method equality (a rest sample over a different time is not the
    // same observation). These report-only checks may reject more results, never add credit.
    const originals = (x) => Array.isArray(x?.from) ? x.from.map(at => { const matching = records.filter(y => y.metric === r.metric && y.at === at); return matching.length === 1 ? matching[0] : null; }) : [x];
    const all = [...originals(r.before), ...originals(r.after)];
    const metaOk = all.every(x => verifiedMetadata(x, r.metric) && inRange(x.at, from, to))
      && (METRICS[r.metric].kind !== 'rest' || all.every(x => x.conditions.seconds === all[0].conditions.seconds))
      && (EFFECTS[a.action]?.paired || all.every(x => records.filter(y => y.metric === x.metric && y.at === x.at).length === 1));
    // A future/unknown kind of local action, or a service operation still unconfirmed in the
    // local journal, may invalidate an unpaired window. Do not attribute measurements through it.
    const readingTimes = all.filter(Boolean).map(x => time(x.conditions?.startedAt || x.at));
    const fromReading = Math.min(...readingTimes), toReading = Math.max(...readingTimes);
    const uncertainBoundary = !EFFECTS[a.action]?.paired && actions.some(x => x !== a &&
      (x.action === 'other' && time(x.at) >= fromReading && time(x.at) <= toReading
      || x.action === 'serviceOperation' && ['running','unknown','interrupted'].includes(x.detail.operationState) && time(x.at) <= toReading));
    let overlappingPair = false;
    if (pair && !pairInvalid) {
      // Concurrent cleanups would otherwise credit the same free-space change twice. Treat any
      // overlapping pair (including an incomplete other pair whose reading falls inside ours)
      // as ambiguous. The report never adds or aggregates cleanup deltas.
      const limits = new Map();
      for (const x of records) {
        if (x.metric !== r.metric || !x.actionId || x.actionId === a.id || !x.phase) continue;
        const t = time(x.at), range = limits.get(x.actionId) || [Infinity,-Infinity];
        limits.set(x.actionId, [Math.min(range[0],t),Math.max(range[1],t)]);
      }
      overlappingPair = [...limits.values()].some(([min,max]) => min <= time(r.after.at) && max >= time(r.before.at));
    }
    if (ambiguous || uncertainBoundary || overlappingPair) { state = 'notComparable'; reason = 'overlappingChanges'; }
    else if (pairInvalid) { state = 'notComparable'; reason = 'duplicatePair'; }
    else if (!metaOk || !number(r.delta)) { state = 'notComparable'; reason = 'unverifiedMethod'; }
  }
  return { metric: r.metric, before: reading(r.before), after: reading(r.after), state, reason,
    // No delta if unavailable, unchanged, unconfirmed, incomparable, or awaiting a measurement.
    delta: ['better', 'worse'].includes(state) && number(r.delta) ? r.delta : null };
}

function buildCustomerReport({ actions = [], records = [], generatedAt = new Date().toISOString() } = {}) {
  const to = time(generatedAt);
  if (!Number.isFinite(to)) throw new TypeError('invalid report time');
  const from = to - DAY;
  const inputActions = Array.isArray(actions) ? actions.slice(0, 2000) : [];
  const inputRecords = Array.isArray(records) ? records.slice(0, 20000) : [];
  // Do not truncate history before calling actionComparisons; older/other activities can bound
  // a selected action. Restrict all displayed measurements to the stated 24-hour time window.
  const validActions = inputActions.map(normalizedAction).filter(Boolean);
  const history = validActions.filter(a => time(a.at) <= to).sort((a,b) => time(b.at) - time(a.at));
  const validRecords = inputRecords.map(normalizedRecord).filter(Boolean);
  const scoped = validRecords.filter(r => inRange(r.at, from, to)
    && (METRICS[r.metric].kind !== 'boot' || !r.conditions?.startedAt || inRange(r.conditions.startedAt, from, to)));
  const targets = history.filter(a => own(EFFECTS, a.action));
  const raw = actionComparisons(history, scoped, { limit: targets.length });
  const effects = new Map(targets.map((x, i) => [x, raw[i]]));
  const output = history.filter(a => time(a.at) >= from).map(a => {
    const c = effects.get(a);
    const name = a.action === 'serviceOperation' && a.detail.op ? (a.detail.op === 'hags' ? 'hags' : a.detail.op)
      : a.action === 'startup' && a.detail.enabled != null ? a.detail.enabled ? 'startupOn' : 'startupOff'
      : a.action === 'setting' && a.detail.key ? a.detail.key : a.action;
    const confirmed = !a.detail.failed && !a.detail.malformed && !a.detail.adminFailed && !a.detail.skipped && !a.detail.busy && !(a.detail.driverCounts && a.detail.driverCounts.failed + a.detail.driverCounts.aborted + a.detail.driverCounts.partial + a.detail.driverCounts.unknown > 0) && (!a.detail.operationState || a.detail.operationState === 'completed');
    const results = c?.results?.map(r => modelResult(r, a, scoped, history, from, to)) || [];
    const state = results.length ? null : confirmed ? 'notMeasured' : 'notConfirmed';
    return { name, at: a.at, operationState: a.detail.failed ? 'failed' : a.detail.operationState, state, driverCounts: a.detail.driverCounts, restore: a.detail.restore, reboot: a.detail.reboot, skipped: a.detail.skipped, adminFailed: a.detail.adminFailed,
      busy: a.detail.busy, skippedCount: a.detail.skippedCount, note: confirmed ? c?.note || null : null, results };
  });
  const latest = latestByMetric(scoped);
  return { from: iso(from), to: iso(to), generatedAt: iso(to), actions: output,
    latest: Object.keys(METRICS).map(metric => ({ metric, reading: reading(latest[metric]) })),
    omitted: (Array.isArray(actions) ? actions.length : 0) - validActions.length + (Array.isArray(records) ? records.length : 0) - validRecords.length };
}

// HTML is static, without imports, script, forms, external links or any raw hardware/user text.
// Every interpolated value is escaped, even though the model already allow-lists labels and fields.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ltr = (v) => '<bdi dir="ltr">' + esc(v) + '</bdi>';
const format = (metric, v, t, delta = false) => {
  if (!number(v)) return esc(t.unavailable);
  const unit = METRICS[metric].unit;
  const n = unit === 'bytes' ? v / 1e9 : unit === 'ms' ? v / 1000 : v;
  const places = unit === 'bytes' ? 3 : unit === 'ms' ? 3 : 1;
  const suffix = unit === 'bytes' ? t.gb : unit === 'ms' ? t.seconds : unit === '%' && delta ? t.points : unit;
  // Keep direction explicit, never round nonzero differences to zero in a claimed outcome.
  const formatted = new Intl.NumberFormat('en-US', { maximumFractionDigits: places, signDisplay: delta ? 'always' : 'auto' }).format(n);
  return ltr(formatted + ' ' + suffix);
};
function cell(metric, r, t) {
  if (!r) return esc(t.unavailable);
  return format(metric, r.value, t) + (r.at ? '<small>' + ltr(r.at) + '</small>' : '')
    + (r.method ? '<small>' + esc(t.methods[r.method]) + '</small>' : '')
    + (r.count ? '<small>' + esc(t.median) + ': ' + ltr(r.count) + '</small>' : '');
}
const STATUS_CLASS = { better: 'good', worse: 'bad' };
function resultHtml(r, t) {
  const state = t.status[r.state] || t.status.notMeasured;
  const why = r.reason ? t.reasons[r.reason] || t.reasons.unknownReason : null;
  return '<tr><th scope="row">' + esc(t.metrics[r.metric]) + '</th><td>' + cell(r.metric, r.before, t) + '</td><td>' + cell(r.metric, r.after, t)
    + '</td><td><strong class="badge ' + (STATUS_CLASS[r.state] || 'neutral') + '">' + esc(state) + '</strong>'
    + (why ? '<small>' + esc(why) + '</small>' : '') + (r.delta !== null
      ? '<small>' + esc(t.delta) + ': ' + format(r.metric, r.delta, t, true) + '</small>'
      : '<small>' + esc(t.noDelta) + '</small>') + '</td></tr>';
}
const CSS = ':root{--accent:#008A67;--accent-rgb:0,138,103;--text:#132039;--muted:#46536a;--glass:rgba(255,255,255,.9)}body{margin:0;background:#f4f8fe;background:radial-gradient(900px 520px at 18% 12%,rgba(var(--accent-rgb),.06),transparent 60%),linear-gradient(180deg,#fbfdfb,#edf5ef);color:var(--text);font:15px/1.55 "Segoe UI Variable Text","Segoe UI Variable","Segoe UI",system-ui,sans-serif}main{max-width:1030px;margin:auto;padding:32px 18px}header,section{background:var(--glass);border:1px solid rgba(var(--accent-rgb),.17);border-radius:24px;margin:0 0 16px;padding:22px;box-shadow:inset 0 1px 0 rgba(255,255,255,.96),0 8px 28px rgba(42,84,140,.045)}header{background:linear-gradient(150deg,#fff,rgba(var(--accent-rgb),.10));border-block-start:5px solid var(--accent)}h1{font-size:30px;line-height:1.2;margin:9px 0 12px}h2{font-size:20px;margin:0 0 12px}h3{font-size:17px;margin:18px 0 8px}.eyebrow{font-weight:750;letter-spacing:.05em;color:#006e52}.notice{color:var(--muted)}.activity{border-top:1px solid #dbe9df;padding-top:8px;margin-top:12px}.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;table-layout:fixed;min-width:620px}th,td{text-align:start;vertical-align:top;border-bottom:1px solid #e1ede4;padding:10px;overflow-wrap:anywhere}thead th{background:#f1f8f2}small{display:block;color:#355848;margin-top:4px;font-size:11px}.badge{display:inline-block;border-radius:20px;padding:3px 8px;font-size:12px;color:#17382a;background:#e5eee7}.good{background:#c9ead3;color:#10462a}.bad{background:#f4e0df;color:#772a25}footer{font-size:12px;color:#355848}bdi{white-space:normal}@media print{body{background:#fff;color:#000;font-size:12px}main{padding:0;max-width:none}header,section{box-shadow:none;border-radius:6px;padding:12px}.activity{break-inside:avoid}.scroll{overflow:visible}table{min-width:0}thead{display:table-header-group}tr{break-inside:avoid}.badge{border:1px solid #999}h3{break-after:avoid}}';

function customerReport(input, lang = 'en') {
  const model = buildCustomerReport(input), locale = lang === 'he' ? 'he' : 'en', t = labels[locale];
  const headings = '<thead><tr>' + [t.metric,t.before,t.after,t.outcome].map(x=>'<th scope="col">'+esc(x)+'</th>').join('') + '</tr></thead>';
  const activities = model.actions.length ? model.actions.map(a => '<article class="activity"><h3>' + esc(t.actions[a.name] || t.actions.other) + '</h3>'
    + '<small>' + ltr(a.at) + (a.operationState ? ' · ' + esc(t.operation[a.operationState]) : '') + '</small>'
    + (a.driverCounts ? '<small>' + Object.entries(a.driverCounts).filter(([, n]) => n > 0).map(([k, n]) => ltr(n) + ' ' + esc(t.drivers[k])).join(' · ') + '</small>' : '')
    + (a.restore ? '<small>' + esc(t.restore[a.restore]) + '</small>' : '')
    + (a.reboot ? '<small>' + esc(t.reboot) + '</small>' : '')
    + (a.skipped ? '<small>' + esc(t.skipped) + (a.skippedCount ? ' (' + ltr(a.skippedCount) + ')' : '') + '</small>' : '')
      + (a.busy ? '<small>' + (locale === 'he' ? 'מטמון Windows Update היה בשימוש ולא נוקה' : 'The Windows Update cache was busy and was skipped') + '</small>' : '')
    + (a.adminFailed ? '<small>' + esc(t.adminFailed) + '</small>' : '')
    + (a.results.length ? '<div class="scroll"><table>' + headings + '<tbody>' + a.results.map(r => resultHtml(r,t)).join('') + '</tbody></table></div>'
      : '<p><strong class="badge neutral">' + esc(t.status[a.state]) + '</strong>' + (a.note ? ' · ' + esc(t.reasons[a.note] || t.reasons.unknownReason) : '') + '</p>') + '</article>').join('')
    : '<p>' + esc(t.noActions) + '</p>';
  const latest = model.latest.map(r => '<tr><th scope="row">' + esc(t.metrics[r.metric]) + '</th><td>' + (r.reading ? cell(r.metric, r.reading, t) : esc(t.noRecord)) + '</td></tr>').join('');
  return '<!doctype html><html lang="' + locale + '" dir="' + (locale === 'he' ? 'rtl' : 'ltr') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'"><title>' + esc(t.title) + '</title><style>' + CSS + '</style></head><body><main>'
    + '<header><div class="eyebrow">' + esc(t.eyebrow) + '</div><h1>' + esc(t.title) + '</h1><p>' + esc(t.scope) + '</p><p><strong>' + esc(t.window) + ':</strong> ' + ltr(model.from) + ' – ' + ltr(model.to) + '</p><p><strong>' + esc(t.generated) + ':</strong> ' + ltr(model.generatedAt) + '</p><p class="notice">' + esc(t.privacy) + '</p></header>'
    + '<section><h2>' + esc(t.changes) + '</h2><p class="notice">' + esc(t.method) + '</p>' + activities + '</section>'
    + '<section><h2>' + esc(t.latest) + '</h2><div class="scroll"><table><thead><tr><th scope="col">' + esc(t.metric) + '</th><th scope="col">' + esc(t.reading) + '</th></tr></thead><tbody>' + latest + '</tbody></table></div></section>'
    + '<footer>' + esc(t.incomplete) + (model.omitted ? ' ' + esc(t.omitted) + ': ' + ltr(model.omitted) + '.' : '') + '</footer></main></body></html>';
}

module.exports = { customerReport, buildCustomerReport };
