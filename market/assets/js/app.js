import { ChartWidget } from "./tradecanvas.js";
import { DerivSocket, DerivFeed, WAT } from "./deriv-feed.js";

const $ = selector => document.querySelector(selector);
const welcome = $("#welcome-panel");
const chartShell = $("#chart-shell");
const dot = $("#connection-dot");
const connectionLabel = $("#connection-label");
const connectionMessage = $("#connection-message");
const connectButton = $("#connect-button");
let socket = null;
let widget = null;
let feed = null;
let connecting = false;

function setConnection(online, label) {
  dot.classList.toggle("online", online);
  connectionLabel.textContent = label;
}

async function startConnection() {
  if (connecting) return;
  connecting = true;
  connectButton.disabled = true;
  connectionMessage.textContent = "";
  setConnection(false, "Connecting to Deriv…");
  const nextSocket = new DerivSocket();

  try {
    await nextSocket.connect();
    const active = await nextSocket.activeSymbols();
    if (!active.length) throw new Error("Deriv returned no active markets.");

    if (widget) { widget.destroy(); widget = null; }
    if (feed) { feed.destroy(); feed = null; }
    if (socket) socket.close();

    socket = nextSocket;
    feed = new DerivFeed(socket, active);
    const preferred = active.find(item => item.symbol === "1HZ100V")
      || active.find(item => item.symbol === "R_100")
      || active[0];
    const catalog = active.map(item => ({
      symbol: item.symbol,
      description: item.display_name || item.symbol,
      exchange: "Deriv",
      type: item.market_display_name || "index"
    }));

    welcome.classList.add("hidden");
    chartShell.classList.remove("hidden");
    widget = new ChartWidget($("#chart-container"), {
      symbol: preferred.symbol,
      timeframe: "5m",
      theme: "dark",
      ui: "terminal",
      feed,
      symbols: catalog,
      timeframes: ["1m", "5m", "15m", "30m", "1h", "2h", "4h", "1d"],
      customTimeframes: true,
      historyLimit: 500,
      historyPageSize: 1000,
      watchlist: { persist: true, sparkline: false, quotes: false },
      layouts: true,
      indicatorTemplates: true,
      drawingTools: true,
      settings: true,
      statusBar: true,
      fullscreen: true,
      trading: false
    });
    widget.getChart().setTimeZone(WAT);
    setConnection(true, "Deriv connected");
  } catch (error) {
    nextSocket.close();
    setConnection(false, "Connection failed");
    connectionMessage.textContent = error?.message || "Unable to connect to Deriv.";
    welcome.classList.remove("hidden");
    chartShell.classList.add("hidden");
  } finally {
    connectButton.disabled = false;
    connecting = false;
  }
}

connectButton.addEventListener("click", startConnection);
$("#settings-button").addEventListener("click", () => {
  if (widget) {
    widget.destroy();
    widget = null;
  }
  if (feed) {
    feed.destroy();
    feed = null;
  }
  if (socket) {
    socket.close();
    socket = null;
  }
  chartShell.classList.add("hidden");
  welcome.classList.remove("hidden");
  startConnection();
});

// Connect on first visit. The page is public and needs no user credentials.
startConnection();
