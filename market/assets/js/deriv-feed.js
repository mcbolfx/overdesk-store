const WS_URL = "wss://api.derivws.com/trading/v1/options/ws/public";
const TIMEFRAMES = {
  "1m": 60, "2m": 120, "3m": 180, "5m": 300, "10m": 600,
  "15m": 900, "20m": 1200, "30m": 1800, "1h": 3600, "2h": 7200,
  "4h": 14400, "6h": 21600, "8h": 28800, "1d": 86400,
  "1w": 604800, "1M": 2592000
};
const WAT = "Africa/Lagos";
const MAX_HISTORY_PER_REQUEST = 5000;
const HISTORY_CACHE_LIMIT = 30;
const HISTORY_CACHE_SERIES_LIMIT = 30;
const HISTORY_BATCH_SIZE = 5000;
const MAX_RETAINED_CANDLES = 400000;
const PRELOADED_HISTORY_LIMIT = 1500;
const PRELOADED_HISTORY_SERIES_LIMIT = 8;
const PRELOADED_HISTORY_TTL_MS = 2 * 60 * 1000;

// Deriv's established Volatility family. Keep these visible even when the
// public active-symbol catalogue omits legacy/demo instruments from its list.
const VOLATILITY_MARKETS = [
  ...[5, 10, 15, 25, 30, 50, 75, 90, 100].map(level => ({
    symbol: `R_${level}`,
    display_name: `Volatility ${level} Index`,
    market: "synthetic_index",
    market_display_name: "Derived",
    submarket: "random_index",
    submarket_display_name: "Continuous Indices",
    subgroup: "synthetics",
    subgroup_display_name: "Synthetics",
    symbol_type: "stockindex"
  })),
  ...[5, 10, 15, 25, 30, 50, 75, 90, 100, 150, 250].map(level => ({
    symbol: `1HZ${level}V`,
    display_name: `Volatility ${level} (1s) Index`,
    market: "synthetic_index",
    market_display_name: "Derived",
    submarket: "random_index",
    submarket_display_name: "Continuous Indices",
    subgroup: "synthetics",
    subgroup_display_name: "Synthetics",
    symbol_type: "stockindex"
  }))
];
// Shared by feed instances so reconnecting the socket does not discard recent candles
// or reset the active series' historical retention accounting.
const SHARED_HISTORY_CACHE = new Map();
const SHARED_HISTORY_STATE = new Map();
// A separate, short-lived cache holds the deeper windows fetched for starred timeframes.
const SHARED_PRELOADED_HISTORY = new Map();

function normalizeSymbol(raw) {
  const symbol = raw.underlying_symbol || raw.symbol;
  if (!symbol) return null;
  const pip = Number(raw.pip_size ?? raw.pip);
  return {
    ...raw,
    symbol: String(symbol),
    display_name: raw.underlying_symbol_name || raw.display_name || String(symbol),
    market_display_name: raw.market_display_name || raw.market || raw.underlying_symbol_category || "Deriv",
    pip: Number.isFinite(pip) && pip > 0 ? pip : undefined
  };
}

export class DerivSocket {
  constructor() {
    this.ws = null;
    this.pending = new Map();
    // Deriv subscription IDs map to the callbacks that own their streams.
    this.subscriptions = new Map();
    this.requestQueue = [];
    this.nextId = 1;
    this.keepalive = null;
    this.queueTimer = null;
    this.lastRequestAt = 0;
    this.connectPromise = null;
    this.intentionalClose = false;
    this.connectionState = "disconnected";
    this.onState = null;
    this.stateListeners = new Set();
  }

  notifyState(state) {
    this.connectionState = state;
    try { this.onState?.(state); } catch {}
    for (const listener of this.stateListeners) {
      try { listener(state); } catch {}
    }
  }

  addStateListener(listener) {
    if (typeof listener !== "function") return () => {};
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  // Browser offline events can leave a WebSocket apparently OPEN but unusable.
  // Tear it down synchronously so the chart's existing online wake/reconnector
  // starts a genuinely fresh socket instead of waiting for the next ping timeout.
  disconnectForNetworkLoss() {
    const ws = this.ws;
    const error = new Error("Browser network connection was lost.");

    clearInterval(this.keepalive);
    this.keepalive = null;

    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.signal?.removeEventListener("abort", item.abort);
      item.reject(error);
    }
    this.pending.clear();

    for (const item of this.requestQueue.splice(0)) {
      item.signal?.removeEventListener("abort", item.abort);
      item.reject(error);
    }
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = null;

    for (const subscription of this.subscriptions.values()) {
      try { subscription.onDisconnect?.(error); } catch {}
    }
    this.subscriptions.clear();

    // Detach before closing. A late close event from this socket must not
    // overwrite a replacement socket or clear its requests/subscriptions.
    this.ws = null;
    this.connectPromise = null;
    this.intentionalClose = false;
    this.notifyState("disconnected");

    if (ws && ws.readyState < WebSocket.CLOSING) {
      try { ws.close(4001, "Browser offline"); } catch {}
    }
  }

