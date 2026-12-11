import { DerivSocket, DerivFeed, WAT } from "./deriv-feed.js";
import { calculateTimeframeHistoryLimit, hasVisibleTimeRangeCoverage } from "./timeframe-viewport.js";

// Signal that the module and all static imports loaded successfully.
window.__OVERDESK_MARKET_APP_STARTED__ = true;
window.dispatchEvent(new Event("overdesk-market-app-started"));

const $ = selector => document.querySelector(selector);
const dot = $("#connection-dot");
const connectionLabel = $("#connection-label");
const chartHost = $("#chart-container");
const dial = $("#timeframe-dial");
let socket = null;
let widget = null;
let mobileChartApi = null;
let mobileGoLiveButton = null;
let feed = null;
const pendingQuoteSubscriptions = new Set();
let defaultLayoutInitialized = false;
let favoritePreloadTimer = null;
let favoritePreloadGeneration = 0;
let marketScheduleTimer = null;
let pendingTimeframeViewport = null;
let timeframeViewportSequence = 0;
let connecting = false;
let initialRetryTimer = null;
let initialRetryAttempt = 0;
let activeSymbols = [];
let mobileQuoteStop = null;
let mobileQuoteSymbol = null;
let mobileQuoteGeneration = 0;
let mobileDayBaseline = null;
let dark = localStorage.getItem("overdesk-market-theme") !== "light";

// Force-close a half-open market socket as soon as the browser reports that
// the network is offline. Chart.ts already handles the matching "online"
// event and wakes its single StreamManager reconnect path.
window.addEventListener("offline", () => {
  socket?.disconnectForNetworkLoss();
});

const TIMEFRAMES = [
  ["1m","1 minute"],["2m","2 minutes"],["3m","3 minutes"],["5m","5 minutes"],
  ["10m","10 minutes"],["15m","15 minutes"],["20m","20 minutes"],["30m","30 minutes"],
  ["1h","1 hour"],["2h","2 hours"],["4h","4 hours"],["6h","6 hours"],
  ["8h","8 hours"],["1d","1 day"],["1w","1 week"],["2w","2 weeks"],["1M","1 month"]
];

