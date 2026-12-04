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
