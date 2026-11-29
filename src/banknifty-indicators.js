'use strict';

// BANKNIFTY indicator columns (TA-Lib-style, as in the Drive files).
// Column order is the file's order: date,close,high,low,open,volume, then
// the 54 indicator columns below.
//
// Verified against the existing files (2026-11-29):
// - SMA/EMA are standard (EMA seeded on the first close; converges over a
//   long seed). MACD columns are plain EMA(fast)-EMA(slow) differences.
//   APO is SMA12-SMA26 (not EMA) — verified exact.
// - Bollinger uses period 5 with the POPULATION std (middleband == sma5).
// - TYPPRICE=(H+L+C)/3, MOM=close-close[N], ROC=(close/close[N]-1)*100.
// - MFI is 0.0 everywhere (index candles carry no volume) and volume is 0.
// - SAR, BETA, HT_TRENDLINE, HT_DCPERIOD are CARRIED FORWARD from the last
//   stored row, not computed: the source file's SAR has been frozen since
//   2017-02-17, BETA's benchmark could not be identified from the data
//   (it is not beta vs NIFTY on prices or returns, any of 5/10/20 bars),
//   and the HT columns are TA-Lib's Hilbert transform, which cannot be
//   reproduced from the file alone. Carrying them forward keeps the file
//   continuous instead of inventing values that look real but are not.

const HEADER = 'date,close,high,low,open,volume,sma5,sma10,sma15,sma20,ema5,ema10,ema15,ema20,upperband,middleband,lowerband,HT_TRENDLINE,KAMA10,KAMA20,KAMA30,SAR,TRIMA5,TRIMA10,TRIMA20,ADX5,ADX10,ADX20,APO,CCI5,CCI10,CCI15,macd510,macd520,macd1020,macd1520,macd1226,MFI,MOM10,MOM15,MOM20,ROC5,ROC10,ROC20,PPO,RSI14,RSI8,slowk,slowd,fastk,fastd,fastksr,fastdsr,ULTOSC,WILLR,ATR,Trange,TYPPRICE,HT_DCPERIOD,BETA';

const INDICATOR_COLUMNS = ['sma5', 'sma10', 'sma15', 'sma20', 'ema5', 'ema10', 'ema15', 'ema20', 'upperband', 'middleband', 'lowerband', 'HT_TRENDLINE', 'KAMA10', 'KAMA20', 'KAMA30', 'SAR', 'TRIMA5', 'TRIMA10', 'TRIMA20', 'ADX5', 'ADX10', 'ADX20', 'APO', 'CCI5', 'CCI10', 'CCI15', 'macd510', 'macd520', 'macd1020', 'macd1520', 'macd1226', 'MFI', 'MOM10', 'MOM15', 'MOM20', 'ROC5', 'ROC10', 'ROC20', 'PPO', 'RSI14', 'RSI8', 'slowk', 'slowd', 'fastk', 'fastd', 'fastksr', 'fastdsr', 'ULTOSC', 'WILLR', 'ATR', 'Trange', 'TYPPRICE', 'HT_DCPERIOD', 'BETA'];

// Columns carried forward from the last stored row (see the note above).
const CARRY_COLUMNS = ['SAR', 'BETA', 'HT_TRENDLINE', 'HT_DCPERIOD'];

function smaOf(vals) {
  if (!vals.length) return null;
  let s = 0;
  for (const v of vals) s += v;
  return s / vals.length;
}

function meanDev(vals, mean) {
  let s = 0;
  for (const v of vals) s += Math.abs(v - mean);
  return s / vals.length;
}

function popStd(vals, mean) {
  let s = 0;
  for (const v of vals) s += (v - mean) * (v - mean);
  return Math.sqrt(s / vals.length);
}

// Triangular MA (TA-Lib): odd N -> SMA((N+1)/2) of SMA((N+1)/2);
// even N -> SMA(N/2) then SMA(N/2+1).
function trima(closes, n) {
  if (closes.length < n) return null;
  const w = closes.slice(-n);
  let inner;
  if (n % 2 === 1) {
    const k = (n + 1) / 2;
    inner = [];
    for (let i = 0; i <= w.length - k; i++) inner.push(smaOf(w.slice(i, i + k)));
    return smaOf(inner);
  }
  const k1 = n / 2;
  const k2 = n / 2 + 1;
  inner = [];
  for (let i = 0; i <= w.length - k1; i++) inner.push(smaOf(w.slice(i, i + k1)));
  return smaOf(inner.slice(-k2));
}

