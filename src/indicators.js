'use strict';

// Indicator helpers matching TradingView Pine semantics:
// - ta.rma : Wilder smoothing, seeded with the SMA of the first `length` values
//            (Pine seeds ta.rma/ta.ema with sma when the previous value is na).
// - ta.ema : alpha = 2/(length+1), same SMA seeding.
// - pivots : a pivot at bar j is only *confirmed* `right` bars later, exactly
//            like ta.pivothigh / ta.pivotlow (the value is known at bar j+right).
//
// V3 additions (screenshot plan, section 2): ta.macd (12, 26, 9) and ta.sma,
// used for the MACD confirmation and the Volume MA 20. Same SMA-seeded style
// as the rest of this file.

function trueRanges(candles) {
  const out = new Array(candles.length);
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (i === 0) {
      out[i] = c.high - c.low;
    } else {
      const pc = candles[i - 1].close;
      out[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
  }
  return out;
}

function smaSeed(values, i, length) {
  let s = 0;
  for (let k = i - length + 1; k <= i; k++) s += values[k];
  return s / length;
}

function rmaSeries(values, length) {
  const out = new Array(values.length).fill(NaN);
  let prev = NaN;
  for (let i = 0; i < values.length; i++) {
    if (i === length - 1) {
      prev = smaSeed(values, i, length);
      out[i] = prev;
    } else if (i >= length) {
      prev = (prev * (length - 1) + values[i]) / length;
      out[i] = prev;
    }
  }
  return out;
}

function emaSeries(values, length) {
  const out = new Array(values.length).fill(NaN);
  const alpha = 2 / (length + 1);
  let prev = NaN;
  for (let i = 0; i < values.length; i++) {
    if (i === length - 1) {
      prev = smaSeed(values, i, length);
      out[i] = prev;
    } else if (i >= length) {
      prev = alpha * values[i] + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

// Returns arrays resAt/supAt where resAt[i] is the resistance level *known at bar i*
// (latest confirmed pivot high), same for support. NaN until the first confirmation.
function pivotLevels(candles, left, right) {
  const n = candles.length;
  const resAt = new Array(n).fill(NaN);
  const supAt = new Array(n).fill(NaN);
  let res = NaN;
  let sup = NaN;
  for (let i = 0; i < n; i++) {
    const j = i - right; // pivot candidate whose confirmation lands on bar i
    if (j >= left) {
      let isHigh = true;
      let isLow = true;
      for (let k = j - left; k <= j + right; k++) {
        if (k === j) continue;
        if (candles[k].high >= candles[j].high) isHigh = false;
        if (candles[k].low <= candles[j].low) isLow = false;
      }
      if (isHigh) res = candles[j].high;
      if (isLow) sup = candles[j].low;
    }
    resAt[i] = res;
    supAt[i] = sup;
  }
  return { resAt, supAt };
}

module.exports = {
  trueRanges, rmaSeries, emaSeries, smaSeries, pivotLevels,
  rsiSeries, vwapSeries, dmiSeries, macdSeries,
  supertrendSeries, bollingerSeries,
};

// ta.sma(values, length): plain simple moving average.
function smaSeries(values, length) {
  const out = new Array(values.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= length) s -= values[i - length];
    if (i >= length - 1) out[i] = s / length;
  }
  return out;
}

// EMA over the finite values only, aligned back to the original indexes.
// (The MACD line is NaN until both EMAs seed; zero-filling it would corrupt
// the signal line's SMA seed.)
function emaOfFinite(values, length) {
  const idx = [];
  const vals = [];
  for (let i = 0; i < values.length; i++) {
    if (Number.isFinite(values[i])) { idx.push(i); vals.push(values[i]); }
  }
  const out = new Array(values.length).fill(NaN);
  if (vals.length < length) return out;
  const ema = emaSeries(vals, length);
  for (let k = 0; k < idx.length; k++) out[idx[k]] = ema[k];
  return out;
}

// ta.macd(close, fast, slow, signal): line = EMA(fast) - EMA(slow),
// signal = EMA(signal) of the line, histogram = line - signal.
// Returns { line, signal, hist } aligned with the input closes.
function macdSeries(closes, fast = 12, slow = 26, signal = 9) {
  const n = closes.length;
  const fastEma = emaSeries(closes, fast);
  const slowEma = emaSeries(closes, slow);
  const line = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(fastEma[i]) && Number.isFinite(slowEma[i])) line[i] = fastEma[i] - slowEma[i];
  }
  const sig = emaOfFinite(line, signal);
  const hist = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(line[i]) && Number.isFinite(sig[i])) hist[i] = line[i] - sig[i];
  }
  return { line, signal: sig, hist };
}

