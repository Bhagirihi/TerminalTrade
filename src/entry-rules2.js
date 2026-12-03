'use strict';

// start2 (`npm run start2`) entry + exit rules — the V3 five-condition
// entry from entry-rules.js, PLUS Supertrend and Bollinger Bands, and
// indicator-based exits. This module is separate from entry-rules.js on
// purpose: `npm run start` must keep using evaluateEntry() untouched,
// so start2 re-states the five conditions here (same comparisons, same
// defaults) and adds its two. If the five ever change in entry-rules.js,
// mirror the change here.
//
// ENTRY (all nine must hold on the signal bar, CE side; PE is the
// exact mirror):
//   1. close above VWAP (session VWAP, resets each IST day)
//   2. EMA 20 above EMA 50
//   3. RSI 14 above 50
//   4. MACD(12,26,9) bullish: line above signal, histogram > 0
//   5. volume above Volume SMA 20 (skipped when no volume data —
//      index candles carry none, exactly as in entry-rules.js)
//   6. Supertrend bullish: direction -1 (close above the line)
//   7. Bollinger: close above the middle band (SMA 20, 2 std dev)
//   8. ADX(14) at/above adxMin (30) — a real trend is present, not chop
//   9. 15m trend agrees: the last CLOSED 15m bar's EMA20 is above its
//      EMA50 for CE, below it for PE (needs real 15m bars via opts.bars15;
//      unknown when no 15m bars are given, and then it does not block)
//
// EXIT (CE side; PE is the exact mirror) — exit when ANY is true, on
// a finished bar or a live tick (caller passes [...closedBars,
// formingBar] for ticks):
//   - target: the index has moved +targetPct% in the position's favour
//     from the entry close (opts.entryClose; skipped when not given)
//   - supertrend-flip: Supertrend direction is bearish (+1)
//   - bb-mid-cross: close crossed below the Bollinger middle band
//   - ema-cross: EMA 20 crossed below EMA 50
//   - rsi-cross: RSI crossed below 50
//   - below-vwap: close below VWAP
// The MACD-cross exit was removed (29 Nov 2026 backtest): on 5m bars it
// fires on noise and is the top churn driver — it exited winners early
// and re-entered them at once. MACD is still an ENTRY condition.
// These replace the fixed T2 exit as the primary exit. The broker SL-M,
// the 5% step trailing stop (src/trailing.js) and the 15:15 square-off
// remain as price-based exits.

const {
  emaSeries, rsiSeries, vwapSeries, macdSeries, smaSeries,
  supertrendSeries, bollingerSeries, dmiSeries,
} = require('./indicators');
const { DEFAULTS: V3_DEFAULTS } = require('./entry-rules');

const DEFAULTS2 = {
  ...V3_DEFAULTS,
  stPeriod: 10,
  stMultiplier: 3.0,
  bbLen: 20,
  bbMult: 2,
  // Index take-profit: exit when the index close has moved this far
  // (%) in the position's favour from the entry close. Backtested
  // 29 Nov 2026: +0.10% lifts the directional win rate to ~46-50%
  // (from ~34-36%) at the cost of a smaller average move per trade.
  targetPct: 0.10,
  // Chop/trend filter (3 Dec 2026): ADX(14) on the 5m bars must be at
  // least adxMin before an entry is allowed. Below adxMin the market
  // is chopping sideways — 5m momentum fires and reverses within
  // seconds, which is what the 30 Nov–3 Dec paper days showed
  // (1 win in 13 trades). Raised to 30 on 3 Dec 2026 (backtest: NIFTY
  // win 39.0% -> 41.2%, avg move +0.018% -> +0.031% at ADX 30 + 15m
  // trend; BANKNIFTY avg move +0.018% -> +0.025%). ADX >= 30 = a
  // strong trend is present. adxMin 0 disables the filter.
  adxLen: 14,
  adxMin: 30,
  // 15m trend agreement (3 Dec 2026): the entry also needs the 15m
  // trend on its side (see trend15DirSeries). trend15 false disables
  // the check (the condition is undefined and does not block).
  trend15: true,
};

function computeSeries2(bars, o) {
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  return {
    emaFast: emaSeries(closes, o.emaFast),
    emaSlow: emaSeries(closes, o.emaSlow),
    rsi: rsiSeries(closes, o.rsiLen),
    macd: macdSeries(closes, o.macdFast, o.macdSlow, o.macdSignal),
    vwap: vwapSeries(bars),
    volMa: smaSeries(volumes, o.volMaLen),
    supertrend: supertrendSeries(bars, o.stPeriod, o.stMultiplier),
    bollinger: bollingerSeries(closes, o.bbLen, o.bbMult),
    adx: dmiSeries(bars, o.adxLen, o.adxLen).adx,
    trend15: o.bars15 ? trend15DirSeries(bars, o.bars15) : new Array(bars.length).fill(0),
  };
}

