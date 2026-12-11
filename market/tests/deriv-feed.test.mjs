import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DerivFeed, DerivSocket } from "../assets/js/deriv-feed.js";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  send(raw) {
    if (this.readyState !== MockWebSocket.OPEN) throw new Error("socket is not open");
    this.sent.push(JSON.parse(raw));
  }

  message(data) {
    this.onmessage?.({ data: JSON.stringify(data) });
  }

  remoteClose(code = 1006, reason = "network lost") {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  close(code = 1000, reason = "closed by test") {
    if (this.readyState >= MockWebSocket.CLOSING) return;
    this.readyState = MockWebSocket.CLOSING;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

const waitFor = async predicate => {
  const deadline = Date.now() + 1500;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for mock WebSocket activity");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

let originalWebSocket;

beforeEach(() => {
  originalWebSocket = globalThis.WebSocket;
  MockWebSocket.instances = [];
  DerivFeed.historyCache.clear();
  DerivFeed.historyState.clear();
  DerivFeed.preloadCache.clear();
  globalThis.WebSocket = MockWebSocket;
});

afterEach(() => {
  for (const ws of MockWebSocket.instances) ws.close();
  globalThis.WebSocket = originalWebSocket;
});

test("active symbol catalogue contains only instruments Deriv actually returns", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;
  const loading = socket.activeSymbols();
  await waitFor(() => ws.sent.some(item => item.active_symbols));
  const request = ws.sent.find(item => item.active_symbols);
  ws.message({
    req_id: request.req_id,
    active_symbols: [
      { symbol: "R_100", display_name: "Volatility 100 Index" },
      { underlying_symbol: "1HZ100V", underlying_symbol_name: "Volatility 100 (1s) Index" }
    ]
  });
  const symbols = await loading;
  assert.deepEqual(symbols.map(item => item.symbol), ["R_100", "1HZ100V"]);
  assert.equal(symbols.some(item => item.symbol === "1HZ5V"), false);
  socket.close();
});

test("concurrent connect calls share one WebSocket handshake", async () => {
  const socket = new DerivSocket();
  const first = socket.connect();
  const second = socket.connect();

  assert.equal(first, second);
  assert.equal(MockWebSocket.instances.length, 1);
  MockWebSocket.instances[0].open();
  await Promise.all([first, second]);
  socket.close();
});

test("a dropped socket notifies an active tick subscriber exactly once", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;
  const updates = [];
  const stop = socket.subscribeTicks("R_100", (...args) => updates.push(args));

  await waitFor(() => ws.sent.some(item => item.ticks === "R_100"));
  const request = ws.sent.find(item => item.ticks === "R_100");
  ws.message({
    req_id: request.req_id,
    subscription: { id: "tick-sub-1" },
    tick: { epoch: 100, quote: 123.45 }
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0].quote, 123.45);

  ws.remoteClose();
  assert.equal(updates.length, 2);
  assert.equal(updates[1][0], null);
  assert.equal(updates[1][1].message, "Deriv connection closed.");
  assert.equal(updates[1][2], true);

  stop();
  socket.close();
});

test("browser network loss closes a half-open socket and notifies its subscribers", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;
  const updates = [];
  const stop = socket.subscribeTicks("R_100", (...args) => updates.push(args));

  await waitFor(() => ws.sent.some(item => item.ticks === "R_100"));
  const request = ws.sent.find(item => item.ticks === "R_100");
  ws.message({ req_id: request.req_id, subscription: { id: "offline-sub-1" } });

  socket.disconnectForNetworkLoss();
  assert.equal(socket.ws, null);
  assert.equal(socket.connectionState, "disconnected");
  assert.equal(ws.readyState, MockWebSocket.CLOSED);
  assert.equal(updates.length, 1);
  assert.equal(updates[0][0], null);
  assert.equal(updates[0][2], true);

  const reconnecting = socket.connect();
  assert.equal(MockWebSocket.instances.length, 2);
  MockWebSocket.instances[1].open();
  await reconnecting;

  stop();
  socket.close();
});

