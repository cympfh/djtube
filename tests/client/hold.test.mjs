import assert from "node:assert/strict";
import test from "node:test";

import { createActions, freshState } from "../../djtube/static/actions.js";
import { mixGains } from "../../djtube/static/gains.js";
import { createAutomation } from "../../djtube/static/ramps.js";
import { createRemoteHandlers, holdAudioParam } from "../../djtube/static/remote.js";

const VIDEO = "abcdefghijk";

function close(actual, expected, slack = 1e-3) {
  assert.ok(Math.abs(actual - expected) < slack, `${actual} != ${expected}`);
}

// Chrome: cancelScheduledValues mid-curve returns the pre-curve value.
// cancelAndHoldAtTime keeps the value the curve had reached.
function createSpecParam(initial) {
  let intrinsic = initial;
  let curve = null;
  let clock = 0;
  const calls = [];
  function at(time) {
    if (!curve || time < curve.start) return intrinsic;
    const values = curve.values;
    if (time >= curve.start + curve.duration) return values[values.length - 1];
    const span = curve.duration > 0 ? curve.duration : 1;
    const x = ((time - curve.start) / span) * (values.length - 1);
    const index = Math.min(values.length - 2, Math.max(0, Math.floor(x)));
    const frac = x - index;
    return values[index] * (1 - frac) + values[index + 1] * frac;
  }
  const param = {
    calls,
    set clock(value) {
      clock = value;
    },
    get value() {
      return at(clock);
    },
    set value(next) {
      intrinsic = Number(next);
      curve = null;
      calls.push("value");
    },
    cancelScheduledValues(time) {
      calls.push(["cancelScheduledValues", time]);
      if (curve && curve.start + curve.duration > time) curve = null;
    },
    cancelAndHoldAtTime(time) {
      calls.push(["cancelAndHoldAtTime", time]);
      intrinsic = at(time);
      curve = null;
    },
    setValueAtTime(value) {
      calls.push(["setValueAtTime", value]);
      intrinsic = value;
      curve = null;
    },
    setValueCurveAtTime(values, start, duration) {
      calls.push(["setValueCurveAtTime", values[0], values[values.length - 1]]);
      curve = { values: Float32Array.from(values), start, duration };
    },
  };
  return param;
}

function page() {
  const state = freshState();
  const gainA = createSpecParam(1);
  const gainB = createSpecParam(0);
  const eqB = createSpecParam(0);
  const audios = {
    A: {
      paused: false,
      currentTime: 0,
      duration: 180,
      volume: 1,
      playbackRate: 1,
      play() {
        this.paused = false;
      },
      pause() {
        this.paused = true;
      },
      mixParam: () => gainA,
    },
    B: {
      paused: true,
      currentTime: 0,
      duration: 180,
      volume: 1,
      playbackRate: 1,
      play() {
        this.paused = false;
      },
      pause() {
        this.paused = true;
      },
      mixParam: () => gainB,
      eqParam: (band) => (band === "mid" ? eqB : null),
    },
  };
  for (const deck of ["A", "B"]) {
    state.decks[deck].id = VIDEO;
    state.decks[deck].title = "tone";
    state.decks[deck].status = "ready";
  }
  state.decks.A.playing = true;
  state.crossfader = 0;
  let time = 0;
  let queued = null;
  const automation = createAutomation({
    clock: () => time,
    schedule(fn) {
      queued = fn;
    },
  });
  const controlGuard = { hold: false, notify: null };
  const actions = createActions({ state, audios, scheduleRender() {}, controlGuard });
  const handlers = createRemoteHandlers({
    state,
    audios,
    actions,
    automation,
    clock: () => time,
    controlGuard,
  });
  return {
    state,
    gainA,
    gainB,
    eqB,
    automation,
    handlers,
    set time(value) {
      time = value;
      gainA.clock = value;
      gainB.clock = value;
      eqB.clock = value;
    },
  };
}

test("cancelScheduledValues reverts and holdAudioParam keeps the mid-curve value", () => {
  const reverted = createSpecParam(0.2);
  reverted.setValueCurveAtTime(new Float32Array([0.2, 1]), 0, 4);
  reverted.clock = 2;
  close(reverted.value, 0.6, 1e-6);
  reverted.cancelScheduledValues(2);
  close(reverted.value, 0.2, 1e-9);

  const held = createSpecParam(0.2);
  held.setValueCurveAtTime(new Float32Array([0.2, 1]), 0, 4);
  held.clock = 2;
  holdAudioParam(held, 0.6, 2);
  close(held.value, 0.6, 1e-6);
  assert.equal(held.calls.some((call) => call[0] === "cancelAndHoldAtTime"), true);

  const fallback = createSpecParam(0.2);
  delete fallback.cancelAndHoldAtTime;
  fallback.setValueCurveAtTime(new Float32Array([0.2, 1]), 0, 4);
  fallback.clock = 2;
  holdAudioParam(fallback, 0.6, 2);
  close(fallback.value, 0.6, 1e-9);
  assert.equal(fallback.calls.some((call) => call[0] === "setValueAtTime" && Math.abs(call[1] - 0.6) < 1e-9), true);
});

