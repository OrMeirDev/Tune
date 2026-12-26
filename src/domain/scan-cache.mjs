// A cache is optional display data. Reject a malformed section independently,
// so a bad snapshot cannot prevent a fresh scan or restore action eligibility.
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const simple = v => v == null || ['boolean', 'number', 'string'].includes(typeof v);
const fields = (v, names) => record(v) && names.every(k => simple(v[k]));
const list = (v, check) => Array.isArray(v) && v.every(x => record(x) && check(x));
const named = x => typeof x.name === 'string';
export function validHardware(hw) {
  return record(hw) && typeof hw.cpu === 'string' && hw.cpu.trim().length > 0
    && fields(hw, ['board', 'computer', 'ramGB', 'boardMaker'])
    && fields(hw.bios, ['version', 'date'])
    && list(hw.gpus, g => fields(g, ['name', 'pnp', 'driverVersion']))
    && list(hw.devices, d => named(d) && [d.cls, d.hwid, d.provider, d.date].every(v => v == null || typeof v === 'string')
      && fields(d, ['id', 'maker', 'version', 'date']))
    && (hw.problems == null || list(hw.problems, p => fields(p, ['id', 'name', 'code'])));
}

export function usableSection(key, v) {
  switch (key) {
    case 'hw': return validHardware(v);
    case 'wu': return list(v, u => typeof u.id === 'string' && typeof u.title === 'string' && (!u.hwid || typeof u.hwid === 'string') && fields(u, ['title','size','provider','version','date','driverClass','model','cls','maker']));
    case 'gpu': return list(v, g => typeof g.gpu === 'string' && typeof g.vendor === 'string' && fields(g, ['vendor','latest','current','installed','url','date','status','error','page','title','size','package']));
    case 'bios': return (!(v?.newer || v?.onBeta) || typeof v?.latest?.version === 'string') && (!v?.beta || typeof v.beta.version === 'string') && fields(v, ['maker','model','current','error','installed','site','page']) && (v.latest == null || fields(v.latest, ['version','url','date','title','notes','size']));
    case 'junk': return list(v, j => typeof j.key === 'string' && Number.isFinite(j.files) && Number.isFinite(j.bytes)
      && [].concat(j.dirs || []).every(d => typeof d === 'string'));
    case 'startup': return list(v, s => named(s) && fields(s, ['key','source','command','cmd','location']));
    case 'recs': return list(v, r => typeof r.key === 'string' && (r.value == null || typeof r.value === 'string') && Object.values(r).every(simple));
    default: return false;
  }
}
