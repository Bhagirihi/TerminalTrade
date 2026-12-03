'use strict';
// start2 SIGNAL backtest — lives in the repo (tools/) since 29 Nov 2026.
// Runs start2's real entry/exit rules (src/entry-rules2.js) over real 5m
// INDEX bars from a CSV and measures the SIGNAL (index move), NOT option
// P&L — the CSVs carry no option premiums, so no rupee profit is computed.
// One trade at a time; re-entry allowed after an exit (new signal, same
// day OK). Square-off at 15:15 IST; never holds overnight.
// Usage (on the server, repo at ~/TerminalTrade):
//   node start2-signal-backtest.js --file <csv> --format nifty|banknifty --name <label>
// Exit 0 with a JSON + text summary on stdout.

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const {
  computeSeries2, sideConditions2, allTrue2, DEFAULTS2,
  evaluateEntry2, evaluateExit2,
} = require(REPO + '/src/entry-rules2');
const { istDateKey, istTimeStr } = require(REPO + '/src/time');
const { emaSeries } = require(REPO + '/src/indicators');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const FILE = arg('file', '');
const FORMAT = arg('format', 'nifty');
const NAME = arg('name', FORMAT);
const OUT_CSV = arg('out-csv', '');
// Variant flags (improvement tests — defaults = live start2 behaviour,
// i.e. the rules as they stand in src/entry-rules2.js after the 29 Nov
// 2026 change: +0.10% index target ON, MACD-cross exit REMOVED).
const ENTRY_FROM = arg('entry-from', '09:15'); // only enter at/after this IST time
const ENTRY_TO = arg('entry-to', '15:15');     // only enter before this IST time
const DROP_EXIT = arg('drop-exit', '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_PER_DAY = Number(arg('max-per-day', '0')) || 0; // 0 = unlimited
const TARGET_PCT_ARG = arg('target-pct', null); // null = use DEFAULTS2.targetPct (live default)
const ADX_MIN_ARG = arg('adx-min', null); // null = use DEFAULTS2.adxMin (live default, 20); 0 = filter off
const FILE15 = arg('file15', ''); // 15m CSV (same format) — when set, --tf15 requires the 15m trend to agree
const TF15 = arg('tf15', '') === '1';
// ATM strike interval for the contract label: NIFTY 50, BANKNIFTY 100.
const STRIKE_INTERVAL = FORMAT === 'banknifty' ? 100 : 50;
if (!FILE) { console.error('usage: --file <csv> --format nifty|banknifty --name <label>'); process.exit(2); }

// ---- Parse the CSV into bars {t, open, high, low, close, volume} (t = epoch ms, IST).
function parseDateIST(s) {
  // NIFTY: "2026-11-27 15:25:00" (no tz — treat as IST).
  // BANKNIFTY: "2022-10-21 15:25:00+05:30" (tz present).
  if (/[+-]\d{2}:\d{2}$/.test(s)) return Date.parse(s.replace(' ', 'T'));
  return Date.parse(s.replace(' ', 'T') + '+05:30');
}
function loadBars(file, format) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n').filter((l) => l.trim().length > 0);
  // NIFTY: date,open,high,low,close,volume
  // BANKNIFTY: date,close,high,low,open,volume (+54 indicator cols)
  let idx;
  if (format === 'banknifty') idx = { date: 0, close: 1, high: 2, low: 3, open: 4, volume: 5 };
  else idx = { date: 0, open: 1, high: 2, low: 3, close: 4, volume: 5 };
  const bars = [];
  for (let k = 1; k < lines.length; k++) {
    const c = lines[k].split(',');
    if (c.length < 6) continue;
    const t = parseDateIST(c[idx.date].trim());
    if (!Number.isFinite(t)) continue;
    const open = Number(c[idx.open]); const high = Number(c[idx.high]);
    const low = Number(c[idx.low]); const close = Number(c[idx.close]);
    const volume = Number(c[idx.volume]);
    if (![open, high, low, close].every(Number.isFinite)) continue;
    bars.push({ t, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  bars.sort((a, b) => a.t - b.t);
  return bars;
}

// ---- Exit reasons, mirroring evaluateExit2 exactly, but on the precomputed
// full-array series `s` (index i = bar index in the full array).
// Matches src/entry-rules2.js after the 29 Nov 2026 change: the target
// take-profit is in, the MACD-cross exit is out.
function exitReasons(s, bars, o, side, i, entryClose) {
  const j = i - 1;
  const bull = side === 'CE';
  const bar = bars[i];
  const reasons = [];
  // NOTE (1 Dec 2026): the +targetPct% take-profit no longer exits —
  // the live loop keeps the trade open past the target and lets the 5%
  // trailing stop govern the exit. Mirrors evaluateExit2 in
  // src/entry-rules2.js. targetPct is kept for the CLI flag only.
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
  return reasons;
}

// ---- Human-readable reason the trade was selected (the 7 conditions +
// the indicator readings at the entry bar), for the sheet.
function entryReason(s, bars, o, side, i) {
  const bull = side === 'CE';
  const bar = bars[i];
  const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : 'n/a');
  const parts = ['all 7 pass'];
  parts.push(bull ? `close ${fmt(bar.close)} > VWAP ${fmt(s.vwap[i])}` : `close ${fmt(bar.close)} < VWAP ${fmt(s.vwap[i])}`);
  parts.push(bull ? `EMA20 ${fmt(s.emaFast[i])} > EMA50 ${fmt(s.emaSlow[i])}` : `EMA20 ${fmt(s.emaFast[i])} < EMA50 ${fmt(s.emaSlow[i])}`);
  parts.push(`RSI ${fmt(s.rsi[i], 1)} ${bull ? '> 50' : '< 50'}`);
  parts.push(bull ? `MACD ${fmt(s.macd.line[i])} > sig ${fmt(s.macd.signal[i])}, hist +${fmt(s.macd.hist[i])}` : `MACD ${fmt(s.macd.line[i])} < sig ${fmt(s.macd.signal[i])}, hist ${fmt(s.macd.hist[i])}`);
  parts.push(`ST ${bull ? 'bullish (-1)' : 'bearish (+1)'}`);
  parts.push(bull ? `close > BBmid ${fmt(s.bollinger.middle[i])}` : `close < BBmid ${fmt(s.bollinger.middle[i])}`);
  parts.push(!Number.isFinite(s.volMa[i]) || (bar.volume <= 0 && s.volMa[i] <= 0) ? 'vol nodata (index)' : `vol ${bar.volume} > SMA20 ${fmt(s.volMa[i])}`);
  return parts.join(' | ');
}

// Human-readable reason the trade exited, for the sheet.
function exitReasonText(reasons, side) {
  const map = {
    'target': 'index moved +0.10% in favour (take-profit target hit)',
    'supertrend-flip': 'Supertrend flipped against the trade',
    'bb-mid-cross': 'close crossed back through the Bollinger middle band',
    'ema-cross': 'EMA 20 crossed back through EMA 50',
    'rsi-cross': 'RSI crossed back through 50',
    'below-vwap': 'close fell below VWAP',
    'above-vwap': 'close rose above VWAP',
    'square-off': '15:15 square-off (end of day)',
  };
  return reasons.map((r) => map[r] || r).join('; ');
}


// ---- ASCII equity curve for the terminal (SSH/Termux cannot show a PNG).
// Prints to stderr so the JSON on stdout stays parseable.
function printAsciiEquity(equityCurve) {
  if (!equityCurve.length) return;
  const COLS = 100, ROWS = 18;
  const vals = equityCurve.map((p) => p.cumMovePct);
  // Downsample to COLS points (last value of each bucket).
  const step = Math.max(1, Math.floor(vals.length / COLS));
  const pts = [];
  for (let i = 0; i < vals.length; i += step) pts.push(vals[i]);
  if (pts[pts.length - 1] !== vals[vals.length - 1]) pts.push(vals[vals.length - 1]);
  let lo = Math.min(...pts), hi = Math.max(...pts);
  if (hi === lo) hi = lo + 1;
  const grid = Array.from({ length: ROWS }, () => Array(pts.length).fill(' '));
  const zeroRow = Math.round((hi - 0) / (hi - lo) * (ROWS - 1));
  for (let c = 0; c < pts.length; c++) {
    const r = Math.round((hi - pts[c]) / (hi - lo) * (ROWS - 1));
    grid[r][c] = '*';
  }
  const fmt = (v) => (v >= 0 ? '+' : '') + v.toFixed(0) + '%';
  console.error('\nEquity curve (cumulative index move %, one * per ~' + step + ' trades):');
  for (let r = 0; r < ROWS; r++) {
    const label = r === 0 ? fmt(hi).padStart(6) : r === ROWS - 1 ? fmt(lo).padStart(6) : r === zeroRow ? '    0%'.padStart(6) : '      ';
    console.error(label + ' |' + grid[r].join(''));
  }
  console.error('       +' + '-'.repeat(pts.length));
  const firstY = new Date(equityCurve[0].t).getUTCFullYear();
  const lastY = new Date(equityCurve[equityCurve.length - 1].t).getUTCFullYear();
  console.error('        ' + firstY + ' '.repeat(Math.max(0, pts.length - String(firstY).length - String(lastY).length)) + lastY);
}

function main() {
  const bars = loadBars(FILE, FORMAT);
  const o = { ...DEFAULTS2 };
  if (TARGET_PCT_ARG !== null) o.targetPct = Number(TARGET_PCT_ARG) || 0;
  if (ADX_MIN_ARG !== null) o.adxMin = Number(ADX_MIN_ARG) || 0;
  const s = computeSeries2(bars, o);
  // 15m trend filter: for each 5m bar, the direction of the last CLOSED
  // 15m bar's EMA20 vs EMA50 (+1 up, -1 down, 0 unknown). A 15m bar
  // starting at S closes at S+15min, so it counts once S+15min <= t.
  let tf15dir = null;
  if (TF15 && FILE15) {
    const b15 = loadBars(FILE15, FORMAT);
    const c15 = b15.map((b) => b.close);
    const e20 = emaSeries(c15, 20);
    const e50 = emaSeries(c15, 50);
    tf15dir = new Array(bars.length).fill(0);
    let j = 0; // pointer into b15: last closed 15m bar index
    for (let i = 0; i < bars.length; i++) {
      while (j + 1 < b15.length && b15[j + 1].t + 15 * 60 * 1000 <= bars[i].t) j++;
      if (b15[j].t + 15 * 60 * 1000 <= bars[i].t && Number.isFinite(e20[j]) && Number.isFinite(e50[j])) {
        tf15dir[i] = e20[j] > e50[j] ? 1 : -1;
      }
    }
  }
  const trades = [];
  let open = null; // {side, entryIdx, entryClose, entryT, mfe, mae}
  let days = new Set();
  let signalDays = new Set();
  let curDay = null;
  let tradesToday = 0;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const day = istDateKey(bar.t);
    days.add(day);
    if (day !== curDay) { curDay = day; tradesToday = 0; }
    if (i < o.minBars) continue;

    // Day rollover / 15:15 square-off while in a trade.
    if (open) {
      const tstr = istTimeStr(bar.t); // "HH:MM"
      const newDay = istDateKey(bar.t) !== istDateKey(open.entryT);
      if (newDay || tstr >= '15:15') {
        // Square off at the previous bar's close (last bar before 15:15 / day end).
        const exitBar = bars[i - 1];
        closeTrade(i - 1, exitBar.close, ['square-off']);
        // fall through: the current bar is a fresh day/session bar; entry check below
      }
    }

    if (!open) {
      // No entries at/after the 15:15 square-off — the live loop stops
      // entering then (otherwise the 15:15/15:20/15:25 bars would each
      // spawn a spurious 1-bar trade that is squared off at once).
      const tstr = istTimeStr(bar.t);
      if (tstr >= '15:15') continue;
      // Variant: entry time window + max trades per day.
      if (tstr < ENTRY_FROM || tstr >= ENTRY_TO) continue;
      if (MAX_PER_DAY > 0 && tradesToday >= MAX_PER_DAY) continue;
      // Entry check (CE first, then PE — same order as evaluateEntry2).
      // Variant --tf15: the 15m trend must agree with the side.
      const tfOk = (side) => !TF15 || (side === 'CE' ? tf15dir[i] === 1 : tf15dir[i] === -1);
      let side = null;
      const ce = sideConditions2(s, bars, o, 'CE', i);
      if (allTrue2(ce) && tfOk('CE')) side = 'CE';
      else {
        const pe = sideConditions2(s, bars, o, 'PE', i);
        if (allTrue2(pe) && tfOk('PE')) side = 'PE';
      }
      if (side) {
        open = { side, entryIdx: i, entryClose: bar.close, entryT: bar.t, mfe: 0, mae: 0, entryReason: entryReason(s, bars, o, side, i) };
        signalDays.add(day);
        tradesToday++;
      }
      continue;
    }

    // In a trade: update excursion, then check indicator exit.
    const dir = open.side === 'CE' ? 1 : -1;
    const movePct = ((bar.close - open.entryClose) / open.entryClose) * 100 * dir;
    if (movePct > open.mfe) open.mfe = movePct;
    if (movePct < open.mae) open.mae = movePct;
    // Variant: drop listed exit reasons (testing only).
    const reasons = exitReasons(s, bars, o, open.side, i, open.entryClose).filter((r) => !DROP_EXIT.includes(r));
    if (reasons.length) closeTrade(i, bar.close, reasons);
  }
  if (open) {
    const exitBar = bars[bars.length - 1];
    closeTrade(bars.length - 1, exitBar.close, ['square-off']);
  }

  function closeTrade(exitIdx, exitClose, reasons) {
    const dir = open.side === 'CE' ? 1 : -1;
    const movePts = (exitClose - open.entryClose) * dir;
    const movePct = (movePts / open.entryClose) * 100;
    // ATM strike at entry (index close rounded to the strike interval) —
    // the contract start2 would buy, e.g. 25600CE / 58100PE. Index-only
    // backtest, so no premium: this is the strike label, not a filled order.
    const strike = Math.round(open.entryClose / STRIKE_INTERVAL) * STRIKE_INTERVAL;
    trades.push({
      side: open.side,
      contract: `${strike}${open.side}`,
      strike,
      entryT: open.entryT, exitT: bars[exitIdx].t,
      entryClose: open.entryClose, exitClose,
      movePts: +movePts.toFixed(2), movePct: +movePct.toFixed(3),
      win: movePct > 0,
      barsHeld: exitIdx - open.entryIdx + 1,
      mfePct: +open.mfe.toFixed(3), maePct: +open.mae.toFixed(3),
      reasons,
      entryReason: open.entryReason || '',
      exitReason: exitReasonText(reasons, open.side),
    });
    open = null;
  }

  // ---- Validation: my precomputed-series entry/exit vs the real functions
  // on a rolling 450-bar window, for a few indices. (EMA seeding differs
  // slightly, so rare borderline mismatches are expected, not a failure.)
  let valChecked = 0, valAgree = 0;
  const sampleIdx = [100, 1000, 5000, 20000, 50000, 100000, bars.length - 10].filter((x) => x >= o.minBars && x < bars.length);
  for (const i of sampleIdx) {
    const win = bars.slice(Math.max(0, i - 449), i + 1);
    const real = evaluateEntry2(win, o);
    const ce = sideConditions2(s, bars, o, 'CE', i);
    const pe = sideConditions2(s, bars, o, 'PE', i);
    const minePassed = allTrue2(ce) ? 'CE' : (allTrue2(pe) ? 'PE' : null);
    valChecked++;
    if ((real.passed ? real.side : null) === minePassed) valAgree++;
  }

  // ---- Summary.
  const wins = trades.filter((t) => t.win);
  const losses = trades.filter((t) => !t.win);
  const avg = (arr, f) => (arr.length ? arr.reduce((a, t) => a + f(t), 0) / arr.length : 0);
  const reasonCount = {};
  for (const t of trades) for (const r of t.reasons) reasonCount[r] = (reasonCount[r] || 0) + 1;
  // Equity curve: cumulative index move (%) and points, one point per trade.
  let cumPct = 0, cumPts = 0;
  const equityCurve = trades.map((t) => {
    cumPct += t.movePct; cumPts += t.movePts;
    return { t: t.entryT, cumMovePct: +cumPct.toFixed(3), cumMovePts: +cumPts.toFixed(2) };
  });
  // Max drawdown (peak-to-trough on the equity curve) in % and in index pts.
  let peakPct = 0, peakPts = 0, maxDdPct = 0, maxDdPts = 0;
  for (const p of equityCurve) {
    if (p.cumMovePct > peakPct) peakPct = p.cumMovePct;
    if (p.cumMovePts > peakPts) peakPts = p.cumMovePts;
    maxDdPct = Math.max(maxDdPct, peakPct - p.cumMovePct);
    maxDdPts = Math.max(maxDdPts, peakPts - p.cumMovePts);
  }
  // Longest win / loss streaks, and best / worst single trade.
  let winStreak = 0, lossStreak = 0, curW = 0, curL = 0;
  for (const t of trades) {
    if (t.win) { curW++; curL = 0; } else { curL++; curW = 0; }
    winStreak = Math.max(winStreak, curW);
    lossStreak = Math.max(lossStreak, curL);
  }
  const maxProfitPct = trades.length ? Math.max(...trades.map((t) => t.movePct)) : 0;
  const maxLossPct = trades.length ? Math.min(...trades.map((t) => t.movePct)) : 0;
  const avgWin = avg(wins, (t) => t.movePct);
  const avgLoss = avg(losses, (t) => t.movePct);
  const years = {};
  for (const t of trades) { const y = new Date(t.entryT).getUTCFullYear(); years[y] = (years[y] || 0) + 1; }
  const summary = {
    name: NAME,
    variant: { entryFrom: ENTRY_FROM, entryTo: ENTRY_TO, dropExit: DROP_EXIT, maxPerDay: MAX_PER_DAY, targetPct: o.targetPct, tf15: TF15, adxMin: o.adxMin },
    bars: bars.length,
    firstBar: bars.length ? new Date(bars[0].t).toISOString() : null,
    lastBar: bars.length ? new Date(bars[bars.length - 1].t).toISOString() : null,
    tradingDays: days.size,
    signalDays: signalDays.size,
    trades: trades.length,
    ce: trades.filter((t) => t.side === 'CE').length,
    pe: trades.filter((t) => t.side === 'PE').length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: trades.length ? +(100 * wins.length / trades.length).toFixed(1) : 0,
    avgMovePct: +avg(trades, (t) => t.movePct).toFixed(3),
    avgWinPct: +avg(wins, (t) => t.movePct).toFixed(3),
    avgLossPct: +avg(losses, (t) => t.movePct).toFixed(3),
    avgMfePct: +avg(trades, (t) => t.mfePct).toFixed(3),
    avgMaePct: +avg(trades, (t) => t.maePct).toFixed(3),
    maxMfePct: trades.length ? Math.max(...trades.map((t) => t.mfePct)) : 0,
    maxMaePct: trades.length ? Math.min(...trades.map((t) => t.maePct)) : 0,
    avgBarsHeld: +avg(trades, (t) => t.barsHeld).toFixed(1),
    exitReasons: reasonCount,
    equityCurve,
    winLossRatio: `${wins.length}:${losses.length}`,
    maxDrawdownPct: +maxDdPct.toFixed(3),
    maxDrawdownPts: +maxDdPts.toFixed(2),
    winStreak,
    lossStreak,
    maxProfitPct: +maxProfitPct.toFixed(3),
    maxLossPct: +maxLossPct.toFixed(3),
    // Index-only test: no capital/position size, so "risk per trade" is the
    // average loss on a losing trade (index %) — the amount a trade typically costs.
    riskPerTradePct: +Math.abs(avgLoss).toFixed(3),
    tradesPerYear: years,
    validation: { checked: valChecked, agree: valAgree },
  };
  // ---- CSV of every trade (for the sheet): entry/exit + reasons.
  if (OUT_CSV) {
    const ist = (ms) => {
      const d = new Date(ms + 5.5 * 3600 * 1000);
      const p = (n) => String(n).padStart(2, '0');
      return [`${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`, `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`];
    };
    const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = ['index,entry_date,entry_time,side,contract,entry_index,exit_date,exit_time,exit_index,move_pct,bars_held,mfe_pct,mae_pct,win,entry_reason,exit_reason,exit_codes'];
    trades.forEach((t, k) => {
      const [ed, et] = ist(t.entryT);
      const [xd, xt] = ist(t.exitT);
      lines.push([k + 1, ed, et, t.side, t.contract, t.entryClose, xd, xt, t.exitClose, t.movePct, t.barsHeld, t.mfePct, t.maePct, t.win ? 'WIN' : 'LOSS', esc(t.entryReason), esc(t.exitReason), t.reasons.join('+')].join(','));
    });
    fs.writeFileSync(OUT_CSV, lines.join('\n') + '\n');
    console.error(`wrote ${trades.length} trades to ${OUT_CSV}`);
  }
  printAsciiEquity(summary.equityCurve);
  const fmtPct = (v) => (v > 0 ? '+' : '') + v.toFixed(3) + '%';
  console.error('\n--- Run Summary ---');
  console.error(`Winning Probability : ${summary.winRatePct}%`);
  console.error(`Win Loss Ratio      : ${summary.winLossRatio}`);
  console.error(`Risk Per Trade      : ${summary.riskPerTradePct}% (avg loss, index %)`);
  console.error(`Max Drawdown        : ${summary.maxDrawdownPct}% (${summary.maxDrawdownPts} pts)`);
  console.error(`AVG Profit          : ${fmtPct(summary.avgWinPct)}      Avg Loss: ${fmtPct(summary.avgLossPct)}`);
  console.error(`Win Streak          : ${summary.winStreak}      Loss Streak: ${summary.lossStreak}`);
  console.error(`MAX Profit          : ${fmtPct(summary.maxProfitPct)}      Max Loss: ${fmtPct(summary.maxLossPct)}`);
  console.log(JSON.stringify({ summary, trades }, null, 2));
}

main();