// 15m trend direction, aligned to the 5m bars: for each 5m bar, the
// direction of the last CLOSED 15m bar's EMA20 vs EMA50 (+1 up, -1
// down, 0 unknown). A 15m bar starting at S closes at S+15min, so it
// counts once S+15min <= t. Same rule as the backtest's tf15dir — the
// live loop passes real 15m bars (suggest.js fetches them) via
// opts.bars15, so live and backtest judge the same trend.
function trend15DirSeries(bars5, bars15) {
  const out = new Array(bars5.length).fill(0);
  if (!Array.isArray(bars15) || bars15.length === 0) return out;
  const c15 = bars15.map((b) => b.close);
  const e20 = emaSeries(c15, 20);
  const e50 = emaSeries(c15, 50);
  let j = 0; // pointer into bars15: last closed 15m bar index
  for (let i = 0; i < bars5.length; i++) {
    while (j + 1 < bars15.length && bars15[j + 1].t + 15 * 60 * 1000 <= bars5[i].t) j++;
    if (bars15[j].t + 15 * 60 * 1000 <= bars5[i].t && Number.isFinite(e20[j]) && Number.isFinite(e50[j])) {
      out[i] = e20[j] > e50[j] ? 1 : -1;
    }
  }
  return out;
}

// Same "no volume data" rule as entry-rules.js: an all-zero volume
// series means "no confirmation", not a fail — the check is undefined
// and does not block the side.
function volumeBacked2(s, bar, i) {
  if (!Number.isFinite(s.volMa[i])) return undefined;
  if (bar.volume <= 0 && s.volMa[i] <= 0) return undefined;
  return bar.volume > s.volMa[i];
}

// The seven conditions for one side ('CE' | 'PE') at bar index i.
function sideConditions2(s, bars, o, side, i) {
  const bull = side === 'CE';
  const bar = bars[i];
  return {
    vsVwap: bull ? bar.close > s.vwap[i] : bar.close < s.vwap[i],
    emaAligned: bull ? s.emaFast[i] > s.emaSlow[i] : s.emaFast[i] < s.emaSlow[i],
    rsiSide: bull ? s.rsi[i] > o.rsiMid : s.rsi[i] < o.rsiMid,
    macdConfirm: bull
      ? s.macd.line[i] > s.macd.signal[i] && s.macd.hist[i] > 0
      : s.macd.line[i] < s.macd.signal[i] && s.macd.hist[i] < 0,
    volumeBacked: volumeBacked2(s, bar, i),
    // Direction is exactly -1 (bullish) or +1 (bearish); 0 before the
    // ATR seeds, or NaN, fails both sides — never a signal.
    supertrend: bull
      ? s.supertrend.direction[i] === -1
      : s.supertrend.direction[i] === 1,
    bollingerMid: bull
      ? bar.close > s.bollinger.middle[i]
      : bar.close < s.bollinger.middle[i],
    // Chop/trend filter: ADX must be at/above adxMin (a real trend).
    // Below it the 5m is chopping and the entry is skipped.
    adxTrend: Number.isFinite(s.adx[i]) ? s.adx[i] >= o.adxMin : undefined,
    // 15m trend agreement: the 15m EMA20 must be on the trade's side.
    // No 15m bars given (o.bars15 unset/empty) or trend unknown (0)
    // does not block — a missing 15m feed never stops entries, and
    // the first 15m bar of the day has not closed at 09:15-09:25.
    // When 15m bars ARE given and the trend is known, it must agree.
    trend15: !o.bars15 || o.bars15.length === 0 || s.trend15[i] === 0
      ? undefined
      : (bull ? s.trend15[i] === 1 : s.trend15[i] === -1),
  };
}

// True when no condition is false — an undefined (nodata) check does not
// block the side.
function allTrue2(conds) { return Object.values(conds).every((v) => v !== false); }

// Indicator readings at the last bar of `bars` — the same values
// evaluateEntry2 reports. The live preview calls this on
// [...closedBars, formingBar]; entries never do (closed bars only).
function indicatorValues2(bars, opts = {}) {
  const o = { ...DEFAULTS2, ...opts };
  if (!Array.isArray(bars) || bars.length < o.minBars) return null;
  const s = computeSeries2(bars, o);
  const i = bars.length - 1;
  const bar = bars[i];
  return {
    close: bar.close,
    vwap: s.vwap[i],
    emaFast: s.emaFast[i],
    emaSlow: s.emaSlow[i],
    rsi: s.rsi[i],
    macdLine: s.macd.line[i],
    macdSignal: s.macd.signal[i],
    macdHist: s.macd.hist[i],
    prevMacdHist: i > 0 ? s.macd.hist[i - 1] : NaN,
    volume: bar.volume,
    volMa: s.volMa[i],
    supertrend: s.supertrend.value[i],
    supertrendDir: s.supertrend.direction[i],
    bbMid: s.bollinger.middle[i],
    bbUpper: s.bollinger.upper[i],
    bbLower: s.bollinger.lower[i],
    adx: s.adx[i],
    trend15: s.trend15[i],
  };
}

