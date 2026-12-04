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


## Drawing defaults and timeframe navigation
- Accepted edits in a drawing's settings become the reusable visual style and tool-option defaults for new drawings of that same tool. Defaults are stored per drawing type and are separate from the drawing's own text content.
- On timeframe changes, the chart keeps the visible time window and requests enough target-timeframe history to include the visible historical candles through the latest candle, within the 400,000-candle ceiling. Viewport restoration runs after the chart has reloaded its series and reapplied its saved symbol layout.


## Drawing style persistence and timeframe restoration (follow-up)
- Drawing styles edited in the drawing-style popover and compact selection toolbar are saved as persistent defaults for the corresponding drawing type, not only edits made in the full settings dialog.
- Viewport restoration now waits for a real replacement-candle data event, ignores connection-only events, and verifies the loaded series covers the saved historical timestamps before applying the range.
