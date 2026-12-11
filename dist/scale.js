// Scale layer. The worker screen reads one state object and never talks to a device directly.
//
// A driver exposes:
//   kind                      'simulator' or 'bluetooth'
//   state                     {connected, stable, weight, displayWeight, fault, deviceName}
//                             weight is net kg, 3 decimals; fault is null, 'overload' or 'sensor'
//   subscribe(fn) -> unsub    fn(state, reason) on every change
//   connect() / disconnect() / tare()   all return promises, so hardware drivers can be async
//
// reason is one of: 'load', 'settled', 'connection', 'stability', 'tare', 'jitter', 'stale', 'driver'.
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
  let state = Object.freeze({connected: true, stable: true, weight: start, displayWeight: start, fault: null, deviceName: null});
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

// ---- Mawazin Bluetooth scale protocol (firmware/mawazin-scale implements the device side) ----
// Service with two characteristics:
//   reading  (notify) 5 bytes: int32 little-endian net grams, uint8 flags (bit0 overload, bit1 sensor fault)
//   control  (write)  1 byte command: 0x01 = tare
export const SCALE_SERVICE_UUID = '6d617a69-6e00-4000-8000-5ca1e0000000';
export const SCALE_READING_UUID = '6d617a69-6e00-4000-8000-5ca1e0000001';
export const SCALE_CONTROL_UUID = '6d617a69-6e00-4000-8000-5ca1e0000002';
export const SCALE_COMMAND_TARE = 0x01;

export function parseReading(view) {
  if (!view || view.byteLength < 5) throw new Error('Scale reading too short');
  const flags = view.getUint8(4);
  return {grams: view.getInt32(0, true), overload: !!(flags & 1), sensorFault: !!(flags & 2)};
}

// A reading is stable once it has stayed within toleranceKg of where it settled for windowMs.
export function createStabilityDetector({toleranceKg = 0.01, windowMs = 1000} = {}) {
  let anchor = null, since = 0;
  return {
    push(kg, at) {
      if (anchor === null || Math.abs(kg - anchor) > toleranceKg) { anchor = kg; since = at; }
      return at - since >= windowMs;
    },
    reset() { anchor = null; }
  };
}

export const isBluetoothSupported = (bluetooth = globalThis.navigator?.bluetooth) => !!bluetooth?.requestDevice;

export function createBluetoothDriver({bluetooth = globalThis.navigator?.bluetooth, clock = defaultClock, now = () => Date.now(), staleMs = 2000, reconnectDelays = [1000, 2000, 5000, 10000, 20000], detector = createStabilityDetector()} = {}) {
  const listeners = new Set();
  let state = Object.freeze({connected: false, stable: false, weight: 0, displayWeight: 0, fault: null, deviceName: null});
  let device = null, reading = null, control = null, lastAt = 0, wantConnected = false, reconnectTimer = null;
  const emit = (patch, reason) => {
    state = Object.freeze({...state, ...patch});
    for (const fn of listeners) fn(state, reason);
  };
  const onValue = (event) => {
    let parsed;
    try { parsed = parseReading(event.target.value); } catch { return; }
    lastAt = now();
    const kg = parsed.grams / 1000;
    const weight = roundKg(kg);
    const fault = parsed.sensorFault ? 'sensor' : parsed.overload || kg > MAX_SCALE_KG ? 'overload' : null;
    const stable = detector.push(kg, lastAt) && !fault;
    const settled = stable && !state.stable;
    emit({weight, displayWeight: weight, stable, fault}, settled ? 'settled' : 'load');
  };
  // A silent device must not keep an old reading recordable.
  const watchdog = clock.setInterval(() => {
    if (state.connected && state.stable && now() - lastAt > staleMs) { detector.reset(); emit({stable: false}, 'stale'); }
  }, 500);
  const attach = async () => {
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SCALE_SERVICE_UUID);
    reading?.removeEventListener('characteristicvaluechanged', onValue);
    reading = await service.getCharacteristic(SCALE_READING_UUID);
    control = await service.getCharacteristic(SCALE_CONTROL_UUID).catch(() => null);
    reading.addEventListener('characteristicvaluechanged', onValue);
    await reading.startNotifications();
    detector.reset();
    lastAt = now();
    emit({connected: true, stable: false, fault: null, deviceName: device.name ?? null}, 'connection');
  };
  const scheduleReconnect = (attempt) => {
    clock.clearTimeout(reconnectTimer);
    if (!wantConnected || attempt >= reconnectDelays.length) return;
    reconnectTimer = clock.setTimeout(async () => {
      try { await attach(); } catch { scheduleReconnect(attempt + 1); }
    }, reconnectDelays[attempt]);
  };
  const onDisconnected = () => {
    detector.reset();
    emit({connected: false, stable: false}, 'connection');
    scheduleReconnect(0);
  };
  const adopt = (next) => {
    if (device === next) return;
    device?.removeEventListener('gattserverdisconnected', onDisconnected);
    device = next;
    device.addEventListener('gattserverdisconnected', onDisconnected);
  };
  return {
    kind: 'bluetooth',
    get state() { return state; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    // Must run from a user gesture the first time: the browser shows its device chooser.
    async connect() {
      if (!isBluetoothSupported(bluetooth)) throw new Error('Bluetooth unsupported');
      wantConnected = true;
      if (!device) adopt(await bluetooth.requestDevice({filters: [{services: [SCALE_SERVICE_UUID]}]}));
      await attach();
    },
    // Reconnect without a chooser to a scale this site was already allowed to use, when the browser supports it.
    async restore() {
      if (state.connected || !bluetooth?.getDevices) return false;
      const known = (await bluetooth.getDevices())[0];
      if (!known) return false;
      wantConnected = true;
      adopt(known);
      try { await attach(); return true; } catch { scheduleReconnect(0); return false; }
    },
    async disconnect() {
      wantConnected = false;
      clock.clearTimeout(reconnectTimer);
      if (device?.gatt?.connected) device.gatt.disconnect();
      detector.reset();
      emit({connected: false, stable: false}, 'connection');
    },
    async tare() {
      if (!state.connected || !control) throw new Error('Tare unavailable');
      const command = Uint8Array.of(SCALE_COMMAND_TARE);
      await (control.writeValueWithResponse ? control.writeValueWithResponse(command) : control.writeValue(command));
      detector.reset();
      emit({stable: false}, 'tare');
    },
    destroy() { wantConnected = false; clock.clearTimeout(reconnectTimer); clock.clearInterval(watchdog); listeners.clear(); }
  };
}
