import test from 'node:test';
import assert from 'node:assert/strict';
import {createScale,createSimulatorDriver,roundKg,MAX_SCALE_KG,createBluetoothDriver,createStabilityDetector,parseReading,isBluetoothSupported,SCALE_SERVICE_UUID,SCALE_READING_UUID,SCALE_CONTROL_UUID} from '../dist/scale.js';

// Manual clock so settle and jitter timing is deterministic.
function fakeClock() {
  let now = 0, nextId = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, {fn, at: now + ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = nextId++; timers.set(id, {fn, at: now + ms, every: ms}); return id; },
    clearInterval(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every; else timers.delete(id);
        t.fn();
      }
      now = end;
    },
    get pending() { return timers.size; }
  };
}

const simulator = (options = {}) => {
  const clock = fakeClock();
  const driver = createSimulatorDriver({clock, random: () => 1, ...options});
  const seen = [];
  driver.subscribe((state, reason) => seen.push({reason, ...state}));
  return {clock, driver, seen};
};

test('roundKg clamps to the scale range and keeps three decimals', () => {
  assert.equal(roundKg(1.23456), 1.235);
  assert.equal(roundKg(-3), 0);
  assert.equal(roundKg(MAX_SCALE_KG + 5), MAX_SCALE_KG);
  assert.equal(roundKg('abc'), 0);
  assert.equal(roundKg('2.5'), 2.5);
});

test('simulator starts connected and stable at the initial weight', () => {
  const {driver} = simulator({initialWeight: 2.48});
  assert.deepEqual({...driver.state}, {connected: true, stable: true, weight: 2.48, displayWeight: 2.48, fault: null, deviceName: null});
  assert.equal(driver.kind, 'simulator');
  assert.ok(Object.isFrozen(driver.state));
});

test('a settling load is unstable until the settle delay, then emits settled once', () => {
  const {clock, driver, seen} = simulator({settleMs: 600});
  driver.setLoad(3.2, {settle: true});
  assert.equal(driver.state.weight, 3.2);
  assert.equal(driver.state.stable, false);
  clock.advance(599);
  assert.equal(driver.state.stable, false);
  clock.advance(1);
  assert.equal(driver.state.stable, true);
  assert.equal(driver.state.displayWeight, 3.2);
  assert.equal(seen.filter(e => e.reason === 'settled').length, 1);
});

test('a new settling load restarts the settle delay', () => {
  const {clock, driver, seen} = simulator({settleMs: 600});
  driver.setLoad(1, {settle: true});
  clock.advance(500);
  driver.setLoad(2, {settle: true});
  clock.advance(500);
  assert.equal(driver.state.stable, false);
  clock.advance(100);
  assert.equal(driver.state.stable, true);
  assert.equal(seen.filter(e => e.reason === 'settled').length, 1);
});

test('jitter moves only the display value while connected and unstable', () => {
  const {clock, driver} = simulator({initialWeight: 2, jitterMs: 100, jitterKg: 0.04, settleMs: 10000});
  clock.advance(300);
  assert.equal(driver.state.displayWeight, 2, 'stable load does not wobble');
  driver.setStable(false);
  clock.advance(100);
  assert.equal(driver.state.weight, 2);
  assert.ok(Math.abs(driver.state.displayWeight - 2.02) < 1e-9);
  driver.disconnect();
  const frozen = driver.state.displayWeight;
  clock.advance(300);
  assert.equal(driver.state.displayWeight, frozen, 'no wobble while disconnected');
});

test('connect, disconnect, stability and tare report their reasons', async () => {
  const {driver, seen} = simulator({initialWeight: 1.5});
  await driver.disconnect();
  assert.equal(driver.state.connected, false);
  await driver.connect();
  assert.equal(driver.state.connected, true);
  driver.setStable(false);
  assert.equal(driver.state.stable, false);
  await driver.tare();
  assert.equal(driver.state.weight, 0);
  assert.deepEqual(seen.map(e => e.reason), ['connection', 'connection', 'stability', 'tare']);
});

test('destroy stops all timers and listeners', () => {
  const {clock, driver, seen} = simulator();
  driver.setLoad(1, {settle: true});
  driver.destroy();
  assert.equal(clock.pending, 0);
  driver.setLoad(2);
  assert.equal(seen.length, 1, 'only the event before destroy was delivered');
});