test("a chart feed stays connecting until Deriv sends its first live tick", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;

  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  const states = [];
  const bars = [];
  const stop = feed.subscribeBars(
    { symbol: "R_100", timeframe: "1m" },
    {
      connection: state => states.push(state),
      bar: (bar, closed) => bars.push({ bar, closed }),
      error: () => {},
      tick: () => {},
      symbolInfo: () => {}
    }
  );

  assert.deepEqual(states, ["connecting"]);
  await waitFor(() => ws.sent.some(item => item.ticks === "R_100"));
  const request = ws.sent.find(item => item.ticks === "R_100");
  ws.message({
    req_id: request.req_id,
    subscription: { id: "live-state-sub" },
    tick: { epoch: 60, quote: 123.45 }
  });

  assert.deepEqual(states, ["connecting", "connected"]);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].bar.close, 123.45);

  stop();
  feed.destroy();
  socket.close();
});

test("getBars reopens the shared socket before fetching history after a drop", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);

  const firstLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 2 });
  const firstSocket = MockWebSocket.instances[0];
  firstSocket.open();
  await waitFor(() => firstSocket.sent.some(item => item.ticks_history));
  const firstRequest = firstSocket.sent.find(item => item.ticks_history);
  firstSocket.message({
    req_id: firstRequest.req_id,
    candles: [
      { epoch: 60, open: "100", high: "102", low: "99", close: "101", volume: 3 },
      { epoch: 120, open: "101", high: "103", low: "100", close: "102", volume: 4 }
    ]
  });
  assert.equal((await firstLoad).length, 2);

  firstSocket.remoteClose();
  const secondLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 2 });
  await waitFor(() => MockWebSocket.instances.length === 2);
  const secondSocket = MockWebSocket.instances[1];
  secondSocket.open();
  await waitFor(() => secondSocket.sent.some(item => item.ticks_history));
  const secondRequest = secondSocket.sent.find(item => item.ticks_history);
  secondSocket.message({
    req_id: secondRequest.req_id,
    candles: [
      { epoch: 120, open: "101", high: "103", low: "100", close: "102", volume: 4 },
      { epoch: 180, open: "102", high: "104", low: "101", close: "103", volume: 5 }
    ]
  });

  const bars = await secondLoad;
  assert.equal(bars.length, 2);
  assert.equal(bars.at(-1).close, 103);

  feed.destroy();
  socket.close();
});

test("requests are paced and capped at eight in flight", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;

  const requests = Array.from({ length: 10 }, (_, index) => socket.request({ ping: index }));
  await waitFor(() => ws.sent.length === 8);
  assert.equal(ws.sent.length, 8);

  const firstId = ws.sent[0].req_id;
  ws.message({ req_id: firstId, msg_type: "ping" });
  await waitFor(() => ws.sent.length === 9);
  assert.equal(ws.sent.length, 9);

  const ninthId = ws.sent[8].req_id;
  ws.message({ req_id: ninthId, msg_type: "ping" });
  await waitFor(() => ws.sent.length === 10);

  for (const item of [...ws.sent]) {
    if (item.req_id !== firstId && item.req_id !== ninthId) {
      ws.message({ req_id: item.req_id, msg_type: "ping" });
    }
  }
  await Promise.all(requests);
  socket.close();
});

