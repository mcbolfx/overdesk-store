# Overdesk Market

Standalone charting workspace at `/market/`.

## Stack
- TradeCanvas chart engine (`@tradecanvas/chart`, MIT) for chart rendering, indicators, drawing tools, layouts and watchlists.
- Deriv public WebSocket market-data API for symbols, historical candles and live ticks.
- Plain static HTML, CSS and JavaScript. No trading-account login or account token is used.

## Deriv setup
1. Create an application in the Deriv API application settings and copy its numeric App ID.
2. Open Overdesk Market and select **Connect to Deriv**.
3. Enter the App ID. It is saved in this browser only; it is not an account credential.

The public market-data API uses `wss://ws.derivws.com/websockets/v3?app_id=...`. The app does not request account authorization and does not submit trades.

## Time handling
The chart symbol metadata uses `Africa/Lagos`. Deriv's 86,400-second daily candles begin at 00:00 UTC, which is 01:00 WAT (Nigeria time). The 1D interval therefore aligns with the requested Nigeria trading day.

## Current milestone
The first implementation includes Deriv symbol discovery, historical candle requests, live tick-to-candle updates, common intervals, local watchlists/layouts and the TradeCanvas chart workspace. Historical availability and Deriv request limits vary by instrument; this initial version does not promise 400,000 historical candles. Pagination and efficient local caching are the next data-layer milestone.

## Deployment
The repository is a static site. The app is self-contained under `market/`; do not move or edit the existing `marketdesk/` directory.
