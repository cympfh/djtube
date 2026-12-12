import assert from "node:assert/strict";
import test from "node:test";

import { createActions, freshState } from "../../djtube/static/actions.js";
import { createRemoteControl, createRemoteHandlers, readRemoteState } from "../../djtube/static/remote.js";
import { mixGains } from "../../djtube/static/gains.js";
import {
  audibleRemaining,
  barCrossing,
  barIsDue,
  createAutomation,
  crossfadePosition,
  faderLinear,
  nextBarFileTime,
  otherSide,
  remainingTrigger,
  secondsUntilNextBar,
  unitRamp,
} from "../../djtube/static/ramps.js";

const VIDEO = "abcdefghijk";

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

test("equal-power keeps the mixer law and linear gains are A=1-t, B=t", () => {
  close(faderLinear(0, 1, 0.5), 0.5);
  close(crossfadePosition(0, 1, 4, 8), 0.5);
  const mid = mixGains(0.5, "equal-power");
  close(mid.a, Math.SQRT1_2);
  close(mid.b, Math.SQRT1_2);
  const linear = mixGains(crossfadePosition(0, 1, 4, 8), "linear");
  close(linear.a, 0.5);
  close(linear.b, 0.5);
  const ended = mixGains(1, "linear");
  close(ended.a, 0);
  close(ended.b, 1);
  close(mixGains(1, "equal-power").b, 1);
  close(unitRamp(1, 0, 4, 8), 0.5);
  assert.equal(otherSide(0.2), 1);
  assert.equal(otherSide(0.5), 0);
});

test("the next bar is four beats ahead and unknown beats do not invent one", () => {
  const beat = { bpm: 120, beatOffset: 0, position: 0, rate: 1, measuring: false };
  close(secondsUntilNextBar(beat), 2);
  close(secondsUntilNextBar({ ...beat, position: 1.75 }), 0.25);
  close(secondsUntilNextBar({ ...beat, position: 2 }), 2);
  assert.equal(secondsUntilNextBar({ ...beat, bpm: null }), null);
  assert.equal(secondsUntilNextBar({ ...beat, beatOffset: null }), null);
  assert.equal(secondsUntilNextBar({ ...beat, measuring: true }), null);
  assert.equal(barIsDue({ ...beat, measuring: true }).known, false);
  assert.equal(barIsDue({ ...beat, position: 1.99 }).due, true);
  assert.equal(barIsDue({ ...beat, position: 1 }).due, false);
  assert.deepEqual(remainingTrigger(40, 30), { known: true, due: false, remaining: 10 });
  assert.equal(remainingTrigger(20, 30).due, true);
  assert.equal(remainingTrigger(null, 30).known, false);
});

function manualClock() {
  let time = 0;
  let queued = null;
  const applied = [];
  const automation = createAutomation({
    clock: () => time,
    schedule(fn) {
      queued = fn;
    },
  });
  return {
    automation,
    applied,
    get time() {
      return time;
    },
    set time(value) {
      time = value;
    },
    pump() {
      const fn = queued;
      queued = null;
      fn?.();
    },
  };
}

test("a crossfade follows the audio clock and a new one cancels the ending", () => {
  const clock = manualClock();
  let ended = 0;
  clock.automation.crossfade({
    from: 0,
    to: 1,
    seconds: 10,
    curve: "equal-power",
    apply(value) {
      clock.applied.push(value);
    },
    onDone() {
      ended += 1;
    },
  });
  close(clock.applied.at(-1), 0);
  clock.time = 4;
  clock.pump();
  close(clock.applied.at(-1), 0.4);
  assert.equal(clock.automation.snapshot().ramps[0].remaining, 6);
  clock.automation.crossfade({
    from: 0.4,
    to: 0,
    seconds: 2,
    curve: "equal-power",
    apply(value) {
      clock.applied.push(value);
    },
    onDone() {
      ended += 10;
    },
  });
  clock.time = 10;
  clock.pump();
  assert.equal(ended, 10);
  assert.equal(clock.automation.snapshot().ramps.length, 0);
  clock.automation.crossfade({
    from: 0,
    to: 1,
    seconds: 4,
    curve: "linear",
    apply() {},
    onDone() {
      ended += 100;
    },
  });
  clock.automation.cancelCrossfade();
  clock.time = 20;
  clock.pump();
  assert.equal(ended, 10);
});