  connect() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    this.intentionalClose = false;
    let ws;
    try {
      ws = new WebSocket(WS_URL);
    } catch (error) {
      this.notifyState("disconnected");
      return Promise.reject(error instanceof Error ? error : new Error("Could not create Deriv connection."));
    }

    this.ws = ws;
    this.notifyState("connecting");
    let settled = false;
    let timeout = null;
    const connection = new Promise((resolve, reject) => {
      const settle = error => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        timeout = null;
        if (error) reject(error);
        else resolve();
      };

      timeout = setTimeout(() => {
        settle(new Error("Deriv connection timed out. Please try again."));
        try { ws.close(); } catch {}
      }, 12000);

      ws.onopen = () => {
        if (this.ws !== ws || settled) {
          try { ws.close(); } catch {}
          return;
        }
        settle();
        this.notifyState("connected");
        this.keepalive = setInterval(() => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          // A ping with a request ID detects half-open connections as well as
          // keeping the public feed alive. A timeout closes the socket so the
          // chart's single reconnect manager can recover it.
          this.request({ ping: 1 }, { timeoutMs: 10000 }).catch(() => {
            if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
              try { ws.close(4000, "Deriv heartbeat timed out"); } catch {}
            }
          });
        }, 30000);
      };

      ws.onerror = () => {
        if (!settled) settle(new Error("Could not connect to Deriv. Check your internet connection."));
        try {
          if (ws.readyState < WebSocket.CLOSING) ws.close();
        } catch {}
      };

      ws.onmessage = event => {
        if (this.ws !== ws) return;
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        this.handleMessage(data);
      };

      ws.onclose = event => {
        if (timeout) clearTimeout(timeout);
        timeout = null;
        if (!settled) {
          const reason = event?.reason ? ": " + event.reason : "";
          settle(new Error("Deriv WebSocket closed before connecting (code " + (event?.code ?? "unknown") + ")" + reason));
        }
        if (this.ws !== ws) return;

        clearInterval(this.keepalive);
        this.keepalive = null;
        this.ws = null;

        const closedError = new Error("Deriv connection closed.");
        for (const item of this.pending.values()) {
          clearTimeout(item.timer);
          item.signal?.removeEventListener("abort", item.abort);
          item.reject(closedError);
        }
        this.pending.clear();
        for (const item of this.requestQueue.splice(0)) {
          item.signal?.removeEventListener("abort", item.abort);
          item.reject(closedError);
        }
        if (this.queueTimer) clearTimeout(this.queueTimer);
        this.queueTimer = null;

        if (!this.intentionalClose) {
          // Notify the TradeCanvas feed. Its ReconnectManager owns recovery:
          // it reloads history, then creates exactly one fresh subscription.
          for (const subscription of this.subscriptions.values()) {
            try { subscription.onDisconnect?.(closedError); } catch {}
          }
        }
        this.subscriptions.clear();
        this.notifyState("disconnected");
      };
    });

    this.connectPromise = connection;
    const clearConnectPromise = () => {
      if (this.connectPromise === connection) this.connectPromise = null;
    };
    connection.then(clearConnectPromise, clearConnectPromise);
    return connection;
  }

  sendRaw(payload) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  finishRequest(item, error, data) {
    if (item.reqId !== null) this.pending.delete(item.reqId);
    clearTimeout(item.timer);
    item.signal?.removeEventListener("abort", item.abort);
    if (error) item.reject(error);
    else item.resolve(data);
    this.pumpRequests();
  }

  pumpRequests() {
    if (this.queueTimer || this.ws?.readyState !== WebSocket.OPEN || !this.requestQueue.length) return;
    if (this.pending.size >= 8) return;

    const delay = Math.max(0, 25 - (Date.now() - this.lastRequestAt));
    if (delay > 0) {
      this.queueTimer = setTimeout(() => {
        this.queueTimer = null;
        this.pumpRequests();
      }, delay);
      return;
    }

    const item = this.requestQueue.shift();
    if (!item) return;
    if (item.signal?.aborted) {
      item.signal.removeEventListener("abort", item.abort);
      item.reject(new DOMException("Request aborted", "AbortError"));
      this.pumpRequests();
      return;
    }

    const req_id = this.nextId++;
    item.reqId = req_id;
    item.timer = setTimeout(() => {
      if (!this.pending.has(req_id)) return;
      this.finishRequest(item, new Error("Deriv request timed out."));
    }, item.timeoutMs);
    this.pending.set(req_id, item);
    this.lastRequestAt = Date.now();

    try {
      this.ws.send(JSON.stringify({ ...item.payload, req_id }));
    } catch (error) {
      this.finishRequest(item, error instanceof Error ? error : new Error("Could not send Deriv request."));
      return;
    }

    if (this.requestQueue.length && this.pending.size < 8) {
      this.queueTimer = setTimeout(() => {
        this.queueTimer = null;
        this.pumpRequests();
      }, 25);
    }
  }

  handleMessage(data) {
    const reqId = data.req_id;
    if (data.error) {
      const pending = reqId ? this.pending.get(reqId) : null;
      if (pending) this.finishRequest(pending, new Error(data.error.message || "Deriv API error"));
      return;
    }

    const pending = reqId ? this.pending.get(reqId) : null;
    if (pending) {
      this.finishRequest(pending, null, data);
      const subId = data.subscription?.id;
      if (subId && pending.onSubscription) {
        this.subscriptions.set(subId, {
          onMessage: pending.onSubscription,
          onDisconnect: pending.onDisconnect
        });
        try { pending.onSubscription(data); } catch {}
      }
      return;
    }

    const subId = data.subscription?.id;
    const subscription = subId ? this.subscriptions.get(subId) : null;
    if (subscription) {
      try { subscription.onMessage(data); } catch {}
    }
  }

  request(payload, options = {}) {
    const { onSubscription, onDisconnect, signal } = options;
    if (signal?.aborted) return Promise.reject(new DOMException("Request aborted", "AbortError"));
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Deriv is not connected."));

    return new Promise((resolve, reject) => {
      const item = {
        payload,
        onSubscription,
        onDisconnect,
        signal,
        resolve,
        reject,
        timeoutMs: Math.max(1, Number(options.timeoutMs) || 20000),
        timer: null,
        reqId: null,
        abort: null
      };
      item.abort = () => {
        if (item.reqId !== null) {
          if (!this.pending.has(item.reqId)) return;
          this.pending.delete(item.reqId);
        } else {
          const index = this.requestQueue.indexOf(item);
          if (index < 0) return;
          this.requestQueue.splice(index, 1);
        }
        clearTimeout(item.timer);
        signal?.removeEventListener("abort", item.abort);
        reject(new DOMException("Request aborted", "AbortError"));
        this.pumpRequests();
      };
      signal?.addEventListener("abort", item.abort, { once: true });
      this.requestQueue.push(item);
      this.pumpRequests();
    });
  }

  async activeSymbols() {
    const response = await this.request({ active_symbols: "brief" });
    const symbols = (response.active_symbols || []).map(normalizeSymbol).filter(Boolean);
    const bySymbol = new Map(symbols.map(item => [item.symbol, item]));
    for (const fallback of VOLATILITY_MARKETS) {
      if (!bySymbol.has(fallback.symbol)) bySymbol.set(fallback.symbol, normalizeSymbol(fallback));
    }
    return [...bySymbol.values()];
  }

  async history(symbol, granularity, count, before, signal, start) {
    const end = before ? String(Math.max(1, Math.floor(before / 1000) - 1)) : "latest";
    const payload = {
      ticks_history: symbol,
      style: "candles",
      granularity,
      count: Math.min(Math.max(Number(count) || 1, 1), MAX_HISTORY_PER_REQUEST),
      end
    };
    // Deriv accepts start + end for a bounded candle window. This lets a
    // recent cache refresh only the candles from its last known bar onward.
    if (Number.isFinite(Number(start))) payload.start = Math.max(0, Math.floor(Number(start)));
    const response = await this.request(payload, { signal });
    if (response.error) throw new Error(response.error.message);
    return response;
  }

  subscribeTicks(symbol, callback) {
    let subId = null;
    let cancelled = false;
    let disconnectReported = false;

    const onDisconnect = error => {
      if (cancelled || disconnectReported) return;
      disconnectReported = true;
      callback(null, error || new Error("Deriv connection closed."), true);
    };

    const forget = () => {
      if (!subId) return;
      const current = this.subscriptions.get(subId);
      if (!current) return; // The socket already closed; never forget an ID on a new connection.
      this.subscriptions.delete(subId);
      if (this.ws?.readyState === WebSocket.OPEN) this.sendRaw({ forget: subId, req_id: this.nextId++ });
    };

    this.request({ ticks: symbol, subscribe: 1 }, {
      onSubscription: data => {
        subId = data.subscription?.id || subId;
        if (cancelled) {
          forget();
          return;
        }
        disconnectReported = false;
        if (data.tick) callback(data.tick);
      },
      onDisconnect
    }).catch(error => {
      if (cancelled) return;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) onDisconnect(error);
      else callback(null, error, false);
    });

    return () => {
      cancelled = true;
      forget();
    };
  }

  close() {
    this.intentionalClose = true;
    clearInterval(this.keepalive);
    this.keepalive = null;
    const closedError = new Error("Deriv connection closed.");
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.signal?.removeEventListener("abort", item.abort);
      item.reject(closedError);
    }
    this.pending.clear();
    for (const item of this.requestQueue.splice(0)) {
      item.signal?.removeEventListener("abort", item.abort);
      item.reject(closedError);
    }
    if (this.queueTimer) clearTimeout(this.queueTimer);
    this.queueTimer = null;
    this.subscriptions.clear();

    if (this.ws && this.ws.readyState < WebSocket.CLOSING) {
      this.ws.close();
    } else if (!this.ws) {
      this.notifyState("disconnected");
    }
  }
}