function timeframeSecondsForHistory(value) {
  const match = String(value || "").match(/^(\d+)(s|m|h|d|w|M)$/);
  if (!match) return 0;
  const unit = { s:1, m:60, h:3600, d:86400, w:604800, M:2592000 }[match[2]];
  return Number(match[1]) * unit;
}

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
    if (!feed) return [];
    // The live chart should initially have a useful 5,000-candle window even
    // when its viewport asks the data feed for only a few hundred bars.
    // Keep explicit older-page and preload sizes unchanged.
    const chartRequest = request.before || request.preload
      ? request
      : { ...request, countBack: Math.max(5000, Number(request.countBack) || 500) };
    return feed.getBars(chartRequest);
  },
  subscribeBars(request, subscriber) {
    if (feed) return feed.subscribeBars(request, subscriber);
    // This placeholder feed is only used while the Deriv connection starts.
    // Do not let FeedAdapter interpret the no-op subscription as a live feed.
    subscriber.connection("connecting");
    return () => {};
  },
  subscribeQuotes(symbols, onQuotes) {
    const entry = { symbols: [...symbols], onQuotes, stop: null };
    const bind = () => {
      if (!entry.stop && feed?.subscribeQuotes) entry.stop = feed.subscribeQuotes(entry.symbols, entry.onQuotes);
    };
    pendingQuoteSubscriptions.add(entry);
    bind();
    return () => {
      pendingQuoteSubscriptions.delete(entry);
      entry.stop?.();
      entry.stop = null;
    };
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
  const themeButton = $("#dock-theme-button");
  if (themeButton) {
    themeButton.innerHTML = dark
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 15.2A8.5 8.5 0 0 1 8.8 3.8 8.7 8.7 0 1 0 20.2 15.2Z"/></svg>';
    themeButton.title = dark ? "Switch to light theme" : "Switch to dark theme";
    themeButton.setAttribute("aria-label", themeButton.title);
    themeButton.setAttribute("aria-pressed", String(dark));
  }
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

function installDockThemeButton() {
  const install = () => {
    const rail = chartHost.querySelector(".tcw-dock-rail");
    if (!rail || rail.querySelector("#dock-theme-button")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "dock-theme-button";
    button.className = "od-dock-theme-button";
    button.addEventListener("click", () => { dark = !dark; setTheme(); });
    rail.append(button);
    setTheme();
  };
  install();
  if (!chartHost._odThemeRailObserver) {
    chartHost._odThemeRailObserver = new MutationObserver(install);
    chartHost._odThemeRailObserver.observe(chartHost, { childList: true, subtree: true });
  }
}

function closeDial() {
  dial.hidden = true;
  dial.replaceChildren();
}

let timeframeMenu = null;
let timeframeDismiss = null;
function closeTimeframeMenu() {
  timeframeMenu?.remove();
  timeframeMenu = null;
  if (timeframeDismiss) {
    document.removeEventListener("pointerdown", timeframeDismiss, true);
    document.removeEventListener("keydown", timeframeDismiss, true);
    timeframeDismiss = null;
  }
}

function openCustomTimeframeDialog() {
  closeTimeframeMenu();
  const panel = document.createElement("section");
  panel.className = "od-custom-timeframe";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Custom timeframe");
  panel.innerHTML = `
    <button type="button" class="od-custom-back">‹ Sizes</button>
    <div class="od-custom-entry">
      <input class="od-custom-number" type="number" min="1" max="9999" step="1" value="0" inputmode="numeric" aria-label="Timeframe amount">
      <div class="od-custom-units" role="group" aria-label="Timeframe unit">
        <button type="button" data-unit="m">M</button>
        <button type="button" data-unit="h">H</button>
        <button type="button" data-unit="d">D</button>
        <button type="button" data-unit="w">W</button>
        <button type="button" data-unit="M">MN</button>
      </div>
    </div>
    <p class="od-custom-description">Type a number</p>
    <button type="button" class="od-custom-apply" disabled>Use timeframe</button>
  `;
  odOverlayHost().append(panel);
  timeframeMenu = panel;
  let unit = "m";
  const input = panel.querySelector(".od-custom-number");
  const description = panel.querySelector(".od-custom-description");
  const apply = panel.querySelector(".od-custom-apply");
  const units = [...panel.querySelectorAll("[data-unit]")];
  const update = () => {
    const amount = Number(input.value);
    const valid = Number.isInteger(amount) && amount >= 1 && amount <= 9999;
    const value = valid ? amount + unit : "";
    const names = {m:"minute",h:"hour",d:"day",w:"week",M:"month"};
    description.textContent = valid ? amount + " " + names[unit] + (amount === 1 ? "" : "s") : "Type a number";
    apply.disabled = !valid;
    apply.textContent = valid ? "Use " + formatTimeframe(value) + " ↵" : "↵";
  };
  units.forEach(button => button.addEventListener("click", () => {
    unit = button.dataset.unit;
    units.forEach(item => item.classList.toggle("is-selected", item === button));
    update();
  }));
  units[0].classList.add("is-selected");
  input.addEventListener("input", update);
  panel.querySelector(".od-custom-back").addEventListener("click", () => {
    closeTimeframeMenu();
    openTimeframeMenu(document.querySelector('[data-role="timeframes"]') || document.querySelector("#mobile-timeframe-menu"));
  });
  apply.addEventListener("click", async () => {
    const amount = Number(input.value);
    if (!Number.isInteger(amount) || amount < 1 || amount > 9999 || !widget) return;
    apply.disabled = true;
    try {
      const customValue = amount + unit;
      rememberCustomTimeframe(customValue);
      await widget.setTimeframe(customValue);
      closeTimeframeMenu();
    } catch (error) {
      description.textContent = "Unable to apply this timeframe";
      apply.disabled = false;
    }
  });
  const dismiss = event => {
    if (event.type === "keydown" && event.key !== "Escape") return;
    if (event.type === "pointerdown" && panel.contains(event.target)) return;
    closeTimeframeMenu();
    document.removeEventListener("pointerdown", dismiss, true);
    document.removeEventListener("keydown", dismiss, true);
  };
  timeframeDismiss = dismiss;
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("keydown", dismiss, true);
  requestAnimationFrame(() => input.focus());
}

const TIMEFRAME_FAVORITES_KEY = "overdesk-market-timeframe-favorites-v1";
const CUSTOM_TIMEFRAMES_KEY = "overdesk-market-custom-timeframes-v1";
function readTimeframeList(key, fallback = []) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return Array.isArray(value) ? value.filter(item => typeof item === "string") : fallback;
  } catch { return fallback; }
}
function getCustomTimeframes() {
  return readTimeframeList(CUSTOM_TIMEFRAMES_KEY).filter(value => /^\d+(m|h|d|w|M)$/.test(value));
}
function getAllTimeframes() {
  const all = [...TIMEFRAMES];
  for (const value of getCustomTimeframes()) {
    if (!all.some(item => item[0] === value)) all.push([value, value]);
  }
  return all;
}
function getFavoriteTimeframes() {
  const valid = new Set(getAllTimeframes().map(item => item[0]));
  return readTimeframeList(TIMEFRAME_FAVORITES_KEY)
    .filter((value, index, list) => valid.has(value) && list.indexOf(value) === index)
    .sort(compareTimeframes);
}
function compareTimeframes(a, b) {
  const rank = value => {
    const match = String(value).match(/^(\d+)(m|h|d|w|M)$/);
    if (!match) return [99, 0];
    const order = {m:0,h:1,d:2,w:3,M:4};
    return [order[match[2]], Number(match[1])];
  };
  const x = rank(a), y = rank(b);
  return x[0] - y[0] || x[1] - y[1];
}
function formatTimeframe(value) {
  const match = String(value).match(/^(\d+)(m|h|d|w|M)$/);
  if (!match) return value;
  const amount = Number(match[1]);
  const formats = {m:"M" + amount,h:"H" + amount,d:amount === 1 ? "D" : "D" + amount,w:amount === 1 ? "W" : "W" + amount,M:amount === 1 ? "MN" : "MN" + amount};
  return formats[match[2]];
}
function saveFavoriteTimeframes(values) {
  try { localStorage.setItem(TIMEFRAME_FAVORITES_KEY, JSON.stringify([...new Set(values)].slice(0, 16))); } catch {}
}
function toggleFavoriteTimeframe(value) {
  const favorites = getFavoriteTimeframes();
  saveFavoriteTimeframes(favorites.includes(value) ? favorites.filter(item => item !== value) : [...favorites, value]);
  scheduleFavoriteHistoryPreload();
}
function rememberCustomTimeframe(value) {
  const custom = getCustomTimeframes();
  if (!custom.includes(value)) {
    try { localStorage.setItem(CUSTOM_TIMEFRAMES_KEY, JSON.stringify([...custom, value].slice(-32))); } catch {}
  }
  scheduleFavoriteHistoryPreload();
}
function openTimeframeMenu(anchor) {
  if (!widget || !anchor) return;
  if (timeframeMenu) { closeTimeframeMenu(); return; }
  const menu = document.createElement("div");
  menu.className = "od-timeframe-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Select chart timeframe");
  const current = widget.getTimeframe?.();

  const renderOption = ([value, label], favoriteSection = false) => {
    const tile = document.createElement("div");
    tile.className = "od-timeframe-tile";
    const item = document.createElement("button");
    item.type = "button";
    item.className = "od-timeframe-option";
    item.setAttribute("role", "menuitem");
    item.textContent = formatTimeframe(value);
    item.title = label;
    item.setAttribute("aria-label", "Select " + label);
    if (value === current) {
      item.classList.add("is-current");
      item.setAttribute("aria-current", "true");
    }
    item.addEventListener("click", async event => {
      event.preventDefault();
      event.stopPropagation();
      try { await widget.setTimeframe(value); }
      finally { closeTimeframeMenu(); }
    });
    const star = document.createElement("button");
    star.type = "button";
    const isFavorite = getFavoriteTimeframes().includes(value);
    star.className = "od-timeframe-star" + (isFavorite ? " is-favorite" : "");
    star.setAttribute("aria-label", (isFavorite ? "Remove " : "Add ") + value + (isFavorite ? " from" : " to") + " favourites");
    star.setAttribute("aria-pressed", String(isFavorite));
    star.title = isFavorite ? "Remove from favourites" : "Add to favourites";
    star.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.8 2.85 5.78 6.38.93-4.62 4.5 1.09 6.36L12 17.36l-5.7 3 1.09-6.36-4.62-4.5 6.38-.93L12 2.8Z"/></svg>';
    star.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      toggleFavoriteTimeframe(value);
      renderMenuContents();
      placeFavoriteTimeframeBar();
      renderMobileTimeframeButtons(document.querySelector("#mobile-timeframes"));
    });
    tile.append(item, star);
    return tile;
  };

  const renderMenuContents = () => {
    menu.replaceChildren();
    const favorites = getFavoriteTimeframes();
    if (favorites.length) {
      const heading = document.createElement("div");
      heading.className = "od-timeframe-section-title";
      heading.textContent = "Favourites";
      menu.append(heading);
      const grid = document.createElement("div");
      grid.className = "od-timeframe-grid";
      favorites.forEach(value => {
        const option = getAllTimeframes().find(item => item[0] === value);
        if (option) grid.append(renderOption(option, true));
      });
      menu.append(grid);
    }
    const allHeading = document.createElement("div");
    allHeading.className = "od-timeframe-section-title";
    allHeading.textContent = favorites.length ? "All timeframes" : "Timeframes";
    menu.append(allHeading);
    const allGrid = document.createElement("div");
    allGrid.className = "od-timeframe-grid";
    getAllTimeframes().forEach(option => allGrid.append(renderOption(option)));
    menu.append(allGrid);
    const custom = document.createElement("button");
    custom.type = "button";
    custom.className = "od-timeframe-option od-timeframe-custom";
    custom.textContent = "＋ Custom";
    custom.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      openCustomTimeframeDialog();
    });
    menu.append(custom);
  };
  renderMenuContents();
  odOverlayHost().append(menu);
  timeframeMenu = menu;
  const rect = anchor.getBoundingClientRect();
  const width = Math.max(230, Math.min(300, window.innerWidth - 24));
  menu.style.width = width + "px";
  menu.style.left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)) + "px";
  menu.style.top = Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - menu.offsetHeight - 12)) + "px";
  requestAnimationFrame(() => menu.classList.add("is-open"));
  const dismiss = event => {
    if (event.type === "keydown" && event.key !== "Escape") return;
    if (event.type === "pointerdown" && (menu.contains(event.target) || anchor.contains(event.target))) return;
    closeTimeframeMenu();
    document.removeEventListener("pointerdown", dismiss, true);
    document.removeEventListener("keydown", dismiss, true);
  };
  timeframeDismiss = dismiss;
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("keydown", dismiss, true);
}


