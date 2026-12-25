// Diagnostics headline score: unchecked items stay in the denominator and
// block "perfect" styling — a partial check never reads as a clean bill.
// Display is good/total (never good/judged, which read as 2/2 on partials).
// Tips (ok === undefined) are not checks and are counted separately.
export function diagnosticsScore(items) {
  const list = Array.isArray(items) ? items.filter((i) => i && typeof i === 'object') : [];
  const checks = list.filter((i) => i.ok !== undefined);
  const good = checks.filter((i) => i.ok === true).length;
  const bad = checks.filter((i) => i.ok === false).length;
  const judged = good + bad;
  const unchecked = checks.length - judged; // null or malformed ok
  return {
    good, bad, judged, total: checks.length, unchecked,
    tips: list.length - checks.length,
    perfect: checks.length > 0 && unchecked === 0 && bad === 0,
  };
}
