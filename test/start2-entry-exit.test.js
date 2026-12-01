'use strict';

// Standalone tests for start2's entry gate and indicator exits — no
// test runner in this repo, so run with plain node:
//   node test/start2-entry-exit.test.js
// Exits 0 when every check passes, 1 otherwise.
//
// Bars are synthetic 5m candles: 60 flat-ish bars (indicator seeding),
// then a steady rise, then a sharp drop. Times start 09:15 IST on a
// Monday so the 15:15 square-off bar is index 72.

const assert = require('node:assert/strict');
const {
  evaluateEntry2, evaluateExit2, computeSeries2, sideConditions2,
  allTrue2, DEFAULTS2,
} = require('../src/entry-rules2');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

// 09:15 IST = 03:45 UTC. Bar k starts 09:15 + 5k minutes.
const DAY0 = Date.UTC(2026, 10, 30, 3, 45, 0);
function genBars(n, closeFn, volumeFn) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const close = closeFn(i);
    out.push({
      t: DAY0 + i * 5 * 60 * 1000,
      open: close,
      high: close + 15,
      low: close - 15,
      close,
      volume: volumeFn ? volumeFn(i) : 0,
    });
  }
  return out;
}
const flatThenRise = (i) => (i < 60 ? 25000 + 8 * Math.sin(i / 5) : 25000 + (i - 59) * 12);
const flatThenRiseThenDrop = (i) => (i < 90 ? flatThenRise(i) : flatThenRise(89) - (i - 89) * 60);

check('entry fires on the steady rise (all seven conditions)', () => {
  const bars = genBars(80, flatThenRise);
  const r = evaluateEntry2(bars);
  assert.equal(r.evaluable, true);
  assert.equal(r.passed, true, `expected entry, got ${JSON.stringify(r.conditions)}`);
  assert.equal(r.side, 'CE');
  for (const [k, v] of Object.entries(r.conditions)) {
    assert.notEqual(v, false, `condition ${k} must not be false at entry`);
  }
});

check('no entry in the flat seeding phase', () => {
  const bars = genBars(60, flatThenRise);
  const r = evaluateEntry2(bars);
  assert.equal(r.passed, false);
});

check('no entry when volume is present but below its SMA (condition 5)', () => {
  // Same rising bars, but with declining volume: the volume check is
  // the only thing that changes (index indicators ignore volume except
  // VWAP, and the rise keeps price well above VWAP).
  const bars = genBars(80, flatThenRise, (i) => (i < 60 ? 1000 : Math.max(50, 1000 - (i - 59) * 40)));
  const r = evaluateEntry2(bars);
  assert.equal(r.passed, false, 'declining volume must block the entry');
  assert.equal(r.conditions.volumeBacked, false);
});

check('each of the seven conditions blocks the entry on its own', () => {
  const bars = genBars(80, flatThenRise);
  const o = { ...DEFAULTS2 };
  const i = bars.length - 1;
  const base = computeSeries2(bars, o);
  assert.equal(allTrue2(sideConditions2(base, bars, o, 'CE', i)), true, 'base series must pass all seven');
  const cases = [
    ['vsVwap', (s) => { s.vwap[i] = bars[i].close + 100; }],
    ['emaAligned', (s) => { const t = s.emaFast[i]; s.emaFast[i] = s.emaSlow[i]; s.emaSlow[i] = t; }],
    ['rsiSide', (s) => { s.rsi[i] = 40; }],
    ['macdConfirm', (s) => { s.macd.line[i] = s.macd.signal[i] - 1; s.macd.hist[i] = -1; }],
    ['volumeBacked', (s) => { bars[i].volume = 5000; s.volMa[i] = 6000; }],
    ['supertrend', (s) => { s.supertrend.direction[i] = 1; }],
    ['bollingerMid', (s) => { s.bollinger.middle[i] = bars[i].close + 100; }],
  ];
  for (const [name, mutate] of cases) {
    // Fresh series per case — computeSeries2 returns new arrays, but
    // the macd/supertrend/bollinger objects are shared per call, so
    // recompute to avoid one mutation leaking into the next case.
    const s = computeSeries2(bars, o);
    mutate(s);
    const conds = sideConditions2(s, bars, o, 'CE', i);
    assert.equal(conds[name], false, `${name} must be false after forcing it bad`);
    assert.equal(allTrue2(conds), false, `${name} must block the entry`);
  }
});

