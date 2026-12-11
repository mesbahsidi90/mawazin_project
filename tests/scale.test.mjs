import test from 'node:test';
import assert from 'node:assert/strict';
import {createScale,createSimulatorDriver,roundKg,MAX_SCALE_KG} from '../dist/scale.js';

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
  assert.deepEqual({...driver.state}, {connected: true, stable: true, weight: 2.48, displayWeight: 2.48});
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
