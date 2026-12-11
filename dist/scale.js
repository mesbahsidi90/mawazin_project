// Scale layer. The worker screen reads one state object and never talks to a device directly.
//
// A driver exposes:
//   kind                      'simulator' (later: 'bluetooth', ...)
//   state                     {connected, stable, weight, displayWeight}; weight is net kg, 3 decimals
//   subscribe(fn) -> unsub    fn(state, reason) on every change
//   connect() / disconnect() / tare()   all return promises, so hardware drivers can be async
//
// reason is one of: 'load', 'settled', 'connection', 'stability', 'tare', 'jitter', 'driver'.
// 'settled' means the reading just became stable after a load change.

export const MAX_SCALE_KG = 20;

export const roundKg = value => Number(Math.min(MAX_SCALE_KG, Math.max(0, Number(value) || 0)).toFixed(3));

const defaultClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: id => clearInterval(id)
};

export function createScale(driver) {
  const listeners = new Set();
  let current = null, state = null, detach = null;
  const notify = (reason) => { for (const fn of listeners) fn(state, reason); };
  const attach = (next) => {
    detach?.();
    current = next;
    state = next.state;
    detach = next.subscribe((nextState, reason) => { state = nextState; notify(reason); });
  };
  attach(driver);
  return {
    get state() { return state; },
    get driver() { return current; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    use(next) { attach(next); notify('driver'); },
    connect: () => current.connect(),
    disconnect: () => current.disconnect(),
    tare: () => current.tare()
  };
}

export function createSimulatorDriver({initialWeight = 0, settleMs = 620, jitterMs = 380, jitterKg = 0.045, random = Math.random, clock = defaultClock} = {}) {
  const listeners = new Set();
  const start = roundKg(initialWeight);
  let state = Object.freeze({connected: true, stable: true, weight: start, displayWeight: start});
  let settleTimer = null;
  const emit = (patch, reason) => {
    state = Object.freeze({...state, ...patch});
    for (const fn of listeners) fn(state, reason);
  };
  const setLoad = (kg, {settle = false} = {}) => {
    const weight = roundKg(kg);
    if (!settle) { emit({weight, displayWeight: weight}, 'load'); return; }
    clock.clearTimeout(settleTimer);
    emit({weight, displayWeight: weight, stable: false}, 'load');
    settleTimer = clock.setTimeout(() => emit({stable: true, displayWeight: state.weight}, 'settled'), settleMs);
  };
  // A moving load shows a wobbling display value; the recorded weight stays state.weight.
  const jitter = clock.setInterval(() => {
    if (!state.connected || state.stable) return;
    emit({displayWeight: Math.max(0, state.weight + (random() - 0.5) * jitterKg)}, 'jitter');
  }, jitterMs);
  return {
    kind: 'simulator',
    get state() { return state; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async connect() { emit({connected: true, displayWeight: state.weight}, 'connection'); },
    async disconnect() { emit({connected: false, displayWeight: state.weight}, 'connection'); },
    async tare() { emit({weight: 0, displayWeight: 0}, 'tare'); },
    setLoad,
    setStable(stable) { emit({stable: !!stable, displayWeight: state.weight}, 'stability'); },
    destroy() { clock.clearTimeout(settleTimer); clock.clearInterval(jitter); listeners.clear(); }
  };
}