test('scale hub forwards driver changes and swaps drivers cleanly', async () => {
  const a = simulator({initialWeight: 1});
  const b = simulator({initialWeight: 5});
  const hub = createScale(a.driver);
  const seen = [];
  hub.subscribe((state, reason) => seen.push([reason, state.weight]));
  assert.equal(hub.state.weight, 1);
  a.driver.setLoad(2);
  assert.deepEqual(seen.at(-1), ['load', 2]);
  hub.use(b.driver);
  assert.equal(hub.driver, b.driver);
  assert.deepEqual(seen.at(-1), ['driver', 5]);
  a.driver.setLoad(9);
  assert.equal(hub.state.weight, 5, 'old driver is detached');
  await hub.tare();
  assert.equal(b.driver.state.weight, 0);
  assert.deepEqual(seen.at(-1), ['tare', 0]);
});

const packet = (grams, flags = 0) => { const v = new DataView(new ArrayBuffer(5)); v.setInt32(0, grams, true); v.setUint8(4, flags); return v; };

test('parseReading decodes signed little-endian grams and flags', () => {
  assert.deepEqual(parseReading(packet(2480)), {grams: 2480, overload: false, sensorFault: false});
  assert.deepEqual(parseReading(packet(-15, 1)), {grams: -15, overload: true, sensorFault: false});
  assert.deepEqual(parseReading(packet(0, 2)), {grams: 0, overload: false, sensorFault: true});
  assert.throws(() => parseReading(new DataView(new ArrayBuffer(4))));
});

test('stability needs the reading to stay inside the tolerance for the whole window', () => {
  const d = createStabilityDetector({toleranceKg: 0.01, windowMs: 1000});
  assert.equal(d.push(2.0, 0), false);
  assert.equal(d.push(2.006, 500), false);
  assert.equal(d.push(1.995, 1000), true);
  assert.equal(d.push(2.5, 1100), false, 'a jump restarts the window');
  assert.equal(d.push(2.504, 2099), false);
  assert.equal(d.push(2.498, 2100), true);
  d.reset();
  assert.equal(d.push(2.498, 2200), false);
});

// Minimal stand-in for navigator.bluetooth with one scale.
function fakeBluetooth({failConnects = 0} = {}) {
  const target = () => { const l = {}; return {addEventListener: (t, f) => (l[t] ??= new Set()).add(f), removeEventListener: (t, f) => l[t]?.delete(f), fire: (t, e) => l[t]?.forEach(f => f(e)), count: t => l[t]?.size ?? 0}; };
  const reading = {...target(), started: 0, async startNotifications() { this.started++; }};
  const control = {written: [], async writeValueWithResponse(v) { this.written.push([...v]); }};
  const service = {async getCharacteristic(uuid) { if (uuid === SCALE_READING_UUID) return reading; if (uuid === SCALE_CONTROL_UUID) return control; throw new Error('missing'); }};
  let remainingFailures = failConnects;
  const device = {...target(), name: 'Mawazin-A1B2', gatt: {connected: false, connects: 0,
    async connect() { this.connects++; if (remainingFailures-- > 0) throw new Error('out of range'); this.connected = true; return {async getPrimaryService(uuid) { assert.equal(uuid, SCALE_SERVICE_UUID); return service; }}; },
    disconnect() { this.connected = false; device.fire('gattserverdisconnected', {}); }}};
  const bluetooth = {requests: [], async requestDevice(options) { this.requests.push(options); return device; }, async getDevices() { return [device]; }};
  const send = (grams, flags) => reading.fire('characteristicvaluechanged', {target: {value: packet(grams, flags)}});
  const drop = () => { device.gatt.connected = false; device.fire('gattserverdisconnected', {}); };
  return {bluetooth, device, reading, control, send, drop};
}

const flush = () => new Promise(r => setImmediate(r));

function bluetoothRig(options = {}) {
  const clock = fakeClock();
  let t = 0;
  const fake = fakeBluetooth(options);
  const driver = createBluetoothDriver({bluetooth: fake.bluetooth, clock, now: () => t, detector: createStabilityDetector({toleranceKg: 0.01, windowMs: 1000})});
  const seen = [];
  driver.subscribe((state, reason) => seen.push({reason, ...state}));
  return {...fake, clock, driver, seen, at: ms => { t = ms; }, tick: async ms => { t += ms; clock.advance(ms); await flush(); }};
}

test('bluetooth support is detected from requestDevice', () => {
  assert.equal(isBluetoothSupported(undefined), false);
  assert.equal(isBluetoothSupported({}), false);
  assert.equal(isBluetoothSupported({requestDevice() {}}), true);
});

