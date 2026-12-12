import assert from "node:assert/strict";
import test from "node:test";

import { createActions, freshState } from "../../djtube/static/actions.js";
import { createRemoteHandlers, readRemoteState } from "../../djtube/static/remote.js";
import {
  amplitudeLinear,
  barIsDue,
  createAutomation,
  crossfadePosition,
  faderLinear,
  otherSide,
  remainingTrigger,
  secondsUntilNextBar,
  unitRamp,
} from "../../djtube/static/ramps.js";

const VIDEO = "abcdefghijk";

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

test("equal-power moves the fader in a straight line and linear moves amplitude", () => {
  close(faderLinear(0, 1, 0), 0);
  close(faderLinear(0, 1, 0.5), 0.5);
  close(faderLinear(0, 1, 1), 1);
  close(crossfadePosition(0, 1, 4, 8, "equal-power"), 0.5);
  const halfway = (2 / Math.PI) * Math.asin(0.5);
  close(amplitudeLinear(0, 1, 0.5), halfway);
  close(crossfadePosition(0, 1, 4, 8, "linear"), halfway);
  close(crossfadePosition(0.2, 0.8, 0, 5, "linear"), 0.2);
  close(crossfadePosition(0.2, 0.8, 5, 5, "equal-power"), 0.8);
  close(unitRamp(1, 0, 4, 8), 0.5);
  close(unitRamp(0.5, 0, 8, 8), 0);
  assert.equal(otherSide(0.2), 1);
  assert.equal(otherSide(0.5), 0);
  assert.equal(otherSide(0.9), 0);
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
    read: () => barIsDue(deck),
    onDone() {
      started += 1;
    },
  });
  assert.ok(missed);
  clock.pump();
  assert.equal(started, 0);
  assert.equal(clock.automation.snapshot().scheduled.length, 0);

  deck = { bpm: 120, beatOffset: 0, position: 0, rate: 1, measuring: false };
  clock.automation.schedulePlay({
    deck: "B",
    watch: "A",
    when: "bar",
    read: () => barIsDue(deck),
    onDone() {
      started += 1;
    },
  });
  clock.pump();
  assert.equal(started, 0);
  assert.equal(clock.automation.snapshot().scheduled.length, 1);
  deck = { ...deck, position: 1.99 };
  clock.pump();
  assert.equal(started, 1);
  assert.equal(clock.automation.snapshot().scheduled.length, 0);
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
  const actions = createActions({ state, audios, scheduleRender() {} });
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
  const handlers = createRemoteHandlers({ state, audios, actions, automation, clock: () => time });
  return {
    state,
    audios,
    actions,
    automation,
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
  assert.equal(page.state.decks.A.eq.low, 0);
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
  page.audios.A.currentTime = 1.99;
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
