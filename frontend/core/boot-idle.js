// Defer work that the first screen does not need until that screen is usable.
//
// At admin boot every screen module used to start its own data loads at
// import time (test catalogue + Firestore overlay, Culture & Sensitivity
// masters, report/payment/medical settings) - all racing the dashboard's own
// queries on the same connection, for screens the user has not opened yet.
// Screens now register those warm-up loads with afterBoot(); admin.js calls
// markBootIdle() once the first tab has rendered. A fallback timer guarantees
// the loads still start even if the first render fails, so a screen opened
// later is never left without its data.
const FALLBACK_MS = 4000;
const queue = [];
let idle = false;

function run(fn) {
  try {
    const result = fn();
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* the deferred loader reports its own errors */ }
}

export function afterBoot(fn) {
  if (idle) run(fn); else queue.push(fn);
}

export function markBootIdle() {
  if (idle) return;
  idle = true;
  queue.splice(0).forEach(run);
}

setTimeout(markBootIdle, FALLBACK_MS);