let favoriteTimeframeBar = null;
function ensureFavoriteTimeframeBar() {
  if (favoriteTimeframeBar?.isConnected) return favoriteTimeframeBar;
  favoriteTimeframeBar = document.createElement("div");
  favoriteTimeframeBar.className = "od-favorite-timeframes-bar";
  favoriteTimeframeBar.setAttribute("role", "group");
  favoriteTimeframeBar.setAttribute("aria-label", "Favourite chart timeframes");
  return favoriteTimeframeBar;
}
function renderFavoriteTimeframeBar(activeTimeframe = widget?.getTimeframe?.()) {
  const bar = ensureFavoriteTimeframeBar();
  const favorites = getFavoriteTimeframes();
  const existing = [...bar.querySelectorAll(".od-favorite-timeframe")].map(button => button.dataset.timeframe);
  if (existing.length !== favorites.length || existing.some((value, index) => value !== favorites[index])) {
    bar.replaceChildren();
    favorites.forEach(value => {
      const option = getAllTimeframes().find(item => item[0] === value);
      if (!option) return;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "od-favorite-timeframe";
      button.dataset.timeframe = value;
      button.textContent = formatTimeframe(value);
      button.title = option[1];
      button.setAttribute("aria-label", "Set chart timeframe to " + option[1]);
      button.addEventListener("click", async event => {
        event.preventDefault();
        event.stopPropagation();
        if (!widget) return;
        try {
          await widget.setTimeframe(value);
          renderFavoriteTimeframeBar(value);
        } catch (error) {
          console.error("Unable to set favourite timeframe", error);
        }
      });
      bar.append(button);
    });
  }
  const current = String(activeTimeframe || "").toLowerCase();
  bar.querySelectorAll(".od-favorite-timeframe").forEach(button => {
    const isCurrent = button.dataset.timeframe.toLowerCase() === current;
    button.classList.toggle("is-current", isCurrent);
    button.setAttribute("aria-pressed", String(isCurrent));
  });
  bar.hidden = favorites.length === 0;
  return bar;
}
function normalizeMobileNativeTimeframeLabels(group) {
  if (!group || !window.matchMedia("(max-width: 700px)").matches || group.classList.contains("od-has-favorites")) return;
  const options = getAllTimeframes();
  group.querySelectorAll("button,[role='button']").forEach(button => {
    if (button.classList.contains("od-favorite-timeframe")) return;
    const original = button.dataset.odMobileOriginalLabel || button.textContent.trim();
    if (!button.dataset.odMobileOriginalLabel) button.dataset.odMobileOriginalLabel = original;
    const raw = [button.dataset.timeframe, button.dataset.value, button.getAttribute("data-timeframe"), button.getAttribute("data-value"), button.getAttribute("aria-label"), button.title, original].filter(Boolean).join(" ").toLowerCase();
    let match = options.find(([value]) => raw.split(/[^a-z0-9]+/).includes(value.toLowerCase()));
    if (!match) {
      const unit = raw.match(/(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mn|mo|month|months)\b/i);
      if (unit) {
        const suffix = /^(m|min|mins|minute|minutes)$/i.test(unit[2]) ? "m" : /^(h|hr|hrs|hour|hours)$/i.test(unit[2]) ? "h" : /^(d|day|days)$/i.test(unit[2]) ? "d" : /^(w|wk|wks|week|weeks)$/i.test(unit[2]) ? "w" : "M";
        match = options.find(([value]) => value === unit[1] + suffix);
      }
    }
    if (!match) match = options.find(([value, label]) => raw.includes(label.toLowerCase()));
    if (!match) return;
    const formatted = formatTimeframe(match[0]);
    if (button.textContent.trim() !== formatted) button.textContent = formatted;
    button.setAttribute("aria-label", "Set timeframe " + match[1]);
    if (!button.title) button.title = match[1];
  });
}

function placeFavoriteTimeframeBar(activeTimeframe = widget?.getTimeframe?.()) {
  const bar = renderFavoriteTimeframeBar(activeTimeframe);
  // Mobile has its own dedicated starred-timeframe strip. On desktop, keep the
  // native current-timeframe button and dropdown untouched and place favourites
  // immediately after that native selector in the same toolbar.
  if (window.matchMedia("(max-width: 700px)").matches) {
    bar.remove();
    return;
  }
  const toolbar = chartHost.querySelector(".tcw-toolbar");
  const group = toolbar?.querySelector(".tcw-tf-group");
  if (!toolbar || !group) return;
  const menu = toolbar.querySelector('[data-part="toolbar.timeframeMenu"]');
  const anchor = menu || group;
  if (bar.parentElement !== toolbar || bar.previousElementSibling !== anchor) {
    anchor.insertAdjacentElement("afterend", bar);
  }
}
function getStarredTimeframes() {
  // Only explicit favourites are eligible; ordinary visible timeframe buttons
  // must not silently trigger background network traffic.
  return getFavoriteTimeframes()
    .slice(0, 8)
    .map(value => getAllTimeframes().find(item => item[0] === value))
    .filter(Boolean);
}

