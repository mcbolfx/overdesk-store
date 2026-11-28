import { ChartWidget } from "@tradecanvas/chart/widget";
import { DerivSocket, DerivFeed, WAT } from "./deriv-feed.js";

const $ = selector => document.querySelector(selector);
const dot = $("#connection-dot");
const connectionLabel = $("#connection-label");
const connectionMessage = $("#connection-message");
const chartHost = $("#chart-container");
const dial = $("#timeframe-dial");
let socket = null;
let widget = null;
let feed = null;
let connecting = false;
let activeSymbols = [];
let dark = localStorage.getItem("overdesk-market-theme") !== "light";

const TIMEFRAMES = [
  ["1m","1 minute"],["2m","2 minutes"],["3m","3 minutes"],["5m","5 minutes"],
  ["10m","10 minutes"],["15m","15 minutes"],["20m","20 minutes"],["30m","30 minutes"],
  ["1h","1 hour"],["2h","2 hours"],["4h","4 hours"],["6h","6 hours"],
  ["8h","8 hours"],["1d","1 day"],["1w","1 week"],["1M","1 month"]
];

function setConnection(online, label) {
  dot.classList.toggle("online", online);
  connectionLabel.textContent = label;
}
function setTheme() {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  localStorage.setItem("overdesk-market-theme", dark ? "dark" : "light");
  $("#theme-button").textContent = dark ? "☼" : "◐";
  if (widget) widget.setUI(dark ? "terminal" : "print");
}
function closeDial() {
  dial.hidden = true;
  dial.replaceChildren();
}
function openDial(x, y) {
  closeDial();
  const rect = chartHost.getBoundingClientRect();
  const shellRect = $("#chart-shell").getBoundingClientRect();
  const cx = Math.max(145, Math.min(rect.width - 145, x - rect.left));
  const cy = Math.max(145, Math.min(rect.height - 145, y - rect.top));
  dial.style.left = (cx + rect.left - shellRect.left) + "px";
  dial.style.top = (cy + rect.top - shellRect.top) + "px";
  const radius = 112;
  const count = TIMEFRAMES.length;
  TIMEFRAMES.forEach(([value, label], index) => {
    const angle = (index / count) * Math.PI * 2 - Math.PI / 2;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "dial-item";
    button.textContent = value;
    button.title = label;
    button.style.left = (Math.cos(angle) * radius) + "px";
    button.style.top = (Math.sin(angle) * radius) + "px";
    button.addEventListener("click", async event => {
      event.stopPropagation();
      if (widget) await widget.setTimeframe(value);
      closeDial();
    });
    dial.append(button);
  });
  const centre = document.createElement("span");
  centre.className = "dial-centre";
  centre.textContent = "TIME";
  dial.append(centre);
  dial.hidden = false;
}
async function startConnection() {
  if (connecting) return;
  connecting = true;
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
    activeSymbols = active;
    feed = new DerivFeed(socket, active);
    const preferred = active.find(item => item.symbol === "1HZ100V")
      || active.find(item => item.symbol === "R_100") || active[0];
    const catalog = active.map(item => ({
      symbol: item.symbol,
      description: item.display_name || item.symbol,
      exchange: "Deriv",
      type: item.market_display_name || "index"
    }));
    widget = new ChartWidget(chartHost, {
      symbol: preferred.symbol,
      timeframe: "5m",
      theme: dark ? "dark" : "light",
      ui: dark ? "terminal" : "print",
      feed,
      symbols: catalog,
      timeframes: TIMEFRAMES.map(item => item[0]),
      customTimeframes: true,
      historyLimit: 500,
      historyPageSize: 1000,
      watchlist: {
        persist: true,
        sparkline: false,
        lists: [{ id: "marketdesk-watchlist", name: "Watchlist", symbols: [] }]
      },
      layouts: true,
      indicatorTemplates: true,
      drawingTools: true,
      drawingFavorites: [
        "trendLine","horizontalLine","horizontalRay","verticalLine",
        "fibRetracement","rectangle","brush","text","arrow","measure"
      ],
      settings: true,
      statusBar: true,
      fullscreen: true,
      trading: false,
      chartOptions: { timeZone: WAT },
      onReady: (_chart, readyWidget) => {
        readyWidget.openPanel("watchlist");
        // Show the floating favourites dock on first load, matching Marketdesk's starred-tools dock.
        queueMicrotask(() => {
          const bar = chartHost.querySelector(".tcw-favorites-bar");
          if (bar?.hidden) chartHost.querySelector('.tcw-sidebar [data-role="favoritesBar"]')?.click();
        });
      }
    });
    setConnection(true, "Deriv connected");
  } catch (error) {
    nextSocket.close();
    setConnection(false, "Connection failed");
    connectionMessage.textContent = error?.message || "Unable to connect to Deriv.";
  } finally {
    connecting = false;
  }
}

let lastTouchTap = null;
chartHost.addEventListener("pointerup", event => {
  if (event.pointerType !== "touch" || event.defaultPrevented) return;
  // A tap on a toolbar, watchlist or other control must keep its normal action.
  if (event.target.closest("button, input, select, textarea, [role='button'], .tcw-toolbar, .tcw-sidebar, .tcw-favorites-bar, .tcw-watchlist")) {
    lastTouchTap = null;
    return;
  }
  const now = Date.now();
  const previous = lastTouchTap;
  if (previous && now - previous.time <= 360 &&
      Math.hypot(event.clientX - previous.x, event.clientY - previous.y) <= 28) {
    lastTouchTap = null;
    openDial(event.clientX, event.clientY);
    return;
  }
  lastTouchTap = { time: now, x: event.clientX, y: event.clientY };
});

chartHost.addEventListener("dblclick", event => {
  event.preventDefault();
  event.stopPropagation();
  openDial(event.clientX, event.clientY);
}, true);
chartHost.addEventListener("click", event => {
  if (!dial.hidden && !event.target.closest(".timeframe-dial")) closeDial();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeDial();
});
$("#theme-button").addEventListener("click", () => {
  dark = !dark;
  setTheme();
});
$("#settings-button").addEventListener("click", startConnection);
document.addEventListener("pointerdown", event => {
  if (!dial.hidden && !dial.contains(event.target) && !chartHost.contains(event.target)) closeDial();
});
setTheme();
startConnection();
