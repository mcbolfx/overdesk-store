import test from "node:test";
import assert from "node:assert/strict";
import { calculateTimeframeHistoryLimit } from "../assets/js/timeframe-viewport.js";

test("history limit covers the distance from the visible candle to the latest candle", () => {
  const latest = Date.UTC(2026, 11, 4);
  const visibleRange = {
    from: latest - 30 * 86400000,
    to: latest - 30 * 86400000 + 2 * 3600000
  };
  const limit = calculateTimeframeHistoryLimit(visibleRange, latest, 60);
  assert.equal(limit, 43280);
  assert.ok(limit > 5000);
});

test("history limit respects the 5,000 minimum when the selected range is recent", () => {
  const latest = Date.UTC(2026, 11, 4);
  const limit = calculateTimeframeHistoryLimit({
    from: latest - 10 * 60000,
    to: latest
  }, latest, 60);
  assert.equal(limit, 5000);
});

test("history limit never exceeds the 400,000 candle retention ceiling", () => {
  const latest = Date.UTC(2026, 11, 4);
  const limit = calculateTimeframeHistoryLimit({
    from: latest - 500 * 86400000,
    to: latest - 499 * 86400000
  }, latest, 60);
  assert.equal(limit, 400000);
});

test("history limit handles reversed ranges and monthly intervals", () => {
  const latest = Date.UTC(2026, 11, 4);
  const range = {
    from: latest,
    to: latest - 180 * 86400000
  };
  const limit = calculateTimeframeHistoryLimit(range, latest, 30 * 86400, { minimum: 1 });
  assert.equal(limit, 86);
});

test("invalid visible ranges fall back to the default minimum", () => {
  assert.equal(calculateTimeframeHistoryLimit(null, Date.now(), 60), 5000);
  assert.equal(calculateTimeframeHistoryLimit({ from: 1, to: 2 }, 2, 0), 5000);
});


test("viewport restoration waits until loaded candles cover the saved historical window", async () => {
  const { hasVisibleTimeRangeCoverage } = await import("../assets/js/timeframe-viewport.js");
  const latest = Date.UTC(2026, 11, 4);
  const range = { from: latest - 30 * 86400000, to: latest - 30 * 86400000 + 2 * 3600000 };
  const interval = 60 * 1000;

  assert.equal(hasVisibleTimeRangeCoverage(range, [
    { time: range.from - 1000 },
    { time: range.to + 1000 }
  ], 60), true);

  assert.equal(hasVisibleTimeRangeCoverage(range, [
    { time: range.from + 3 * interval },
    { time: range.to + 1000 }
  ], 60), false);

  assert.equal(hasVisibleTimeRangeCoverage(range, [
    { time: range.from - 1000 },
    { time: range.to - 3 * interval }
  ], 60), false);
});