check('no exit while the rise continues', () => {
  const bars = genBars(80, flatThenRise);
  const r = evaluateExit2(bars, 'CE');
  assert.equal(r.evaluable, true);
  assert.equal(r.exit, false, `unexpected exit: ${r.reasons.join(',')}`);
});

check('sharp drop after the rise exits (supertrend flip + below VWAP)', () => {
  const bars = genBars(100, flatThenRiseThenDrop);
  // Find the first bar where the exit fires after the drop starts (89).
  let firedAt = -1;
  let reasons = [];
  for (let n = 91; n <= bars.length; n++) {
    const r = evaluateExit2(bars.slice(0, n), 'CE');
    if (r.exit) { firedAt = n - 1; reasons = r.reasons; break; }
  }
  assert.ok(firedAt >= 0, 'exit never fired during the drop');
  assert.ok(firedAt <= 94, `exit fired too late (bar ${firedAt})`);
  assert.ok(reasons.includes('supertrend-flip'), `expected supertrend-flip in ${reasons.join(',')}`);
  console.log(`      (exit fired at bar ${firedAt} with: ${reasons.join(', ')})`);
});

check('PE mirror: entry fires on a steady fall, exit on the bounce', () => {
  const fall = (i) => (i < 60 ? 25000 + 8 * Math.sin(i / 5) : 25000 - (i - 59) * 12);
  const bars = genBars(80, fall);
  const r = evaluateEntry2(bars);
  assert.equal(r.passed, true, `expected PE entry, got ${JSON.stringify(r.conditions)}`);
  assert.equal(r.side, 'PE');
  const bounce = (i) => (i < 90 ? fall(i) : fall(89) + (i - 89) * 60);
  const bars2 = genBars(100, bounce);
  let fired = false;
  for (let n = 91; n <= bars2.length; n++) {
    if (evaluateExit2(bars2.slice(0, n), 'PE').exit) { fired = true; break; }
  }
  assert.equal(fired, true, 'PE exit never fired on the bounce');
});

check('target no longer exits (1 Dec 2026): past the target the trade stays open for the 5% trail', () => {
  // CE: steady rise. Entry at bar 70 (close 25132); by bar 79 the close
  // is 25240 (+0.43%), well past the +0.10% default target — but the
  // target must NOT close the trade anymore. The 5% trailing stop
  // (src/trailing.js) governs the exit from here on.
  const bars = genBars(80, flatThenRise);
  const r = evaluateExit2(bars, 'CE', { entryClose: bars[70].close });
  assert.ok(!r.reasons.includes('target'), `target must not exit anymore: ${r.reasons.join(',')}`);
  assert.equal(r.exit, false, `no exit on a steady rise past the target: ${r.reasons.join(',')}`);
  // PE mirror: steady fall. Entry at bar 70 (close 24868); by bar 79
  // the close is 24760 (+0.43% in the PE's favour) — same, no target exit.
  const fall = (i) => (i < 60 ? 25000 + 8 * Math.sin(i / 5) : 25000 - (i - 59) * 12);
  const barsP = genBars(80, fall);
  const r3 = evaluateExit2(barsP, 'PE', { entryClose: barsP[70].close });
  assert.ok(!r3.reasons.includes('target'), `PE target must not exit anymore: ${r3.reasons.join(',')}`);
  assert.equal(r3.exit, false, `no PE exit on a steady fall past the target: ${r3.reasons.join(',')}`);
});

check('macd-cross never exits (removed 29 Nov 2026)', () => {
  // The sharp drop DOES cross the MACD line below its signal — prove
  // it, then assert the exit never reports a macd-cross anyway.
  const bars = genBars(100, flatThenRiseThenDrop);
  const o = { ...DEFAULTS2 };
  const s = computeSeries2(bars, o);
  let crossedAt = -1;
  for (let i = 61; i < bars.length; i++) {
    if (s.macd.line[i - 1] > s.macd.signal[i - 1] && s.macd.line[i] < s.macd.signal[i]) { crossedAt = i; break; }
  }
  assert.ok(crossedAt >= 0, 'the synthetic drop must cross the MACD line (else this test is vacuous)');
  for (let n = 61; n <= bars.length; n++) {
    const r = evaluateExit2(bars.slice(0, n), 'CE');
    assert.ok(!r.reasons.includes('macd-cross'), `macd-cross must never exit (bar ${n - 1})`);
  }
  console.log(`      (MACD crossed at bar ${crossedAt}; no exit ever cited macd-cross)`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
