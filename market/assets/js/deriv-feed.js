const WS_BASE = "wss://ws.derivws.com/websockets/v3?app_id=";
const TIMEFRAMES = { "1m":60, "5m":300, "15m":900, "30m":1800, "1h":3600, "2h":7200, "4h":14400, "1d":86400 };
const WAT = "Africa/Lagos";

export class DerivSocket {
  constructor(appId) {
    this.appId = String(appId).trim();
    this.ws = null;
    this.pending = new Map();
    this.subscriptions = new Map();
    this.nextId = 1;
    this.keepalive = null;
  }
  connect() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(WS_BASE + encodeURIComponent(this.appId));
      this.ws = ws;
      const timeout = setTimeout(() => reject(new Error("Deriv connection timed out.")), 12000);
      ws.onopen = () => {
        clearTimeout(timeout);
        this.keepalive = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 })); }, 45000);
        resolve();
      };
      ws.onerror = () => { clearTimeout(timeout); reject(new Error("Could not connect to Deriv. Check your App ID and network.")); };
      ws.onmessage = event => {
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        this.handleMessage(data);
      };
      ws.onclose = () => {
        clearInterval(this.keepalive);
        this.keepalive = null;
        for (const item of this.pending.values()) item.reject(new Error("Deriv connection closed."));
        this.pending.clear();
        for (const item of this.subscriptions.values()) item.onDisconnect?.();
        this.subscriptions.clear();
      };
    });
  }
  handleMessage(data) {
    if (data.error) {
      const error = new Error(data.error.message || "Deriv API error");
      if (data.req_id && this.pending.has(data.req_id)) {
        this.pending.get(data.req_id).reject(error);
        this.pending.delete(data.req_id);
      }
      return;
    }
    if (data.req_id && this.pending.has(data.req_id)) {
      const pending = this.pending.get(data.req_id);
      this.pending.delete(data.req_id);
      pending.resolve(data);
      const subId = data.subscription?.id;
      if (subId && pending.onSubscription) {
        this.subscriptions.set(subId, pending.onSubscription);
        pending.onSubscription(data);
      }
      return;
    }
    const subId = data.subscription?.id;
    if (subId && this.subscriptions.has(subId)) this.subscriptions.get(subId)(data);
  }
  request(payload, onSubscription) {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Deriv is not connected."));
    const req_id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(req_id, { resolve, reject, onSubscription });
      this.ws.send(JSON.stringify({ ...payload, req_id }));
      setTimeout(() => {
        if (this.pending.has(req_id)) {
          this.pending.delete(req_id);
          reject(new Error("Deriv request timed out."));
        }
      }, 18000);
    });
  }
  async activeSymbols() {
    const response = await this.request({ active_symbols: "brief" });
    return response.active_symbols || [];
  }
  async history(symbol, granularity, count, before) {
    const payload = { ticks_history: symbol, style: "candles", granularity, count: Math.min(Math.max(count, 1), 5000), end: before ? String(Math.floor(before) - 1) : "latest" };
    return this.request(payload);
  }
  subscribeTicks(symbol, callback) {
    let subId = null;
    let cancelled = false;
    this.request({ ticks: symbol, subscribe: 1 }, data => {
      subId = data.subscription?.id || subId;
      if (cancelled) {
        if (subId) this.request({ forget: subId }).catch(() => {});
        return;
      }
      if (data.tick) callback(data.tick);
    }).catch(error => { if (!cancelled) callback(null, error); });
    return () => {
      cancelled = true;
      if (subId && this.ws?.readyState === WebSocket.OPEN) {
        this.request({ forget: subId }).catch(() => {});
        this.subscriptions.delete(subId);
      }
    };
  }
  close() {
    clearInterval(this.keepalive);
    if (this.ws && this.ws.readyState < WebSocket.CLOSING) this.ws.close();
  }
}

