import { DerivSocket, DerivFeed, WAT } from "./deriv-feed.js";

// Signal that the module and all static imports loaded successfully.
window.__OVERDESK_MARKET_APP_STARTED__ = true;
window.dispatchEvent(new Event("overdesk-market-app-started"));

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

const STARTER_MARKETS = [
  { symbol: "1HZ100V", description: "Volatility 100 (1s) Index", exchange: "Deriv", type: "index" },
  { symbol: "R_100", description: "Volatility 100 Index", exchange: "Deriv", type: "index" },
  { symbol: "R_75", description: "Volatility 75 Index", exchange: "Deriv", type: "index" },
  { symbol: "R_50", description: "Volatility 50 Index", exchange: "Deriv", type: "index" },
  { symbol: "R_25", description: "Volatility 25 Index", exchange: "Deriv", type: "index" },
  { symbol: "R_10", description: "Volatility 10 Index", exchange: "Deriv", type: "index" }
];

// The widget owns its full UI from the start. This feed starts offline and
// delegates to the real Deriv feed as soon as the background connection works.
const platformFeed = {
  name: "Deriv public market data",
  pagesBack: true,
  async resolveSymbol(symbol) {
    if (feed) return feed.resolveSymbol(symbol);
    return STARTER_MARKETS.find(item => item.symbol === symbol) || {
      symbol, description: symbol, exchange: "Deriv", type: "index", timeZone: WAT
    };
  },
  async searchSymbols(query, options = {}) {
    if (feed) return feed.searchSymbols(query, options);
    const q = String(query || "").trim().toLowerCase();
    const found = q
      ? STARTER_MARKETS.filter(item => [item.symbol, item.description].some(value => value.toLowerCase().includes(q)))
      : STARTER_MARKETS;
    return found.slice(0, options.limit || 50);
  },
  async getBars(request) {
    return feed ? feed.getBars(request) : [];
  },
  subscribeBars(request, subscriber) {
    return feed ? feed.subscribeBars(request, subscriber) : () => {};
  },
  subscribeQuotes(symbols, onQuotes) {
    return feed?.subscribeQuotes ? feed.subscribeQuotes(symbols, onQuotes) : () => {};
  }
};

function setConnection(online, label) {
  dot.classList.toggle("online", online);
  connectionLabel.textContent = label;
}

function showMarketConnectionState(title, detail, canRetry = false) {
  let panel = chartHost.querySelector(".market-connection-state");
  if (!panel) {
    panel = document.createElement("section");
    panel.className = "market-connection-state";
    panel.setAttribute("role", "status");
    panel.setAttribute("aria-live", "polite");
    chartHost.append(panel);
  }
  panel.replaceChildren();
  const indicator = document.createElement("span");
  indicator.className = "market-connection-indicator";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const message = document.createElement("p");
  message.textContent = detail;
  panel.append(indicator, heading, message);
  if (canRetry) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "market-connection-retry";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => { void startConnection(); });
    panel.append(retry);
  }
}