test('connect asks only for Mawazin scales and subscribes to readings', async () => {
  const rig = bluetoothRig();
  assert.equal(rig.driver.state.connected, false);
  await rig.driver.connect();
  assert.deepEqual(rig.bluetooth.requests, [{filters: [{services: [SCALE_SERVICE_UUID]}]}]);
  assert.equal(rig.reading.started, 1);
  assert.equal(rig.driver.state.connected, true);
  assert.equal(rig.driver.state.deviceName, 'Mawazin-A1B2');
  assert.equal(rig.driver.state.stable, false);
});

test('a steady load becomes stable and recordable; a jump makes it unstable again', async () => {
  const rig = bluetoothRig();
  await rig.driver.connect();
  for (let ms = 0; ms <= 1000; ms += 100) { rig.at(ms); rig.send(2480 + (ms % 200 ? 3 : -3)); }
  assert.equal(rig.driver.state.stable, true);
  assert.equal(rig.driver.state.weight, 2.477);
  assert.equal(rig.seen.filter(e => e.reason === 'settled').length, 1);
  rig.at(1100); rig.send(3100);
  assert.equal(rig.driver.state.stable, false);
  assert.equal(rig.driver.state.weight, 3.1);
});

test('overload and sensor faults are never stable; negative net weight reads as zero', async () => {
  const rig = bluetoothRig();
  await rig.driver.connect();
  for (let ms = 0; ms <= 1200; ms += 100) { rig.at(ms); rig.send(21000, 1); }
  assert.equal(rig.driver.state.fault, 'overload');
  assert.equal(rig.driver.state.stable, false);
  assert.equal(rig.driver.state.weight, MAX_SCALE_KG);
  for (let ms = 1300; ms <= 2500; ms += 100) { rig.at(ms); rig.send(500, 2); }
  assert.equal(rig.driver.state.fault, 'sensor');
  assert.equal(rig.driver.state.stable, false);
  rig.at(2600); rig.send(-40);
  assert.equal(rig.driver.state.weight, 0);
  assert.equal(rig.driver.state.fault, null);
});

test('a scale that goes silent loses its stable reading', async () => {
  const rig = bluetoothRig();
  await rig.driver.connect();
  for (let ms = 0; ms <= 1000; ms += 100) { rig.at(ms); rig.send(1500); }
  assert.equal(rig.driver.state.stable, true);
  await rig.tick(2600);
  assert.equal(rig.driver.state.stable, false);
  assert.equal(rig.seen.at(-1).reason, 'stale');
});

test('tare writes the tare command and requires a fresh stable reading', async () => {
  const rig = bluetoothRig();
  await assert.rejects(rig.driver.tare(), /unavailable/);
  await rig.driver.connect();
  for (let ms = 0; ms <= 1000; ms += 100) { rig.at(ms); rig.send(800); }
  await rig.driver.tare();
  assert.deepEqual(rig.control.written, [[0x01]]);
  assert.equal(rig.driver.state.stable, false);
});

test('an unexpected drop reconnects with backoff; a manual disconnect does not', async () => {
  const rig = bluetoothRig();
  await rig.driver.connect();
  rig.drop();
  assert.equal(rig.driver.state.connected, false);
  await rig.tick(1000);
  assert.equal(rig.driver.state.connected, true, 'reconnected after the first delay');
  assert.equal(rig.reading.count('characteristicvaluechanged'), 1, 'no duplicate reading listener');
  await rig.driver.disconnect();
  const connects = rig.device.gatt.connects;
  await rig.tick(60000);
  assert.equal(rig.device.gatt.connects, connects);
  assert.equal(rig.driver.state.connected, false);
});

test('reconnect gives up after the last backoff step', async () => {
  const rig = bluetoothRig();
  await rig.driver.connect();
  rig.device.gatt.connect = async function () { this.connects++; throw new Error('out of range'); };
  rig.drop();
  for (let i = 0; i < 10; i++) await rig.tick(20000);
  assert.equal(rig.device.gatt.connects, 1 + 5);
  assert.equal(rig.driver.state.connected, false);
});

test('restore reuses an already permitted scale without the chooser', async () => {
  const rig = bluetoothRig();
  assert.equal(await rig.driver.restore(), true);
  assert.equal(rig.bluetooth.requests.length, 0);
  assert.equal(rig.driver.state.connected, true);
  assert.equal(await createBluetoothDriver({bluetooth: {requestDevice() {}}, clock: fakeClock()}).restore(), false, 'no getDevices support');
});

test('connect fails clearly without Web Bluetooth', async () => {
  const driver = createBluetoothDriver({bluetooth: undefined, clock: fakeClock()});
  await assert.rejects(driver.connect(), /unsupported/);
});