test("cancelling a crossfade holds the gain and the fader", async () => {
  const mixer = page();
  await mixer.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  mixer.time = 2;
  const mid = mixGains(0.5, "equal-power");
  await mixer.handlers.cancel({});
  close(mixer.gainA.value, mid.a);
  close(mixer.gainB.value, mid.b);
  close(mixer.state.crossfader, 0.5);
  assert.notEqual(mixer.gainA.calls.at(-1)[0], "cancelScheduledValues");
});

test("a replacement fade starts from the held gain", async () => {
  const mixer = page();
  await mixer.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  mixer.time = 2;
  const mid = mixGains(0.5, "equal-power");
  await mixer.handlers.crossfade({ seconds: 4, value: 0, curve: "equal-power" });
  const started = mixer.gainA.calls.filter((call) => call[0] === "setValueCurveAtTime");
  close(started.at(-1)[1], mid.a);
  close(mixer.state.crossfader, 0.5);
});

function linked(gain, initial) {
  const audio = {
    paused: false,
    currentTime: 0,
    duration: 180,
    playbackRate: 1,
    _level: initial,
    play() {
      this.paused = false;
    },
    pause() {
      this.paused = true;
    },
    mixParam: () => gain,
  };
  Object.defineProperty(audio, "volume", {
    get() {
      return this._level;
    },
    set(next) {
      this._level = next;
      gain.value = next;
    },
  });
  return audio;
}

function rampDeck() {
  const state = freshState();
  const gainA = createSpecParam(1);
  const gainB = createSpecParam(1);
  const audios = { A: linked(gainA, 1), B: linked(gainB, 1) };
  for (const deck of ["A", "B"]) {
    state.decks[deck].id = VIDEO;
    state.decks[deck].title = "tone";
    state.decks[deck].status = "ready";
    state.decks[deck].playing = true;
  }
  state.crossfader = 0.5;
  let time = 0;
  const queued = { fn: null };
  const automation = createAutomation({
    clock: () => time,
    schedule(fn) {
      queued.fn = fn;
    },
  });
  const controlGuard = { hold: false, notify: null };
  const actions = createActions({ state, audios, scheduleRender() {}, controlGuard });
  const handlers = createRemoteHandlers({
    state,
    audios,
    actions,
    automation,
    clock: () => time,
    controlGuard,
  });
  return {
    state,
    gainA,
    gainB,
    handlers,
    pump() {
      const fn = queued.fn;
      queued.fn = null;
      fn?.();
    },
    at(value) {
      time = value;
      gainA.clock = value;
      gainB.clock = value;
    },
  };
}

test("a volume ramp on one deck does not freeze the other deck's curve", async () => {
  const mixer = rampDeck();
  const share = mixGains(0.5, "equal-power").a;
  await mixer.handlers.ramp({ deck: "A", param: "volume", value: 0, seconds: 4 });
  mixer.at(1);
  mixer.pump();
  await mixer.handlers.ramp({ deck: "B", param: "volume", value: 0, seconds: 4 });
  mixer.at(2);
  close(mixer.gainA.value, share * 0.5);
  assert.equal(mixer.gainA.calls.includes("value"), false);
});

test("starting a volume ramp leaves the other deck's crossfade curve running", async () => {
  const mixer = rampDeck();
  await mixer.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  mixer.at(1);
  mixer.pump();
  const before = mixer.gainB.calls.length;
  await mixer.handlers.ramp({ deck: "A", param: "volume", value: 0, seconds: 4 });
  assert.equal(mixer.gainB.calls.length, before);
  mixer.at(2);
  close(mixer.gainB.value, mixGains(0.75, "equal-power").b);
});

test("an eq command leaves a running crossfade curve alone", async () => {
  const mixer = page();
  await mixer.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  const before = mixer.gainA.calls.length;
  mixer.time = 2;
  await mixer.handlers.eq({ deck: "B", band: "mid", value: 0.2 });
  assert.equal(mixer.gainA.calls.length, before);
  assert.equal(mixer.gainB.calls.length, before);
  assert.equal(mixer.automation.size, 1);
  assert.equal(mixer.state.decks.B.eq.mid, 0.2);
  close(mixer.gainA.value, mixGains(0.5, "equal-power").a, 0.05);
});