function scheduleFavoriteHistoryPreload() {
  if (favoritePreloadTimer !== null) window.clearTimeout(favoritePreloadTimer);
  const generation = ++favoritePreloadGeneration;
  const owner = feed;
  const symbol = widget?.getSymbol?.();
  if (!owner || !symbol) return;
  const current = widget?.getTimeframe?.();
  const timeframes = [...new Set(getStarredTimeframes().map(item => item[0]))]
    .filter(timeframe => timeframe !== current)
    .slice(0, 8);
  if (!timeframes.length) return;

  favoritePreloadTimer = window.setTimeout(async () => {
    favoritePreloadTimer = null;
    for (const timeframe of timeframes) {
      if (generation !== favoritePreloadGeneration || feed !== owner || widget?.getSymbol?.() !== symbol) return;
      try {
        await owner.preloadBars({ symbol, timeframe, countBack: 1500 });
      } catch {
        // Preloading is opportunistic; the active chart remains in control of errors.
      }
    }
  }, 1800);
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
    button.textContent = formatTimeframe(value);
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
  const owner = socket;
  const generation = ++mobileQuoteGeneration;
  if (mobileQuoteStop) mobileQuoteStop();
  mobileQuoteStop = null;
  mobileQuoteSymbol = symbol;
  mobileDayBaseline = null;
  $("#mobile-quote-symbol").textContent = symbol;
  $("#mobile-quote-price").textContent = "—";
  $("#mobile-quote-percent").textContent = "—";
  $("#mobile-quote-change").textContent = "24h —";

  try {
    await owner.connect();
    if (socket !== owner || mobileQuoteSymbol !== symbol || generation !== mobileQuoteGeneration) return;
    const response = await owner.request({ ticks_history: symbol, style: "candles", granularity: 86400, count: 2, end: "latest" });
    if (socket !== owner || mobileQuoteSymbol !== symbol || generation !== mobileQuoteGeneration) return;
    const candles = response.candles || [];
    if (candles.length >= 2) mobileDayBaseline = Number(candles[candles.length - 2].close);
  } catch {
    // A reconnect will call this again; do not create a second connection loop here.
  }

  if (socket !== owner || mobileQuoteSymbol !== symbol || generation !== mobileQuoteGeneration) return;
  if (owner.ws?.readyState !== WebSocket.OPEN) return;
  mobileQuoteStop = owner.subscribeTicks(symbol, tick => {
    if (!tick || socket !== owner || mobileQuoteSymbol !== symbol || generation !== mobileQuoteGeneration) return;
    const price = Number(tick.quote);
    if (Number.isFinite(price)) renderMobileQuote(symbol, price);
  });
}
function setupMobileChartHeader() {
  const header = $("#mobile-chart-header");
  if (!header || header.dataset.ready === "true") return;
  header.dataset.ready = "true";
  const bookmark = $("#mobile-bookmark");
  const actions = header.querySelector(".mobile-chart-actions");
  if (actions && !actions.querySelector("[data-mobile-history='undo']")) {
    const makeHistoryButton = (action, path) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "od-mobile-history-action";
      button.dataset.mobileHistory = action;
      button.setAttribute("aria-label", action === "undo" ? "Undo" : "Redo");
      button.title = action === "undo" ? "Undo" : "Redo";
      button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>';
      button.addEventListener("click", () => {
        const pattern = action === "undo" ? /undo/i : /redo/i;
        const native = [...chartHost.querySelectorAll("button,[role='button']")].find(node =>
          !node.classList.contains("od-mobile-history-action") &&
          node.getClientRects().length &&
          pattern.test([node.getAttribute("aria-label"), node.title, node.dataset.role, node.textContent].join(" "))
        );
        if (native) { native.click(); return; }
        const key = action === "undo" ? "z" : "y";
        const event = new KeyboardEvent("keydown", {key, code:"Key" + key.toUpperCase(), ctrlKey:true, bubbles:true, cancelable:true});
        chartHost.dispatchEvent(event);
        document.dispatchEvent(new KeyboardEvent("keydown", {key, code:"Key" + key.toUpperCase(), ctrlKey:true, bubbles:true, cancelable:true}));
      });
      return button;
    };
    const undo = makeHistoryButton("undo", "M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14h-2");
    const redo = makeHistoryButton("redo", "m15 14 5-5-5-5m5 5h-9a7 7 0 0 0 0 14h2");
    bookmark?.after(undo, redo);
  }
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
  $("#mobile-layouts")?.addEventListener("click", () => {
    const button = $("#mobile-layouts");
    if (button) {
      button.classList.remove("tcw-switch-camera-animate");
      void button.offsetWidth;
      button.classList.add("tcw-switch-camera-animate");
      window.clearTimeout(button._cameraAnimationTimer);
      button._cameraAnimationTimer = window.setTimeout(() => button.classList.remove("tcw-switch-camera-animate"), 450);
    }
    chartHost.querySelector('[data-role="screenshot"]')?.click();
  });
  $("#mobile-fullscreen")?.addEventListener("click", () => { const shell = $("#chart-shell"); if (!shell) return; if (document.fullscreenElement === shell) { document.exitFullscreen?.(); return; } if (shell.requestFullscreen) { shell.requestFullscreen().catch(error => console.error("Unable to enter chart fullscreen", error)); } else { console.warn("Fullscreen is not supported by this browser"); } });
  document.addEventListener("click", event => {
    if (event.target.closest(".mobile-chart-header")) syncBookmark();
  });
  header._syncBookmark = syncBookmark;
}
function syncMobileWatchlistSheet() {
  if (!window.matchMedia("(max-width: 700px)").matches) return false;
  const panel = chartHost.querySelector(".tcw-dock-panel:has(.tcw-watchlist)");
  if (!panel) return false;
  panel.classList.add("mobile-more-sheet", "od-mobile-watchlist-sheet");
  if (!panel.querySelector(":scope > .mobile-more-handle")) {
    const handle = document.createElement("div");
    handle.className = "mobile-more-handle";
    handle.setAttribute("aria-hidden", "true");
    panel.prepend(handle);
  }
  return true;
}

