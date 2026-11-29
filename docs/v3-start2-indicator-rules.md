# V3 start2 — indicator rules (`npm run start2`)

Implemented 28 Nov 2026. `tools/start2.js` is a second V3 loop: same
daily-driver shape as `tools/start.js`, different trade rules. `npm run
start` is untouched — same script, same files, same behaviour.

## Entry (all seven must hold on a closed 5m bar, CE side; PE is the mirror)

Kept from V3 (`src/entry-rules.js`, re-stated in `src/entry-rules2.js`
so `start` keeps its own path):

1. Close above VWAP (session VWAP, resets each IST day)
2. EMA 20 above EMA 50
3. RSI(14) above 50
4. MACD(12, 26, 9): line above signal, histogram > 0
5. Volume above Volume SMA(20) — skipped when there is no volume data
   (index candles carry none, exactly as in `start`)

Added for start2:

6. **Supertrend bullish** — direction −1, period 10, multiplier 3.0
   (Pine v6 port, `src/indicators.js` `supertrendSeries`, identical to
   the old main-branch port)
7. **Bollinger** — close above the middle band (SMA 20, 2 std dev)
   (`src/indicators.js` `bollingerSeries`)

The loop takes `suggestAll`'s tradeable setup and re-judges the same
closed bars with all seven (`evaluateEntry2`); a fail blocks the entry
and the card records which checks failed. Regime classifier
(`src/regime.js`) and trade scorer (`src/trade-score.js`) are unchanged.

## Exit (indicator-based; any one fires, on a finished bar or a live tick)

CE side (PE is the mirror):

- `TARGET` — the index has moved +0.10% in the position's favour from the entry close (take-profit)
- `ST-FLIP` — Supertrend direction is bearish (+1)
- `BB-MID` — close crossed below the Bollinger middle band
- `EMA-X` — EMA 20 crossed below EMA 50
- `RSI-X` — RSI crossed below 50
- `VWAP` — close below VWAP

These replace the fixed T2 exit as the primary exit. Live exits cancel
the broker SL-M first, exactly like `start`'s `exitLivePosition`.

Change 29 Nov 2026 (backtested on 2015-2026 NIFTY + 2015-2022 BANKNIFTY
5m bars): the `MACD-X` exit was removed — on 5m bars it fires on noise
and was the top churn driver (6,013 of 11,032 NIFTY exits), exiting
winners early and re-entering them at once. MACD is still an ENTRY
condition. Added the `TARGET` take-profit: exit when the index close
has moved +0.10% in the position's favour from the entry close. The
target lifts the directional win rate to ~46-50% (from ~34-36%) at the
cost of a smaller average move per trade.

Note: a live tick can flip an indicator intrabar and flip back — that
is inherent to tick-level exits, and a whipsaw exit is possible. The
trailing stop (below) is what banks profit against that.

## Trailing stop — hold every 5% profit (`src/trailing.js`)

- Initial SL stays **−5% of the actual fill premium**; the broker SL-M
  is placed at it immediately after entry, as in `start`.
- Ratchet in 5% profit steps off the fill:

  | premium reaches | trailing SL moves to |
  |---|---|
  | +5% | breakeven (entry) |
  | +10% | +5% |
  | +15% | +10% |
  | +20% | +15% (and so on) |

  The trade always keeps the last banked 5% step.
- The fixed **T2 (+45%) exit is REMOVED** in start2; the trail
  replaces it. T1 (+22%) stays as a log note only, as in `start`.
- Live: each ratchet MOVES the broker SL-M trigger price via the
  Upstox modify-order call (`UpstoxApi.modifyOrder`). If the modify
  fails, the old SL-M stays in place, the ratchet is NOT applied, the
  failure is logged loudly, and the modify is retried at most once a
  minute. A position is never left without a stop.
- Paper: the trailing level is tracked in memory and in the ledger
  record (`trailSl`, `trailStep`); the loop exits at the trailing
  level (`TRAIL`).
- An SL-M fill at a banked step is relabelled `TRAIL` in the ledger
  (a fill at the initial stop stays `SL-M`).

## What else stays

- Broker SL-M, 15:15 square-off, budget sizing, one-trade-per-contract
  per day, traded-today guard — all as in `start`.
- Live arming is the same as `start`: the interactive "Do you want
  Live trading?" YES, or a stored LIVE session for today. When in
  doubt it runs paper.
- `npm run paper` reconciles OPEN start2 paper trades against the
  trailing stop (never T2); start trades reconcile exactly as before.
- A start2 run warns loudly about OPEN start2 trades from earlier
  dates (orphans): the loop only manages today's positions. A live
  orphan still has its broker SL-M; a paper orphan just sits open —
  square it off by hand.

## Operating rules

- NEVER run `npm run start` and `npm run start2` live at the same
  time: they share the paper/live ledgers and the daily session
  (mode + budget), so two live loops would double-trade the day.
  start2 has its own lock (`v3-loop2.lock`) and day log
  (`logs/v3-start2-<date>.log`), and legacy positions opened by
  `start` keep the start rules (SL/T2) inside the start2 monitor.
- start2 has no service wiring: the service script still runs
  `start`. Run start2 by hand (`npm run start2`, `--once` for a
  single pass).

## Files

- `src/indicators.js` — added `supertrendSeries`, `bollingerSeries`
  (additive only; `start`'s imports unaffected)
- `src/entry-rules2.js` — NEW: 7-condition entry + indicator exits
- `src/trailing.js` — NEW: 5% step trail + SL-M modify
- `src/upstox-api.js` — added `modifyOrder` (additive only)
- `tools/start2.js` — NEW: the loop
- `tools/paper-report.js` — start2 trades reconcile at the trail stop
- `package.json` — added `"start2": "node tools/start2.js"`
- `test/start2-indicators.test.js`, `test/start2-entry-exit.test.js`,
  `test/start2-replay.js` — standalone checks, run with plain `node`
