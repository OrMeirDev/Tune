// Tests use disposable profiles. Dismiss a due onboarding prompt through its
// real UI, never by injecting consent or configuring a production bypass.
const { needsOnboardingPrompt } = require('../electron/domain/onboarding.cjs');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(win, code, check, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { const value = await win.webContents.executeJavaScript(code); if (check(value)) return value; }
    catch { /* the initial page may still be loading */ }
    await wait(50);
  }
  throw new Error('onboarding fixture timed out: ' + code);
}

async function waitForOnboarding(win) {
  const settings = await until(win, 'window.tune?.getSettings()', v => !!v?.onboarding);
  if (!needsOnboardingPrompt(settings.onboarding)) return false;
  await until(win, "!!document.querySelector('.modal.onboarding')", v => v === true);
  return true;
}

async function dismissInitialOnboarding(win) {
  if (!await waitForOnboarding(win)) return false;
  await win.webContents.executeJavaScript("document.querySelector('[data-onboarding-skip]').click()");
  await until(win, 'window.tune.getSettings().then(s=>s.onboarding)', v => v?.status === 'deferred' && v.ownership === null && Object.values(v.consent).every(x=>x===false));
  await until(win, "!document.querySelector('.modal.onboarding')", v => v === true);
  return true;
}

module.exports = { waitForOnboarding, dismissInitialOnboarding, until };