test("history cache retains the latest 30 candles and refreshes them incrementally", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);

  const firstLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 40 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const firstRequest = ws.sent.find(item => item.ticks_history);
  const firstCandles = Array.from({ length: 40 }, (_, index) => {
    const close = 100 + index;
    return { epoch: (index + 1) * 60, open: close - 1, high: close + 1, low: close - 2, close, volume: 1 };
  });
  ws.message({ req_id: firstRequest.req_id, candles: firstCandles });

  const firstBars = await firstLoad;
  assert.equal(firstBars.length, 40);
  const key = "R_100|1m";
  assert.equal(feed.historyCache.get(key).length, 30);
  assert.equal(feed.historyCache.get(key)[0].time, 11 * 60 * 1000);
  assert.equal(feed.historyCache.get(key).at(-1).close, 139);

  const incrementalLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 30 });
  await waitFor(() => ws.sent.some(item => item.ticks_history && item.start !== undefined));
  const incrementalRequest = ws.sent.find(item => item.ticks_history && item.start !== undefined);
  assert.equal(incrementalRequest.start, 40 * 60);
  assert.equal(incrementalRequest.count, 5000);

  ws.message({
    req_id: incrementalRequest.req_id,
    candles: [
      { epoch: 40 * 60, open: 139, high: 150, low: 138, close: 149, volume: 1 },
      { epoch: 41 * 60, open: 149, high: 151, low: 148, close: 150, volume: 1 },
      { epoch: 42 * 60, open: 150, high: 152, low: 149, close: 151, volume: 1 }
    ]
  });

  const updatedBars = await incrementalLoad;
  assert.equal(updatedBars.length, 30);
  assert.equal(feed.historyCache.get(key).length, 30);
  assert.equal(updatedBars.at(-3).time, 40 * 60 * 1000);
  assert.equal(updatedBars.at(-3).close, 149);
  assert.equal(updatedBars.at(-1).time, 42 * 60 * 1000);
  assert.equal(updatedBars.at(-1).close, 151);

  feed.destroy();
  socket.close();
});

test("live ticks update the 30-candle cache without growing it", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);

  const firstLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 40 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const historyRequest = ws.sent.find(item => item.ticks_history);
  const candles = Array.from({ length: 40 }, (_, index) => {
    const close = 200 + index;
    return { epoch: (index + 1) * 60, open: close - 1, high: close + 1, low: close - 2, close, volume: 1 };
  });
  ws.message({ req_id: historyRequest.req_id, candles });
  await firstLoad;

  const states = [];
  const stop = feed.subscribeBars(
    { symbol: "R_100", timeframe: "1m" },
    {
      connection: state => states.push(state),
      bar: () => {},
      error: () => {},
      tick: () => {},
      symbolInfo: () => {}
    }
  );
  await waitFor(() => ws.sent.some(item => item.ticks === "R_100"));
  const tickRequest = ws.sent.find(item => item.ticks === "R_100");
  ws.message({
    req_id: tickRequest.req_id,
    subscription: { id: "cache-live-sub" },
    tick: { epoch: 41 * 60, quote: 250 }
  });
  ws.message({
    subscription: { id: "cache-live-sub" },
    tick: { epoch: 41 * 60 + 10, quote: 255 }
  });
  ws.message({
    subscription: { id: "cache-live-sub" },
    tick: { epoch: 42 * 60, quote: 260 }
  });

  const cached = feed.historyCache.get("R_100|1m");
  assert.equal(cached.length, 30);
  assert.equal(cached.at(-2).time, 41 * 60 * 1000);
  assert.equal(cached.at(-2).high, 255);
  assert.equal(cached.at(-2).close, 255);
  assert.equal(cached.at(-1).time, 42 * 60 * 1000);
  assert.equal(cached.at(-1).close, 260);
  assert.ok(cached[0].time > 11 * 60 * 1000);

  stop();
  feed.destroy();
  socket.close();
});

test("older-history pagination bypasses the recent cache window", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);

  const firstLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 40 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const firstRequest = ws.sent.find(item => item.ticks_history);
  const candles = Array.from({ length: 40 }, (_, index) => ({
    epoch: (index + 1) * 60, open: 100, high: 101, low: 99, close: 100, volume: 1
  }));
  ws.message({ req_id: firstRequest.req_id, candles });
  await firstLoad;

  const cachedBefore = feed.historyCache.get("R_100|1m").map(bar => bar.time);
  const olderLoad = feed.getBars({
    symbol: "R_100", timeframe: "1m", countBack: 5, before: 10 * 60 * 1000
  });
  await waitFor(() => ws.sent.filter(item => item.ticks_history).length === 2);
  const olderRequest = ws.sent.filter(item => item.ticks_history)[1];
  assert.equal(olderRequest.end, "599");
  assert.equal(olderRequest.start, undefined);
  ws.message({
    req_id: olderRequest.req_id,
    candles: [{ epoch: 300, open: 99, high: 100, low: 98, close: 99, volume: 1 }]
  });
  const olderBars = await olderLoad;

  assert.equal(olderBars.length, 1);
  assert.deepEqual(feed.historyCache.get("R_100|1m").map(bar => bar.time), cachedBefore);

  feed.destroy();
  socket.close();
});