function renderMobileTimeframeButtons(slot) {
  if (!slot || !window.matchMedia("(max-width: 700px)").matches) return;
  let bar = slot.querySelector(".od-mobile-timeframe-buttons");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "od-mobile-timeframe-buttons";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Starred chart timeframes");
    slot.append(bar);
  }
  // The mobile strip must reflect the user's actual favourites, never a hardcoded list.
  bar.replaceChildren();
  getFavoriteTimeframes().forEach(value => {
    const option = getAllTimeframes().find(item => item[0] === value);
    if (!option) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "od-mobile-timeframe";
    button.dataset.timeframe = value;
    button.textContent = formatTimeframe(value);
    button.title = option[1];
    button.setAttribute("aria-label", "Set timeframe to " + option[1]);
    button.addEventListener("click", async event => {
      event.preventDefault();
      event.stopPropagation();
      if (!widget) return;
      try {
        await widget.setTimeframe(value);
        syncMobileTimeframeSelection();
      } catch (error) {
        console.error("Unable to set mobile timeframe", value, error);
      }
    });
    bar.append(button);
  });
  const nativeGroup = slot.querySelector(".tcw-tf-group");
  if (nativeGroup) nativeGroup.hidden = true;
  const menu = slot.querySelector("#mobile-timeframe-menu");
  if (menu) {
    menu.hidden = false;
    menu.style.removeProperty("display");
    if (menu.parentElement !== slot || menu.nextElementSibling !== bar) slot.insertBefore(menu, bar);
  }
  syncMobileTimeframeSelection();
}
function syncMobileTimeframeSelection() {
  const current = widget?.getTimeframe?.();
  document.querySelectorAll("#mobile-timeframes .od-mobile-timeframe").forEach(button => {
    const selected = button.dataset.timeframe === current;
    button.classList.toggle("is-current", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
}

function setupMobileNavigation() {
  const nav = document.querySelector(".mobile-market-nav");
  const timeframeSlot = $("#mobile-timeframes");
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
  const syncMobileTopToolbar = () => {
    const mobile = isMobile();
    const controls = chartHost.querySelectorAll("button, [role='button'], [data-role], .tcw-tf-group");
    controls.forEach(node => {
      if (!mobile) {
        if (node.dataset.odMobileToolbarHidden === "true") {
          node.style.removeProperty("display");
          delete node.dataset.odMobileToolbarHidden;
        }
        return;
      }
      const role = String(node.dataset.role || "").toLowerCase().replace(/[-_]/g, "");
      const label = [node.getAttribute("aria-label"), node.getAttribute("title"), node.textContent]
        .filter(Boolean).join(" ").replace(/\s+/g, " ").trim().toLowerCase();
      const hide = node.classList.contains("tcw-tf-group")
        || /^(symbol|symbolinfo|timeframe|charttype|indicators|compare|addsymbol|more|overflow|moreoptions)$/.test(role)
        || /symbol\s*info|timeframe(?:\s*\([^)]*\))?|chart\s*style|chart\s*type|indicators|compare|add\s*symbol|^more$|more\s*options|^\.\.\.$|^…$|^ellipsis$|^overflow$/.test(label)
        || (node.tagName === "BUTTON" && /^[.…]{3}$/.test((node.textContent || "").trim()))
      if (hide) {
        node.style.setProperty("display", "none", "important");
        node.dataset.odMobileToolbarHidden = "true";
      }
    });
  };
  const placeClock = () => {
    const clock = chartHost.querySelector(".tcw-status-clock");
    const destination = chartHost.querySelector(".tcw-status-right");
    if (!isMobile() && clock && destination && clock.parentElement !== destination) destination.append(clock);
  };
  const placeTimeframes = () => {
    if (!timeframeGroup) {
      timeframeGroup = chartHost.querySelector(".tcw-tf-group") || timeframeSlot.querySelector(".tcw-tf-group");
    }
    if (!timeframeGroup) return;
    const destination = isMobile() ? timeframeSlot : chartHost.querySelector(".tcw-toolbar");
    if (destination && timeframeGroup.parentElement !== destination) {
      if (isMobile()) {
        timeframeSlot.append($("#mobile-timeframe-menu"));
        timeframeSlot.append(timeframeGroup);
      } else destination.insertBefore(timeframeGroup, destination.children[2] || null);
    }
    if (isMobile()) {
      renderMobileTimeframeButtons(timeframeSlot);
    } else {
      timeframeSlot.querySelector(".od-mobile-timeframe-buttons")?.remove();
      if (timeframeGroup) timeframeGroup.hidden = false;
      placeFavoriteTimeframeBar();
      normalizeMobileNativeTimeframeLabels(timeframeGroup);
    }
    // The timeframe row is moved outside chartHost on phones, so observe the
    // row itself; the chart-wide observer cannot see later native rerenders.
    if (isMobile() && !timeframeGroup._odMobileLabelObserver) {
      timeframeGroup._odMobileLabelObserver = new MutationObserver(() => {
        normalizeMobileNativeTimeframeLabels(timeframeGroup);
      });
      timeframeGroup._odMobileLabelObserver.observe(timeframeGroup, {
        childList: true, subtree: true, characterData: true
      });
    }
  };
  const menuButton = $("#mobile-timeframe-menu");
  menuButton?.addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); openTimeframeMenu(menuButton); });
  const sync = () => {
    syncMobileTopToolbar();
    placeTimeframes();
    placeClock();
    updatePair();
  };
  // The widget creates the toolbar and clock before onReady. Sync there,
  // then only on viewport changes instead of observing the entire chart DOM.
  nav._syncMarketNavigation = sync;
  const toolbarObserver = new MutationObserver(() => syncMobileTopToolbar());
  toolbarObserver.observe(chartHost, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label", "title", "data-role"] });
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
      case "watchlist": {
        widget.openPanel("watchlist");
        if (!syncMobileWatchlistSheet()) {
          const observer = new MutationObserver(() => {
            if (syncMobileWatchlistSheet()) observer.disconnect();
          });
          observer.observe(chartHost, {childList:true, subtree:true});
          window.setTimeout(() => observer.disconnect(), 4000);
        }
        break;
      }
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
  const getStarredPairs = () => new Set(widget.getWatchlists().flatMap(group =>
    (group.symbols || []).map(entry => typeof entry === "string" ? entry : entry.symbol)
  ));
  const render = () => {
    const query = input.value.trim().toLowerCase();
    const starredPairs = getStarredPairs();
    const rows = activeSymbols
      .filter(item => [item.symbol,item.display_name,item.market_display_name].join(" ").toLowerCase().includes(query))
      .sort((a,b) => Number(starredPairs.has(b.symbol)) - Number(starredPairs.has(a.symbol)));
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
      const saved = starredPairs.has(item.symbol); star.classList.toggle("is-starred",saved);
      star.textContent = saved ? "★" : "☆"; star.title = saved ? "Remove from starred pairs" : "Star pair";
      star.setAttribute("aria-label",star.title);
      star.addEventListener("click", e => { e.stopPropagation(); if (getStarredPairs().has(item.symbol)) widget.removeFromWatchlist(item.symbol); else widget.addToWatchlist(item.symbol); render(); });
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


/* Overdesk floating drawing dock.
   Motion model follows the supplied Dock component: spring magnification,
   pointer-distance falloff, and a damped ballistic hop on selection. */
function odOverlayHost() {
  return document.fullscreenElement?.id === "chart-shell" ? document.fullscreenElement : document.body;
}
document.addEventListener("fullscreenchange", () => {
  const host = odOverlayHost();
  document.querySelectorAll(".od-dock,.od-timeframe-menu,.od-custom-timeframe").forEach(node => {
    if (node.parentElement !== host) host.append(node);
  });
  window.dispatchEvent(new Event("resize"));
  requestAnimationFrame(() => {
    odSync();
    odFit();
    odClampPosition();
    odWake();
  });
});
const OD_GRIP='<svg viewBox="0 0 16 16" aria-hidden="true"><g fill="currentColor"><circle cx="4" cy="4" r="1.25"/><circle cx="8" cy="4" r="1.25"/><circle cx="12" cy="4" r="1.25"/><circle cx="4" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12" cy="8" r="1.25"/><circle cx="4" cy="12" r="1.25"/><circle cx="8" cy="12" r="1.25"/><circle cx="12" cy="12" r="1.25"/></g></svg>';
let odDock=null,odSource=null,odTools=[],odObserver=null,odPageObserver=null,odPos=null,odFrame=0;
const OD={base:44,gap:8,pad:9,hop:.4,hopTime:.38};
const odReduced=!!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
let odMotion=new Map(),odLast=0,odAlive=true;
function odName(button,index){return button.getAttribute("aria-label")||button.title||button.textContent.trim()||"Drawing tool "+(index+1);}
function odNativeBars(){
 return [...document.querySelectorAll(".tcw-portal .tcw-favorites-bar, .tcw-favorites-bar")];
}
function odHideNative(){
 odNativeBars().forEach(bar=>{
  bar.style.setProperty("display","none","important");
  bar.style.setProperty("visibility","hidden","important");
  bar.style.setProperty("opacity","0","important");
  bar.style.setProperty("pointer-events","none","important");
  bar.setAttribute("aria-hidden","true");
 });
}
function odClampPosition(){
 if(!odDock||odDock.hidden)return;
 const r=odDock.getBoundingClientRect(),gap=8;
 odPos=odPos|| (window.matchMedia("(max-width:700px)").matches
  ? {left:Math.max(gap,window.innerWidth-r.width-gap),top:Math.max(gap,(window.innerHeight-r.height)/2)}
  : {left:Math.max(gap,(window.innerWidth-r.width)/2),top:Math.max(gap,window.innerHeight-r.height-88)});
 odPos.left=Math.min(Math.max(gap,odPos.left),Math.max(gap,window.innerWidth-r.width-gap));
 odPos.top=Math.min(Math.max(gap,odPos.top),Math.max(gap,window.innerHeight-r.height-gap));
 odDock.style.left=odPos.left+"px";odDock.style.top=odPos.top+"px";
}
function odFit(){
 if(!odDock||!odTools.length)return;
 const mobile=window.matchMedia("(max-width:700px)").matches;
 const available=mobile?window.innerHeight-40:window.innerWidth-40;
 const total=odTools.length*(mobile?44:44)+Math.max(0,odTools.length-1)*8+18;
 const fit=Math.min(1,Math.max(.62,available/total));
 OD.base=Math.round((mobile?40:44)*fit);
 OD.gap=Math.max(5,Math.round(8*fit));
 OD.pad=Math.max(6,Math.round(9*fit));
 odDock.style.setProperty("--od-base",OD.base+"px");
 odDock.style.setProperty("--od-gap",OD.gap+"px");
 odDock.style.setProperty("--od-pad",OD.pad+"px");
 odDock.classList.toggle("od-dock--vertical",mobile);
}
function odEntry(i){
 let s=odMotion.get(i);
 if(!s){s={size:OD.base,velocity:0,lift:0,rise:0,gravity:0,launch:0,hopping:false,node:null,drawn:""};odMotion.set(i,s);}
 return s;
}
function odWake(){if(!odFrame){odLast=performance.now();odFrame=requestAnimationFrame(odTick);}}
function odTick(now){
 odFrame=0;if(!odAlive||!odDock)return;
 const dt=Math.min(1/30,Math.max(.001,(now-odLast)/1000));odLast=now;
 const vertical=odDock.classList.contains("od-dock--vertical");
 let moving=false;
 odTools.forEach((tool,i)=>{
  const node=odDock.querySelector('[data-od-index="'+i+'"]');if(!node)return;
  const s=odEntry(i);
  if(!odReduced&&s.hopping){
   const steps=Math.max(1,Math.ceil(dt*240)),h=dt/steps;
   for(let n=0;n<steps;n++){
    s.rise-=s.gravity*h;s.lift+=s.rise*h;
    if(s.lift<=0){s.lift=0;s.rise*=-.36;if(s.rise<s.launch*.2){s.rise=0;s.hopping=false;node.removeAttribute("data-hop");break;}}
   }
  }
  if(s.hopping)moving=true;
  const draw=s.lift.toFixed(2)+":"+vertical;
  if(draw===s.drawn&&s.node===node)return;s.drawn=draw;s.node=node;
  const tile=node.querySelector(".od-dock-tile");
  if(tile)tile.style.transform=vertical?"translate("+s.lift+"px,0px)":"translate(0px,"+(-s.lift)+"px)";
 });
 if(moving)odFrame=requestAnimationFrame(odTick);
}
function odHop(i){
 if(odReduced||i<0)return;const s=odEntry(i),node=odDock?.querySelector('[data-od-index="'+i+'"]');
 if(!node)return;
 const height=s.size*OD.hop;s.gravity=8*height/(OD.hopTime*OD.hopTime);s.launch=s.gravity*OD.hopTime/2;s.rise=s.launch;s.lift=0;s.hopping=true;node.setAttribute("data-hop","");odWake();
}
function odRender(){
 if(!odDock)return;
 odDock.hidden=!odTools.length;odDock.innerHTML="";
 if(!odTools.length)return;
 const grip=document.createElement("span");grip.className="od-dock-grip";grip.title="Drag toolbar";grip.setAttribute("aria-label","Drag toolbar");grip.innerHTML=OD_GRIP;odDock.append(grip);
 odTools.forEach((tool,i)=>{
  const b=document.createElement("button");b.type="button";b.className="od-dock-item";b.dataset.odIndex=String(i);b.setAttribute("aria-label",tool.name);b.title=tool.name;
  const tile=document.createElement("span");tile.className="od-dock-tile";
  const face=document.createElement("span");face.className="od-dock-face";
  const svg=tool.button.querySelector("svg");if(svg)face.innerHTML=svg.outerHTML;else face.innerHTML=tool.button.innerHTML;
  tile.append(face);b.append(tile);
  const label=document.createElement("span");label.className="od-dock-label";label.textContent=tool.name;b.append(label);
  b.addEventListener("click",()=>{odHop(i);tool.button.click();});
  odDock.append(b);
 });
 odFit();odMotion.clear();odTools.forEach((_,i)=>odEntry(i));odClampPosition();odWake();
}
function odSync(){
 if(!odDock)return;odHideNative();
 const bars=odNativeBars();odSource=bars.find(b=>b.querySelector(".tcw-favorites-tool"))||bars[0]||null;
 if(odSource&&odObserver){
  odObserver.disconnect();odObserver.observe(odSource,{subtree:true,childList:true,attributes:true,attributeFilter:["class","aria-pressed","hidden"]});
 }
 const buttons=[...(odSource?.querySelectorAll(".tcw-favorites-tool")||[])];
 const next=buttons.map((button,index)=>({key:button.dataset.toolValue||button.dataset.tool||button.getAttribute("aria-label")||String(index),button,name:odName(button,index)}));
 const changed=next.length!==odTools.length||next.some((x,i)=>x.key!==odTools[i]?.key||x.button!==odTools[i]?.button||x.name!==odTools[i]?.name);
 if(changed){odTools=next;odRender();}
 else odTools.forEach((t,i)=>odDock.querySelector('[data-od-index="'+i+'"]')?.classList.toggle("is-active",t.button.classList.contains("tcw-active")||t.button.getAttribute("aria-pressed")==="true"));
}
function initOverdeskDock(){
 if(odDock)return;
 document.querySelectorAll(".od-dock").forEach(node=>node.remove());
 odDock=document.createElement("div");odDock.className="od-dock";odDock.setAttribute("role","toolbar");odDock.setAttribute("aria-label","Starred drawing tools");odDock.hidden=true;odOverlayHost().append(odDock);
 let drag=null;
 odDock.addEventListener("pointerdown",e=>{
  if(!e.target.closest(".od-dock-grip"))return;
  const r=odDock.getBoundingClientRect();drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:r.left,top:r.top};odDock.classList.add("is-dragging");e.preventDefault();
  odDock.setPointerCapture?.(e.pointerId);
 });
 odDock.addEventListener("pointermove",e=>{if(!drag||drag.id!==e.pointerId)return;odPos={left:drag.left+e.clientX-drag.x,top:drag.top+e.clientY-drag.y};odClampPosition();});
 const end=e=>{if(!drag||(e&&drag.id!==e.pointerId))return;drag=null;odDock.classList.remove("is-dragging");};
 odDock.addEventListener("pointerup",end);odDock.addEventListener("pointercancel",end);
 odPageObserver=new MutationObserver(()=>odSync());odPageObserver.observe(document.body,{childList:true,subtree:true});
 odObserver=new MutationObserver(()=>odSync());odSync();
 window.addEventListener("resize",()=>{odFit();odClampPosition();odWake();});
}


function setupMobileGoLive(chart) {
  mobileChartApi = chart || mobileChartApi;
  if (!mobileChartApi) return;
  const timeScale = mobileChartApi.timeScale?.();
  if (!timeScale || typeof timeScale.scrollToRealTime !== "function" || typeof timeScale.scrollPosition !== "function") return;
  if (!mobileGoLiveButton?.isConnected) {
    mobileGoLiveButton = document.createElement("button");
    mobileGoLiveButton.type = "button";
    mobileGoLiveButton.className = "od-mobile-go-live";
    mobileGoLiveButton.setAttribute("aria-label", "Return to latest price");
    mobileGoLiveButton.title = "Return to latest price";
    mobileGoLiveButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13m-5-5 5 5-5 5"/></svg>';
    mobileGoLiveButton.hidden = true;
    mobileGoLiveButton.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const scale = mobileChartApi?.timeScale?.();
      // Returning to the live edge explicitly re-enables follow mode after a manual pan.
      const chart = mobileChartApi?.getChart?.() || mobileChartApi;
      chart?.setAutoScroll?.(true);
      if (typeof chart?.scrollToEnd === "function") chart.scrollToEnd();
      else if (typeof scale?.scrollToRealTime === "function") scale.scrollToRealTime();
    });
    chartHost.append(mobileGoLiveButton);
  }
  const sync = () => {
    const scale = mobileChartApi?.timeScale?.();
    if (!scale || !mobileGoLiveButton) return;
    const isMobile = window.matchMedia("(max-width: 700px)").matches;
    mobileGoLiveButton.hidden = !(isMobile && Number(scale.scrollPosition?.()) > 0.25);
  };
  if (!timeScale._odGoLiveSubscribed && typeof timeScale.subscribeVisibleLogicalRangeChange === "function") {
    timeScale._odGoLiveSubscribed = true;
    timeScale.subscribeVisibleLogicalRangeChange(sync);
  }
  if (!chartHost._odGoLiveSyncBound) {
    chartHost._odGoLiveSyncBound = true;
    window.addEventListener("resize", sync, { passive: true });
    chartHost.addEventListener("touchend", sync, { passive: true });
    chartHost.addEventListener("pointerup", sync, { passive: true });
  }
  sync();
}

