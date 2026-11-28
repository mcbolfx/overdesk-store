# Overdesk Market

Standalone charting workspace at `/market/`.

## Stack
- The TradeCanvas chart engine is bundled from the `mcbolfx/tradecanvas` fork (MIT).
- Deriv's public WebSocket supplies market symbols, historical candles and live ticks.
- Static HTML, CSS and JavaScript. No trading account, App ID, password or API token is requested.

## Public market data
The app connects directly to:

`wss://api.derivws.com/trading/v1/options/ws/public`

The public endpoint requires no authentication. The browser requests active symbols, historical candles and tick subscriptions. It does not place trades or access account data.

## Time handling
The chart uses `Africa/Lagos`. Deriv's 86,400-second candle boundary at 00:00 UTC corresponds to 01:00 WAT, matching the requested 01:00–01:00 Nigeria daily candle. This is based on Deriv's native daily candle timestamps; it should be checked against live chart rendering before release.

## History
The feed requests history in pages and supports older-bar pagination through TradeCanvas. Deriv's available history and request limits can vary by instrument. A 400,000-candle archive is a target, not a guaranteed Deriv entitlement; persistent local caching and measured per-symbol coverage remain to be implemented.

## Build
The GitHub Actions workflow `.github/workflows/build-market.yml` clones the TradeCanvas fork, bundles its source into `market/assets/build/`, and commits the static browser bundle to this feature branch. The published site does not need a runtime bundler or npm install.

## Deployment
The app is self-contained under `market/`. Keep the existing `marketdesk/` directory untouched. Do not merge this feature branch into `main` until the generated build and live Deriv connection have been tested.