test("a volume ramp is replaced by the same control and not by another band", () => {
  const clock = manualClock();
  const seen = [];
  clock.automation.ramp({
    deck: "A",
    param: "volume",
    from: 1,
    to: 0,
    seconds: 8,
    apply(value) {
      seen.push(["volume", value]);
    },
  });
  clock.automation.ramp({
    deck: "A",
    param: "low",
    from: 0.5,
    to: 0,
    seconds: 8,
    apply(value) {
      seen.push(["low", value]);
    },
  });
  clock.time = 4;
  clock.pump();
  assert.equal(clock.automation.snapshot().ramps.length, 2);
  clock.automation.cancelRamp("A", "volume");
  clock.time = 6;
  clock.pump();
  assert.deepEqual(
    clock.automation.snapshot().ramps.map((item) => item.param),
    ["low"],
  );
  assert.equal(seen.some((item) => item[0] === "volume" && item[1] === 0), false);
});

test("a bar schedule does not fire without beats and does fire on the downbeat", () => {
  const clock = manualClock();
  let started = 0;
  let deck = { bpm: null, beatOffset: null, position: 0, rate: 1, measuring: false };
  const missed = clock.automation.schedulePlay({
    deck: "B",
    watch: "A",
    when: "bar",
    read: () => barCrossing(deck.position, nextBarFileTime(deck), deck.rate),
    onDone() {
      started += 1;
    },
  });
  assert.ok(missed);
  clock.pump();
  assert.equal(started, 0);
  const dropped = clock.automation.snapshot().scheduled;
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].cancelled, true);
  assert.match(dropped[0].reason, /拍/);

  deck = { bpm: 120, beatOffset: 0, position: 0, rate: 1, measuring: false };
  const target = nextBarFileTime(deck);
  clock.automation.schedulePlay({
    deck: "B",
    watch: "A",
    when: "bar",
    read: () => barCrossing(deck.position, target, deck.rate),
    onDone() {
      started += 1;
    },
  });
  clock.pump();
  assert.equal(started, 0);
  assert.equal(clock.automation.snapshot().scheduled.filter((item) => !item.cancelled).length, 1);
  deck = { ...deck, position: 1.99 };
  clock.pump();
  assert.equal(started, 0);
  deck = { ...deck, position: 2.05 };
  clock.pump();
  assert.equal(started, 1);
  assert.equal(clock.automation.snapshot().scheduled.filter((item) => !item.cancelled).length, 0);
});

test("remaining time starts the deck only once it is close enough", () => {
  const clock = manualClock();
  let started = 0;
  let remaining = 40;
  clock.automation.schedulePlay({
    deck: "B",
    watch: "A",
    when: "remaining",
    threshold: 30,
    read: () => remainingTrigger(remaining, 30),
    onDone() {
      started += 1;
    },
  });
  clock.pump();
  assert.equal(started, 0);
  close(clock.automation.snapshot().scheduled[0].remaining, 10);
  remaining = 30;
  clock.pump();
  assert.equal(started, 1);
});

function rig() {
  const state = freshState();
  const audios = {
    A: { paused: true, currentTime: 0, duration: 180, volume: 1, playbackRate: 1, play() { this.paused = false; }, pause() { this.paused = true; }, loadVideo() { return true; } },
    B: { paused: true, currentTime: 0, duration: 180, volume: 1, playbackRate: 1, play() { this.paused = false; }, pause() { this.paused = true; }, loadVideo() { return true; } },
  };
  const controlGuard = { hold: false, notify: null };
  const actions = createActions({ state, audios, scheduleRender() {}, controlGuard });
  for (const deck of ["A", "B"]) {
    state.decks[deck].id = VIDEO;
    state.decks[deck].title = "tone";
    state.decks[deck].status = "ready";
    state.decks[deck].bpm = 120;
    state.decks[deck].beatOffset = 0;
  }
  state.decks.A.playing = true;
  audios.A.paused = false;
  audios.A.currentTime = 0;
  let time = 0;
  let queued = null;
  const automation = createAutomation({
    clock: () => time,
    schedule(fn) {
      queued = fn;
    },
  });
  const handlers = createRemoteHandlers({ state, audios, actions, automation, clock: () => time, controlGuard });
  return {
    state,
    audios,
    actions,
    automation,
    controlGuard,
    handlers,
    set time(value) {
      time = value;
    },
    pump() {
      const fn = queued;
      queued = null;
      fn?.();
    },
    read() {
      return readRemoteState({ state, audios, automation, bus: { context: { state: "running", currentTime: time } } });
    },
  };
}

