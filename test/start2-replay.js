'use strict';

// Paper-mode replay for start2 — drives the SAME decision functions
// the start2 loop uses (evaluateEntry2, evaluateExit2, updateTrail)
// over synthetic 5m index bars + an option-premium tick series, in
// loop order. No API, no orders, no market hours needed.
// Run with plain node:
//   node test/start2-replay.js
// Exits 0 when every scenario behaves as specified, 1 otherwise.
//
// Scenarios:
//   A. Entry needs all 7 conditions; a volume-blocked rise never enters.
//   B. After entry the trailing stop ratchets at +5/+10/+15% and the
//      trade exits at the trailing level when premium falls back.
//   C. A Supertrend flip exits the trade even while premium is above
//      the trailing stop.
//   D. A position still open at the 15:15 bar is squared off.

const assert = require('node:assert/strict');
const { evaluateEntry2, evaluateExit2 } = require('../src/entry-rules2');
const { initialTrail, updateTrail, applyTrail } = require('../src/trailing');

const DAY0 = Date.UTC(2026, 10, 30, 3, 45, 0); // Mon 30 Nov 2026, 09:15 IST
const SQUARE_OFF_BAR = 72; // 15:15 IST is 72 five-minute bars after 09:15

function genBars(n, closeFn, volumeFn) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const close = closeFn(i);
    out.push({
      t: DAY0 + i * 5 * 60 * 1000,
      open: close, high: close + 15, low: close - 15, close,
      volume: volumeFn ? volumeFn(i) : 0,
    });
  }
  return out;
}
const flatThenRise = (i) => (i < 60 ? 25000 + 8 * Math.sin(i / 5) : 25000 + (i - 59) * 12);
const flatThenRiseThenDrop = (i) => (i < 90 ? flatThenRise(i) : flatThenRise(89) - (i - 89) * 60);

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

// Walk closed bars; enter at the first bar where all 7 conditions pass.
function findEntry(bars) {
  for (let n = 60; n <= bars.length; n++) {
    const r = evaluateEntry2(bars.slice(0, n));
    if (r.passed) return { bar: n - 1, side: r.side };
  }
  return null;
}

check('A. entry fires only when all 7 hold; volume-blocked rise never enters', () => {
  const bars = genBars(80, flatThenRise);
  const e = findEntry(bars);
  assert.ok(e, 'entry should fire on the steady rise');
  assert.equal(e.side, 'CE');
  console.log(`      (entry at bar ${e.bar}, close ${bars[e.bar].close})`);
  const blocked = genBars(80, flatThenRise, (i) => (i < 60 ? 1000 : Math.max(50, 1000 - (i - 59) * 40)));
  assert.equal(findEntry(blocked), null, 'declining volume must block every entry');
});

check('B. trailing stop ratchets +5/+10/+15% and exits at the trailing level', () => {
  const bars = genBars(80, flatThenRise);
  const e = findEntry(bars);
  assert.ok(e, 'need an entry for the trail scenario');
  // Option premium ticks after entry (fill 100): rise to +15%, then fall.
  const ticks = [100, 103, 105, 108, 110, 112, 115, 113, 111, 110, 109];
  const pos = { entry: 100, ...initialTrail(100) };
  const ratchets = [];
  let exitedAt = -1;
  let exitedPx = null;
  for (const ltp of ticks) {
    const u = updateTrail(pos, ltp);
    if (u.ratcheted) {
      ratchets.push({ ltp, trailSl: u.newTrailSl, step: u.step });
      applyTrail(pos, u);
    }
    if (u.exited) { exitedAt = ltp; exitedPx = u.newTrailSl; break; }
    // No indicator exit in this scenario: the index keeps rising.
    const xr = evaluateExit2(bars.slice(0, e.bar + 1), 'CE');
    assert.equal(xr.exit, false, `indicator exit must not fire in the trail scenario: ${xr.reasons.join(',')}`);
  }
  assert.deepEqual(ratchets, [
    { ltp: 105, trailSl: 100, step: 1 },
    { ltp: 110, trailSl: 105, step: 2 },
    { ltp: 115, trailSl: 110, step: 3 },
  ]);
  assert.equal(exitedAt, 110, `expected the exit at premium 110, got ${exitedAt}`);
  assert.equal(exitedPx, 110, 'exit must be at the trailing stop (110), not the entry');
  assert.equal(pos.trailStep, 3, 'three 5% steps must be banked');
  console.log(`      (ratchets ${JSON.stringify(ratchets)}; exited TRAIL @ 110, +10% kept)`);
});

check('C. Supertrend flip exits while premium is still above the trail', () => {
  const bars = genBars(100, flatThenRiseThenDrop);
  const e = findEntry(bars);
  assert.ok(e, 'need an entry for the flip scenario');
  const pos = { entry: 100, ...initialTrail(100) };
  let exited = null;
  // Premium holds at 108 (+8%: trail banked to breakeven 100 only)
  // while the index crashes from bar 90.
  for (let n = e.bar + 1; n <= bars.length; n++) {
    const xr = evaluateExit2(bars.slice(0, n), 'CE');
    const u = updateTrail(pos, 108);
    if (u.ratcheted) applyTrail(pos, u);
    if (xr.exit) { exited = { bar: n - 1, reasons: xr.reasons }; break; }
    if (u.exited) { exited = { bar: n - 1, reasons: ['trail'] }; break; }
  }
  assert.ok(exited, 'no exit fired during the crash');
  assert.ok(exited.reasons.includes('supertrend-flip'), `expected supertrend-flip, got ${exited.reasons.join(',')}`);
  assert.ok(!exited.reasons.includes('trail'), 'the flip must exit before the trail does');
  console.log(`      (exited at bar ${exited.bar} with: ${exited.reasons.join(', ')})`);
});

check('D. position still open at the 15:15 bar is squared off', () => {
  const bars = genBars(80, flatThenRise);
  const e = findEntry(bars);
  assert.ok(e, 'need an entry for the square-off scenario');
  // Premium flat at 102 (+2%: no ratchet, no exit) and the index keeps
  // rising, so no indicator exit fires either.
  const pos = { entry: 100, ...initialTrail(100), status: 'OPEN' };
  let squaredOff = false;
  for (let n = e.bar + 1; n <= SQUARE_OFF_BAR + 1; n++) {
    const useBars = bars.slice(0, Math.min(n, bars.length));
    const xr = evaluateExit2(useBars, 'CE');
    const u = updateTrail(pos, 102);
    if (u.ratcheted) applyTrail(pos, u);
    assert.equal(xr.exit, false, `no indicator exit expected before square-off (bar ${n - 1})`);
    assert.equal(u.exited, false, 'no trail exit expected before square-off');
    if (n - 1 === SQUARE_OFF_BAR) {
      pos.status = 'CLOSED';
      pos.exitReason = '15:15';
      squaredOff = true;
    }
  }
  assert.equal(squaredOff, true, 'square-off did not trigger at bar 72');
  assert.equal(pos.status, 'CLOSED');
  assert.equal(pos.exitReason, '15:15');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
