'use strict';

// 5% step trailing stop for start2 (`npm run start2`).
//
//   Initial SL stays -5% of the ACTUAL fill premium, with the broker
//   SL-M placed at it immediately after entry (same as start).
//   Then the stop ratchets in 5% profit steps off the fill:
//     premium reaches +5%  -> trailing SL moves to breakeven (entry)
//     premium reaches +10% -> trailing SL moves to +5%
//     premium reaches +15% -> trailing SL moves to +10%
//     ...and so on. The trade always keeps the last banked 5% step.
//   The fixed T2 (+45%) exit is REMOVED in start2; this trail replaces
//   it. T1 (+22%) stays as a log note only, as in start.
//
// Live: on each ratchet the broker SL-M trigger price is MOVED to the
// new trailing SL via the Upstox modify-order call. If the modify
// fails, the old SL-M stays in place and the position is NEVER left
// without a stop — the failure is logged loudly and the modify is
// retried (at most once per minute) until it succeeds.
// Paper: the trailing level is tracked in memory (and in the ledger
// record) the same way; the loop exits at the trailing level.
//
// A position carries: entry, sl (initial -5%), trailSl (current
// effective stop), trailStep (highest banked 5% step, 0 = none yet).

const TRAIL_STEP_PCT = 5;
const INITIAL_SL_PCT = 5;
const MODIFY_RETRY_MS = 60 * 1000;

function initialTrail(entry) {
  const sl = +(entry * (1 - INITIAL_SL_PCT / 100)).toFixed(2);
  return { sl, trailSl: sl, trailStep: 0 };
}

// Pure step math: given the position's trail state and a fresh LTP,
// work out whether the stop ratchets and whether the LTP is at/below
// the (possibly new) trailing stop. Never mutates `pos`.
// Returns { ratcheted, exited, newTrailSl, step }.
function updateTrail(pos, ltp) {
  const entry = Number(pos.entry);
  const trailSl = Number(pos.trailSl != null ? pos.trailSl : pos.sl);
  const trailStep = Number(pos.trailStep) || 0;
  if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(ltp)) {
    return { ratcheted: false, exited: false, newTrailSl: trailSl, step: trailStep };
  }
  const profitPct = ((ltp - entry) / entry) * 100;
  const step = profitPct >= 0 ? Math.floor(profitPct / TRAIL_STEP_PCT) : 0;
  let newTrailSl = trailSl;
  let ratcheted = false;
  if (step > trailStep) {
    // Step 1 (+5%) banks breakeven, step 2 (+10%) banks +5%, ...
    newTrailSl = +(entry * (1 + ((step - 1) * TRAIL_STEP_PCT) / 100)).toFixed(2);
    ratcheted = true;
  }
  // At the ratchet moment the LTP is above the new stop by
  // construction, so a ratchet never exits on the same tick.
  const exited = ltp <= newTrailSl;
  return { ratcheted, exited, newTrailSl, step };
}

// Apply an updateTrail() result to the position record. Returns the
// same result object. Callers persist the ledger after a ratchet so a
// restart resumes at the banked stop instead of the initial SL.
function applyTrail(pos, upd) {
  if (upd.ratcheted) {
    pos.trailSl = upd.newTrailSl;
    pos.trailStep = upd.step;
  }
  return upd;
}

// Move a live position's broker SL-M to the new trailing stop.
// Returns { ok, reason? }. On failure the caller MUST keep the old
// SL-M (and the old trailSl) — never cancel the stop, never leave the
// position unprotected. `logFn` receives the loud failure line.
async function modifyTrailStop(api, pos, newTrailSl, logFn) {
  if (!pos.slmOrderId) return { ok: false, reason: 'no SL-M to modify' };
  if (typeof api.modifyOrder !== 'function') {
    return { ok: false, reason: 'api.modifyOrder not available' };
  }
  try {
    await api.modifyOrder({
      orderId: pos.slmOrderId,
      orderType: 'SL-M',
      quantity: pos.qty,
      triggerPrice: newTrailSl,
    });
    return { ok: true };
  } catch (e) {
    const msg = `TRAIL MODIFY FAILED ${pos.ticker}: SL-M ${pos.slmOrderId} NOT moved to ₹${newTrailSl} (${e.message || e}) — old stop ₹${pos.trailSl} stays live, position still protected`;
    if (typeof logFn === 'function') logFn(msg);
    else console.error(msg);
    return { ok: false, reason: e.message || String(e) };
  }
}

// Should a failed modify be retried now? At most once a minute, so a
// broken modify does not spam the API on every feed tick.
function modifyRetryDue(pos, nowMs) {
  const last = Number(pos.trailModifyFailedAt) || 0;
  return nowMs - last >= MODIFY_RETRY_MS;
}

module.exports = {
  TRAIL_STEP_PCT,
  INITIAL_SL_PCT,
  MODIFY_RETRY_MS,
  initialTrail,
  updateTrail,
  applyTrail,
  modifyTrailStop,
  modifyRetryDue,
};
