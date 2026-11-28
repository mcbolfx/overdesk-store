import { ChartWidget } from "https://esm.sh/@tradecanvas/chart@3.0.0/widget";
import { DerivSocket, DerivFeed, WAT } from "./deriv-feed.js";

const $ = selector => document.querySelector(selector);
const welcome = $("#welcome-panel");
const chartShell = $("#chart-shell");
const dialog = $("#connection-dialog");
const appIdInput = $("#app-id");
const errorBox = $("#dialog-error");
const dot = $("#connection-dot");
const connectionLabel = $("#connection-label");
let socket = null;
let widget = null;
let feed = null;
let connecting = false;

function setConnection(online, label) {
  dot.classList.toggle("online", online);
  connectionLabel.textContent = label;
}
function openDialog() {
  errorBox.textContent = "";
  appIdInput.value = localStorage.getItem("overdesk.deriv.appId") || "";
  if (!dialog.open) dialog.showModal();
}
async function startConnection(appId) {
  if (connecting) return;
  connecting = true;
  errorBox.textContent = "";
  setConnection(false, "Connecting…");
  $("#save-app-id").disabled = true;
  const nextSocket = new DerivSocket(appId);
  try {
    await nextSocket.connect();
    const active = await nextSocket.activeSymbols();
    if (!active.length) throw new Error("Deriv returned no active markets.");
    if (widget) { widget.destroy(); widget = null; }
    if (feed) feed.destroy();
    if (socket) socket.close();
    socket = nextSocket;
    feed = new DerivFeed(socket, active);
    localStorage.setItem("overdesk.deriv.appId", appId);
    welcome.classList.add("hidden");
    chartShell.classList.remove("hidden");
    const preferred = active.find(s => s.symbol === "1HZ100V") || active.find(s => s.symbol === "R_100") || active[0];
    const catalog = active.map(s => ({ symbol: s.symbol, description: s.display_name || s.symbol, exchange: "Deriv", type: s.market || "index" }));
    widget = new ChartWidget($("#chart-container"), {
      symbol: preferred.symbol,
      timeframe: "5m",
      theme: "dark",
      ui: "terminal",
      feed,
      symbols: catalog,
      timeframes: ["1m","5m","15m","30m","1h","2h","4h","1d"],
      customTimeframes: false,
      historyLimit: 500,
      historyPageSize: 500,
      watchlist: { persist: true, sparkline: true },
      layouts: true,
      indicatorTemplates: true,
      drawingTools: true,
      settings: true,
      statusBar: true,
      fullscreen: true,
      trading: false,
      symbolInfo: true,
      navigation: true,
      chartOptions: { timeZone: WAT, chartType: "candlestick" }
    });
    setConnection(true, "Deriv connected");
    dialog.close();
  } catch (error) {
    nextSocket.close();
    setConnection(false, "Connection failed");
    errorBox.textContent = error?.message || "Unable to connect to Deriv.";
  } finally {
    $("#save-app-id").disabled = false;
    connecting = false;
  }
}

$("#connect-button").addEventListener("click", openDialog);
$("#settings-button").addEventListener("click", openDialog);
$("#connection-form").addEventListener("submit", event => {
  event.preventDefault();
  const appId = appIdInput.value.trim();
  if (!/^\d{1,12}$/.test(appId)) { errorBox.textContent = "Enter a valid numeric Deriv App ID."; return; }
  startConnection(appId);
});
const savedId = localStorage.getItem("overdesk.deriv.appId");
if (savedId) startConnection(savedId);