// ta.rsi(close, length): Wilder's RSI — RMA of gains over RMA of |changes|.
function rsiSeries(closes, length) {
  const out = new Array(closes.length).fill(NaN);
  const gains = new Array(closes.length).fill(0);
  const losses = new Array(closes.length).fill(0);
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    gains[i] = Math.max(ch, 0);
    losses[i] = Math.max(-ch, 0);
  }
  const avgGain = rmaSeries(gains, length);
  const avgLoss = rmaSeries(losses, length);
  for (let i = 0; i < closes.length; i++) {
    if (!Number.isFinite(avgGain[i]) || !Number.isFinite(avgLoss[i])) continue;
    if (avgLoss[i] === 0) {
      out[i] = avgGain[i] === 0 ? 50 : 100;
    } else {
      out[i] = 100 - 100 / (1 + avgGain[i] / avgLoss[i]);
    }
  }
  return out;
}

// ta.vwap(hlc3): session-anchored cumulative VWAP, reset each IST day.
// Falls back to the cumulative mean of hlc3 when volume is absent/zero.
function vwapSeries(candles) {
  const { istDateKey } = require('./time');
  const out = new Array(candles.length).fill(NaN);
  let day = null;
  let pv = 0;
  let v = 0;
  let phlc3 = 0;
  let n = 0;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const d = istDateKey(c.t);
    if (d !== day) {
      day = d;
      pv = 0;
      v = 0;
      phlc3 = 0;
      n = 0;
    }
    const hlc3 = (c.high + c.low + c.close) / 3;
    const vol = Number.isFinite(c.volume) ? c.volume : 0;
    pv += hlc3 * vol;
    v += vol;
    phlc3 += hlc3;
    n += 1;
    out[i] = v > 0 ? pv / v : phlc3 / n;
  }
  return out;
}

// ta.dmi(diLen, adxLen): +DI, -DI and ADX with Wilder smoothing.
// Returns { plus, minus, adx } aligned with the input candles.
function dmiSeries(candles, diLen, adxLen) {
  const n = candles.length;
  const plus = new Array(n).fill(NaN);
  const minus = new Array(n).fill(NaN);
  const adx = new Array(n).fill(NaN);
  const tr = trueRanges(candles);
  const plusDM = new Array(n).fill(0);
  const minusDM = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const dn = candles[i - 1].low - candles[i].low;
    plusDM[i] = up > dn && up > 0 ? up : 0;
    minusDM[i] = dn > up && dn > 0 ? dn : 0;
  }
  const atr = rmaSeries(tr, diLen);
  const sPlus = rmaSeries(plusDM, diLen);
  const sMinus = rmaSeries(minusDM, diLen);
  const dx = new Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(atr[i]) || atr[i] === 0) continue;
    plus[i] = (100 * sPlus[i]) / atr[i];
    minus[i] = (100 * sMinus[i]) / atr[i];
    const sum = plus[i] + minus[i];
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(plus[i] - minus[i])) / sum;
  }
  const adxS = rmaSeries(dx.map((x) => (Number.isFinite(x) ? x : 0)), adxLen);
  for (let i = 0; i < n; i++) {
    // ADX is only valid once both smoothings have seeded.
    if (i >= diLen - 1 + adxLen - 1 && Number.isFinite(adxS[i])) adx[i] = adxS[i];
  }
  return { plus, minus, adx };
}

