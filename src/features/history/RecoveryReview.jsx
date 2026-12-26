// Recovery review: changes whose result Tune could not confirm. Checking
// again only asks the main process for the recorded status (the existing
// operationStatus query); it never repeats a change, and there is no way
// here to mark one done, delete it or push it out. The page only ever holds
// a category, a state, an age, an attempt count and an ephemeral token the
// main process issued — no operation IDs, results, errors or paths.
import { useCallback, useEffect, useRef, useState } from 'react';
import { HelpCircle, RefreshCw } from 'lucide-react';
import { api } from '../../api.js';
import { useT } from '../../i18n.js';
import { ageBucket, announcementKey, escapeTarget, nextItemIndex, normalizeRecoveryView } from '../../domain/recovery-review.mjs';

export function RecoveryReview({ busy, historyRevision }) {
  const t = useT();
  const [view, setView] = useState(null); // null: not read yet (not "none")
  const [checking, setChecking] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const queuedRefresh = useRef(false);
  const active = useRef(false); // synchronous lock before React rerenders
  const headingRef = useRef(null);
  const itemRefs = useRef([]);
  const focusIntent = useRef(null); // { kind: 'heading' } | { kind: 'item', index }

  const readView = useCallback(async () => {
    try {
      if (!api?.recoveryList) throw new Error('unavailable');
      setView(normalizeRecoveryView(await api.recoveryList()));
    } catch {
      setView(normalizeRecoveryView(null));
    }
  }, []);
  const drainRefresh = useCallback(async () => {
    // A History poll can finish during an active read/check. Coalesce this
    // into one latest local listing before releasing the lock, never a
    // second service status query.
    do {
      queuedRefresh.current = false;
      await readView();
    } while (queuedRefresh.current);
  }, [readView]);
  const load = useCallback(async (automatic = false) => {
    if (active.current) {
      if (automatic) queuedRefresh.current = true;
      return;
    }
    if (automatic && typeof document !== 'undefined') {
      const index = itemRefs.current.findIndex(el => el && el === document.activeElement);
      if (index >= 0 && !focusIntent.current) focusIntent.current = { kind: 'item', index, automatic: true };
    }
    active.current = true;
    setChecking(true);
    try { await drainRefresh(); }
    finally {
      active.current = false;
      setChecking(false);
    }
  }, [drainRefresh]);

  useEffect(() => { load(true); }, [load, busy, historyRevision]);

  // Return focus after a check: to the row now at that position (the same
  // record if it is still waiting, the next one if it resolved), or to the
  // heading when no row remains. Never on first load.
  useEffect(() => {
    if (!view || checking || !focusIntent.current) return;
    const intent = focusIntent.current;
    focusIntent.current = null;
    // An automatic refresh must never steal focus from another control
    // the user reached while it was loading.
    if (intent.automatic && typeof document !== 'undefined' &&
        document.activeElement !== document.body && !itemRefs.current.includes(document.activeElement)) return;
    if (intent.kind === 'item' && itemRefs.current[intent.index]) itemRefs.current[intent.index].focus();
    else headingRef.current?.focus();
  }, [view, checking]);

  const run = async (call, index) => {
    if (active.current) return; // one load/check at a time, including before rerender
    active.current = true;
    setChecking(true);
    setAnnouncement(t('rr.checking'));
    try {
      const result = await call();
      setView(normalizeRecoveryView(result?.view));
      setAnnouncement(t(announcementKey(result), { n: result?.resolved ?? 0 }));
    } catch {
      setView(normalizeRecoveryView(null));
      setAnnouncement(t('rr.annUnavailable'));
    } finally {
      focusIntent.current = index === null ? { kind: 'heading' } : { kind: 'item', index };
      if (queuedRefresh.current) await drainRefresh();
      active.current = false;
      setChecking(false);
    }
  };

  const onItemKeyDown = (event, index) => {
    if (escapeTarget(event.key) === 'heading') {
      event.preventDefault();
      headingRef.current?.focus();
      return;
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const next = nextItemIndex(index, view?.items.length || 0, event.key);
      if (next >= 0) itemRefs.current[next]?.focus();
    }
  };

  const opLabel = (op) => (op === 'unknown' ? t('rr.opUnknown') : t(`h.op.${op}`));
  const items = view?.items || [];

  return (
    <section className="panel recovery-panel" aria-labelledby="recovery-review-title" aria-busy={checking || !view}>
      <div className="panel-title">
        <span id="recovery-review-title" ref={headingRef} tabIndex={-1} className="recovery-heading">
          <HelpCircle size={16} aria-hidden="true" /> {t('rr.title')}
        </span>
        <span className="recovery-actions">
          <button type="button" className="btn-ghost small" onClick={() => load()} disabled={checking}>
            <RefreshCw size={14} aria-hidden="true" /> {t('rr.refresh')}
          </button>
          <button
            type="button"
            className="btn-ghost small"
            disabled={checking || !view || view.unavailable || items.length === 0}
            onClick={() => run(() => api.recoveryReconcileAll(), null)}
          >
            {t('rr.checkAll', { n: view?.checkBatch ?? 16 })}
          </button>
        </span>
      </div>
      <div className="recovery-body">
        <p className="dmeta">{t('rr.note')}</p>
        <p className="dmeta">
          {view?.cap.known
            ? t('rr.cap', { n: view.cap.used, limit: view.cap.limit })
            : t('rr.capUnknown')}
        </p>
        {view?.cap.full && <p className="dmeta recovery-full">{t('rr.capFull')}</p>}
        {view && !view.unavailable && items.length > 0 && (
          <p className="dmeta">{t('rr.checkAllNote', { n: view.checkBatch })}</p>
        )}
        {view?.truncated && <p className="dmeta">{t('rr.truncated')}</p>}
        <p className="recovery-announcement" role="status" aria-live="polite">{announcement}</p>
        {!view && <div className="center-msg">{t('loading')}</div>}
        {view?.unavailable && <div className="center-msg">{t('rr.unavailable')}</div>}
        {view && !view.unavailable && items.length === 0 && <div className="center-msg">{t('rr.none')}</div>}
        {items.length > 0 && (
          <ul className="recovery-list">
            {items.map((item, index) => {
              const age = ageBucket(item.ageMs);
              return (
                <li key={item.token} className="drow recovery-row">
                  <span className="dicon"><HelpCircle size={16} aria-hidden="true" /></span>
                  <div style={{ minWidth: 0 }}>
                    <div className="dname" style={{ whiteSpace: 'normal' }}>
                      {opLabel(item.op)}: {t(`h.state.${item.state}`)}
                    </div>
                    <div className="dmeta">
                      {t(age.key, { n: age.n })} · {item.attempts > 0 ? t('rr.attempts', { n: item.attempts }) : t('rr.attemptsNone')}
                    </div>
                    <div className="dmeta">{t('rr.evidence')}</div>
                  </div>
                  <button
                    type="button"
                    className="btn-ghost small recovery-check"
                    ref={(el) => { itemRefs.current[index] = el; }}
                    disabled={checking}
                    aria-label={t('rr.checkItem', { op: opLabel(item.op), state: t(`h.state.${item.state}`) })}
                    onKeyDown={(event) => onItemKeyDown(event, index)}
                    onClick={() => run(() => api.recoveryReconcile(item.token), index)}
                  >
                    {t('rr.check')}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