test("recent candle cache survives creating a replacement feed instance", async () => {
  const socket = new DerivSocket();
  const firstFeed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);

  const firstLoad = firstFeed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 40 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const firstRequest = ws.sent.find(item => item.ticks_history);
  const candles = Array.from({ length: 40 }, (_, index) => ({
    epoch: (index + 1) * 60, open: 100, high: 101, low: 99, close: 100 + index, volume: 1
  }));
  ws.message({ req_id: firstRequest.req_id, candles });
  await firstLoad;

  // startConnection creates a new DerivFeed on reconnect; its cache must
  // still contain the prior feed's recent window in this page session.
  const replacementFeed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  const replacementLoad = replacementFeed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 30 });
  await waitFor(() => ws.sent.some(item => item.ticks_history && item.start !== undefined));
  const incremental = ws.sent.find(item => item.ticks_history && item.start !== undefined);
  assert.equal(incremental.start, 40 * 60);
  ws.message({
    req_id: incremental.req_id,
    candles: [
      { epoch: 40 * 60, open: 138, high: 141, low: 137, close: 140, volume: 1 },
      { epoch: 41 * 60, open: 140, high: 142, low: 139, close: 141, volume: 1 }
    ]
  });
  const result = await replacementLoad;
  assert.equal(result.length, 30);
  assert.equal(result.at(-1).time, 41 * 60 * 1000);
  assert.equal(result.at(-1).close, 141);

  firstFeed.destroy();
  replacementFeed.destroy();
  socket.close();
});

test("the cache evicts old series after 30 symbol-timeframe keys", () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, []);
  for (let index = 0; index < 31; index++) {
    feed.rememberBars("SERIES_" + index + "|1m", [{
      time: index * 60000, open: 1, high: 1, low: 1, close: 1, volume: 0
    }]);
  }
  assert.equal(feed.historyCache.size, 30);
  assert.equal(feed.historyCache.has("SERIES_0|1m"), false);
  assert.equal(feed.historyCache.has("SERIES_30|1m"), true);
  feed.destroy();
  socket.close();
});


test("monthly history loads sequential 5,000-candle batches and records its earliest loaded date", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  const startEpoch = Date.UTC(2000, 0, 1) / 1000;
  const daily = Array.from({ length: 6200 }, (_, index) => ({
    epoch: startEpoch + index * 86400,
    open: 100, high: 102, low: 99, close: 101, volume: 1
  }));

  const loading = feed.getBars({ symbol: "R_100", timeframe: "1M", countBack: 200 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.filter(item => item.ticks_history).length === 1);
  const first = ws.sent.find(item => item.ticks_history);
  assert.equal(first.count, 5000);
  ws.message({ req_id: first.req_id, candles: daily.slice(1200) });

  await waitFor(() => ws.sent.filter(item => item.ticks_history).length === 2);
  const second = ws.sent.filter(item => item.ticks_history)[1];
  assert.equal(second.count, 1200);
  assert.equal(second.end, String(daily[1200].epoch - 1));
  ws.message({ req_id: second.req_id, candles: daily.slice(0, 1200) });

  const bars = await loading;
  assert.equal(bars.length, 200);
  const info = feed.getHistoryInfo("R_100", "1M");
  assert.equal(info.loadedCandles, 200);
  assert.equal(info.batches, 2);
  assert.equal(info.earliestTime, bars[0].time);
  assert.equal(info.earliestDate, new Date(bars[0].time).toISOString());
  feed.destroy();
  socket.close();
});