// ta.supertrend(close, period, multiplier): line-by-line port of the
// Supertrend block from the Pine v6 strategy "Nifty/BankNifty
// Multi-Index Strategy" (the same port that lived in main's
// src/supertrend.js):
//   hl2 = (high + low) / 2
//   atr = ta.rma(ta.tr, period)
//   basic_upper = hl2 + multiplier * atr ; basic_lower = hl2 - multiplier * atr
//   final_upper := (basic_upper < nz(final_upper[1]) or close[1] > nz(final_upper[1])) ? basic_upper : nz(final_upper[1])
//   final_lower := (basic_lower > nz(final_lower[1]) or close[1] < nz(final_lower[1])) ? basic_lower : nz(final_lower[1])
//   trend := close > nz(final_upper[1]) ? -1 : close < nz(final_lower[1]) ? 1 : nz(trend[1])
//   supertrend = trend == -1 ? final_lower : final_upper
// Convention: direction -1 = BULLISH, +1 = BEARISH. Before the ATR
// seeds (first `period` bars) the bands are degenerate and direction
// may be 0 (neither side) — callers must only treat exactly -1 / +1
// as a signal. Returns { value, direction, flipped, atr } aligned
// with the input candles.
function supertrendSeries(candles, period = 10, multiplier = 3.0) {
  const trs = trueRanges(candles);
  const atr = rmaSeries(trs, period);
  const n = candles.length;

  const value = new Array(n).fill(NaN); // supertrend line value per bar
  const direction = new Array(n).fill(1); // -1 bullish / +1 bearish
  const flipped = new Array(n).fill(false);

  const nz = (x) => (Number.isNaN(x) ? 0 : x);
  let finalUpperPrev = 0.0; // Pine: var float final_upper = 0.0
  let finalLowerPrev = 0.0; // Pine: var float final_lower = 0.0
  let trendPrev = NaN; // Pine: trend[1] is na on the first bar -> nz() = 0
  let dirPrev = NaN;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const closePrev = i > 0 ? candles[i - 1].close : NaN;
    const hl2 = (c.high + c.low) / 2;
    const basicUpper = hl2 + multiplier * atr[i];
    const basicLower = hl2 - multiplier * atr[i];

    const finalUpper =
      basicUpper < nz(finalUpperPrev) || closePrev > nz(finalUpperPrev)
        ? basicUpper
        : nz(finalUpperPrev);
    const finalLower =
      basicLower > nz(finalLowerPrev) || closePrev < nz(finalLowerPrev)
        ? basicLower
        : nz(finalLowerPrev);

    const trend =
      c.close > nz(finalUpperPrev) ? -1 : c.close < nz(finalLowerPrev) ? 1 : nz(trendPrev);

    direction[i] = trend;
    value[i] = trend === -1 ? finalLower : finalUpper;
    flipped[i] = i > 0 && direction[i] !== dirPrev;

    finalUpperPrev = finalUpper;
    finalLowerPrev = finalLower;
    trendPrev = trend;
    dirPrev = direction[i];
  }

  return { value, direction, flipped, atr };
}

// ta.bbands(close, length, mult): Bollinger Bands — middle is the SMA,
// bands are middle +/- mult * population standard deviation over the
// same window (TradingView's ta.stdev). NaN until the window seeds.
// Returns { middle, upper, lower } aligned with the input closes.
function bollingerSeries(closes, length = 20, mult = 2) {
  const n = closes.length;
  const middle = smaSeries(closes, length);
  const upper = new Array(n).fill(NaN);
  const lower = new Array(n).fill(NaN);
  for (let i = length - 1; i < n; i++) {
    const m = middle[i];
    if (!Number.isFinite(m)) continue;
    let ss = 0;
    for (let k = i - length + 1; k <= i; k++) ss += (closes[k] - m) * (closes[k] - m);
    const sd = Math.sqrt(ss / length);
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { middle, upper, lower };
}
