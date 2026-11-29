'use strict';

// BANKNIFTY data updater — extends data/banknifty/*.csv from their last bar
// to today using Upstox historical candles, recomputing all 54 indicator
// columns for every new row.
//
// READ-ONLY against Upstox (candle reads only; it never places, modifies or
// cancels an order) and APPEND-ONLY against the CSVs: the existing file text
// is never rewritten — new rows are appended after the last timestamp, so a
// re-run adds nothing.
//
// SERVER + DRIVE ONLY — never GitHub: the 1-minute file is 685 MB and the
// eight files total ~1.2 GB. data/banknifty/ is gitignored. After the run,
// sync the updated files to the Drive folder (the updater itself cannot
// reach Drive from the server).
//
// Run on the server after the morning login (it needs a live token in .env),
// with the base files (downloaded from Drive) in data/banknifty/:
//   npm run update-banknifty                 # extend all eight files to today
//   npm run update-banknifty -- --dry-run    # fetch + report, write nothing
//   npm run update-banknifty -- --to 2026-11-27  # backfill only up to a date
//
// Why monthly chunks: Upstox's per-request range limit for minute candles is
// unproven (the main-branch probe that measures it has never run on real
// data), so the updater fetches month by month; a failed chunk is logged and
// the rest still apply, and a re-run picks up whatever is missing.
//
// How indicators are computed: the last 3000 rows of each file seed the
// indicator state (src/banknifty-indicators.js), so every new row's SMA/EMA/
// RSI/ADX/KAMA/etc. continue exactly from the file's own history. Four
// columns (SAR, BETA, HT_TRENDLINE, HT_DCPERIOD) are carried forward from
// the last stored row — their generator formulas could not be verified from
// the data (SAR has been frozen in the source since Feb 2017; BETA's
// benchmark is unidentified; HT is TA-Lib's Hilbert transform), so the
// updater preserves the last value instead of inventing one.
//
// Big files are read by TAIL only (the last 4 MB — enough for the 3000-row
// seed plus the last row's carry values), never loaded whole: the 1-minute
// file is 685 MB and will be ~900 MB once it reaches today.

const fs = require('fs');
const path = require('path');

const { UpstoxApi } = require('../src/upstox-api');
const { istParts, istDateKey, IST_OFFSET_MS } = require('../src/time');
const { createBankniftyIndicators, HEADER, fmtBankniftyValue } = require('../src/banknifty-indicators');

const BANKNIFTY_KEY = 'NSE_INDEX|Nifty Bank';
const DATA_DIR = path.join(__dirname, '..', 'data', 'banknifty');
const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST
const CHUNK_PAUSE_MS = 300;
const SEED_BARS = 3000;
const TAIL_BYTES = 4 * 1024 * 1024; // 4 MB — covers ~5000+ rows even at 1m

// minutes: null = daily candles. Filenames are the Drive filenames verbatim,
// so the base files can be dropped in from Drive without renaming.
const SPECS = [
  { file: 'NIFTY BANK - 1 day_with_indicators_.csv', minutes: null, label: 'day' },
  { file: 'NIFTY BANK - 60 minute_with_indicators_.csv', minutes: 60, label: '60m' },
  { file: 'NIFTY BANK - 30 minute_with_indicators_.csv', minutes: 30, label: '30m' },
  { file: 'NIFTY BANK - 15 minute_with_indicators_.csv', minutes: 15, label: '15m' },
  { file: 'NIFTY BANK - 10 minute_with_indicators_.csv', minutes: 10, label: '10m' },
  { file: 'NIFTY BANK - 5 minute_with_indicators_.csv', minutes: 5, label: '5m' },
  { file: 'NIFTY BANK - 3 minute_with_indicators_.csv', minutes: 3, label: '3m' },
  { file: 'NIFTY BANK - 1 minute_with_indicators_.csv', minutes: 1, label: '1m' },
];

function pad(n) {
  return String(n).padStart(2, '0');
}