function setupMobilePriceAxisLongPress() {
  if (!chartHost || chartHost._odPriceAxisLongPress) return;
  chartHost._odPriceAxisLongPress = true;
  const media = window.matchMedia("(max-width: 700px)");
  let press = null;
  let timer = null;
  const clear = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    press = null;
  };
  chartHost.addEventListener("touchstart", event => {
    clear();
    if (!media.matches || event.touches.length !== 1) return;
    const touch = event.touches[0];
    // TradeCanvas attaches its context-menu handler to .tcw-root, not
    // necessarily to the canvas element that receives the touch.
    const inputRoot = chartHost.querySelector(".tcw-root");
    if (!inputRoot) return;
    const rect = inputRoot.getBoundingClientRect();
    const x = touch.clientX - rect.left;
    const y = touch.clientY - rect.top;
    // Only the right-hand vertical price scale is eligible.
    if (x < rect.width - 82 || y < 74 || y > rect.height - 58) return;
    press = { x: touch.clientX, y: touch.clientY, target: inputRoot, startedAt: Date.now() };
  }, { capture: true, passive: true });
  chartHost.addEventListener("touchmove", event => {
    if (!press || event.touches.length !== 1) { clear(); return; }
    const touch = event.touches[0];
    if (Math.hypot(touch.clientX - press.x, touch.clientY - press.y) > 12) clear();
  }, { capture: true, passive: true });
  chartHost.addEventListener("touchend", event => {
    if (!press || event.touches.length !== 0) { if (event.touches.length) clear(); return; }
    const saved = press;
    press = null;
    // TradeCanvas suppresses contextmenu for 800ms after touchend.
    // Wait just beyond that guard, but only for a genuine long press.
    if (Date.now() - saved.startedAt < 500) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (!media.matches || !saved.target?.isConnected) return;
      saved.target.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, view: window,
        clientX: saved.x, clientY: saved.y, button: 2, buttons: 0
      }));
    }, 850);
  }, { capture: true, passive: true });
  chartHost.addEventListener("touchcancel", clear, { capture: true, passive: true });
  if (media.addEventListener) media.addEventListener("change", clear);
  else media.addListener(clear);
}
function suppressMobilePinnedTooltip() {
  if (chartHost._odSuppressPinnedTooltip) return;
  chartHost._odSuppressPinnedTooltip = true;
  const media = window.matchMedia("(max-width: 700px)");
  const hidePinned = () => {
    if (!media.matches) return;
    // TradeCanvas' pinned OHLC card is distinct from the live crosshair.
    // Its first child is the small "Pinned" badge; hide only that card.
    chartHost.querySelectorAll("div").forEach(node => {
      if (node.dataset.odPinnedHidden === "true") return;
      const first = node.firstElementChild;
      if (!first || first.children.length < 1) return;
      const badgeText = (first.textContent || "").trim();
      if (badgeText !== "Pinned") return;
      node.dataset.odPinnedHidden = "true";
      node.style.setProperty("display", "none", "important");
    });
  };
  const observer = new MutationObserver(hidePinned);
  observer.observe(chartHost, {childList:true,subtree:true,characterData:true});
  hidePinned();
  if (media.addEventListener) media.addEventListener("change", hidePinned);
  else media.addListener(hidePinned);
}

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
      historyLimit: 5000,
      historyPageSize: 5000,
      persistLayouts: { keyPrefix: "overdesk-market:layouts:", debounceMs: 1500 },
      persistSettings: { key: "overdesk-market:chart-settings" },
      watchlist: {
        persist: true,
        sparkline: false,
        lists: [{ id: "overdesk-market-watchlist", name: "Watchlist", symbols: [] }]
      },
      layouts: true,
      indicatorTemplates: true,
      drawingTools: true,
      // Preserve the starred drawing-tools toolbar and its starter favourites.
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
        // A viewport anchor belongs to its symbol; never carry it to another market.
        timeframeViewportSequence += 1;
        pendingTimeframeViewport = null;
        updateMobilePair(symbol);
        watchMobileQuote(symbol);
        scheduleFavoriteHistoryPreload();
        $("#mobile-chart-header")._syncBookmark?.();
      },
      onTimeframeChange: timeframe => {
        updateMobilePair(undefined, timeframe);
        if (window.matchMedia("(max-width: 700px)").matches) syncMobileTimeframeSelection();
        else placeFavoriteTimeframeBar(timeframe);

        // TradeCanvas replaces the series on a timeframe switch. Capture the
        // visible time window first and request enough bars to cover it, so
        // the chart can restore the same position and zoom after the snapshot.
        const chart = widget?.getChart?.();
        const visible = chart?.getVisibleTimeRange?.();
        const sequence = ++timeframeViewportSequence;
        const validVisible = visible
          && Number.isFinite(Number(visible.from))
          && Number.isFinite(Number(visible.to))
          && Number(visible.to) > Number(visible.from);
        pendingTimeframeViewport = validVisible
          ? {
              from: Number(visible.from),
              to: Number(visible.to),
              timeframe,
              symbol: widget?.getSymbol?.(),
              sequence,
              queued: false
            }
          : null;

        const seconds = timeframeSecondsForHistory(timeframe);
        if (validVisible && seconds > 0 && widget?.options) {
          const bars = chart?.getData?.() || [];
          const latestTime = Number(bars[bars.length - 1]?.time);
          widget.options.historyLimit = calculateTimeframeHistoryLimit(
            visible,
            Number.isFinite(latestTime) ? latestTime : visible.to,
            seconds
          );
        }
        scheduleFavoriteHistoryPreload();
      },
      onReady: (_chart, readyWidget) => {
        if (_chart && !_chart._odTimeframeViewportRestore) {
          _chart._odTimeframeViewportRestore = true;
          const scheduleViewportRestore = event => {
            // Connection-status events arrive before the replacement series.
            // Only a real bars snapshot can be used as a viewport restore point.
            if (event?.payload?.kind !== "bars" || Number(event.payload.length) <= 0) return;
            const snapshot = pendingTimeframeViewport;
            if (!snapshot || snapshot.queued) return;
            snapshot.queued = true;

            // connectStream reapplies the saved per-symbol layout after its
            // first dataUpdate. Two paint turns ensure our user's viewport
            // wins over that later layout restore.
            window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
              const current = pendingTimeframeViewport;
              if (current !== snapshot
                || current.sequence !== timeframeViewportSequence
                || widget?.getChart?.() !== _chart
                || widget?.getSymbol?.() !== current.symbol
                || widget?.getTimeframe?.() !== current.timeframe) return;

              const seconds = timeframeSecondsForHistory(current.timeframe);
              const bars = _chart.getData?.() || [];
              if (!hasVisibleTimeRangeCoverage(current, bars, seconds)) {
                // Do not clamp to the left edge when the replacement series
                // still lacks the historical candles. A later bars snapshot
                // may complete the requested range and trigger restoration.
                current.queued = false;
                return;
              }

              _chart.setVisibleRange(current.from, current.to);
              window.requestAnimationFrame(() => {
                if (pendingTimeframeViewport !== current
                  || current.sequence !== timeframeViewportSequence
                  || widget?.getChart?.() !== _chart) return;

                // setVisibleRange resolves to the nearest candle boundary.
                // If the layout/stream moved the viewport again, correct it once more.
                const actual = _chart.getVisibleTimeRange?.();
                const seconds = timeframeSecondsForHistory(current.timeframe);
                const tolerance = Math.max(1000, seconds * 1500);
                const moved = !actual
                  || Math.abs(actual.from - current.from) > tolerance
                  || Math.abs(actual.to - current.to) > tolerance;
                if (moved) _chart.setVisibleRange(current.from, current.to);
                pendingTimeframeViewport = null;
              });
            }));
          };

          _chart.on("dataUpdate", scheduleViewportRestore);
        }
        setupMobileGoLive(_chart);
        setupMobileChartHeader();
        setupMobileNavigation();
        watchMobileQuote(readyWidget.getSymbol());
        $("#mobile-chart-header")._syncBookmark?.();
        // Keep the custom starred drawing-tools toolbar available on every chart load.
        initOverdeskDock();
        installDockThemeButton();
        // Keep the native timeframe labels owned by TradeCanvas. Only replace the row when favourites are explicitly enabled.
        if (!chartHost._odTimeframeObserver) {
          chartHost._odTimeframeObserver = new MutationObserver(() => {
            placeFavoriteTimeframeBar();
          });
          chartHost._odTimeframeObserver.observe(chartHost, { childList: true, subtree: true, characterData: true });
        }
        placeFavoriteTimeframeBar();
      }
    });
    installDockThemeButton();
    suppressMobilePinnedTooltip();
    setupMobilePriceAxisLongPress();
    setupMobileGoLive(mobileChartApi);
    const theme = dark ? "dark" : "light";
    const root = chartHost.querySelector(".tcw-root");
    if (root) {
      root.dataset.theme = theme;
      root.style.colorScheme = theme;
    }
    setupMobileNavigation();
    hideMarketConnectionState();
    setConnection(false, "Connecting to Deriv…");
    return widget;
  } catch (error) {
    widget = null;
    setConnection(false, "Chart startup failed");
    // Never expose raw module URLs, chunk filenames, or browser import errors
    // in the chart UI. Those details are useful for diagnostics, not customers.
    showMarketConnectionState(
      "Chart temporarily unavailable",
      "Please check your connection and try again.",
      true
    );
    return null;
  }
}

