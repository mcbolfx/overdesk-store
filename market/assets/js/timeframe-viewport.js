/**
 * Calculate how many target-timeframe candles are needed to retain the
 * currently visible historical window after a timeframe switch.
 */
export function calculateTimeframeHistoryLimit(
  visibleRange,
  latestTime,
  timeframeSeconds,
  {
    minimum = 5000,
    maximum = 400000,
    padding = 80
  } = {}
) {
  const from = Number(visibleRange?.from);
  const to = Number(visibleRange?.to);
  const seconds = Number(timeframeSeconds);
  if (!Number.isFinite(from) || !Number.isFinite(to) || seconds <= 0 || !Number.isFinite(seconds)) {
    return minimum;
  }

  const start = Math.min(from, to);
  const end = Math.max(from, to);
  const latest = Number.isFinite(Number(latestTime)) ? Math.max(end, Number(latestTime)) : end;
  const frameMs = seconds * 1000;
  const distanceBars = Math.ceil(Math.max(0, latest - start) / frameMs);
  const visibleBars = Math.ceil(Math.max(0, end - start) / frameMs);
  const needed = Math.max(distanceBars, visibleBars) + Math.max(0, Math.floor(padding));
  return Math.max(minimum, Math.min(maximum, needed));
}


/**
 * True once the newly requested timeframe has loaded candles spanning the
 * timestamps the user had visible before the switch. One interval of slack
 * allows for timestamps that sit between target-timeframe candle boundaries.
 */
export function hasVisibleTimeRangeCoverage(visibleRange, bars, timeframeSeconds) {
  const from = Number(visibleRange?.from);
  const to = Number(visibleRange?.to);
  const seconds = Number(timeframeSeconds);
  if (!Number.isFinite(from) || !Number.isFinite(to) || !Array.isArray(bars) || bars.length === 0
    || !Number.isFinite(seconds) || seconds <= 0) return false;

  const first = Number(bars[0]?.time);
  const last = Number(bars[bars.length - 1]?.time);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return false;

  const intervalMs = seconds * 1000;
  const start = Math.min(from, to);
  const end = Math.max(from, to);
  return first <= start + intervalMs && last >= end - intervalMs;
}