// Epoch ms -> 'YYYY-MM-DD HH:MM:SS+05:30' in IST (the CSVs' format).
function formatTs(ms) {
  const p = istParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}+05:30`;
}

// 'YYYY-MM-DD HH:MM:SS+05:30' (IST wall clock, suffix optional) -> epoch ms.
function csvDateToMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\+05:30)?$/.exec(String(s || '').trim());
  if (!m) return NaN;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, se) - IST_OFFSET_MS;
}

// Read the tail of a file (last maxBytes, or the whole file when smaller).
// The first line of a partial tail is dropped (it may be cut mid-row).
// Returns { text, whole } where whole is true when the entire file was read.
function readTailText(filePath, maxBytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { text, whole: start === 0 };
  } finally {
    fs.closeSync(fd);
  }
}

// Parse BANKNIFTY CSV text (header + rows). Returns rows sorted by t:
// { t, open, high, low, close, volume, SAR, BETA, HT_TRENDLINE, HT_DCPERIOD }.
function parseCsv(text) {
  const lines = String(text).split('\n').filter((l) => l.trim() !== '');
  if (!lines.length || lines[0].trim() !== HEADER) {
    throw new Error('unexpected header (expected the 58-column BANKNIFTY header)');
  }
  const cols = HEADER.split(',');
  const rows = [];
  for (const line of lines.slice(1)) {
    const parts = line.split(',');
    if (parts.length !== cols.length) continue;
    const row = {};
    for (let j = 0; j < cols.length; j++) row[cols[j]] = parts[j];
    const t = csvDateToMs(row.date);
    const o = Number(row.open);
    const hi = Number(row.high);
    const lo = Number(row.low);
    const cl = Number(row.close);
    const vol = Number(row.volume);
    if (!Number.isFinite(t) || ![o, hi, lo, cl, vol].every(Number.isFinite)) continue;
    rows.push({
      t, open: o, high: hi, low: lo, close: cl, volume: vol,
      SAR: Number(row.SAR),
      BETA: Number(row.BETA),
      HT_TRENDLINE: Number(row.HT_TRENDLINE),
      HT_DCPERIOD: Number(row.HT_DCPERIOD),
    });
  }
  rows.sort((a, b) => a.t - b.t);
  return rows;
}

function formatRow(bar, values) {
  return `${formatTs(bar.t)},${bar.close},${bar.high},${bar.low},${bar.open},${bar.volume},${values.map(fmtBankniftyValue).join(',')}`;
}

// Month-aligned chunks covering [fromDate, toDate] (both 'YYYY-MM-DD').
function monthChunks(fromDate, toDate) {
  const chunks = [];
  let cur = fromDate;
  while (cur <= toDate) {
    const [y, m] = cur.split('-').map(Number);
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const end = monthEnd < toDate ? monthEnd : toDate;
    chunks.push({ from: cur, to: end });
    const next = new Date(Date.UTC(y, m - 1, 1));
    next.setUTCMonth(next.getUTCMonth() + 1);
    cur = next.toISOString().slice(0, 10);
  }
  return chunks;
}

// True when a minute-bar start falls inside the 09:15-15:30 IST session.
function isSessionBar(t) {
  const p = istParts(t);
  const mins = p.hour * 60 + p.minute;
  return mins >= SESSION_OPEN_MIN && mins < SESSION_CLOSE_MIN;
}

// True when a daily bar is dated today and the market is still open —
// today's daily bar is partial until the 15:30 close.
function isTodayPartialDaily(t, nowMs) {
  if (istDateKey(t) !== istDateKey(nowMs)) return false;
  const p = istParts(nowMs);
  return p.hour * 60 + p.minute < SESSION_CLOSE_MIN;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Extend one CSV. Returns { file, label, oldLast, added, newLast, failed, note }.
async function updateFile(api, spec, opts = {}) {
  const dataDir = opts.dataDir || DATA_DIR;
  const nowMs = opts.nowMs || Date.now();
  const toDate = opts.toDate || istDateKey(nowMs);
  const filePath = path.join(dataDir, spec.file);
  let tail;
  try {
    tail = readTailText(filePath, TAIL_BYTES);
  } catch (e) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: `cannot read file: ${e.message}` };
  }
  let rows;
  try {
    rows = parseCsv(tail.whole ? tail.text : HEADER + '\n' + tail.text);
  } catch (e) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: e.message };
  }
  if (!rows.length) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: 'file has no data rows — refusing to backfill from scratch' };
  }
  if (rows.length < 100) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: `only ${rows.length} rows in tail — not enough history to seed the indicators` };
  }
  const lastRow = rows[rows.length - 1];
  const lastMs = lastRow.t;
  const oldLast = formatTs(lastMs);
  const fromDate = istDateKey(lastMs);
  if (fromDate > toDate) {
    return { file: spec.file, label: spec.label, oldLast, added: 0, newLast: oldLast, failed: [], note: 'already up to date' };
  }

  const fresh = [];
  const failed = [];
  for (const chunk of monthChunks(fromDate, toDate)) {
    try {
      const bars = spec.minutes == null
        ? await api.getDailyCandles(BANKNIFTY_KEY, chunk.from, chunk.to)
        : await api.getHistoricalCandles(BANKNIFTY_KEY, spec.minutes, chunk.from, chunk.to);
      for (const b of bars) fresh.push(b);
    } catch (e) {
      failed.push(`${chunk.from}..${chunk.to}: ${e.message.slice(0, 120)}`);
    }
    await sleep(CHUNK_PAUSE_MS);
  }

  const closeMs = spec.minutes == null ? 0 : spec.minutes * 60 * 1000;
  const seenFresh = new Set();
  const added = [];
  for (const b of fresh) {
    if (b.t <= lastMs || seenFresh.has(b.t)) continue;
    if (spec.minutes == null ? isTodayPartialDaily(b.t, nowMs) : !isSessionBar(b.t)) continue;
    if (spec.minutes != null && b.t + closeMs > nowMs) continue;
    seenFresh.add(b.t);
    added.push(b);
  }
  added.sort((a, b) => a.t - b.t);

  let note = null;
  if (!opts.dryRun && added.length) {
    // Seed the indicators from the file's own tail, then compute each new
    // row's 54 indicator columns in order.
    const seedRows = rows.slice(-SEED_BARS);
    const ind = createBankniftyIndicators(seedRows, lastRow);
    const lines = [];
    for (const b of added) {
      const values = ind.update(b);
      if (values.some((v) => v === null || v === undefined)) {
        note = `refusing to write: indicator warmup incomplete for ${formatTs(b.t)} (seed too short?)`;
        return { file: spec.file, label: spec.label, oldLast, added: 0, newLast: oldLast, failed, note };
      }
      lines.push(formatRow(b, values));
    }
    const suffix = lines.join('\n');
    // Append to the file's end (the tail read above is the file's end, so
    // its trailing newline state tells us whether a separator is needed).
    const sep = tail.text.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(filePath, sep + suffix + '\n', 'utf8');
  }
  const newLast = added.length ? formatTs(added[added.length - 1].t) : oldLast;
  return { file: spec.file, label: spec.label, oldLast, added: added.length, newLast, failed, note };
}

async function updateAll(api, opts = {}) {
  const out = [];
  for (const spec of SPECS) {
    // eslint-disable-next-line no-await-in-loop
    out.push(await updateFile(api, spec, opts));
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const toIdx = args.indexOf('--to');
  const toDate = toIdx >= 0 ? args[toIdx + 1] : null;
  if (toIdx >= 0 && !/^\d{4}-\d{2}-\d{2}$/.test(toDate || '')) {
    console.error('usage: node tools/update-banknifty-data.js [--dry-run] [--to YYYY-MM-DD]');
    process.exit(2);
  }
  // Token comes from .env via src/config.js, same as `npm run start`.
  const { config } = require('../src/config');
  const token = (config.upstox && config.upstox.accessToken) || '';
  if (!token) {
    console.error('No Upstox token in .env (UPSTOX_ACCESS_TOKEN). Run `npm run login` on the Mac first, then copy the token to the server .env.');
    process.exit(1);
  }
  const api = new UpstoxApi(token);
  const check = await api.checkToken();
  if (!check.ok) {
    console.error(`Upstox token ${check.reason}: ${check.detail || ''} — log in again and copy the fresh token to the server .env.`);
    process.exit(1);
  }
  console.log(`Updating BANKNIFTY data in ${DATA_DIR}${dryRun ? ' (dry run — writing nothing)' : ''} to ${toDate || 'today'}...`);
  const results = await updateAll(api, { dryRun, toDate });
  let anyFailed = false;
  for (const r of results) {
    const line = `${r.label} ${r.file}: last ${r.oldLast} -> ${r.newLast} (+${r.added} rows)`;
    console.log(r.note ? `${line} — ${r.note}` : line);
    if (r.failed.length) {
      anyFailed = true;
      for (const f of r.failed) console.log(`  FAILED chunk ${f} (re-run to retry)`);
    }
  }
  if (anyFailed) process.exit(1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`update-banknifty-data failed: ${e && e.message ? e.message : e}`);
    process.exit(1);
  });
}

module.exports = {
  updateFile,
  updateAll,
  parseCsv,
  formatTs,
  csvDateToMs,
  monthChunks,
  isSessionBar,
  isTodayPartialDaily,
  readTailText,
  SPECS,
  HEADER,
  SEED_BARS,
  TAIL_BYTES,
};