function rsiValue(s) {
  if (s.avgGain === null || s.avgLoss === null) return null;
  if (s.avgLoss === 0) return s.avgGain === 0 ? 0 : 100;
  return 100 - 100 / (1 + s.avgGain / s.avgLoss);
}

function createBankniftyIndicators(seedBars, carry) {
  const bars = []; // last bars, oldest first: {t, open, high, low, close, volume}
  const ema = {}; // period -> current EMA value (null until seeded)
  for (const p of [5, 10, 12, 15, 20, 26]) ema[p] = null;
  const rsi = {}; // period -> {avgGain, avgLoss, gains[], losses[]}
  for (const p of [14, 8]) rsi[p] = { avgGain: null, avgLoss: null, gains: [], losses: [] };
  const rsi14Hist = []; // RSI14 values, for the StochRSI columns
  const adx = {}; // period -> Wilder state
  for (const p of [5, 10, 20]) adx[p] = { tr: 0, plus: 0, minus: 0, count: 0, dx: [], dxCount: 0, adx: null };
  const atr = { value: null, sum: 0, count: 0 };
  const kama = {}; // period -> current KAMA (null until seeded)
  for (const p of [10, 20, 30]) kama[p] = null;
  const fastKHist = []; // %K(5) values, for fastd/slowk/slowd
  const rsiKHist = []; // StochRSI %K values, for fastdsr
  const bpHist = []; // buying pressure (ULTOSC)
  const trHist = []; // true range (ULTOSC)
  const carryVals = {
    SAR: carry && Number.isFinite(carry.SAR) ? carry.SAR : null,
    BETA: carry && Number.isFinite(carry.BETA) ? carry.BETA : null,
    HT_TRENDLINE: carry && Number.isFinite(carry.HT_TRENDLINE) ? carry.HT_TRENDLINE : null,
    HT_DCPERIOD: carry && Number.isFinite(carry.HT_DCPERIOD) ? carry.HT_DCPERIOD : null,
  };

  function closes() { return bars.map((b) => b.close); }
  function highs() { return bars.map((b) => b.high); }
  function lows() { return bars.map((b) => b.low); }
  function typ() { return bars.map((b) => (b.high + b.low + b.close) / 3); }
  function last(arr, n) { return arr.slice(-n); }
  function highest(arr, n) { return Math.max(...last(arr, n)); }
  function lowest(arr, n) { return Math.min(...last(arr, n)); }

  function trueRange(b, prev) {
    if (!prev) return b.high - b.low;
    return Math.max(b.high - b.low, Math.abs(b.high - prev.close), Math.abs(b.low - prev.close));
  }

  // Returns the 54 indicator values for `bar`, in INDICATOR_COLUMNS order.
  // Values are null until their warmup has passed (seed bars cover warmup
  // in normal use, so new rows never see nulls).
  function update(bar) {
    const prev = bars.length ? bars[bars.length - 1] : null;
    bars.push(bar);
    if (bars.length > 200) bars.splice(0, bars.length - 200);
    const c = closes();
    const h = highs();
    const l = lows();
    const n = bars.length;
    const out = {};

    // SMA (exact with a full window).
    for (const p of [5, 10, 15, 20]) out['sma' + p] = n >= p ? smaOf(last(c, p)) : null;

    // EMA (seeded on the first close; converges over the seed bars).
    for (const p of [5, 10, 12, 15, 20, 26]) {
      const k = 2 / (p + 1);
      ema[p] = ema[p] === null ? bar.close : bar.close * k + ema[p] * (1 - k);
      if (p !== 12 && p !== 26) out['ema' + p] = ema[p];
    }

    // Bollinger (period 5, population std) — middleband == sma5.
    if (n >= 5) {
      const mid = smaOf(last(c, 5));
      const sd = popStd(last(c, 5), mid);
      out.middleband = mid;
      out.upperband = mid + 2 * sd;
      out.lowerband = mid - 2 * sd;
    } else {
      out.middleband = null; out.upperband = null; out.lowerband = null;
    }

    // Carried-forward columns.
    out.HT_TRENDLINE = carryVals.HT_TRENDLINE;
    out.SAR = carryVals.SAR;

    // KAMA (TA-Lib): ER over N bars, SC from ER, KAMA += SC*(close-KAMA).
    for (const p of [10, 20, 30]) {
      if (kama[p] === null) kama[p] = bar.close;
      if (n >= p + 1) {
        let diffSum = 0;
        for (let i = n - p; i < n; i++) diffSum += Math.abs(c[i] - c[i - 1]);
        const er = diffSum === 0 ? 0 : Math.abs(c[n - 1] - c[n - 1 - p]) / diffSum;
        const fastSC = 2 / 3;
        const slowSC = 2 / 31;
        const sc = Math.pow(er * (fastSC - slowSC) + slowSC, 2);
        kama[p] = kama[p] + sc * (bar.close - kama[p]);
      }
      out['KAMA' + p] = kama[p];
    }

    // TRIMA.
    for (const p of [5, 10, 20]) out['TRIMA' + p] = trima(c, p);

    // True range / ATR(14, Wilder) / Trange. Wilder smoothing adds 1/N of
    // the new value (the /p is load-bearing: without it the value inflates
    // by ~N — caught by the reproduction test, ATR 13x off).
    const tr = trueRange(bar, prev);
    out.Trange = tr;
    if (atr.count < 14) {
      atr.sum += tr;
      atr.count++;
      if (atr.count === 14) atr.value = atr.sum / 14;
    } else {
      atr.value = atr.value - atr.value / 14 + tr / 14;
    }
    out.ATR = atr.value;

    // ADX (TA-Lib / Wilder).
    if (prev) {
      const upMove = bar.high - prev.high;
      const downMove = prev.low - bar.low;
      const plusDM = upMove > downMove && upMove > 0 ? upMove : 0;
      const minusDM = downMove > upMove && downMove > 0 ? downMove : 0;
      for (const p of [5, 10, 20]) {
        const s = adx[p];
        if (s.count < p) {
          s.tr += tr; s.plus += plusDM; s.minus += minusDM; s.count++;
        } else {
          s.tr = s.tr - s.tr / p + tr / p;
          s.plus = s.plus - s.plus / p + plusDM / p;
          s.minus = s.minus - s.minus / p + minusDM / p;
          const plusDI = s.tr === 0 ? 0 : (100 * s.plus) / s.tr;
          const minusDI = s.tr === 0 ? 0 : (100 * s.minus) / s.tr;
          const diSum = plusDI + minusDI;
          const dx = diSum === 0 ? 0 : (100 * Math.abs(plusDI - minusDI)) / diSum;
          s.dx.push(dx);
          s.dxCount++;
          if (s.dxCount === p) {
            s.adx = smaOf(s.dx);
            s.dx = [];
          } else if (s.dxCount > p) {
            s.adx = s.adx - s.adx / p + dx / p;
          }
        }
        out['ADX' + p] = s.adx;
      }
    } else {
      for (const p of [5, 10, 20]) out['ADX' + p] = null;
    }

    // APO = SMA12 - SMA26 (verified exact on the file).
    out.APO = n >= 26 ? smaOf(last(c, 12)) - smaOf(last(c, 26)) : null;

    // CCI.
    for (const p of [5, 10, 15]) {
      if (n >= p) {
        const t = last(typ(), p);
        const m = smaOf(t);
        const md = meanDev(t, m);
        out['CCI' + p] = md === 0 ? 0 : (t[t.length - 1] - m) / (0.015 * md);
      } else out['CCI' + p] = null;
    }

    // MACD columns: plain EMA(fast)-EMA(slow) differences.
    out.macd510 = ema[5] - ema[10];
    out.macd520 = ema[5] - ema[20];
    out.macd1020 = ema[10] - ema[20];
    out.macd1520 = ema[15] - ema[20];
    out.macd1226 = ema[12] - ema[26];

    // MFI is 0 (index candles carry no volume).
    out.MFI = 0;

    // MOM / ROC.
    for (const p of [10, 15, 20]) out['MOM' + p] = n > p ? bar.close - c[n - 1 - p] : null;
    for (const p of [5, 10, 20]) out['ROC' + p] = n > p ? ((bar.close / c[n - 1 - p]) - 1) * 100 : null;

    // PPO = (SMA12-SMA26)/SMA26 * 100 (verified: the file uses SMAs here,
    // not EMAs — the EMA version is off by ~0.6 points).
    out.PPO = n >= 26 ? ((smaOf(last(c, 12)) - smaOf(last(c, 26))) / smaOf(last(c, 26))) * 100 : null;

    // RSI (Wilder).
    if (prev) {
      const gain = Math.max(0, bar.close - prev.close);
      const loss = Math.max(0, prev.close - bar.close);
      for (const p of [14, 8]) {
        const s = rsi[p];
        if (s.avgGain === null) {
          s.gains.push(gain); s.losses.push(loss);
          if (s.gains.length === p) {
            s.avgGain = smaOf(s.gains);
            s.avgLoss = smaOf(s.losses);
          }
        } else {
          s.avgGain = s.avgGain - s.avgGain / p + gain / p;
          s.avgLoss = s.avgLoss - s.avgLoss / p + loss / p;
        }
        out['RSI' + p] = rsiValue(s);
      }
    } else {
      out.RSI14 = null; out.RSI8 = null;
    }
    if (out.RSI14 !== null) rsi14Hist.push(out.RSI14);

    // Stochastic fast (TA-Lib STOCHF: %K period 5, %D SMA3) and slow
    // (TA-Lib STOCH: slowK = SMA3(%K5), slowD = SMA3(slowK)).
    let fastK = null;
    if (n >= 5) {
      const hh = highest(h, 5);
      const ll = lowest(l, 5);
      fastK = hh === ll ? 0 : ((bar.close - ll) / (hh - ll)) * 100;
    }
    if (fastK !== null) {
      fastKHist.push(fastK);
      if (fastKHist.length > 10) fastKHist.splice(0, fastKHist.length - 10);
    }
    out.fastk = fastK;
    out.fastd = fastKHist.length >= 3 ? smaOf(last(fastKHist, 3)) : null;
    if (fastKHist.length >= 3) {
      const slowKs = [];
      for (let i = 2; i < fastKHist.length; i++) slowKs.push(smaOf(fastKHist.slice(i - 2, i + 1)));
      out.slowk = slowKs[slowKs.length - 1];
      out.slowd = slowKs.length >= 3 ? smaOf(last(slowKs, 3)) : null;
    } else {
      out.slowk = null; out.slowd = null;
    }

    // Stochastic RSI (TA-Lib STOCHRSI: RSI14, %K period 5, %D SMA3).
    let rsiK = null;
    if (out.RSI14 !== null && rsi14Hist.length >= 5) {
      const hh = Math.max(...last(rsi14Hist, 5));
      const ll = Math.min(...last(rsi14Hist, 5));
      rsiK = hh === ll ? 0 : ((out.RSI14 - ll) / (hh - ll)) * 100;
    }
    if (rsiK !== null) {
      rsiKHist.push(rsiK);
      if (rsiKHist.length > 10) rsiKHist.splice(0, rsiKHist.length - 10);
    }
    out.fastksr = rsiK;
    out.fastdsr = rsiKHist.length >= 3 ? smaOf(last(rsiKHist, 3)) : null;

    // Ultimate Oscillator (7,14,28).
    const bp = prev ? bar.close - Math.min(bar.low, prev.close) : bar.close - bar.low;
    const utr = prev ? Math.max(bar.high, prev.close) - Math.min(bar.low, prev.close) : bar.high - bar.low;
    bpHist.push(bp);
    trHist.push(utr);
    if (bpHist.length > 40) { bpHist.splice(0, bpHist.length - 40); trHist.splice(0, trHist.length - 40); }
    if (bpHist.length >= 28) {
      const avg = (k) => smaOf(last(bpHist, k)) / smaOf(last(trHist, k));
      const a7 = avg(7); const a14 = avg(14); const a28 = avg(28);
      out.ULTOSC = (100 * (4 * a7 + 2 * a14 + a28)) / 7;
    } else out.ULTOSC = null;

    // Williams %R (14).
    if (n >= 14) {
      const hh = highest(h, 14);
      const ll = lowest(l, 14);
      out.WILLR = hh === ll ? 0 : ((hh - bar.close) / (hh - ll)) * -100;
    } else out.WILLR = null;

    // Typical price.
    out.TYPPRICE = (bar.high + bar.low + bar.close) / 3;

    // Carried-forward columns.
    out.HT_DCPERIOD = carryVals.HT_DCPERIOD;
    out.BETA = carryVals.BETA;

    return INDICATOR_COLUMNS.map((k) => (out[k] === undefined ? null : out[k]));
  }

  // Seed bars (discard outputs; warmup happens here).
  for (const b of seedBars || []) update(b);

  return { update, columns: INDICATOR_COLUMNS, header: HEADER };
}

function fmtBankniftyValue(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  return String(Object.is(v, -0) ? 0 : v);
}

module.exports = { HEADER, INDICATOR_COLUMNS, CARRY_COLUMNS, createBankniftyIndicators, fmtBankniftyValue };
