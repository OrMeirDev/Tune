import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
// The Tune name with its symbol on the right (vector, from the brand package).
import brandLockup from './assets/brand/logo-lockup.svg';
import { api } from './api.js';
import { NAV_GROUPS } from './app/routes.js';
import { useCommands } from './app/useCommands.js';
import { useOperations } from './app/useOperations.js';
import { useScanResults } from './app/useScanResults.js';
import { UpdateBanner } from './components/AppUpdateBanner.jsx';
import { Banner } from './components/NoticeBanner.jsx';
import { BiosGuide } from './features/bios/BiosGuideDialog.jsx';
import { CleanPage } from './features/cleanup/CleanupPage.jsx';
import { DiagnosePage } from './features/diagnose/DiagnosePage.jsx';
import { CenterPage } from './features/diagnostics/DiagnosticsPage.jsx';
import { centerItems } from './features/diagnostics/findingSelectors.js';
import { SettingGuide } from './features/guides/SettingGuideDialog.jsx';
import { HardwarePage } from './features/hardware/HardwarePage.jsx';
import { HistoryPage } from './features/history/HistoryPage.jsx';
import { OnboardingDialog } from './features/onboarding/OnboardingDialog.jsx';
import { OverviewPage } from './features/overview/OverviewPage.jsx';
import { PerfPage } from './features/performance/PerformancePage.jsx';
import { useLiveSensors } from './features/sensors/useSensorSnapshot.js';
import { AdminChip } from './features/settings/PrivilegeSessionChip.jsx';
import { ServiceUpdateNotice } from './features/settings/ServiceUpdateNotice.jsx';
import { SettingsPage } from './features/settings/SettingsPage.jsx';
import { StartupPage } from './features/startup/StartupPage.jsx';
import { UpdatesPage } from './features/updates/UpdatesPage.jsx';
import { needsOnboardingPrompt, applyOnboardingDecision } from './domain/onboarding.mjs';
import { scanVerdict } from './domain/scan-verdict.mjs';
import { actionGuardDisabled } from './domain/scan-races.mjs';
import { LangContext, makeT } from './i18n.js';

// Which results each page shows, for the "showing the last scan · updating" label.
const STALE_KEYS = { updates: ['wu', 'gpu', 'bios'], hardware: ['hw'], diagnose: ['startup', 'recs'], overview: ['junk', 'startup', 'recs'], clean: ['junk'], startup: ['startup'], recs: ['recs'] };

// ---------------- shell ----------------

