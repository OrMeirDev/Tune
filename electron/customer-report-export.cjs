// Main-owned local report export. Inject the only side effects so consent, cancellation and
// exclusive write can be tested without Electron, Windows, network or a live scan.
const path = require('node:path');

const copy = {
  en: {
    title: 'Save local customer report',
    message: 'Choose where to save the last 24 hours of recorded activity and measured results.',
    detail: 'The report contains no machine or personal identifiers. Tune does not upload it. A shared or synced folder may make it visible to others. Review the saved HTML before sharing.',
    continue: 'Choose file', cancel: 'Cancel', save: 'Save report',
  },
  he: {
    title: 'שמירת דוח מקומי ללקוח',
    message: 'בחרו היכן לשמור פעולות שנרשמו ותוצאות שנמדדו ב־24 השעות האחרונות.',
    detail: 'הדוח אינו מכיל מזהי מחשב או פרטים אישיים. Tune אינה מעלה אותו לרשת. תיקייה משותפת או מסונכרנת עלולה להפוך אותו לזמין לאחרים. יש לבדוק את קובץ ה־HTML לפני שיתוף.',
    continue: 'בחר קובץ', cancel: 'ביטול', save: 'שמור דוח',
  },
};

function createCustomerReportExporter({ getSettings, now, newId, showConsent, choosePath, renderReport, writeFile, reveal }) {
  let pending = false;
  const cancelled = { ok: true, cancelled: true };
  return async function exportCustomerReport() {
    if (pending) return { ok: false, error: 'report busy' };
    pending = true;
    try {
      const settings = getSettings();
      const lang = settings.lang === 'he' ? 'he' : 'en';
      const t = copy[lang];
      // A native, cancel-default privacy disclosure must precede any selection or report read.
      const consent = await showConsent({
        type: 'info', title: t.title, message: t.message, detail: t.detail,
        buttons: [t.continue, t.cancel], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (consent?.response !== 0) return cancelled;

      const stamp = now().replace(/[:.]/g, '-');
      const selected = await choosePath({
        title: t.title, buttonLabel: t.save,
        defaultPath: path.join(settings.saveDir, `Tune-report-${stamp}-${newId()}.html`),
        filters: [{ name: 'HTML', extensions: ['html'] }],
      });
      if (selected?.canceled === true) return cancelled;
      const file = selected?.filePath;
      if (selected?.canceled !== false || typeof file !== 'string' || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.html') {
        return { ok: false, error: 'report destination invalid' };
      }

      // Build the existing static, identifier-free report from local history only after consent.
      // A Save As dialog can accept an existing filename; exclusive write must still refuse it.
      const html = await renderReport({ lang, generatedAt: now() }); // may recover pending operation states first
      try { writeFile(file, html, { encoding: 'utf8', flag: 'wx' }); }
      catch (e) { return { ok: false, error: e?.code === 'EEXIST' ? 'report already exists' : 'report save failed' }; }
      try { reveal(file); } catch { /* the file is already saved */ }
      return { ok: true, data: file };
    } catch { return { ok: false, error: 'report save failed' }; }
    finally { pending = false; }
  };
}

module.exports = { createCustomerReportExporter };
