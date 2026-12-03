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
  globalThis.WebSocket = MockWebSocket;
});

afterEach(() => {
  for (const ws of MockWebSocket.instances) ws.close();
  globalThis.WebSocket = originalWebSocket;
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