const digitsFor = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 2;
  return Math.max(0, Math.min(8, Math.ceil(-Math.log10(Math.abs(n))) + 1));
};

export class DerivFeed {
  constructor(socket, symbols) {
    this.name = "Deriv public market data";
    this.socket = socket;
    this.symbols = symbols;
    this.latestBars = new Map();
    this.liveStops = new Set();
    this.supportedTimeframes = Object.keys(TIMEFRAMES);
    this.pagesBack = true;
  }
  symbolInfo(symbol) {
    const item = this.symbols.find(s => s.symbol === symbol);
    if (!item) return { symbol, description: symbol, exchange: "Deriv", type: "synthetic", timeZone: WAT };
    const market = String(item.market_display_name || item.market || "Deriv");
    return {
      symbol: item.symbol,
      description: item.display_name || item.symbol,
      exchange: "Deriv",
      type: /forex/i.test(market) ? "forex" : /commodity/i.test(market) ? "commodity" : /stock/i.test(market) ? "stock" : "index",
      pricePrecision: digitsFor(item.pip),
      minTick: Number(item.pip) || undefined,
      timeZone: WAT
    };
  }
  async resolveSymbol(symbol) { return this.symbolInfo(symbol); }
  async searchSymbols(query, options = {}) {
    const q = query.trim().toLowerCase();
    const list = q ? this.symbols.filter(s => [s.symbol,s.display_name,s.market_display_name,s.submarket_display_name].some(v => String(v || "").toLowerCase().includes(q))) : this.symbols;
    return list.slice(0, options.limit || 50).map(s => this.symbolInfo(s.symbol));
  }
  async getBars(request) {
    const seconds = TIMEFRAMES[request.timeframe];
    if (!seconds) throw new Error("This timeframe is not supported by the Deriv feed yet.");
    const response = await this.socket.history(request.symbol, seconds, request.countBack, request.before);
    if (response.error) throw new Error(response.error.message);
    const bars = (response.candles || []).map(c => ({
      time: Number(c.epoch) * 1000,
      open: Number(c.open), high: Number(c.high), low: Number(c.low), close: Number(c.close),
      volume: Number(c.volume || 0)
    })).filter(b => Number.isFinite(b.time) && Number.isFinite(b.close)).sort((a,b) => a.time-b.time);
    if (bars.length) this.latestBars.set(request.symbol + "|" + request.timeframe, bars[bars.length - 1]);
    return bars;
  }
  subscribeBars(request, subscriber) {
    const seconds = TIMEFRAMES[request.timeframe];
    if (!seconds) { subscriber.error("Unsupported timeframe."); return () => {}; }
    const key = request.symbol + "|" + request.timeframe;
    let current = this.latestBars.get(key) || null;
    let stopped = false;
    const stop = this.socket.subscribeTicks(request.symbol, (tick, error) => {
      if (stopped) return;
      if (error) { subscriber.connection("error"); subscriber.error(error.message); return; }
      if (!tick) return;
      const epoch = Number(tick.epoch);
      const price = Number(tick.quote);
      if (!Number.isFinite(epoch) || !Number.isFinite(price)) return;
      const bucket = Math.floor(epoch / seconds) * seconds * 1000;
      if (!current || bucket > current.time) {
        if (current) subscriber.bar(current, true);
        current = { time: bucket, open: price, high: price, low: price, close: price, volume: 0 };
      } else if (bucket === current.time) {
        current = { ...current, high: Math.max(current.high, price), low: Math.min(current.low, price), close: price };
      } else {
        return;
      }
      this.latestBars.set(key, current);
      subscriber.bar(current, false);
      subscriber.connection("connected");
    });
    this.liveStops.add(stop);
    return () => { stopped = true; stop(); this.liveStops.delete(stop); };
  }
  destroy() { for (const stop of this.liveStops) stop(); this.liveStops.clear(); }
}

export { TIMEFRAMES, WAT };
