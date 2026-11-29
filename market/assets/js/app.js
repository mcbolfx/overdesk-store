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
let mobileQuoteStop = null;
let mobileQuoteSymbol = null;
let mobileDayBaseline = null;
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
  const themeButton = $("#theme-button");
  themeButton.innerHTML = dark
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 15.2A8.5 8.5 0 0 1 8.8 3.8 8.7 8.7 0 1 0 20.2 15.2Z"/></svg>';
  themeButton.title = dark ? "Switch to light theme" : "Switch to dark theme";
  themeButton.setAttribute("aria-label", themeButton.title);
  themeButton.setAttribute("aria-pressed", String(dark));
  const theme = dark ? "dark" : "light";
  chartHost.dataset.theme = theme;
  chartHost.style.colorScheme = theme;
  if (widget) {
    widget.setTheme(theme);
    // TradeCanvas versions may theme the plot canvas without updating every surrounding
    // control. Mirror the selected theme onto the widget root so all UI inherits it.
    const root = chartHost.querySelector(".tcw-root");
    if (root) {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
  }
}

// Keep newly-created TradeCanvas panels, toolbars and popovers on the same page theme.
const chartThemeObserver = new MutationObserver(() => {
  const root = chartHost.querySelector(".tcw-root");
  const theme = dark ? "dark" : "light";
  if (root && root.dataset.theme !== theme) {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    widget?.setTheme(theme);
  }
});
chartThemeObserver.observe(chartHost, { childList: true, subtree: true });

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

function updateMobilePair(symbol, timeframe) {
  const nav = document.querySelector(".mobile-market-nav");
  if (!nav || !widget) return;
  const current = symbol || widget.getSymbol();
  const market = activeSymbols.find(item => item.symbol === current);
  const shortName = current.replace(/[^a-zA-Z0-9]/g, "").slice(0, 5).toUpperCase() || "—";
  nav.querySelector(".pair-logo").textContent = shortName.slice(0, 2);
  nav.querySelector(".pair-symbol").textContent = current;
  nav.querySelector(".pair-timeframe").textContent = timeframe || widget.getTimeframe() || "5m";
  nav.querySelector(".pair-market").textContent = market?.market_display_name || market?.display_name || "Deriv";
}