function hideMarketConnectionState() {
  chartHost.querySelector(".market-connection-state")?.remove();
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

function closeDial() {
  dial.hidden = true;
  dial.replaceChildren();
}
function getStarredTimeframes() {
  // TradeCanvas renders only pinned intervals in this group; the full interval
  // picker is deliberately not used here.
  const group = chartHost.querySelector(".tcw-tf-group") || $("#mobile-timeframes")?.querySelector(".tcw-tf-group");
  if (!group) return [];
  const entries = [...group.querySelectorAll("button,[role='button']")];
  const found = [];
  for (const el of entries) {
    const raw = [
      el.dataset.timeframe, el.dataset.value, el.getAttribute("data-timeframe"),
      el.getAttribute("aria-label"), el.title, el.textContent
    ].filter(Boolean).join(" ").trim().toLowerCase();
    const tokens = raw.split(/[\s·,]+/);
    const match = TIMEFRAMES.find(([value, label]) =>
      tokens.includes(value.toLowerCase()) || raw.includes(label.toLowerCase())
    );
    if (match && !found.some(item => item[0] === match[0])) found.push(match);
  }
  return found.slice(0, 9);
}
function openDial(x, y) {
  closeDial();
  const rect = chartHost.getBoundingClientRect();
  const shellRect = $("#chart-shell").getBoundingClientRect();
  const size = window.matchMedia("(max-width: 700px)").matches ? 220 : 240;
  const half = size / 2;
  const cx = Math.max(half + 8, Math.min(rect.width - half - 8, x - rect.left));
  const cy = Math.max(half + 8, Math.min(rect.height - half - 8, y - rect.top));
  dial.style.left = (cx + rect.left - shellRect.left) + "px";
  dial.style.top = (cy + rect.top - shellRect.top) + "px";
  const starred = getStarredTimeframes();
  const radius = size === 220 ? 80 : 88;
  const count = starred.length;
  starred.forEach(([value, label], index) => {
    const angle = (index / count) * Math.PI * 2 - Math.PI / 2;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "dial-item";
    button.textContent = value;
    button.title = label;
    button.style.left = (half + Math.cos(angle) * radius) + "px";
    button.style.top = (half + Math.sin(angle) * radius) + "px";
    if (widget?.getTimeframe?.() === value) button.classList.add("is-current");
    button.addEventListener("click", async event => {
      event.stopPropagation();
      if (widget) await widget.setTimeframe(value);
      closeDial();
    });
    dial.append(button);
  });
  const centre = document.createElement("span");
  centre.className = "dial-centre";
  centre.textContent = widget?.getTimeframe?.() || "—";
  dial.append(centre);
  if (!starred.length) {
    const hint = document.createElement("span");
    hint.className = "dial-hint";
    hint.textContent = "Star timeframes in the toolbar";
    dial.append(hint);
  }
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
  bookmark?.addEventListener("click", () => {
    if (!widget) return;
    const symbol = widget.getSymbol();
    const saved = widget.getWatchlists?.().some(list => list.symbols?.some(entry => (typeof entry === "string" ? entry : entry.symbol) === symbol));
    if (saved) widget.removeFromWatchlist(symbol);
    else widget.addToWatchlist(symbol);
    syncBookmark();
  });
  $("#mobile-layouts")?.addEventListener("click", () => chartHost.querySelector('[data-role="layouts"]')?.click());
  $("#mobile-fullscreen")?.addEventListener("click", () => widget?.toggleFullscreen?.());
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
  if (!nav || !timeframeSlot) return;
  if (nav.dataset.ready === "true") {
    nav._syncMarketNavigation?.();
    return;
  }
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
    const setTextIfChanged = (element, value) => {
      if (element && element.textContent !== value) element.textContent = value;
    };
    setTextIfChanged(logo, shortName.slice(0, 2));
    setTextIfChanged(name, symbol);
    const marketLabel = market?.market_display_name || market?.display_name || "Deriv";
    setTextIfChanged(caption.querySelector(".pair-timeframe"), timeframe || "5m");
    setTextIfChanged(caption.querySelector(".pair-market"), marketLabel);
    const pairButton = nav.querySelector(".mobile-current-pair");
    const pairTitle = symbol + " · " + marketLabel;
    if (pairButton && pairButton.title !== pairTitle) pairButton.title = pairTitle;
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
  // The widget creates the toolbar and clock before onReady. Sync there,
  // then only on viewport changes instead of observing the entire chart DOM.
  nav._syncMarketNavigation = sync;
  window.addEventListener("resize", sync, { passive: true });
  sync();

  nav.addEventListener("click", event => {
    const button = event.target.closest("[data-mobile-nav]");
    if (!button) return;
    if (button.dataset.mobileNav === "ask") {
      if (askNotice) askNotice.hidden = false;
      return;
    }
    if (!widget) return;
    switch (button.dataset.mobileNav) {
      case "watchlist":
        widget.openPanel("watchlist");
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


/* Marketdesk starred-tools dock — copied dock motion and drag behaviour,
   connected to TradeCanvas' starred drawing-tool buttons in this chart. */
const MD_GRIP = '<svg viewBox="0 0 12 20"><g fill="currentColor" stroke="none"><circle cx="3" cy="4" r="1.3"/><circle cx="9" cy="4" r="1.3"/><circle cx="3" cy="10" r="1.3"/><circle cx="9" cy="10" r="1.3"/><circle cx="3" cy="16" r="1.3"/><circle cx="9" cy="16" r="1.3"/></g></svg>';
let mdDock=null, mdSource=null, mdTools=[], mdPos=null, mdObserver=null, mdObservedSource=null, mdHostObserver=null;
function mdName(button,index){return button.getAttribute("aria-label")||button.title||button.textContent.trim()||"Drawing tool "+(index+1);}
function mdPlace(){
  if(!mdDock||mdDock.hidden)return;
  const r=chartHost.getBoundingClientRect(), w=mdDock.offsetWidth,h=mdDock.offsetHeight;
  const mobile=window.matchMedia("(max-width: 700px)").matches;
  const x=mobile?(r.width-w-10):(mdPos?mdPos.x:(r.width-w)/2);
  const y=mobile?(r.height-h)/2:(mdPos?mdPos.y:56);
  mdDock.style.left=Math.min(Math.max(8,x),Math.max(8,r.width-w-8))+"px";
  mdDock.style.top=Math.min(Math.max(12,y),Math.max(12,r.height-h-12))+"px";
}
function mdSync(){
  if(!mdDock)return;
  mdSource=chartHost.querySelector(".tcw-favorites-bar");
  // Keep the native source bar in the DOM (the custom dock proxies its buttons),
  // but never let it render as a second visible toolbar.
  if(mdSource){
    mdSource.style.setProperty("display","none","important");
    mdSource.style.setProperty("visibility","hidden","important");
    mdSource.style.setProperty("pointer-events","none","important");
    mdSource.setAttribute("aria-hidden","true");
    if(mdObservedSource!==mdSource){
      mdObserver?.disconnect();
      mdObservedSource=mdSource;
      mdObserver=new MutationObserver(()=>mdSync());
      mdObserver.observe(mdSource,{subtree:true,childList:true,attributes:true,attributeFilter:["class","aria-pressed","hidden"]});
    }
  }else if(mdObservedSource){
    mdObserver?.disconnect();
    mdObservedSource=null;
  }
  const sourceButtons=[...(mdSource?.querySelectorAll(".tcw-favorites-tool")||[])];
  const oldOrder=new Map(mdTools.map((x,i)=>[x.key,i]));
  const nextTools=sourceButtons.map((button,index)=>({key:button.getAttribute("data-tool")||button.getAttribute("aria-label")||button.title||String(index),button,name:mdName(button,index)}));
  nextTools.sort((a,b)=>(oldOrder.get(a.key)??9999)-(oldOrder.get(b.key)??9999));
  const structureChanged=nextTools.length!==mdTools.length||nextTools.some((item,index)=>item.key!==mdTools[index]?.key||item.name!==mdTools[index]?.name||item.button!==mdTools[index]?.button);
  mdTools=nextTools;
  if(!structureChanged){
    mdDock.hidden=!mdTools.length;
    if(mdTools.length)mdDock.querySelectorAll(".ft-item").forEach((b,i)=>b.classList.toggle("on",mdTools[i].button.classList.contains("tcw-active")||mdTools[i].button.getAttribute("aria-pressed")==="true"));
    return;
  }
  renderFtb();
}
function renderFtb(){
  if(!mdDock)return;
  mdDock.hidden=!mdTools.length;
  if(!mdTools.length)return;
  mdDock.innerHTML='<span class="grip" title="Drag to move">'+MD_GRIP+'</span>'+mdTools.map((item,i)=>{
    const svg=item.button.querySelector("svg");
    return '<button class="ft-item" data-ft="'+i+'" aria-label="'+item.name.replace(/"/g,"&quot;")+'" title="'+item.name.replace(/"/g,"&quot;")+'"><span class="ft-tile"><span class="ft-face">'+(svg?svg.outerHTML:item.button.innerHTML)+'</span></span><span class="ft-label">'+item.name+'</span></button>';
  }).join("");
  mdDock.querySelectorAll(".ft-item").forEach((b,i)=>b.classList.toggle("on",mdTools[i].button.classList.contains("tcw-active")||mdTools[i].button.getAttribute("aria-pressed")==="true"));
  fdFit();mdPlace();fdSetup();
}
function fdFit(){
  const el=mdDock,st=chartHost,n=mdTools.length;if(!n)return;
  const k=Math.min(1,Math.max(.42,(st.clientWidth-14)/(44+44*n)));
  FD.base=Math.round(36*k);FD.peak=Math.round(FD.base*1.5);FD.dist=120*k;FD.gap=Math.round(8*k);
  el.style.setProperty("--fb",FD.base+"px");el.style.setProperty("--fg",FD.gap+"px");el.style.setProperty("--fp",Math.max(4,Math.round(8*k))+"px");
}
const FD={base:36,peak:54,dist:120,k:150/.1,c:12/.1,hop:.4,hopT:.38,gap:8};
const fdReduce=!!(window.matchMedia&&matchMedia("(prefers-reduced-motion: reduce)").matches);
let fdItems=[],fdS=[],fdV=[],fdH=[],fdX=0,fdIn=false,fdRaf=0,fdLast=0;
function fdDraw(){
 const g=fdS.map(s=>s-FD.base),G=g.reduce((a,b)=>a+b,0);let before=0;
 fdItems.forEach((b,i)=>{const dx=before+g[i]/2-G/2;before+=g[i];b.style.transform="translateX("+dx.toFixed(2)+"px)";b.firstElementChild.style.transform="translateY("+(-(fdH[i]?fdH[i].lift:0)).toFixed(2)+"px) scale("+(fdS[i]/FD.base).toFixed(4)+")";});
}
function fdSetup(){fdItems=[...mdDock.querySelectorAll(".ft-item")];fdS=fdItems.map(()=>FD.base);fdV=fdItems.map(()=>0);fdH=fdItems.map(()=>null);fdDraw();}
function fdTick(now){
 fdRaf=0;const dt=Math.min(1/30,Math.max(.001,(now-fdLast)/1000));fdLast=now;const steps=Math.max(1,Math.ceil(dt*240)),h=dt/steps;let moving=false;
 const rest=fdItems.map(b=>b.offsetLeft+b.offsetWidth/2);
 fdItems.forEach((b,i)=>{const reach=fdIn?Math.abs(fdX-rest[i])/FD.dist:1;const target=FD.base+(FD.peak-FD.base)*(reach<1?Math.cos(reach*Math.PI/2)**2:0);
 if(fdReduce){fdS[i]=target;fdV[i]=0;}else for(let n=0;n<steps;n++){fdV[i]=(fdV[i]+h*FD.k*(target-fdS[i]))/(1+h*FD.c+h*h*FD.k);fdS[i]+=fdV[i]*h;if(!fdH[i])continue;const q=fdH[i];q.rise-=q.g*h;q.lift+=q.rise*h;if(q.lift>0)continue;q.lift=0;q.rise*=-.36;if(q.rise<q.launch*.2){fdH[i]=null;break;}}
 if(Math.abs(fdV[i])<.01&&Math.abs(target-fdS[i])<.01){fdS[i]=target;fdV[i]=0;}else moving=true;if(fdH[i])moving=true;});
 fdDraw();if(moving)fdRaf=requestAnimationFrame(fdTick);
}
function fdWake(){if(!fdRaf){fdLast=performance.now();fdRaf=requestAnimationFrame(fdTick);}}
function fdHopAt(i){if(fdReduce||i<0||fdH[i])return;const height=fdS[i]*FD.hop,g=8*height/(FD.hopT*FD.hopT),launch=g*FD.hopT/2;fdH[i]={lift:0,rise:launch,g,launch};fdWake();}
function initMarketdeskDock(){
 if(mdDock)return;
 // Keep exactly one custom dock even if the chart-ready callback fires more than once.
 chartHost.querySelectorAll("#ftb").forEach((node)=>node.remove());
 mdDock=document.createElement("div");mdDock.id="ftb";mdDock.hidden=true;chartHost.append(mdDock);
 mdDock.addEventListener("pointermove",e=>{if(e.pointerType==="touch"||mdDock.classList.contains("drag")||mdDock.classList.contains("reorder"))return;fdIn=true;fdX=e.clientX-mdDock.getBoundingClientRect().left;fdWake();});
 mdDock.addEventListener("pointerleave",()=>{fdIn=false;fdWake();});
 const resize=new ResizeObserver(()=>{if(!mdTools.length)return;const was=FD.base;fdFit();if(FD.base!==was)fdSetup();mdPlace();});resize.observe(chartHost);
 mdSource=chartHost.querySelector(".tcw-favorites-bar");
 // TradeCanvas can mount its native favourites bar after onReady. Watch the
 // chart host so the native bar is hidden as soon as it appears, not just
 // during the dock's first sync.
 mdHostObserver?.disconnect();
 mdHostObserver=new MutationObserver(()=>{
  const source=chartHost.querySelector(".tcw-favorites-bar");
  if(source!==mdSource||(source&&(source.style.display!=="none"||source.getAttribute("aria-hidden")!=="true")))mdSync();
 });
 mdHostObserver.observe(chartHost,{subtree:true,childList:true,attributes:true,attributeFilter:["class","hidden"]});
 mdDock.addEventListener("pointerdown",e=>{
  const b=e.target.closest(".ft-item");if(b&&e.button===0){fdDrag={b,i:fdItems.indexOf(b),x0:e.clientX,y0:e.clientY,active:false,id:e.pointerId};fdDrag.timer=setTimeout(fdBegin,260);return;}
  if(!e.target.closest(".grip"))return;
  const el=mdDock,r=el.getBoundingClientRect(),s=chartHost.getBoundingClientRect(),dx=e.clientX-r.left,dy=e.clientY-r.top;
  el.setPointerCapture(e.pointerId);el.classList.add("drag");e.preventDefault();
  const mv=ev=>{mdPos={x:Math.min(Math.max(0,ev.clientX-s.left-dx),s.width-el.offsetWidth),y:Math.min(Math.max(0,ev.clientY-s.top-dy),s.height-el.offsetHeight)};el.style.left=mdPos.x+"px";el.style.top=mdPos.y+"px";};
  const up=()=>{el.removeEventListener("pointermove",mv);el.removeEventListener("pointerup",up);el.classList.remove("drag");};el.addEventListener("pointermove",mv);el.addEventListener("pointerup",up);
 });
 mdDock.addEventListener("click",e=>{
  if(fdSuppress)return;const b=e.target.closest("[data-ft]");if(!b)return;const i=Number(b.dataset.ft),item=mdTools[i];fdHopAt(fdItems.indexOf(b));item?.button.click();
 });
 mdSync();
}
let fdDrag=null,fdSuppress=false;
function fdBegin(){const g=fdDrag;if(!g)return;g.active=true;fdIn=false;fdWake();mdDock.classList.add("reorder");g.b.classList.add("lift");g.rest=fdItems.map(b=>b.offsetLeft+b.offsetWidth/2);g.step=g.rest.length>1?g.rest[1]-g.rest[0]:44;g.j=g.i;navigator.vibrate&&navigator.vibrate(8);}
document.addEventListener("pointermove",e=>{
 const g=fdDrag;if(!g||e.pointerId!==g.id)return;
 if(!g.active){if(Math.hypot(e.clientX-g.x0,e.clientY-g.y0)>8){clearTimeout(g.timer);fdDrag=null;}return;}
 const n=fdItems.length,c=Math.min(Math.max(g.rest[g.i]+e.clientX-g.x0,g.rest[0]),g.rest[n-1]);g.b.style.translate=(c-g.rest[g.i])+"px";
 let j=0;g.rest.forEach((r,k)=>{if(Math.abs(r-c)<Math.abs(g.rest[j]-c))j=k;});g.j=j;
 fdItems.forEach((b,k)=>{if(b!==g.b)b.style.translate=(g.i<j&&k>g.i&&k<=j)?-g.step+"px":(j<g.i&&k>=j&&k<g.i)?g.step+"px":"0px";});
});
const fdEnd=e=>{const g=fdDrag;if(!g||(e&&e.pointerId!==g.id))return;clearTimeout(g.timer);fdDrag=null;if(!g.active)return;fdSuppress=true;setTimeout(()=>{fdSuppress=false;},80);mdDock.classList.remove("reorder");if(g.j!==g.i){const [item]=mdTools.splice(g.i,1);mdTools.splice(g.j,0,item);renderFtb();}};
document.addEventListener("pointerup",fdEnd);document.addEventListener("pointercancel",fdEnd);


async function initMarketPlatform() {
  if (widget) return widget;
  try {
    // Give the page shell two frames before evaluating the large chart bundle.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    // Load the chart during an idle period where supported. The timeout prevents
    // a busy browser from leaving the chart waiting forever.
    if (typeof window.requestIdleCallback === "function") {
      await new Promise(resolve => window.requestIdleCallback(resolve, { timeout: 1400 }));
    } else {
      await new Promise(resolve => window.setTimeout(resolve, 220));
    }
    const { ChartWidget } = await import("@tradecanvas/chart/widget");
    // Yield once more between module evaluation and the synchronous widget
    // constructor so the browser can process already queued input.
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (widget) return widget;
    widget = new ChartWidget(chartHost, {
      symbol: "1HZ100V",
      timeframe: "5m",
      theme: dark ? "dark" : "light",
      feed: platformFeed,
      symbols: STARTER_MARKETS,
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
      alertNotifications: { sound: true },
      chartOptions: { timeZone: WAT },
      onSymbolChange: symbol => {
        updateMobilePair(symbol);
        watchMobileQuote(symbol);
        $("#mobile-chart-header")._syncBookmark?.();
      },
      onTimeframeChange: timeframe => updateMobilePair(undefined, timeframe),
      onReady: (_chart, readyWidget) => {
        setupMobileChartHeader();
        setupMobileNavigation();
        watchMobileQuote(readyWidget.getSymbol());
        $("#mobile-chart-header")._syncBookmark?.();
        initMarketdeskDock();
      }
    });
    const theme = dark ? "dark" : "light";
    const root = chartHost.querySelector(".tcw-root");
    if (root) {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
    setupMobileNavigation();
    hideMarketConnectionState();
    setConnection(false, "Connecting to Deriv…");
    connectionMessage.textContent = "";
    return widget;
  } catch (error) {
    widget = null;
    setConnection(false, "Chart startup failed");
    const reason = error?.message || "Unable to initialize the chart platform.";
    connectionMessage.textContent = reason;
    showMarketConnectionState("Chart platform could not start", reason, true);
    return null;
  }
}

async function startConnection() {
  if (connecting) return;
  connecting = true;
  const previousSocket = socket;
  const previousFeed = feed;
  const previousSymbols = activeSymbols;
  let nextSocket = null;
  try {
    if (!widget && !await initMarketPlatform()) return;
    setConnection(false, "Connecting to Deriv…");
    connectionMessage.textContent = "";
    nextSocket = new DerivSocket();
    await nextSocket.connect();
    const active = await nextSocket.activeSymbols();
    if (!active.length) throw new Error("Deriv returned no active markets.");

    const nextFeed = new DerivFeed(nextSocket, active);
    if (mobileQuoteStop) { mobileQuoteStop(); mobileQuoteStop = null; }

    socket = nextSocket;
    feed = nextFeed;
    activeSymbols = active;
    const catalog = active.map(item => ({
      symbol: item.symbol,
      description: item.display_name || item.symbol,
      exchange: "Deriv",
      type: item.market_display_name || "index"
    }));
    widget.setSymbols(catalog);

    const current = widget.getSymbol();
    const preferred = active.find(item => item.symbol === current)
      || active.find(item => item.symbol === "1HZ100V")
      || active.find(item => item.symbol === "R_100")
      || active[0];

    // Calling setSymbol even when the symbol is unchanged asks the widget's
    // own adapter pipeline to load data now that platformFeed has a delegate.
    await widget.setSymbol(preferred.symbol);
    if (previousFeed && previousFeed !== nextFeed) previousFeed.destroy();
    if (previousSocket && previousSocket !== nextSocket) previousSocket.close();

    updateMobilePair();
    hideMarketConnectionState();
    setConnection(true, "Deriv connected");
    connectionMessage.textContent = "";
  } catch (error) {
    nextSocket?.close();
    if (socket === nextSocket) {
      socket = previousSocket;
      feed = previousFeed;
      activeSymbols = previousSymbols;
      if (socket && widget) watchMobileQuote(widget.getSymbol());
    }
    const reason = error?.message || "Unable to connect to Deriv.";
    const previousStillOpen = socket?.ws?.readyState === WebSocket.OPEN;
    setConnection(previousStillOpen, previousStillOpen ? "Deriv connected" : "Deriv offline");
    connectionMessage.textContent = reason + " The chart tools remain available; use Reconnect to try again.";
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
  const target = event.target instanceof Element ? event.target : null;
  // Only the actual chart canvas is a valid trigger. Axes, legends, headers,
  // toolbars, floating drawing tools and other controls must never open it.
  const plotCanvas = target?.closest(".tcw-root canvas");
  const onChartPlot = !!plotCanvas
    && chartHost.contains(plotCanvas)
    && !target.closest(".tcw-toolbar,.tcw-sidebar,.tcw-dock,.tcw-favorites-bar,.tcw-statusbar,button,[role='button']");
  if (!onChartPlot) return;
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
$("#theme-button")?.addEventListener("click", () => {
  dark = !dark;
  setTheme();
});
$("#settings-button")?.addEventListener("click", startConnection);
document.addEventListener("pointerdown", event => {
  if (!dial.hidden && !dial.contains(event.target) && !chartHost.contains(event.target)) closeDial();
});
setTheme();
setupMobileNavigation();
startConnection();
