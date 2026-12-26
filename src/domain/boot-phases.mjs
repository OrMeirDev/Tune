// Older persisted views can contain the newest measurement of each phase
// separately. Only combine phases belonging to the same Windows start.
export function bootPhases(view) {
  const stamp = r => Date.parse(r?.conditions?.startedAt || r?.at);
  const desk = view?.bootToDesktopMs, after = view?.bootAfterLogonMs;
  const start = Math.max(...[stamp(desk), stamp(after)].filter(Number.isFinite));
  return {
    bootToDesktopMs: stamp(desk) === start ? desk : null,
    bootAfterLogonMs: stamp(after) === start ? after : null,
  };
}
