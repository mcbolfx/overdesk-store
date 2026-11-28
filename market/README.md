# Overdesk Market

Standalone charting workspace at `/market/`.

## Interface and chart tools
- The workspace uses the compact Marketdesk-inspired chart layout.
- TradeCanvas supplies the chart engine, drawing tools, drawing favorites bar, indicators, layouts and chart interactions.
- The drawing favorites bar is seeded with commonly used tools; users can pin and unpin tools.
- The watchlist opens beside the chart and is persisted locally.
- Double-left-clicking the chart opens the radial timeframe dial at the click position. The dial switches the TradeCanvas chart interval.

## Market data
Deriv public WebSocket:
`wss://api.derivws.com/trading/v1/options/ws/public`

No account, App ID, password or API token is requested. The app only reads public symbols, historical candles and live ticks; it does not place trades or access account data.

## Time handling
The chart uses `Africa/Lagos`. Deriv's 86,400-second candle boundary at 00:00 UTC corresponds to 01:00 WAT, matching the requested 01:00–01:00 Nigeria daily candle.

## History
The feed requests historical data in pages. Deriv's available history and request limits vary by instrument. A 400,000-candle archive remains a target, not a guaranteed Deriv entitlement.

## Build and deployment
The GitHub Actions workflow clones the `mcbolfx/tradecanvas` fork, bundles it into `market/assets/build/`, and commits the browser bundle to this feature branch. Do not merge to `main` until the build, chart rendering, live feed, watchlist and mobile interactions have been tested.

The existing `marketdesk/` directory is intentionally untouched.


## Mobile gesture
Double-tap the chart surface to open the radial timeframe selector. Taps on toolbar controls and the watchlist retain their normal actions.