//   { evaluable, side: 'CE' | 'PE' | null, passed, conditions,
//     conditionsBySide, values, reason? }
// side is null when neither side's seven conditions all hold. Same
// shape as entry-rules.js evaluateEntry(), so the start2 loop can log
// exactly which checks failed.
function evaluateEntry2(bars5, opts = {}) {
  const o = { ...DEFAULTS2, ...opts };
  if (!Array.isArray(bars5) || bars5.length < o.minBars) {
    return {
      evaluable: false, side: null, passed: false, entryType: null,
      conditions: null, values: null,
      reason: `need ${o.minBars} closed 5m bars, got ${Array.isArray(bars5) ? bars5.length : 0}`,
    };
  }
  const s = computeSeries2(bars5, o);
  const i = bars5.length - 1;
  const values = indicatorValues2(bars5, o);
  for (const side of ['CE', 'PE']) {
    const conditions = sideConditions2(s, bars5, o, side, i);
    if (allTrue2(conditions)) {
      return {
        evaluable: true, side, passed: true,
        conditions,
        conditionsBySide: {
          CE: side === 'CE' ? conditions : sideConditions2(s, bars5, o, 'CE', i),
          PE: side === 'PE' ? conditions : sideConditions2(s, bars5, o, 'PE', i),
        },
        values,
      };
    }
  }
  return {
    evaluable: true, side: null, passed: false,
    conditions: sideConditions2(s, bars5, o, 'CE', i),
    conditionsBySide: {
      CE: sideConditions2(s, bars5, o, 'CE', i),
      PE: sideConditions2(s, bars5, o, 'PE', i),
    },
    values,
  };
}

//   { evaluable, exit, reasons: [] }
// `bars` is the closed 5m bars, or [...closedBars, formingBar] for a
// live tick. `side` is the open position's side ('CE' | 'PE').
// A cross needs the previous bar on the other side of the line; the
// Supertrend and VWAP checks are levels (direction is bearish now /
// close is below VWAP now) so a flip the loop missed between polls
// still exits instead of being silently held.
function evaluateExit2(bars, side, opts = {}) {
  const o = { ...DEFAULTS2, ...opts };
  const noExit = { evaluable: false, exit: false, reasons: [] };
  if (!Array.isArray(bars) || bars.length < Math.max(o.minBars, 2)) return noExit;
  const s = computeSeries2(bars, o);
  const i = bars.length - 1;
  const j = i - 1;
  const bull = side === 'CE';
  const bar = bars[i];
  const reasons = [];

  // NOTE (1 Dec 2026, his call): the +targetPct% index take-profit NO
  // LONGER exits the trade. Once the target is hit the position stays
  // open and the 5% step trailing stop (src/trailing.js) keeps governing
  // the exit — the stop ratchets up as the premium rises, and the trade
  // only closes on the trail, an indicator flip below, or square-off.
  // targetPct stays in DEFAULTS2 for reference / the backtest flag, but
  // it does not close a position anymore.

  const stDir = s.supertrend.direction[i];
  if (bull ? stDir === 1 : stDir === -1) reasons.push('supertrend-flip');

  const mid = s.bollinger.middle[i];
  const prevMid = s.bollinger.middle[j];
  const prevClose = bars[j].close;
  if (Number.isFinite(mid) && Number.isFinite(prevMid)) {
    if (bull ? prevClose >= prevMid && bar.close < mid
             : prevClose <= prevMid && bar.close > mid) reasons.push('bb-mid-cross');
  }

  if (Number.isFinite(s.emaFast[j]) && Number.isFinite(s.emaSlow[j])
      && Number.isFinite(s.emaFast[i]) && Number.isFinite(s.emaSlow[i])) {
    if (bull ? s.emaFast[j] >= s.emaSlow[j] && s.emaFast[i] < s.emaSlow[i]
             : s.emaFast[j] <= s.emaSlow[j] && s.emaFast[i] > s.emaSlow[i]) reasons.push('ema-cross');
  }

  if (Number.isFinite(s.rsi[j]) && Number.isFinite(s.rsi[i])) {
    if (bull ? s.rsi[j] >= o.rsiMid && s.rsi[i] < o.rsiMid
             : s.rsi[j] <= o.rsiMid && s.rsi[i] > o.rsiMid) reasons.push('rsi-cross');
  }

  if (Number.isFinite(s.vwap[i])) {
    if (bull ? bar.close < s.vwap[i] : bar.close > s.vwap[i]) {
      reasons.push(bull ? 'below-vwap' : 'above-vwap');
    }
  }

  return { evaluable: true, exit: reasons.length > 0, reasons };
}

module.exports = {
  evaluateEntry2, evaluateExit2, indicatorValues2,
  computeSeries2, sideConditions2, allTrue2, DEFAULTS2,
};
