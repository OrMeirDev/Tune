// A modal dialog: announced as one to screen readers, closes on Escape or a click outside, moves
// keyboard focus into itself and keeps Tab inside while open, and gives focus back to whatever had
// it before.
import { useEffect, useRef } from 'react';

const FOCUSABLE = 'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export function DialogFrame({ onClose, labelledBy, className = '', children }) {
  const box = useRef(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement;
    const enabled = () => [...(box.current?.querySelectorAll(FOCUSABLE) || [])].filter((el) => !el.disabled);
    (enabled()[0] || box.current)?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close.current(); return; }
      if (e.key !== 'Tab' || !box.current) return;
      const items = enabled();
      if (!items.length) { e.preventDefault(); box.current.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (!items.includes(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('keydown', onKey, true); before?.focus?.(); };
  }, []);

  return (
    <div className="modal-backdrop" onClick={() => close.current()}>
      <div ref={box} className={`modal ${className}`} role="dialog" tabIndex={-1} aria-modal="true" aria-labelledby={labelledBy} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}
