'use strict';

// Standalone unit tests for start2's new series functions — no test
// runner in this repo, so run with plain node:
//   node test/start2-indicators.test.js
// Exits 0 when every check passes, 1 otherwise.
//
// Supertrend expectations are hand-computed from the Pine v6 port
// semantics (see src/indicators.js). Bollinger expectations are
// hand-computed SMA +/- 2 * population std dev.

const assert = require('node:assert/strict');
const { supertrendSeries, bollingerSeries } = require('../src/indicators');
const { initialTrail, updateTrail, applyTrail } = require('../src/trailing');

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
function approx(a, b, tol = 1e-9) {
  assert.ok(Number.isFinite(a) && Number.isFinite(b), `expected finite numbers, got ${a} / ${b}`);
  assert.ok(Math.abs(a - b) <= tol, `expected ${a} ≈ ${b}`);
}
function bar(close, t) {
  return { t, open: close, high: close + 1, low: close - 1, close, volume: 0 };
}

// --- Supertrend: 12 rising bars, close 100..111, high/low +/-1 ---
// TR is 2 on every bar, so ATR(10) is NaN until it seeds at 2 on
// bar 9. While ATR is NaN the bands stay at their Pine initial 0.0,
// so value is 0 on bars 0-8; from bar 9 the lower band trails at
// close-6. Direction stays bullish (-1) throughout (close > 0).
check('supertrend rising bars: direction -1, value 0 then close-6', () => {
  const candles = [];
  for (let i = 0; i < 12; i++) candles.push(bar(100 + i, i * 300000));
  const st = supertrendSeries(candles, 10, 3.0);
  assert.deepEqual(st.direction, new Array(12).fill(-1));
  assert.deepEqual(st.flipped, new Array(12).fill(false));
  for (let i = 0; i < 9; i++) approx(st.value[i], 0);
  approx(st.value[9], 103);
  approx(st.value[10], 104);
  approx(st.value[11], 105);
  for (let i = 0; i < 9; i++) assert.ok(Number.isNaN(st.atr[i]), `atr[${i}] should be NaN`);
  for (let i = 9; i < 12; i++) approx(st.atr[i], 2);
});

// --- Supertrend: sharp drop flips it bearish ---
// Bar 12: close 90 (high 91, low 89). TR = max(2, |91-111|, |89-111|)
// = 22, so ATR = (2*9+22)/10 = 4. basicUpper = 90+12 = 102 < 115,
// so the upper band drops to 102; close 90 < lower 105 -> trend +1.
check('supertrend sharp drop: flips bearish, value = 102, atr = 4', () => {
  const candles = [];
  for (let i = 0; i < 12; i++) candles.push(bar(100 + i, i * 300000));
  candles.push({ t: 12 * 300000, open: 90, high: 91, low: 89, close: 90, volume: 0 });
  const st = supertrendSeries(candles, 10, 3.0);
  assert.equal(st.direction[12], 1);
  assert.equal(st.flipped[12], true);
  approx(st.value[12], 102);
  approx(st.atr[12], 4);
  assert.equal(st.direction[11], -1);
});

// --- Bollinger: closes 10..14, length 5, mult 2 ---
// mean 12, population variance (4+1+0+1+4)/5 = 2, sd = sqrt(2).
check('bollinger hand-computed: middle 12, bands 12 +/- 2*sqrt(2)', () => {
  const bb = bollingerSeries([10, 11, 12, 13, 14], 5, 2);
  for (let i = 0; i < 4; i++) {
    assert.ok(Number.isNaN(bb.middle[i]), `middle[${i}] should be NaN`);
    assert.ok(Number.isNaN(bb.upper[i]), `upper[${i}] should be NaN`);
    assert.ok(Number.isNaN(bb.lower[i]), `lower[${i}] should be NaN`);
  }
  approx(bb.middle[4], 12);
  approx(bb.upper[4], 12 + 2 * Math.SQRT2);
  approx(bb.lower[4], 12 - 2 * Math.SQRT2);
});

// --- Bollinger: flat series has zero-width bands ---
check('bollinger flat series: bands equal the middle', () => {
  const bb = bollingerSeries([50, 50, 50, 50, 50, 50], 5, 2);
  assert.ok(Number.isNaN(bb.middle[3]));
  approx(bb.middle[4], 50);
  approx(bb.upper[4], 50);
  approx(bb.lower[4], 50);
  approx(bb.middle[5], 50);
  approx(bb.upper[5], 50);
  approx(bb.lower[5], 50);
});

// --- Trailing stop: 5% steps off the fill ---
check('trailing: initial SL is -5% of fill', () => {
  assert.deepEqual(initialTrail(100), { sl: 95, trailSl: 95, trailStep: 0 });
  assert.deepEqual(initialTrail(200), { sl: 190, trailSl: 190, trailStep: 0 });
});

check('trailing: ratchets +5/+10/+15% and exits at the trailing level', () => {
  const pos = { entry: 100, ...initialTrail(100) };
  let u = updateTrail(pos, 104);
  assert.equal(u.ratcheted, false);
  assert.equal(u.exited, false);
  assert.equal(u.step, 0);

  u = updateTrail(pos, 105); // +5% -> breakeven
  assert.equal(u.ratcheted, true);
  assert.equal(u.newTrailSl, 100);
  assert.equal(u.exited, false);
  applyTrail(pos, u);
  assert.equal(pos.trailSl, 100);
  assert.equal(pos.trailStep, 1);

  u = updateTrail(pos, 110); // +10% -> +5%
  assert.equal(u.ratcheted, true);
  assert.equal(u.newTrailSl, 105);
  applyTrail(pos, u);

  u = updateTrail(pos, 115); // +15% -> +10%
  assert.equal(u.ratcheted, true);
  assert.equal(u.newTrailSl, 110);
  applyTrail(pos, u);

  u = updateTrail(pos, 110); // falls back to the trailing stop
  assert.equal(u.ratcheted, false);
  assert.equal(u.exited, true);

  u = updateTrail(pos, 110.01); // a paisa above the stop survives
  assert.equal(u.exited, false);
});

check('trailing: gap jump banks two steps at once', () => {
  const pos = { entry: 100, ...initialTrail(100) };
  const u = updateTrail(pos, 112); // +12% in one tick -> step 2
  assert.equal(u.ratcheted, true);
  assert.equal(u.step, 2);
  assert.equal(u.newTrailSl, 105);
  assert.equal(u.exited, false);
});

check('trailing: below the initial SL exits immediately', () => {
  const pos = { entry: 100, ...initialTrail(100) };
  const u = updateTrail(pos, 94.9);
  assert.equal(u.ratcheted, false);
  assert.equal(u.exited, true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