test("history paging stops at the 400,000-candle retention limit", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  feed.historyState.set("R_100|1m", {
    loadedCandles: 400000, earliestTime: 60000,
    exhausted: false, capped: true, batches: 80
  });
  const bars = await feed.getBars({
    symbol: "R_100", timeframe: "1m", countBack: 5000, before: 60000
  });
  assert.deepEqual(bars, []);
  assert.equal(MockWebSocket.instances.length, 0);
  assert.equal(feed.getHistoryInfo("R_100", "1m").capped, true);
  assert.equal(feed.getHistoryInfo("R_100", "1m").loadedCandles, 400000);
  feed.destroy();
  socket.close();
});


test("watchlist quote subscriptions stream multiple symbols and restore after reconnect", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const firstSocket = MockWebSocket.instances[0];
  firstSocket.open();
  await connected;

  const feed = new DerivFeed(socket, [
    { symbol: "R_100", display_name: "Volatility 100" },
    { symbol: "R_75", display_name: "Volatility 75" }
  ]);
  const quotes = [];
  const stop = feed.subscribeQuotes(["R_100", "R_75", "R_100"], updates => quotes.push(...updates));

  await waitFor(() => firstSocket.sent.filter(item => item.ticks).length === 2);
  for (const request of firstSocket.sent.filter(item => item.ticks)) {
    const symbol = request.ticks;
    firstSocket.message({
      req_id: request.req_id,
      subscription: { id: "quote-" + symbol },
      tick: { epoch: 100, quote: symbol === "R_100" ? 100 : 75 }
    });
  }
  assert.equal(quotes.length, 2);
  assert.deepEqual(quotes.map(quote => quote.symbol).sort(), ["R_100", "R_75"]);
  assert.equal(quotes.find(quote => quote.symbol === "R_100").last, 100);

  firstSocket.remoteClose();
  const reconnecting = socket.connect();
  await waitFor(() => MockWebSocket.instances.length === 2);
  const secondSocket = MockWebSocket.instances[1];
  secondSocket.open();
  await reconnecting;
  await waitFor(() => secondSocket.sent.filter(item => item.ticks).length === 2);

  for (const request of secondSocket.sent.filter(item => item.ticks)) {
    const symbol = request.ticks;
    secondSocket.message({
      req_id: request.req_id,
      subscription: { id: "restored-" + symbol },
      tick: { epoch: 160, quote: symbol === "R_100" ? 101 : 76 }
    });
  }
  assert.equal(quotes.length, 4);
  assert.equal(quotes.find(quote => quote.symbol === "R_100" && quote.last === 101).time, 160000);

  stop();
  feed.destroy();
  socket.close();
});


test("Deriv trading times become weekly symbol sessions for closed-market status", async () => {
  const socket = new DerivSocket();
  const connected = socket.connect();
  const ws = MockWebSocket.instances[0];
  ws.open();
  await connected;

  const feed = new DerivFeed(socket, [
    { symbol: "frxEURUSD", display_name: "EUR/USD", market: "forex", pip: 0.00001 }
  ]);
  const loading = feed.loadTradingTimes(7, Date.UTC(2026, 11, 7));
  await waitFor(() => ws.sent.filter(item => item.trading_times).length === 7);
  const requests = ws.sent.filter(item => item.trading_times);
  requests.forEach(request => {
    const date = request.trading_times;
    const weekday = new Date(date + "T00:00:00Z").getUTCDay();
    const open = weekday >= 1 && weekday <= 5;
    ws.message({
      req_id: request.req_id,
      trading_times: {
        markets: [{
          name: "Forex",
          submarkets: [{
            name: "Major Pairs",
            symbols: [{
              underlying_symbol: "frxEURUSD",
              times: {
                open: [open ? "00:00:00" : "--"],
                close: [open ? "23:59:59" : "--"]
              },
              trading_days: ["Mon", "Tue", "Wed", "Thu", "Fri"]
            }]
          }]
        }]
      }
    });
  });
  assert.equal(await loading, 1);
  const info = feed.symbolInfo("frxEURUSD");
  assert.equal(info.timeZone, "UTC");
  assert.equal(info.sessions.length, 5);
  assert.deepEqual(info.sessions.map(session => session.days[0]).sort(), [1, 2, 3, 4, 5]);

  feed.destroy();
  socket.close();
});