// Deriv only accepts a fixed set of candle granularities. Build other
// minute/hour intervals from the largest supported divisor instead of
// asking the API for unsupported values such as 20m (1200 seconds).
const NATIVE_GRANULARITIES = [86400, 28800, 14400, 7200, 3600, 1800, 900, 600, 300, 180, 120, 60];
function timeframeSeconds(value) {
  const key = String(value || "");
  if (TIMEFRAMES[key]) return TIMEFRAMES[key];
  const match = key.match(/^(\d+)(m|h|d|w|M)$/);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2] === "m" ? 60 : match[2] === "h" ? 3600 : match[2] === "d" ? 86400 : match[2] === "w" ? 604800 : 2592000;
  return amount > 0 ? amount * unit : 0;
}
function sourceGranularity(targetSeconds) {
  return NATIVE_GRANULARITIES.find(seconds => seconds <= targetSeconds && targetSeconds % seconds === 0) || 60;
}
function aggregateCandles(bars, targetSeconds) {
  const buckets = new Map();
  for (const bar of bars) {
    const start = Math.floor((bar.time / 1000) / targetSeconds) * targetSeconds * 1000;
    const current = buckets.get(start);
    if (!current) buckets.set(start, { ...bar, time: start });
    else {
      current.high = Math.max(current.high, bar.high);
      current.low = Math.min(current.low, bar.low);
      current.close = bar.close;
      current.volume += bar.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

const digitsFor = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 2;
  return Math.max(0, Math.min(10, Math.ceil(-Math.log10(Math.abs(n)))));
};

export class DerivFeed {
  static historyCache = SHARED_HISTORY_CACHE;
  static historyState = SHARED_HISTORY_STATE;
  static preloadCache = SHARED_PRELOADED_HISTORY;

  constructor(socket, symbols) {
    this.name = "Deriv public market data";
    this.socket = socket;
    this.symbols = symbols;
    // Deliberately omit a fixed supportedTimeframes list: custom intervals are
    // served by aggregating native Deriv candles, not rejected by the widget.
    this.pagesBack = true;
    this.latestBars = new Map();
    // Keep the most recent 30 candles for each recently used symbol/timeframe.
    // The outer map is also bounded so browsing many symbols cannot grow memory
    // without limit. Map insertion order provides a small LRU.
    this.historyCache = DerivFeed.historyCache;
    this.historyState = DerivFeed.historyState;
    this.preloadCache = DerivFeed.preloadCache;
    this.liveStops = new Set();
    this.sessionsBySymbol = new Map();
  }

  async loadTradingTimes(days = 7, now = Date.now()) {
    const count = Math.max(1, Math.min(7, Math.floor(Number(days) || 7)));
    const firstDay = new Date(now);
    firstDay.setUTCHours(0, 0, 0, 0);
    const dates = Array.from({ length: count }, (_, index) =>
      new Date(firstDay.getTime() + index * 86400000).toISOString().slice(0, 10)
    );
    const responses = await Promise.all(dates.map(date => this.socket.request({ trading_times: date })));
    const sessionsBySymbol = new Map();

    const clock = value => {
      if (typeof value !== "string" || value === "--") return null;
      const match = value.match(/^(\d{2}):(\d{2})(?::\d{2})?$/);
      return match ? match[1] + ":" + match[2] : null;
    };

    responses.forEach((response, index) => {
      const weekday = new Date(dates[index] + "T00:00:00Z").getUTCDay();
      const markets = response.trading_times?.markets || [];
      for (const market of markets) {
        for (const submarket of market.submarkets || []) {
          for (const item of submarket.symbols || []) {
            const symbol = item.underlying_symbol;
            const opens = item.times?.open;
            const closes = item.times?.close;
            if (!symbol || !Array.isArray(opens) || !Array.isArray(closes)) continue;
            for (let i = 0; i < Math.min(opens.length, closes.length); i++) {
              const start = clock(opens[i]);
              const end = clock(closes[i]);
              if (!start || !end) continue;
              const entries = sessionsBySymbol.get(symbol) || [];
              entries.push({ start, end, days: [weekday] });
              sessionsBySymbol.set(symbol, entries);
            }
          }
        }
      }
    });

    // A continuous seven-day market is 24/7: leaving sessions empty lets the
    // widget represent it as always open instead of closing for a minute at midnight.
    for (const [symbol, sessions] of sessionsBySymbol) {
      const fullWeek = sessions.length === 7
        && new Set(sessions.map(session => session.days[0])).size === 7
        && sessions.every(session => session.start === "00:00" && session.end === "23:59");
      if (fullWeek) sessionsBySymbol.delete(symbol);
    }
    this.sessionsBySymbol = sessionsBySymbol;
    return sessionsBySymbol.size;
  }

  symbolInfo(symbol) {
    const item = this.symbols.find(s => s.symbol === symbol);
    if (!item) return { symbol, description: symbol, exchange: "Deriv", type: "index", timeZone: WAT };
    const market = String(item.market_display_name || item.market || "Deriv");
    const type = /forex|currency/i.test(market) ? "forex"
      : /commodity|metal|energy/i.test(market) ? "commodity"
      : /stock|share|equity/i.test(market) ? "stock"
      : /crypto/i.test(market) ? "crypto" : "index";
    const pip = Number(item.pip);
    return {
      symbol: item.symbol,
      description: item.display_name || item.symbol,
      exchange: "Deriv",
      type,
      pricePrecision: digitsFor(pip),
      minTick: Number.isFinite(pip) && pip > 0 ? pip : undefined,
      timeZone: this.sessionsBySymbol.has(symbol) ? "UTC" : WAT,
      ...(this.sessionsBySymbol.has(symbol) ? { sessions: this.sessionsBySymbol.get(symbol) } : {})
    };
  }

  async resolveSymbol(symbol) { return this.symbolInfo(symbol); }

  async searchSymbols(query, options = {}) {
    const q = String(query || "").trim().toLowerCase();
    const fields = ["symbol", "display_name", "market_display_name", "submarket_display_name"];
    const found = q
      ? this.symbols.filter(item => fields.some(key => String(item[key] || "").toLowerCase().includes(q)))
      : this.symbols;
    // Do not silently hide later-listed synthetic markets behind the old
    // 50-result default. The chart's market picker can handle the full match set.
    return found.map(item => this.symbolInfo(item.symbol));
  }

  getCachedBars(key) {
    const cached = this.historyCache.get(key);
    if (!cached) return [];
    // Touch the key to keep recently viewed series in the cache.
    this.historyCache.delete(key);
    this.historyCache.set(key, cached);
    return cached;
  }

  rememberBars(key, bars) {
    if (!Array.isArray(bars) || !bars.length) return this.getCachedBars(key);
    const merged = new Map(this.getCachedBars(key).map(bar => [bar.time, { ...bar }]));
    for (const bar of bars) merged.set(bar.time, { ...bar });
    const cached = [...merged.values()]
      .sort((a, b) => a.time - b.time)
      .slice(-HISTORY_CACHE_LIMIT);

    this.historyCache.delete(key);
    this.historyCache.set(key, cached);
    while (this.historyCache.size > HISTORY_CACHE_SERIES_LIMIT) {
      const oldestKey = this.historyCache.keys().next().value;
      this.historyCache.delete(oldestKey);
    }

    const latest = cached[cached.length - 1];
    if (latest) this.latestBars.set(key, { ...latest });
    if (this.preloadCache.has(key)) this.rememberPreloadedBars(key, bars);
    return cached;
  }

  getPreloadedBars(key) {
    const entry = this.preloadCache.get(key);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > PRELOADED_HISTORY_TTL_MS) {
      this.preloadCache.delete(key);
      return [];
    }
    this.preloadCache.delete(key);
    this.preloadCache.set(key, entry);
    return entry.bars;
  }

  rememberPreloadedBars(key, bars) {
    if (!Array.isArray(bars) || !bars.length) return this.getPreloadedBars(key);
    const merged = new Map((this.preloadCache.get(key)?.bars || []).map(bar => [bar.time, { ...bar }]));
    for (const bar of bars) merged.set(bar.time, { ...bar });
    const stored = [...merged.values()]
      .sort((a, b) => a.time - b.time)
      .slice(-PRELOADED_HISTORY_LIMIT);
    this.preloadCache.delete(key);
    this.preloadCache.set(key, { bars: stored, updatedAt: Date.now() });
    while (this.preloadCache.size > PRELOADED_HISTORY_SERIES_LIMIT) {
      this.preloadCache.delete(this.preloadCache.keys().next().value);
    }
    return stored;
  }

  async preloadBars(request) {
    const key = request.symbol + "|" + request.timeframe;
    const countBack = Math.min(PRELOADED_HISTORY_LIMIT, Math.max(1, Number(request.countBack) || PRELOADED_HISTORY_LIMIT));
    const cached = this.getPreloadedBars(key);
    if (cached.length >= countBack) return cached.slice(-countBack);
    return this.getBars({ ...request, countBack, preload: true });
  }

  getHistoryInfo(symbol, timeframe) {
    const key = symbol + "|" + timeframe;
    const state = this.historyState.get(key);
    if (!state) {
      return {
        symbol, timeframe, loadedCandles: 0,
        maximumCandles: MAX_RETAINED_CANDLES,
        earliestTime: null, earliestDate: null,
        exhausted: false, capped: false, batches: 0
      };
    }
    return {
      symbol, timeframe,
      ...state,
      maximumCandles: MAX_RETAINED_CANDLES,
      earliestDate: state.earliestTime === null ? null : new Date(state.earliestTime).toISOString()
    };
  }

  publishHistoryInfo(symbol, timeframe, state) {
    const key = symbol + "|" + timeframe;
    this.historyState.delete(key);
    this.historyState.set(key, state);
    // This event is intentionally informational: the chart remains responsible
    // for its own history UI, while the host can display earliest-date metadata.
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent("overdesk:history-status", {
        detail: this.getHistoryInfo(symbol, timeframe)
      }));
    }
  }

  async fetchSourceHistory(symbol, granularity, sourceCount, before, signal) {
    const unique = new Map();
    let cursor = before;
    let exhausted = false;
    let batches = 0;

    while (unique.size < sourceCount) {
      if (signal?.aborted) return { candles: [], exhausted: false, batches };
      const limit = Math.min(HISTORY_BATCH_SIZE, sourceCount - unique.size);
      const response = await this.socket.history(symbol, granularity, limit, cursor, signal);
      batches += 1;
      const received = (response.candles || [])
        .filter(candle => Number.isFinite(Number(candle.epoch)))
        .sort((a, b) => Number(a.epoch) - Number(b.epoch));

      if (!received.length) {
        exhausted = true;
        break;
      }

      let added = 0;
      for (const candle of received) {
        const epoch = Number(candle.epoch);
        const time = epoch * 1000;
        if (Number.isFinite(cursor) && time >= cursor) continue;
        if (!unique.has(epoch)) added += 1;
        unique.set(epoch, candle);
      }

      if (!added) {
        exhausted = true;
        break;
      }

      const oldestEpoch = Number(received[0].epoch);
      const nextCursor = oldestEpoch * 1000;
      if (Number.isFinite(cursor) && nextCursor >= cursor) {
        exhausted = true;
        break;
      }
      if (received.length < limit) {
        exhausted = true;
        break;
      }
      cursor = nextCursor;
    }

    return {
      candles: [...unique.values()].sort((a, b) => Number(a.epoch) - Number(b.epoch)),
      exhausted,
      batches
    };
  }

  subscribeQuotes(symbols, onQuotes) {
    const uniqueSymbols = [...new Set((symbols || []).filter(symbol => typeof symbol === "string" && symbol.trim()))];
    let stopped = false;
    const stops = new Map();

    const start = () => {
      if (stopped || this.socket.connectionState !== "connected") return;
      for (const symbol of uniqueSymbols) {
        if (stops.has(symbol)) continue;
        const stop = this.socket.subscribeTicks(symbol, (tick, error, disconnected = false) => {
          if (stopped) return;
          if (disconnected) {
            stops.delete(symbol);
            return;
          }
          if (error || !tick) return;
          const last = Number(tick.quote);
          const epoch = Number(tick.epoch);
          if (!Number.isFinite(last)) return;
          const quote = { symbol, last };
          if (Number.isFinite(epoch)) quote.time = epoch * 1000;
          try { onQuotes([quote]); } catch {}
        });
        stops.set(symbol, stop);
      }
    };

    const unlisten = this.socket.addStateListener(state => {
      if (state === "disconnected") {
        for (const stop of stops.values()) stop();
        stops.clear();
      } else if (state === "connected") {
        start();
      }
    });
    start();

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      unlisten();
      for (const stop of stops.values()) stop();
      stops.clear();
      this.liveStops.delete(cleanup);
    };
    this.liveStops.add(cleanup);
    return cleanup;
  }

  async getBars(request) {
    const seconds = timeframeSeconds(request.timeframe);
    if (!seconds) throw new Error("Enter a valid timeframe such as 20m, 45m or 3h.");

    const cacheKey = request.symbol + "|" + request.timeframe;
    const previousState = this.historyState.get(cacheKey) || {
      loadedCandles: 0, earliestTime: null, exhausted: false, capped: false, batches: 0
    };

    // Older-history paging is bounded independently for each symbol/timeframe.
    // Once the source is exhausted or 400,000 chart candles are retained, no
    // further Deriv requests are made for that series.
    if (request.before && (previousState.exhausted || previousState.capped
      || previousState.loadedCandles >= MAX_RETAINED_CANDLES)) {
      const cappedState = {
        ...previousState,
        capped: previousState.capped || previousState.loadedCandles >= MAX_RETAINED_CANDLES
      };
      this.publishHistoryInfo(request.symbol, request.timeframe, cappedState);
      return [];
    }

    if (request.signal?.aborted) return [];

    // On a fresh chart load, the chart library may ask for only a few
    // hundred bars. Enforce the 5,000 target-candle baseline for that first
    // request; older-history pages and bounded favourite preloads keep their
    // own explicit request sizes.
    const chartRequestedCount = Math.max(1, Number(request.countBack) || 500);
    const rawRequestedCount = request.before || request.preload
      ? chartRequestedCount
      : Math.max(5000, chartRequestedCount);
    const remainingCapacity = request.before
      ? Math.max(0, MAX_RETAINED_CANDLES - previousState.loadedCandles)
      : MAX_RETAINED_CANDLES;
    const requestedCount = Math.min(rawRequestedCount, remainingCapacity);
    if (requestedCount <= 0) {
      this.publishHistoryInfo(request.symbol, request.timeframe, {
        ...previousState, capped: true
      });
      return [];
    }

    // A preloaded window is a complete answer only when it covers the
    // requested count. A shorter preload must not masquerade as full history:
    // historical viewport restoration may need several thousand older bars.
    // Keep a partial preload as an offline fallback if the socket cannot reconnect.
    let preloadedFallback = [];
    if (!request.before && !request.preload) {
      const preloaded = this.getPreloadedBars(cacheKey);
      if (preloaded.length >= requestedCount) {
        this.rememberBars(cacheKey, preloaded);
        return preloaded.slice(-requestedCount);
      }
      preloadedFallback = preloaded;
    }

    try {
      await this.socket.connect();
    } catch (error) {
      if (preloadedFallback.length) {
        this.rememberBars(cacheKey, preloadedFallback);
        return preloadedFallback.slice(-requestedCount);
      }
      throw error;
    }
    if (request.signal?.aborted) return [];

    const cached = request.before ? [] : this.getCachedBars(cacheKey);

    // The 30-candle cache only serves small recent-window refreshes. All
    // initial loads and older-history pages are fetched from Deriv.
    const useIncremental = cached.length >= Math.min(requestedCount, HISTORY_CACHE_LIMIT)
      && requestedCount <= HISTORY_CACHE_LIMIT
      && !request.before;

    const calendarFrame = request.timeframe === "1w" || request.timeframe === "1M";
    const sourceSeconds = calendarFrame ? 86400 : sourceGranularity(seconds);
    const multiplier = calendarFrame
      ? (request.timeframe === "1w" ? 7 : 31)
      : Math.max(1, Math.ceil(seconds / sourceSeconds));
    const incrementalStart = useIncremental
      ? Math.floor(cached[cached.length - 1].time / 1000)
      : undefined;

    let candles = [];
    let exhausted = false;
    let batches = 0;
    if (useIncremental) {
      // Preserve the existing incremental refresh behaviour: one bounded
      // request updates the cached tail without reloading the series.
      const response = await this.socket.history(
        request.symbol, sourceSeconds, MAX_HISTORY_PER_REQUEST,
        undefined, request.signal, incrementalStart
      );
      candles = response.candles || [];
      batches = 1;
    } else {
      // Deriv caps a single ticks_history request at 5,000 source candles.
      // Aggregate larger chart windows by walking backwards in sequential,
      // non-overlapping batches until enough target candles are available.
      const sourceCount = requestedCount * multiplier;
      const result = await this.fetchSourceHistory(
        request.symbol, sourceSeconds, sourceCount, request.before, request.signal
      );
      candles = result.candles;
      exhausted = result.exhausted;
      batches = result.batches;
    }
    if (request.signal?.aborted) return [];

    let bars = candles.map(candle => ({
      time: Number(candle.epoch) * 1000,
      open: Number(candle.open),
      high: Number(candle.high),
      low: Number(candle.low),
      close: Number(candle.close),
      volume: Number(candle.volume || 0)
    })).filter(bar =>
      Number.isFinite(bar.time) && Number.isFinite(bar.open) &&
      Number.isFinite(bar.high) && Number.isFinite(bar.low) &&
      Number.isFinite(bar.close)
    ).sort((a, b) => a.time - b.time);

    if (calendarFrame) {
      const buckets = new Map();
      for (const bar of bars) {
        const date = new Date(bar.time);
        let start;
        if (request.timeframe === "1w") {
          const day = (date.getUTCDay() + 6) % 7;
          start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day);
        } else {
          start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
        }
        const existing = buckets.get(start);
        if (!existing) buckets.set(start, { ...bar, time: start });
        else {
          existing.high = Math.max(existing.high, bar.high);
          existing.low = Math.min(existing.low, bar.low);
          existing.close = bar.close;
          existing.volume += bar.volume;
        }
      }
      bars = [...buckets.values()].sort((a, b) => a.time - b.time);
    } else if (sourceSeconds !== seconds) {
      bars = aggregateCandles(bars, seconds);
    }

    if (request.before) bars = bars.filter(bar => bar.time < request.before);
    bars = bars.slice(-requestedCount);

    if (request.before) {
      const loadedCandles = Math.min(
        MAX_RETAINED_CANDLES,
        previousState.loadedCandles + bars.length
      );
      const earliestTime = bars.length
        ? bars[0].time
        : previousState.earliestTime;
      this.publishHistoryInfo(request.symbol, request.timeframe, {
        loadedCandles,
        earliestTime,
        exhausted: previousState.exhausted || exhausted || bars.length === 0,
        capped: loadedCandles >= MAX_RETAINED_CANDLES,
        batches: previousState.batches + batches
      });
      return bars;
    }

    if (request.preload) this.rememberPreloadedBars(cacheKey, bars);
    const stored = this.rememberBars(cacheKey, bars);
    const loadedCandles = Math.max(previousState.loadedCandles, bars.length);
    const earliestTime = previousState.earliestTime === null
      ? (bars[0]?.time ?? null)
      : Math.min(previousState.earliestTime, bars[0]?.time ?? previousState.earliestTime);
    this.publishHistoryInfo(request.symbol, request.timeframe, {
      loadedCandles,
      earliestTime,
      exhausted: previousState.exhausted || exhausted,
      capped: loadedCandles >= MAX_RETAINED_CANDLES,
      batches: previousState.batches + batches
    });

    // When incremental history returns no new candles, the recent cache is
    // still the correct response for the requested recent window.
    return useIncremental ? stored.slice(-requestedCount) : bars;
  }

  subscribeBars(request, subscriber) {
    const seconds = timeframeSeconds(request.timeframe);
    if (!seconds) {
      subscriber.error("Enter a valid timeframe such as 20m, 45m or 3h.");
      return () => {};
    }
    const key = request.symbol + "|" + request.timeframe;
    let current = this.latestBars.get(key) || null;
    let stopped = false;
    // The TradeCanvas feed adapter otherwise assumes a feed is connected as
    // soon as subscribeBars returns. Stay in Connecting until Deriv sends a
    // real tick, so the status bar cannot claim Live on an empty subscription.
    subscriber.connection("connecting");
    const stop = this.socket.subscribeTicks(request.symbol, (tick, error, disconnected = false) => {
      if (stopped) return;
      if (error) {
        if (disconnected) {
          subscriber.connection("disconnected");
        } else {
          subscriber.connection("error");
          subscriber.error(error.message);
        }
        return;
      }
      if (!tick) return;
      const epoch = Number(tick.epoch);
      const price = Number(tick.quote);
      if (!Number.isFinite(epoch) || !Number.isFinite(price)) return;

      // UTC day boundaries are 01:00 in Lagos (WAT), matching the requested
      // 01:00–01:00 daily session without shifting Deriv's native daily candles.
      let bucket;
      if (request.timeframe === "1w" || request.timeframe === "1M") {
        const date = new Date(epoch * 1000);
        if (request.timeframe === "1w") {
          const day = (date.getUTCDay() + 6) % 7;
          bucket = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - day);
        } else {
          bucket = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
        }
      } else {
        bucket = Math.floor(epoch / seconds) * seconds * 1000;
      }
      if (!current || bucket > current.time) {
        if (current) subscriber.bar(current, true);
        current = { time: bucket, open: price, high: price, low: price, close: price, volume: 0 };
      } else if (bucket === current.time) {
        current = {
          ...current,
          high: Math.max(current.high, price),
          low: Math.min(current.low, price),
          close: price
        };
      } else {
        return;
      }
      this.latestBars.set(key, current);
      this.rememberBars(key, [current]);
      subscriber.bar(current, false);
      subscriber.connection("connected");
    });
    this.liveStops.add(stop);
    return () => {
      stopped = true;
      stop();
      this.liveStops.delete(stop);
    };
  }

  destroy() {
    for (const stop of this.liveStops) stop();
    this.liveStops.clear();
  }
}

export { TIMEFRAMES, WAT };