export default function App() {
  const [page, setPage] = useState('updates');
  const [msg, setMsg] = useState(null);
  const [version, setVersion] = useState('');
  const [appUpdate, setAppUpdate] = useState(null);
  const [adminUntil, setAdminUntil] = useState(0);
  const [guide, setGuide] = useState(false);
  const [settingGuide, setSettingGuide] = useState(null);
  const [settings, setSettings] = useState(null);
  // Onboarding: opened once when settings load with no decision at the current
  // policy version (fresh install or upgrade). Non-blocking; Skip/Continue
  // locally records a deferral (never consent). Re-runnable from Settings.
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  // the problem picked on the "fix a problem" page (or from the overview's shortcuts)
  const [problem, setProblem] = useState(null);
  // bumped when a measurement is stored, so the before/after panel reloads
  const [measured, setMeasured] = useState(0);
  const [live, history] = useLiveSensors(['perf', 'recs', 'overview', 'diagnose'].includes(page));
  const [service, setService] = useState(null);
  // the last service install or update that didn't succeed (cancelled or failed), for Settings
  const [serviceAttempt, setServiceAttempt] = useState(null);
  // the outdated-service notice, once closed by Update, stays closed for this run
  const [noticeClosed, setNoticeClosed] = useState(false);
  // English until the saved choice is read; a first launch stays English.
  const t = useMemo(() => makeT(settings?.lang || 'en'), [settings?.lang]);

  useEffect(() => {
    document.documentElement.lang = t.lang;
    document.documentElement.dir = t.lang === 'he' ? 'rtl' : 'ltr';
  }, [t]);

  // The scan results and how they are fetched (app/useScanResults.js).
  const results = useScanResults({ setMsg });
  const { hw, wu, gpu, bios, sources, scan, junk, startup, perf, recs, fresh, stale, locked, setRecs, loadJunk, loadStartup, loadPerf, loadRecs, fullScan, showCached } = results;
  // Actions that change the system, one at a time (app/useOperations.js), and what each button does
  // (app/useCommands.js).
  const { busy, prog, act, lockWhile, reloading, startedAt } = useOperations({ t, service, adminUntil, setAdminUntil, setMsg });
  const loadService = useCallback(async () => setService(await api.serviceStatus()), []);
  const {
    installDrivers, gpuInstall, biosDownload, enable, clean, toggle, apply, restorePoint, exportHw,
    adminStart, adminStop, installService, removeService, setLang, measureRest, exportMeasurements, exportCustomerReport,
  } = useCommands({ t, act, results, loadService, setServiceAttempt, setGuide, setAdminUntil, setSettings, onMeasured: () => setMeasured((n) => n + 1) });
  const pickProblem = (p) => { setProblem(p); setPage('diagnose'); };
  // One explicit onboarding/privacy decision; the main process normalizes and stores
  // it locally (enum + booleans only cross the bridge, in CONSENT_KEYS order).
  const onboardingDecision = async (action, ownership, consent) => {
    const c = consent || {};
    const decision = { action, ownership, consent: c };
    const expected = applyOnboardingDecision(settings?.onboarding, decision);
    const next = await api.setOnboarding(action, ownership || 'none',
      c.scanSummaries === true, c.deviceName === true, c.hardwareList === true, c.analytics === true);
    if (!next?.onboarding || JSON.stringify(next.onboarding) !== JSON.stringify(expected)) {
      throw new Error('onboarding save not confirmed');
    }
    setSettings((previous) => ({ ...(previous || next), onboarding: expected }));
    return expected;
  };
  // Auto-open only for the state settings first loaded in: resetting later in
  // Settings must not pop the dialog up again unasked (re-run is its own button).
  const onboardingAutoChecked = useRef(false);
  useEffect(() => {
    if (!settings || onboardingAutoChecked.current) return;
    if (!needsOnboardingPrompt(settings.onboarding) || onboardingDismissed) {
      onboardingAutoChecked.current = true;
      return;
    }
    if (busy || guide || settingGuide) return;
    onboardingAutoChecked.current = true;
    setOnboardingOpen(true);
  }, [settings, onboardingDismissed, busy, guide, settingGuide]);

  useEffect(() => {
    if (!api) return undefined;
    api.appVersion().then(setVersion);
    api.getSettings().then(setSettings);
    api.adminStatus().then(setAdminUntil);
    loadService();
    const offUpdate = api.onAppUpdate(setAppUpdate);
    showCached().finally(fullScan);
    return () => { offUpdate(); };
  }, [fullScan, loadService, showCached]);

  const checkAppUpdate = async () => {
    setAppUpdate({ state: 'checking' });
    try {
      const result = await api.checkAppUpdate();
      if (result !== true) setAppUpdate({ state: result === false ? 'dev' : 'error' });
    } catch { setAppUpdate({ state: 'error' }); }
  };

  const updatesCount = (wu?.length || 0) + (gpu || []).filter((g) => g.newer && g.url && g.installerKind !== 'autodetect').length + (bios?.supported && bios.newer && bios.latest?.url ? 1 : 0);
  const verdict = scanVerdict({ running: scan.running, sources, total: updatesCount });
  const scanIncomplete = verdict.failed.length > 0 || verdict.state === 'pending';
  // A message stored as a key (from the scan) is translated when shown.
  const shownMsg = msg && msg.key ? { ...msg, text: t(msg.key, msg.vars) } : msg;

  return (
    <LangContext.Provider value={t}>
      <div className="app">
        <aside className="sidebar">
          <div className="brand"><img className="brand-lockup" src={brandLockup} alt="Tune" draggable={false} /></div>
          <nav aria-label={t('ui.navigation')}>
            {NAV_GROUPS.map((g, i) => (
              <React.Fragment key={i}>
                {g.group && <div className="nav-group">{t(g.group)}</div>}
                <div className="nav-panel">
                  {g.pages.map((p) => (
                    <button key={p.id} data-page-id={p.id} aria-current={page === p.id ? 'page' : undefined} className={`nav-item ${page === p.id ? 'active' : ''}`} onClick={() => setPage(p.id)}>
                      <span>{t(p.key)}</span>
                      {p.id === 'updates' && updatesCount > 0 && <span className="nav-badge">{updatesCount}</span>}
                      <p.icon size={18} />
                    </button>
                  ))}
                </div>
              </React.Fragment>
            ))}
          </nav>
          <div className="sidebar-footer">
            <AdminChip service={service} until={adminUntil} onStart={adminStart} onStop={adminStop} onInstall={installService} busy={busy} />
            <div><span className={`dot ${scan.running ? 'dot-off' : scanIncomplete ? 'dot-warning' : ''}`} /> {scan.running ? t('scanning') : scanIncomplete ? t('up.incompleteTitle') : t('sb.done')}</div>
            <div className="muted">{t('version', { v: version || '…' })}</div>
          </div>
        </aside>
        <main className="main" data-page={page}>
          {(STALE_KEYS[page] || []).some(stale) && <div className="page-context"><span className="stale-chip"><Loader2 size={12} className="spin" /> {t('stale.updating')}</span></div>}
          <UpdateBanner status={appUpdate} busy={busy} onError={(code) => setMsg({ kind: 'err', key: code === 'busy' ? 'upd.wait' : 'se.upd.error' })} />
          {reloading && <div className="page-context" role="status"><span className="stale-chip"><Loader2 size={12} className="spin" /> {t('msg.refreshing')}</span></div>}
          <Banner msg={shownMsg} onClose={() => setMsg(null)} />
          {page === 'updates' && <UpdatesPage autoDetectReady={!!fresh.gpu && !locked('hw') && !results.pending.gpu} hw={hw} wu={wu} gpu={gpu} bios={bios} sources={sources} scan={scan} soundKey={settings?.sound !== false && fresh.wu && !scan.running ? scan.at : null} busy={lockWhile(scan.running)} guard={(keys) => actionGuardDisabled(sources, locked, keys)} onScan={fullScan} onInstall={installDrivers} onGpu={gpuInstall} onBiosDownload={biosDownload} onGuide={() => setGuide(true)} onEnable={enable} prog={prog} />}
          {page === 'hardware' && <HardwarePage hw={hw} at={results.hwAt} failed={sources.hw === 'error'} retry={fullScan} scanning={scan.running} busy={busy} canExport={!!fresh.hw && !locked('hw') && (!busy || busy === 'refreshing')} onExport={exportHw} />}
          {page === 'diagnose' && (
            <DiagnosePage
              problem={problem} onProblem={setProblem} recs={recs} gpu={gpu} startup={startup} perf={perf} history={history} sources={sources} service={service}
              scanning={scan.running} go={setPage} onApply={apply} onGuide={setSettingGuide} onInstallService={installService}
              onRecheck={() => Promise.all([loadStartup(), loadRecs(), loadPerf()])} onMeasure={measureRest} onExport={exportMeasurements} measured={measured}
              busy={busy} applyDisabled={actionGuardDisabled(sources, locked, ['recs'])} prog={prog}
            />
          )}
          {page === 'overview' && <OverviewPage junk={junk} startup={startup} perf={perf} live={live} recs={recs && centerItems({ recs, bios, gpu, junk, startup, live, history, sources })} go={setPage} onProblem={pickProblem} sources={sources} />}
          {page === 'clean' && <CleanPage progress={prog.clean} startedAt={startedAt} junk={junk} failed={sources.junk === 'error'} pending={!!results.pending.junk} onRescan={() => loadJunk()} onClean={clean} busy={lockWhile(locked('junk'))} />}
          {page === 'startup' && <StartupPage startup={startup} failed={sources.startup === 'error'} onToggle={toggle} busy={lockWhile(locked('startup'))} prog={prog} />}
          {page === 'perf' && <PerfPage perf={perf} failed={sources.perf === 'error'} pending={!!results.pending.perf} live={live} history={history} service={service} onRefresh={() => loadPerf()} onInstallService={installService} busy={busy} />}
          {page === 'recs' && (
            <CenterPage
              recs={recs} bios={bios} gpu={gpu} junk={junk} startup={startup} live={live} history={history} sources={sources} service={service} go={setPage}
              onInstallService={installService} onRefresh={() => { setRecs(null); loadRecs(); }}
              onApply={apply} onBiosDownload={biosDownload} onBiosGuide={() => (bios?.latest ? setGuide(true) : setPage('updates'))}
              onGuide={setSettingGuide} busy={busy} applyDisabled={actionGuardDisabled(sources, locked, ['recs'])}
              biosDisabled={actionGuardDisabled(sources, locked, ['hw', 'bios'])} prog={prog}
            />
          )}
          {page === 'history' && <HistoryPage busy={busy} onRestorePoint={restorePoint} onExportReport={exportCustomerReport} measured={measured} />}
          {page === 'settings' && <SettingsPage version={version} status={appUpdate} settings={settings} onLang={setLang} onSound={async (on) => setSettings(await api.setSound(on))} service={service} serviceAttempt={serviceAttempt} onInstallService={installService} onRemoveService={removeService} busy={busy} prog={prog} onPickDir={async () => setSettings(await api.pickSaveDir())} onOnboarding={onboardingDecision} onRerunOnboarding={() => { if (!busy) { setOnboardingDismissed(false); setOnboardingOpen(true); } }} onCheck={checkAppUpdate} />}
        </main>
        {onboardingOpen && settings && (
          <OnboardingDialog settings={settings} onLang={setLang} onDecision={onboardingDecision}
            onClose={() => { setOnboardingOpen(false); setOnboardingDismissed(true); }} />
        )}
        {!onboardingOpen && guide && bios?.latest && <BiosGuide bios={bios} onClose={() => setGuide(false)} onDownload={biosDownload} busy={!!busy || actionGuardDisabled(sources, locked, ['hw', 'bios'])} prog={prog.bios} />}
        {!onboardingOpen && settingGuide && <SettingGuide item={settingGuide} boardMaker={hw?.boardMaker} onClose={() => setSettingGuide(null)} />}
        {!onboardingOpen && service?.notice && !noticeClosed && (
          <ServiceUpdateNotice service={service} busy={busy}
            onUpdate={() => { setNoticeClosed(true); installService(); }}
            onLater={async () => { setNoticeClosed(true); setService(await api.serviceLater()); }} />
        )}
      </div>
    </LangContext.Provider>
  );
}