test("a short starred-timeframe preload does not replace a larger history request", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  const loading = feed.preloadBars({ symbol: "R_100", timeframe: "1m", countBack: 1500 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const preloadRequest = ws.sent.find(item => item.ticks_history);
  assert.equal(preloadRequest.count, 1500);
  const preloadCandles = Array.from({ length: 1500 }, (_, index) => ({
    epoch: (index + 1) * 60,
    open: 100 + index, high: 102 + index, low: 99 + index,
    close: 101 + index, volume: 1
  }));
  ws.message({ req_id: preloadRequest.req_id, candles: preloadCandles });
  const preloaded = await loading;
  assert.equal(preloaded.length, 1500);
  assert.equal(feed.preloadCache.get("R_100|1m").bars.length, 1500);

  const callsBefore = ws.sent.filter(item => item.ticks_history).length;
  const fullLoad = feed.getBars({ symbol: "R_100", timeframe: "1m", countBack: 5000 });
  await waitFor(() => ws.sent.filter(item => item.ticks_history).length === callsBefore + 1);
  const historyRequest = ws.sent.filter(item => item.ticks_history).at(-1);
  assert.equal(historyRequest.count, 5000);

  const fullCandles = Array.from({ length: 5000 }, (_, index) => ({
    epoch: (2000 + index) * 60,
    open: 200 + index, high: 202 + index, low: 199 + index,
    close: 201 + index, volume: 1
  }));
  ws.message({ req_id: historyRequest.req_id, candles: fullCandles });
  const bars = await fullLoad;
  assert.equal(bars.length, 5000);
  assert.equal(bars[0].time, 2000 * 60 * 1000);
  assert.equal(bars.at(-1).close, 5200);
  assert.equal(ws.sent.filter(item => item.ticks_history).length, callsBefore + 1);

  feed.destroy();
  socket.close();
});

test("preloaded timeframe history remains available after the socket drops", async () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, [{ symbol: "R_100", display_name: "Volatility 100" }]);
  const loading = feed.preloadBars({ symbol: "R_100", timeframe: "5m", countBack: 3 });
  const ws = MockWebSocket.instances[0];
  ws.open();
  await waitFor(() => ws.sent.some(item => item.ticks_history));
  const request = ws.sent.find(item => item.ticks_history);
  ws.message({ req_id: request.req_id, candles: [
    { epoch: 300, open: 1, high: 2, low: 1, close: 2, volume: 1 },
    { epoch: 600, open: 2, high: 3, low: 2, close: 3, volume: 1 },
    { epoch: 900, open: 3, high: 4, low: 3, close: 4, volume: 1 }
  ]});
  await loading;
  ws.remoteClose();

  const reused = await feed.getBars({ symbol: "R_100", timeframe: "5m", countBack: 3 });
  assert.equal(reused.length, 3);
  assert.equal(reused.at(-1).close, 4);
  assert.equal(MockWebSocket.instances.length, 1);

  feed.destroy();
  socket.close();
});

test("preloaded timeframe cache is bounded to eight least-recently-used series", () => {
  const socket = new DerivSocket();
  const feed = new DerivFeed(socket, []);
  for (let index = 0; index < 9; index++) {
    feed.rememberPreloadedBars("SERIES_" + index + "|1m", [{
      time: index * 60000, open: 1, high: 1, low: 1, close: 1, volume: 0
    }]);
  }
  assert.equal(feed.preloadCache.size, 8);
  assert.equal(feed.preloadCache.has("SERIES_0|1m"), false);
  assert.equal(feed.preloadCache.has("SERIES_8|1m"), true);
  feed.destroy();
  socket.close();
});
