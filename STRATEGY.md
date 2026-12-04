# Strategy — Selective Dip-Buy + Breadth-Confirmed Trend Ride

Bot for the BTC Ledger harness (`agent-fun/btc-ledger/v1`): start with 1 BTC paper, trade ETH, SOL and
RAY quoted in BTC over 288 fifteen-minute steps. Score = final BTC × (1 − worst drawdown), so every
decision weighs return against give-back. The bot is fully deterministic (no clock, no randomness):
the same candle stream always produces byte-identical decisions.

## Idea

Alt-vs-BTC prices mean-revert at short horizons and trend at longer ones, and round-trip fees cost
0.6%. The bot therefore trades rarely and demands two independent confirmations before risking BTC:

1. **Leader leg (trend ride).** Buy when an asset's 8-bar momentum is at least +2.0% (scaled by its
   recent volatility), its 32-bar trend is at least +1.2%, the median trend across the three assets
   is at least +0.6%, at least two assets are rising on the 8-bar window, price is at the 16-bar high
   area, and the slow EMA is rising. Size grows with trend strength (30% base, up to 48%).
2. **Pullback leg.** In a confirmed uptrend (32-bar trend ≥ +1.2%, fast EMA above slow EMA), buy a
   shallow dip (0.4–1.8% off the 8-bar high, z-score ≤ −0.7) that is already bouncing. Size 30%.
3. **Dip leg (mean reversion).** Buy a deep dip (z-score ≤ −1.7 against the fast EMA, at least 1.1%
   below the 16-bar high, volatility-scaled) that has started bouncing, only while the 32-bar trend
   is not collapsing (≥ −0.6%). Size 20–24%, one dip position at a time.

Every leg sizes in whole percent of total holdings (20–48%), respecting a gross-exposure cap (100%
when at least two assets trend up, 45% otherwise) and the cash the ledger will actually accept after
pending orders. If a strong candidate is blocked only by the cap, the bot rotates out of a much
weaker held position first and buys the next step.

## Exits

- Volatility-scaled stop: −2.0% (trend legs) or −2.0% (dip leg) from the blended entry, times a
  volatility multiplier clamped to [0.8, 1.6].
- Trend break: fast EMA falls 0.5% below the slow EMA (trend legs); a dip leg exits if the 32-bar
  trend collapses below −2.5%.
- Trailing exit: once a position is up at least 1.2%, sell on a pullback of 4.5% from its peak in a
  confirmed trend (1.3% unconfirmed); unconfirmed small gains also exit on a 1.3% pullback after
  4 bars, so fee-dragging noise positions do not linger.
- Dip take-profit: an unconfirmed dip sells into mean reversion (price back at the slow EMA with at
  least +0.9% gain); a dip that confirms into a trend is promoted to the trailing exit instead.
- Trend exit: 32-bar trend below −1.0% with the fast EMA below the slow EMA.
- Max hold: 120 bars in a confirmed trend, 32 otherwise. Cooldowns after exits (16 bars after a dip
  exit, 2–8 otherwise) and a soft budget of 12 filled trades keep turnover low.
- Drawdown guard: if step equity draws down 3.5% from its peak, all positions flatten to BTC and
  entries pause until the drawdown recovers to 1.2%.

## Safety nets

- Entries stop after step 280 (late fills have no time to pay the 0.6% round-trip fee).
- If no trade has filled by step 220, the bot buys 20% of the asset with the strongest 16-bar return
  so the entry always has at least one filled trade.
- Malformed input lines are answered with hold; state only advances on valid candles.

## Validation

Parameters were chosen for robustness, not peak practice score: walk-forward splits of the practice
window (first half / second half / quarters), sensitivity grids (plateau values preferred), and
synthetic-regime stress tests (up/down/chop/crash/V-shape paths with a shared market factor). The
portfolio mirror repeats the ledger arithmetic in exact integers (BigInt), so sizing and cash checks
track the replay; signals are float ratios of the same prices.