test("transition crossfades on the audio clock, cuts the outgoing low band, and pauses at the end", async () => {
  const page = rig();
  await page.handlers.transition({ deck: "B", seconds: 8, curve: "equal-power", start: true, sync: true, kill_low: true });
  assert.equal(page.audios.B.paused, false);
  assert.equal(page.state.decks.B.syncing, true);
  const started = page.read();
  assert.equal(started.transition.deck, "B");
  assert.equal(started.transition.from_deck, "A");
  assert.equal(started.transition.kill_low, true);
  assert.equal(started.audio_running, true);
  page.time = 8;
  page.pump();
  close(page.state.crossfader, 1);
  assert.equal(page.state.decks.A.eq.low, 0.5);
  assert.equal(page.audios.A.paused, true);
  assert.equal(page.read().transition, null);
});

test("a crossfader command cancels the transition before it pauses the outgoing deck", async () => {
  const page = rig();
  await page.handlers.transition({ deck: "B", seconds: 8, start: true, sync: false, kill_low: true });
  page.time = 2;
  page.pump();
  assert.equal(page.audios.A.paused, false);
  await page.handlers.crossfader({ value: 0.25 });
  page.time = 20;
  page.pump();
  assert.equal(page.state.crossfader, 0.25);
  assert.equal(page.audios.A.paused, false);
  assert.equal(page.state.decks.A.eq.low, 0.5);
  assert.equal(page.read().transition, null);
  assert.equal(page.read().ramps.length, 0);
});

test("start-at falls back when the bar is unknown and fires from the playhead", async () => {
  const page = rig();
  page.state.decks.A.bpm = null;
  const missed = await page.handlers.start_at({ deck: "B", watch: "A", when: "bar" });
  assert.equal(missed.detail, "拍が分からないので予約しませんでした");
  assert.equal(page.audios.B.paused, true);
  page.state.decks.A.bpm = 120;
  page.audios.A.currentTime = 0;
  await page.handlers.start_at({ deck: "B", watch: "A", when: "bar" });
  assert.equal(page.read().scheduled.length, 1);
  assert.equal(page.audios.B.paused, true);
  page.audios.A.currentTime = 2.05;
  page.pump();
  assert.equal(page.audios.B.paused, false);
  page.audios.B.duration = Number.NaN;
  const unknown = await page.handlers.start_at({ deck: "A", watch: "B", when: "remaining", seconds: 30 });
  assert.equal(unknown.detail, "長さが分からないので予約しませんでした");
  page.audios.A.paused = true;
  page.state.decks.A.playing = false;
  page.audios.B.duration = 180;
  page.audios.B.currentTime = 160;
  await page.handlers.start_at({ deck: "A", watch: "B", when: "remaining", seconds: 30 });
  assert.equal(page.audios.A.paused, false);
});

test("a late frame starts the deck on the bar it crossed, not the next one", async () => {
  const page = rig();
  page.audios.A.currentTime = 0;
  const target = nextBarFileTime({ bpm: 120, beatOffset: 0, position: 0, rate: 1, measuring: false });
  close(target, 2);
  await page.handlers.start_at({ deck: "B", watch: "A", when: "bar" });
  assert.equal(page.audios.B.paused, true);
  page.audios.A.currentTime = 2.05;
  page.pump();
  assert.equal(page.audios.B.paused, false);
  assert.equal(barCrossing(2.05, target, 1).due, true);
});

test("remaining follows audible time when the tempo changes", async () => {
  const page = rig();
  page.audios.A.currentTime = 140;
  page.state.decks.A.rate = 1;
  page.audios.B.paused = true;
  page.state.decks.B.playing = false;
  await page.handlers.start_at({ deck: "B", watch: "A", when: "remaining", seconds: 30 });
  assert.equal(page.audios.B.paused, true);
  close(audibleRemaining(40, 2), 20);
  page.state.decks.A.rate = 2;
  page.pump();
  assert.equal(page.audios.B.paused, false);
});