async function startConnection() {
  if (connecting) return;
  if (initialRetryTimer) {
    clearTimeout(initialRetryTimer);
    initialRetryTimer = null;
  }
  connecting = true;
  const previousSocket = socket;
  const previousFeed = feed;
  const previousSymbols = activeSymbols;
  let nextSocket = null;
  try {
    if (!widget && !await initMarketPlatform()) return;
    setConnection(false, "Connecting to Deriv…");
    nextSocket = new DerivSocket();
    nextSocket.onState = state => {
      // Only the active shared socket may update the page-level connection UI.
      if (socket !== nextSocket) return;
      if (state === "connecting") {
        setConnection(false, "Reconnecting to Deriv…");
      } else if (state === "disconnected") {
        if (mobileQuoteStop) { mobileQuoteStop(); mobileQuoteStop = null; }
        setConnection(false, "Reconnecting to Deriv…");
      } else if (state === "connected") {
        setConnection(true, "Deriv connected");
        if (mobileQuoteSymbol) void watchMobileQuote(mobileQuoteSymbol);
      }
    };
    await nextSocket.connect();
    const active = await nextSocket.activeSymbols();
    if (!active.length) throw new Error("Deriv returned no active markets.");

    const nextFeed = new DerivFeed(nextSocket, active);
    if (mobileQuoteStop) { mobileQuoteStop(); mobileQuoteStop = null; }

    socket = nextSocket;
    feed = nextFeed;
    activeSymbols = active;
    for (const subscription of pendingQuoteSubscriptions) {
      subscription.stop?.();
      subscription.stop = nextFeed.subscribeQuotes(subscription.symbols, subscription.onQuotes);
    }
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
    if (!defaultLayoutInitialized) {
      defaultLayoutInitialized = true;
      try {
        const layoutSession = widget.getLayoutSession?.();
        if (layoutSession) {
          const savedLayouts = await layoutSession.list();
          const defaultLayout = savedLayouts.find(layout => layout.name === "Default");
          const restored = defaultLayout ? await layoutSession.open(defaultLayout.id) : false;
          if (!restored) await layoutSession.saveAs("Default");
        }
      } catch (layoutError) {
        defaultLayoutInitialized = false;
        console.warn("Unable to restore the saved market chart layout", layoutError);
      }
    }
    scheduleFavoriteHistoryPreload();
    const refreshMarketSchedule = async () => {
      try {
        await nextFeed.loadTradingTimes();
        if (feed === nextFeed && widget) {
          widget.getChart()?.setSymbolInfo(nextFeed.symbolInfo(widget.getSymbol()));
        }
      } catch (scheduleError) {
        console.warn("Unable to refresh Deriv market trading times", scheduleError);
      }
    };
    void refreshMarketSchedule();
    if (marketScheduleTimer === null) {
      marketScheduleTimer = window.setInterval(() => {
        const currentFeed = feed;
        if (!currentFeed) return;
        void currentFeed.loadTradingTimes().then(() => {
          if (feed === currentFeed && widget) {
            widget.getChart()?.setSymbolInfo(currentFeed.symbolInfo(widget.getSymbol()));
          }
        }).catch(scheduleError => console.warn("Unable to refresh Deriv market trading times", scheduleError));
      }, 6 * 60 * 60 * 1000);
    }
    if (previousFeed && previousFeed !== nextFeed) previousFeed.destroy();
    if (previousSocket && previousSocket !== nextSocket) previousSocket.close();

    updateMobilePair();
    initialRetryAttempt = 0;
    if (initialRetryTimer) {
      clearTimeout(initialRetryTimer);
      initialRetryTimer = null;
    }
    hideMarketConnectionState();
    setConnection(true, "Deriv connected");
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
    // Before the chart stream is established, there is no StreamManager yet
    // to own reconnects. Retry startup here with capped backoff; once connected,
    // the chart's existing ReconnectManager takes over all further recovery.
    if (!previousStillOpen && !initialRetryTimer) {
      const delay = Math.min(30000, 2000 * (2 ** Math.min(initialRetryAttempt, 4)));
      initialRetryAttempt += 1;
      initialRetryTimer = setTimeout(() => {
        initialRetryTimer = null;
        void startConnection();
      }, delay);
    }
  } finally {
    connecting = false;
  }
}

chartHost.addEventListener("click", event => {
  const timeframeControl = event.target.closest('[data-role="timeframes"]');
  if (timeframeControl) {
    event.preventDefault();
    event.stopImmediatePropagation();
    openTimeframeMenu(timeframeControl);
    return;
  }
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
