# NIFTY 50 candle data

NIFTY 50 index OHLC candles (date,open,high,low,close,volume). Volume is 0
throughout — index candles carry no volume.

Uploaded 2026-11-29 from the user's own export. Note: this overrides the
earlier "data stays on the server only" rule — the user asked for it on GitHub.

## Files

| File | Bars | Range |
| --- | --- | --- |
| NIFTY 50_day.csv | 8,720 | 1990-07-03 → 2026-05-19 |
| NIFTY 50_60minute.csv | 19,604 | 2015-01-09 → 2026-05-19 |
| NIFTY 50_15minute.csv | 69,975 | 2015-01-09 → 2026-05-19 |
| NIFTY 50_5minute.csv | 209,888 | 2015-01-09 → 2026-05-18 |
| NIFTY 50_minute_part1.csv | 262,185 | 2015-01-09 → 2017-11-13 |
| NIFTY 50_minute_part2.csv | 262,185 | 2017-11-13 → 2020-09-11 |
| NIFTY 50_minute_part3.csv | 262,185 | 2020-09-11 → 2023-07-13 |
| NIFTY 50_minute_part4.csv | 262,183 | 2023-07-13 → 2026-05-15 |

The 1-minute file (57.6 MB, 1,048,738 bars) is split into 4 parts because
GitHub's web upload caps a single file at 25 MB. The parts are contiguous
(part 1 ends 09:29, part 2 starts 09:30) and together hold every row of the
original file. Concatenate them (dropping the repeated header) to rebuild it.

## Caveats

- Data ends May 2026 — about 6 months stale as of the upload date.
- The tails look ragged (the 5-minute file's last bar is 17:35, after market
  close), so treat the final days with care.
- NIFTY index only — no BANKNIFTY, no option/futures premiums. The 5-minute
  bars can backtest V3's entry signals, but not trade P&L (that needs
  premiums).