test("disconnect, expiry, and cancel clear running fades", async () => {
  const page = rig();
  const button = {
    dataset: { remote: "off" },
    title: "",
    listeners: {},
    setAttribute() {},
    getAttribute() {
      return "false";
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
  };
  let opened = null;
  const control = createRemoteControl({
    button,
    prefix: "/djtube",
    origin: "http://127.0.0.1:8098",
    handlers: page.handlers,
    readState: () => page.read(),
    onRelease: () => page.automation.cancelAll(),
    connectSocket() {
      opened = { readyState: 1, send() {}, close() { this.closed = true; }, onmessage: null, onclose: null };
      return opened;
    },
    schedule() {
      return 0;
    },
    unschedule() {},
  });

  async function arm() {
    page.audios.B.paused = true;
    page.state.decks.B.playing = false;
    await page.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
    await page.handlers.start_at({ deck: "B", watch: "A", when: "remaining", seconds: 1 });
    assert.equal(page.automation.size, 2);
  }

  button.listeners.click();
  await arm();
  opened.onclose({ code: 4411 });
  assert.equal(page.automation.size, 0);
  page.time = 100;
  page.pump();
  assert.equal(page.audios.B.paused, true);

  button.listeners.click();
  await arm();
  await opened.onmessage({ data: JSON.stringify({ type: "expired" }) });
  assert.equal(page.automation.size, 0);
  page.pump();
  assert.equal(page.audios.B.paused, true);

  button.listeners.click();
  await arm();
  opened.onclose({ code: 4429 });
  assert.equal(page.automation.size, 0);
  page.pump();
  assert.equal(page.audios.B.paused, true);

  await page.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  const id = page.read().ramps[0].id;
  await page.handlers.cancel({ id });
  assert.equal(page.automation.size, 0);
  await page.handlers.transition({ deck: "B", seconds: 8, start: false, sync: false, kill_low: true });
  await page.handlers.cancel({ deck: "B" });
  assert.equal(page.automation.size, 0);
  assert.equal(page.state.decks.A.eq.low, 0.5);
  await page.handlers.crossfade({ seconds: 4, value: 1, curve: "equal-power" });
  await page.handlers.cancel({});
  assert.equal(page.automation.size, 0);
  control.disconnect();
});

test("the crossfader and a loaded deck take the controls back from a fade", async () => {
  const page = rig();
  await page.handlers.transition({ deck: "B", seconds: 8, start: false, sync: false, kill_low: true });
  page.time = 2;
  page.pump();
  page.actions.setCrossfaderFromController(Math.round(0.2 * 127));
  page.time = 20;
  page.pump();
  assert.equal(page.state.crossfader, Math.round(0.2 * 127) / 127);
  assert.equal(page.audios.A.paused, false);
  assert.equal(page.state.decks.A.eq.low, 0.5);
  const curve = [];
  const gain = () => ({
    cancelScheduledValues() {},
    setValueCurveAtTime(values) {
      curve.push(values);
    },
  });
  page.audios.A.mixParam = gain;
  page.audios.B.mixParam = gain;
  page.handlers = createRemoteHandlers({
    state: page.state,
    audios: page.audios,
    actions: page.actions,
    automation: page.automation,
    bus: { context: { currentTime: 3, state: "running" } },
    controlGuard: page.controlGuard,
  });
  page.state.crossfader = 0;
  await page.handlers.crossfade({ seconds: 4, value: 1, curve: "linear" });
  assert.equal(curve.length, 2);
  close(curve[0][0], 1);
  close(curve[0].at(-1), 0);
  close(curve[1][0], 0);
  close(curve[1].at(-1), 1);
  await page.handlers.transition({ deck: "B", seconds: 8, start: false, sync: false, kill_low: false });
  await page.actions.loadTrack("A", { id: "bcdefghijkl", title: "next" });
  page.state.decks.A.playing = true;
  page.audios.A.paused = false;
  page.time = 30;
  page.pump();
  assert.equal(page.audios.A.paused, false);
});

test("a schedule stays visible when the beat disappears", async () => {
  const page = rig();
  await page.handlers.start_at({ deck: "B", watch: "A", when: "bar" });
  page.state.decks.A.bpm = null;
  page.pump();
  const item = page.read().scheduled.find((entry) => entry.cancelled);
  assert.equal(item.cancelled, true);
  assert.match(item.reason, /拍/);
  assert.equal(page.audios.B.paused, true);
});

test("a second transition does not turn sync off", async () => {
  const page = rig();
  page.state.decks.B.syncing = true;
  let calls = 0;
  const original = page.actions.syncBeat.bind(page.actions);
  page.actions.syncBeat = (deck) => {
    calls += 1;
    return original(deck);
  };
  await page.handlers.transition({ deck: "B", seconds: 4, start: false, sync: true });
  assert.equal(calls, 0);
  assert.equal(page.state.decks.B.syncing, true);
  page.state.decks.B.id = "";
  page.state.decks.B.status = "empty";
  await assert.rejects(() => page.handlers.transition({ deck: "B", seconds: 4, start: false }), /曲が載っていません/);
});
