'use strict';

// NIFTY 50 data updater — extends data/nifty50/*.csv from their last bar to
// today using Upstox historical candles.
//
// READ-ONLY against Upstox (candle reads only; it never places, modifies or
// cancels an order) and APPEND-ONLY against the CSVs: the existing file text
// is never rewritten — new rows are appended after the last timestamp,
// deduped by timestamp, so a re-run adds nothing.
//
// Run on the server after the morning login (it needs a live token in .env):
//   npm run update-nifty                 # extend all five files to today
//   npm run update-nifty -- --dry-run    # fetch + report, write nothing
//   npm run update-nifty -- --to 2026-11-27  # backfill only up to a date
//
// Why monthly chunks: Upstox's per-request range limit for minute candles is
// unproven (the main-branch probe that measures it has never run on real
// data), so the updater fetches month by month; a failed chunk is logged and
// the rest still apply, and a re-run picks up whatever is missing.
//
// The 1-minute file lives in 4 parts on V3 (GitHub's web upload caps a file
// at 25 MB); new 1m rows go to the last part (part4). If part4 passes 20 MB
// the run logs a warning — split a part5 by hand on the next update.
//
// After the run: commit + push data/nifty50 on V3, then sync the files to
// the Drive folder (the updater itself cannot reach Drive from the server).

const fs = require('fs');
const path = require('path');

const { UpstoxApi } = require('../src/upstox-api');
const { istParts, istDateKey, IST_OFFSET_MS } = require('../src/time');

const NIFTY_KEY = 'NSE_INDEX|Nifty 50';
const DATA_DIR = path.join(__dirname, '..', 'data', 'nifty50');
const HEADER = 'date,open,high,low,close,volume';
const SESSION_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
const SESSION_CLOSE_MIN = 15 * 60 + 30; // 15:30 IST
const PART4_WARN_BYTES = 20 * 1024 * 1024;
const CHUNK_PAUSE_MS = 300;

// minutes: null = daily candles. The 1m series appends to part4 only.
const SPECS = [
  { file: 'NIFTY 50_day.csv', minutes: null, label: 'day' },
  { file: 'NIFTY 50_60minute.csv', minutes: 60, label: '60m' },
  { file: 'NIFTY 50_15minute.csv', minutes: 15, label: '15m' },
  { file: 'NIFTY 50_5minute.csv', minutes: 5, label: '5m' },
  { file: 'NIFTY 50_minute_part4.csv', minutes: 1, label: '1m (part4)' },
];

function pad(n) {
  return String(n).padStart(2, '0');
}

// Epoch ms -> 'YYYY-MM-DD HH:MM:SS' in IST (the CSVs' format, no zone suffix).
function formatTs(ms) {
  const p = istParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

// 'YYYY-MM-DD HH:MM:SS' (IST wall clock) -> epoch ms.
function csvDateToMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return NaN;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, se) - IST_OFFSET_MS;
}

function parseCsv(text) {
  const lines = String(text).split('\n').filter((l) => l.trim() !== '');
  if (!lines.length || lines[0].trim() !== HEADER) {
    throw new Error(`unexpected header (expected "${HEADER}")`);
  }
  const rows = [];
  for (const line of lines.slice(1)) {
    const parts = line.split(',');
    if (parts.length !== 6) continue;
    const t = csvDateToMs(parts[0]);
    const nums = parts.slice(1).map(Number);
    if (!Number.isFinite(t) || nums.some((n) => !Number.isFinite(n))) continue;
    rows.push({ t, open: nums[0], high: nums[1], low: nums[2], close: nums[3], volume: nums[4] });
  }
  rows.sort((a, b) => a.t - b.t);
  return rows;
}

function formatRow(c) {
  return `${formatTs(c.t)},${c.open},${c.high},${c.low},${c.close},${c.volume}`;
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

function partSizeWarning(bytes) {
  if (bytes <= PART4_WARN_BYTES) return null;
  return `part4 is ${(bytes / 1024 / 1024).toFixed(1)} MB — split a part5 before the next update (GitHub web upload caps a file at 25 MB)`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Extend one CSV. Returns { file, label, oldLast, added, newLast, failed, note }.
async function updateFile(api, spec, opts = {}) {
  const dataDir = opts.dataDir || DATA_DIR;
  const nowMs = opts.nowMs || Date.now();
  const toDate = opts.toDate || istDateKey(nowMs);
  const filePath = path.join(dataDir, spec.file);
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: `cannot read file: ${e.message}` };
  }
  let rows;
  try {
    rows = parseCsv(text);
  } catch (e) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: e.message };
  }
  if (!rows.length) {
    return { file: spec.file, label: spec.label, oldLast: null, added: 0, newLast: null, failed: [], note: 'file has no data rows — refusing to backfill from scratch' };
  }
  const lastMs = rows[rows.length - 1].t;
  const oldLast = formatTs(lastMs);
  const fromDate = istDateKey(lastMs);
  if (fromDate > toDate) {
    return { file: spec.file, label: spec.label, oldLast, added: 0, newLast: oldLast, failed: [], note: 'already up to date' };
  }

  const seen = new Set(rows.map((r) => r.t));
  const fresh = [];
  const failed = [];
  for (const chunk of monthChunks(fromDate, toDate)) {
    try {
      const bars = spec.minutes == null
        ? await api.getDailyCandles(NIFTY_KEY, chunk.from, chunk.to)
        : await api.getHistoricalCandles(NIFTY_KEY, spec.minutes, chunk.from, chunk.to);
      for (const b of bars) fresh.push(b);
    } catch (e) {
      failed.push(`${chunk.from}..${chunk.to}: ${e.message.slice(0, 120)}`);
    }
    await sleep(CHUNK_PAUSE_MS);
  }

  const closeMs = spec.minutes == null ? 0 : spec.minutes * 60 * 1000;
  const added = fresh
    .filter((b) => !seen.has(b.t) && b.t > lastMs)
    .filter((b) => (spec.minutes == null ? !isTodayPartialDaily(b.t, nowMs) : isSessionBar(b.t)))
    .filter((b) => (spec.minutes == null ? true : b.t + closeMs <= nowMs))
    .sort((a, b) => a.t - b.t);

  let note = null;
  if (!opts.dryRun && added.length) {
    const suffix = added.map(formatRow).join('\n');
    const sep = text.endsWith('\n') ? '' : '\n';
    fs.writeFileSync(filePath, text + sep + suffix + '\n', 'utf8');
  }
  if (spec.minutes === 1 && !opts.dryRun) {
    const bytes = fs.statSync(filePath).size;
    note = partSizeWarning(bytes);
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
    console.error('usage: node tools/update-nifty-data.js [--dry-run] [--to YYYY-MM-DD]');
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
  console.log(`Updating NIFTY 50 data in ${DATA_DIR}${dryRun ? ' (dry run — writing nothing)' : ''} to ${toDate || 'today'}...`);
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
    console.error(`update-nifty-data failed: ${e && e.message ? e.message : e}`);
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
  partSizeWarning,
  SPECS,
  HEADER,
};