function formatMobilePrice(value, symbol) {
  const item = activeSymbols.find(entry => entry.symbol === symbol);
  const pip = Number(item?.pip);
  const digits = Number.isFinite(pip) && pip > 0 ? Math.max(0, Math.min(8, Math.ceil(-Math.log10(pip)))) : 2;
  return Number(value).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function renderMobileQuote(symbol, price) {
  const priceEl = $("#mobile-quote-price");
  const percentEl = $("#mobile-quote-percent");
  const changeEl = $("#mobile-quote-change");
  if (!priceEl || !Number.isFinite(Number(price))) return;
  priceEl.textContent = formatMobilePrice(price, symbol);
  if (Number.isFinite(mobileDayBaseline) && mobileDayBaseline !== 0) {
    const change = Number(price) - mobileDayBaseline;
    const percent = change / mobileDayBaseline * 100;
    const positive = change >= 0;
    percentEl.textContent = (positive ? "+" : "") + percent.toFixed(2) + "%";
    changeEl.textContent = "24h " + (positive ? "+" : "") + formatMobilePrice(change, symbol) + " (" + (positive ? "+" : "") + percent.toFixed(2) + "%)";
    percentEl.classList.toggle("is-negative", !positive);
    changeEl.classList.toggle("is-negative", !positive);
  } else {
    percentEl.textContent = "—";
    changeEl.textContent = "24h —";
  }
}
async function watchMobileQuote(symbol) {
  if (!socket || !symbol) return;
  if (mobileQuoteStop) mobileQuoteStop();
  mobileQuoteStop = null;
  mobileQuoteSymbol = symbol;
  mobileDayBaseline = null;
  $("#mobile-quote-symbol").textContent = symbol;
  $("#mobile-quote-price").textContent = "—";
  $("#mobile-quote-percent").textContent = "—";
  $("#mobile-quote-change").textContent = "24h —";
  try {
    const response = await socket.request({ ticks_history: symbol, style: "candles", granularity: 86400, count: 2, end: "latest" });
    if (mobileQuoteSymbol !== symbol) return;
    const candles = response.candles || [];
    if (candles.length >= 2) mobileDayBaseline = Number(candles[candles.length - 2].close);
  } catch { /* live quote remains useful if the daily baseline is unavailable */ }
  if (mobileQuoteSymbol !== symbol) return;
  mobileQuoteStop = socket.subscribeTicks(symbol, tick => {
    if (!tick || mobileQuoteSymbol !== symbol) return;
    const price = Number(tick.quote);
    if (Number.isFinite(price)) renderMobileQuote(symbol, price);
  });
}
function setupMobileChartHeader() {
  const header = $("#mobile-chart-header");
  if (!header || header.dataset.ready === "true") return;
  header.dataset.ready = "true";
  const bookmark = $("#mobile-bookmark");
  const syncBookmark = () => {
    const saved = widget?.getWatchlists?.().some(list => list.symbols?.some(entry => (typeof entry === "string" ? entry : entry.symbol) === widget.getSymbol()));
    bookmark.classList.toggle("is-saved", !!saved);
    bookmark.setAttribute("aria-label", saved ? "Remove from watchlist" : "Add to watchlist");
    bookmark.title = saved ? "Remove from watchlist" : "Add to watchlist";
  };
  bookmark.addEventListener("click", () => {
    if (!widget) return;
    const symbol = widget.getSymbol();
    const saved = widget.getWatchlists?.().some(list => list.symbols?.some(entry => (typeof entry === "string" ? entry : entry.symbol) === symbol));
    if (saved) widget.removeFromWatchlist(symbol);
    else widget.addToWatchlist(symbol);
    syncBookmark();
  });
  $("#mobile-layouts").addEventListener("click", () => chartHost.querySelector('[data-role="layouts"]')?.click());
  $("#mobile-fullscreen").addEventListener("click", () => widget?.toggleFullscreen?.());
  document.addEventListener("click", event => {
    if (event.target.closest(".mobile-chart-header")) syncBookmark();
  });
  header._syncBookmark = syncBookmark;
}
function setupMobileNavigation() {
  const nav = document.querySelector(".mobile-market-nav");
  const timeframeSlot = $("#mobile-timeframes");
  const clockSlot = $("#mobile-clock-slot");
  const askNotice = $("#mobile-ask-notice");
  if (!nav || !timeframeSlot || nav.dataset.ready === "true") return;
  nav.dataset.ready = "true";
  let timeframeGroup = null;

  const isMobile = () => window.matchMedia("(max-width: 700px)").matches;
  const marketFor = symbol => activeSymbols.find(item => item.symbol === symbol);
  const updatePair = (symbol = widget?.getSymbol(), timeframe = widget?.getTimeframe()) => {
    if (!symbol) return;
    const market = marketFor(symbol);
    const shortName = symbol.replace(/[^a-zA-Z0-9]/g, "").slice(0, 5).toUpperCase() || "—";
    const logo = nav.querySelector(".pair-logo");
    const name = nav.querySelector(".pair-symbol");
    const caption = nav.querySelector(".pair-caption");
    logo.textContent = shortName.slice(0, 2);
    name.textContent = symbol;
    const marketLabel = market?.market_display_name || market?.display_name || "Deriv";
    caption.querySelector(".pair-timeframe").textContent = timeframe || "5m";
    caption.querySelector(".pair-market").textContent = marketLabel;
    nav.querySelector(".mobile-current-pair").title = symbol + " · " + marketLabel;
  };
  const placeClock = () => {
    if (!clockSlot) return;
    const clock = clockSlot.querySelector(".tcw-status-clock") || chartHost.querySelector(".tcw-status-clock");
    const destination = isMobile() ? clockSlot : chartHost.querySelector(".tcw-status-right");
    if (clock && destination && clock.parentElement !== destination) destination.append(clock);
  };
  const placeTimeframes = () => {
    if (!timeframeGroup) {
      timeframeGroup = chartHost.querySelector(".tcw-tf-group") || timeframeSlot.querySelector(".tcw-tf-group");
    }
    if (!timeframeGroup) return;
    const destination = isMobile() ? timeframeSlot : chartHost.querySelector(".tcw-toolbar");
    if (destination && timeframeGroup.parentElement !== destination) {
      if (isMobile()) {
        if (clockSlot) timeframeSlot.append(clockSlot);
        timeframeSlot.append($("#mobile-timeframe-menu"));
        timeframeSlot.append(timeframeGroup);
      } else destination.insertBefore(timeframeGroup, destination.children[2] || null);
    }
  };
  const menuButton = $("#mobile-timeframe-menu");
  menuButton?.addEventListener("click", () => chartHost.querySelector('[data-role="timeframes"]')?.click());
  const sync = () => {
    placeTimeframes();
    placeClock();
    updatePair();
  };
  const observer = new MutationObserver(sync);
  observer.observe(chartHost, { childList: true, subtree: true, characterData: true });
  window.addEventListener("resize", sync, { passive: true });
  sync();

  nav.addEventListener("click", event => {
    const button = event.target.closest("[data-mobile-nav]");
    if (!button || !widget) return;
    switch (button.dataset.mobileNav) {
      case "watchlist":
        widget.openPanel("watchlist");
        break;
      case "ask":
        if (askNotice) askNotice.hidden = false;
        break;
      case "chart":
        openPairList();
        break;
      case "indicators":
        chartHost.querySelector('[data-role="indicators"]')?.click();
        break;
      case "more":
        openMoreMenu();
        break;
    }
  });
  askNotice?.querySelector(".mobile-ask-close")?.addEventListener("click", () => { askNotice.hidden = true; });
  askNotice?.addEventListener("click", event => { if (event.target === askNotice) askNotice.hidden = true; });
  updatePair();
}

/* Animated pair picker shared by desktop and mobile. */
function openPairList() {
  if (!widget) return;
  document.querySelector(".market-pair-overlay")?.remove();
  const overlay = document.createElement("div");
  overlay.className = "market-pair-overlay";
  const dialog = document.createElement("section");
  dialog.className = "animated-list animated-list--framed market-pair-dialog";
  dialog.dataset.animated = "";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-label", "Choose market pair");
  const header = document.createElement("header");
  header.className = "market-pair-head";
  const heading = document.createElement("div");
  const title = document.createElement("strong"); title.textContent = "Markets";
  const subtitle = document.createElement("small"); subtitle.textContent = "Choose a pair or star it for quick access";
  heading.append(title, subtitle);
  const closeButton = document.createElement("button");
  closeButton.type = "button"; closeButton.className = "market-pair-close";
  closeButton.setAttribute("aria-label", "Close"); closeButton.textContent = "×";
  header.append(heading, closeButton);
  const searchWrap = document.createElement("label"); searchWrap.className = "market-pair-search";
  const searchIcon = document.createElement("span"); searchIcon.textContent = "⌕";
  const input = document.createElement("input"); input.type = "search";
  input.placeholder = "Search pairs"; input.autocomplete = "off"; input.setAttribute("aria-label", "Search pairs");
  searchWrap.append(searchIcon, input);
  const list = document.createElement("div"); list.className = "animated-list__viewport animated-list__viewport--bare market-pair-list"; list.setAttribute("role", "list");
  dialog.append(header, searchWrap, list); overlay.append(dialog);
  const close = () => overlay.remove();
  closeButton.addEventListener("click", close);
  overlay.addEventListener("click", e => { if (e.target === overlay) close(); });
  overlay.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  const starred = symbol => widget.getWatchlists().some(group => (group.symbols || []).some(entry => (typeof entry === "string" ? entry : entry.symbol) === symbol));
  const render = () => {
    const query = input.value.trim().toLowerCase();
    const rows = activeSymbols.filter(item => [item.symbol,item.display_name,item.market_display_name].join(" ").toLowerCase().includes(query));
    list.replaceChildren();
    if (!rows.length) { const empty = document.createElement("p"); empty.className = "market-pair-empty"; empty.textContent = "No matching markets"; list.append(empty); return; }
    rows.forEach((item,index) => {
      const row = document.createElement("div");
      row.className = "animated-list__item market-pair-item";
      row.dataset.index = String(index);
      row.style.setProperty("--pair-index", String(Math.min(index,18)));
      const isCurrent = item.symbol === widget.getSymbol();
      if (isCurrent) row.dataset.selected = "";
      const lead = document.createElement("span");
      lead.className = "animated-list__lead market-pair-lead";
      lead.textContent = (item.symbol.match(/[A-Za-z0-9]/g) || ["M"]).slice(0,2).join("").toUpperCase();
      const textWrap = document.createElement("span"); textWrap.className = "animated-list__text";
      const title = document.createElement("span"); title.className = "animated-list__title"; title.textContent = item.symbol;
      const description = document.createElement("span"); description.className = "animated-list__description"; description.textContent = item.display_name || item.symbol;
      textWrap.append(title,description);
      const meta = document.createElement("span"); meta.className = "animated-list__meta market-pair-meta"; meta.textContent = item.market_display_name || "Deriv";
      const choose = document.createElement("button"); choose.type = "button"; choose.className = "market-pair-select";
      choose.append(lead,textWrap,meta);
      choose.addEventListener("click", async () => { await widget.setSymbol(item.symbol); close(); });
      const star = document.createElement("button"); star.type = "button"; star.className = "market-pair-star";
      const saved = starred(item.symbol); star.classList.toggle("is-starred",saved);
      star.textContent = saved ? "★" : "☆"; star.title = saved ? "Remove from starred pairs" : "Star pair";
      star.setAttribute("aria-label",star.title);
      star.addEventListener("click", e => { e.stopPropagation(); if (starred(item.symbol)) widget.removeFromWatchlist(item.symbol); else widget.addToWatchlist(item.symbol); render(); });
      row.append(choose,star); list.append(row);
    });
  };
  input.addEventListener("input",render);
  document.body.append(overlay);
  const currentTheme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  overlay.dataset.theme = currentTheme;
  render(); input.focus();
}


function openMoreMenu() {
  if (!widget) return;
  document.querySelector(".mobile-more-overlay")?.remove();
  const overlay=document.createElement("div"); overlay.className="mobile-more-overlay";
  const sheet=document.createElement("section"); sheet.className="mobile-more-sheet";
  sheet.setAttribute("role","dialog"); sheet.setAttribute("aria-modal","true"); sheet.setAttribute("aria-label","More");
  const handle=document.createElement("div"); handle.className="mobile-more-handle";
  const head=document.createElement("header"); head.className="mobile-more-header";
  const title=document.createElement("strong"); title.textContent="More";
  const mark=document.createElement("span"); mark.className="mobile-more-mark"; mark.textContent="●"; head.append(title,mark);
  const content=document.createElement("div"); content.className="mobile-more-content";
  sheet.append(handle,head,content); overlay.append(sheet);
  const icon={"Alerts":"◴","Terminal":"⌘","Chart type":"▥","Chart settings":"⚙","Grid":"▦","Full screen":"⛶","Share":"⇧","Drawing tools":"✎","Indicators":"▥","Objects":"◈","Timezone":"◷","Latency":"∿","Accounts":"▣","Trade settings":"⚙","Trade in the chart toolbar":"↕","Profile":"♙","Settings":"⚙","Subscription":"▣","Notifications":"♧","Bottom bar":"◫"};
  const selectors={"Alerts":['[data-role="alerts"]'],"Terminal":['[data-role="terminal"]'],"Chart type":['[data-role="chartType"]','[data-role="chart-type"]'],"Chart settings":['[data-role="settings"]'],"Grid":['[data-role="grid"]','[data-role="layouts"]'],"Share":['[data-role="share"]'],"Drawing tools":['[data-role="drawingTools"]','[data-role="drawings"]'],"Indicators":['[data-role="indicators"]'],"Objects":['[data-role="objects"]'],"Timezone":['[data-role="timezone"]'],"Latency":['[data-role="latency"]'],"Accounts":['[data-role="accounts"]'],"Trade settings":['[data-role="tradingSettings"]','[data-role="trade-settings"]'],"Profile":['[data-role="profile"]'],"Settings":['[data-role="settings"]'],"Subscription":['[data-role="subscription"]'],"Notifications":['[data-role="notifications"]'],"Bottom bar":['[data-role="bottomBar"]','[data-role="bottom-bar"]']};
  const panels={"Alerts":"alerts","Terminal":"terminal","Chart settings":"settings","Drawing tools":"drawings","Indicators":"indicators","Objects":"objects","Timezone":"timezone","Accounts":"accounts","Trade settings":"trading"};
  const run=name=>{if(name==="Full screen"){widget.toggleFullscreen?.();return;}for(const s of selectors[name]||[]){const el=chartHost.querySelector(s);if(el){el.click();return;}}if(panels[name])widget.openPanel?.(panels[name]);};
  const group=(name,items)=>{const section=document.createElement("section");section.className="mobile-more-group";const h=document.createElement("h3");h.textContent=name;section.append(h);if(items.length){const card=document.createElement("div");card.className="mobile-more-card";items.forEach(name=>{const row=document.createElement("button");row.type="button";row.className="mobile-more-row";const ico=document.createElement("span");ico.className="mobile-more-icon";ico.textContent=icon[name];const label=document.createElement("span");label.className="mobile-more-label";label.textContent=name;row.append(ico,label);if(name==="Trade in the chart toolbar"){const toggle=document.createElement("span");toggle.className="mobile-more-toggle";toggle.textContent="ON";row.append(toggle);row.addEventListener("click",()=>{const el=chartHost.querySelector('[data-role="tradeInToolbar"],[data-role="trade-in-toolbar"]');el?.click();toggle.classList.toggle("is-off");toggle.textContent=toggle.classList.contains("is-off")?"OFF":"ON";});}else{const arrow=document.createElement("span");arrow.className="mobile-more-chevron";arrow.textContent="›";row.append(arrow);row.addEventListener("click",()=>{run(name);overlay.remove();});}card.append(row);});section.append(card);}content.append(section);};
  group("Overlays",[]);
  group("This chart",["Alerts","Terminal","Chart type","Chart settings","Grid","Full screen","Share"]);
  group("Tools",["Drawing tools","Indicators","Objects","Timezone","Latency"]);
  group("Trading",["Accounts","Trade settings","Trade in the chart toolbar"]);
  group("Account",["Profile","Settings","Subscription","Notifications","Bottom bar"]);
  overlay.addEventListener("click",e=>{if(e.target===overlay)overlay.remove();});
  document.addEventListener("keydown",function closeMore(e){if(e.key==="Escape"&&!overlay.isConnected)document.removeEventListener("keydown",closeMore);else if(e.key==="Escape"){overlay.remove();document.removeEventListener("keydown",closeMore);}});
  document.body.append(overlay);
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
    if (mobileQuoteStop) { mobileQuoteStop(); mobileQuoteStop = null; }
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
      // Price alerts ring for up to 10 seconds and expose a Stop alert sound control.
      alertNotifications: { sound: true },
      chartOptions: { timeZone: WAT },
      onSymbolChange: symbol => { updateMobilePair(symbol); watchMobileQuote(symbol); $("#mobile-chart-header")._syncBookmark?.(); },
      onTimeframeChange: timeframe => updateMobilePair(undefined, timeframe),
      onReady: (_chart, readyWidget) => {
        setupMobileChartHeader();
        watchMobileQuote(readyWidget.getSymbol());
        $("#mobile-chart-header")._syncBookmark?.();
        // Show the floating favourites dock on first load, matching Marketdesk's starred-tools dock.
        queueMicrotask(() => {
          const bar = chartHost.querySelector(".tcw-favorites-bar");
          if (bar?.hidden) chartHost.querySelector('.tcw-sidebar [data-role="favoritesBar"]')?.click();
        });
      }
    });
    setupMobileNavigation();
    setConnection(true, "Deriv connected");
  } catch (error) {
    nextSocket.close();
    setConnection(false, "Connection failed");
    connectionMessage.textContent = error?.message || "Unable to connect to Deriv.";
  } finally {
    connecting = false;
  }
}

chartHost.addEventListener("click", event => {
  const symbolControl = event.target.closest('[data-role="symbol"]');
  if (!symbolControl) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  openPairList();
}, true);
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
