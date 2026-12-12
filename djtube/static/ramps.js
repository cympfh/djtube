// Timed mixer moves for remote control.
// The position at each moment comes from the audio clock, not from the remote
// client. A new command replaces the job it conflicts with. Nothing here
// starts a requestAnimationFrame; the caller decides when to sample.

const BAR_BEATS = 4;
const BAR_FIRE_SECONDS = 0.03;

export function clamp01(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(1, Math.max(0, numeric));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function rampProgress(elapsed, seconds) {
  if (!(seconds > 0)) return 1;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 0;
  return Math.min(1, elapsed / seconds);
}

/**
 * Fader position moves in a straight line.
 * The mixer turns that position into equal-power gains, so this is the equal-power curve.
 */
export function faderLinear(from, to, progress) {
  const t = clamp(progress, 0, 1);
  const start = clamp01(from);
  const end = clamp01(to);
  return start + (end - start) * t;
}

/**
 * Deck B's amplitude (sin of the fader angle) moves in a straight line.
 * A full fade from A to B is halfway in amplitude near position 0.333.
 * The endpoints stay on `from` and `to`.
 */
export function amplitudeLinear(from, to, progress) {
  const t = clamp(progress, 0, 1);
  const start = clamp01(from);
  const end = clamp01(to);
  const angle = Math.PI / 2;
  const share = Math.sin(start * angle) + (Math.sin(end * angle) - Math.sin(start * angle)) * t;
  return (2 / Math.PI) * Math.asin(clamp(share, 0, 1));
}

export function crossfadePosition(from, to, elapsed, seconds, curve) {
  const progress = rampProgress(elapsed, seconds);
  if (curve === "linear") return amplitudeLinear(from, to, progress);
  return faderLinear(from, to, progress);
}

export function unitRamp(from, to, elapsed, seconds) {
  const progress = rampProgress(elapsed, seconds);
  const start = Number(from);
  const end = Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return end;
  return start + (end - start) * progress;
}

/** Left of center goes to B. Center and the B side go to A. */
export function otherSide(position) {
  return clamp01(position) < 0.5 ? 1 : 0;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function usableBeat(deck) {
  if (!deck || deck.measuring === true) return null;
  if (!finiteNumber(deck.bpm) || deck.bpm <= 0) return null;
  if (!finiteNumber(deck.beatOffset) || !finiteNumber(deck.position)) return null;
  if (!finiteNumber(deck.rate) || deck.rate <= 0) return null;
  return { bpm: deck.bpm, beatOffset: deck.beatOffset, position: deck.position, rate: deck.rate };
}

/**
 * Heard seconds until the next bar line (4 beats), strictly ahead of now.
 * Null when BPM or the beat offset is missing, or while BPM is still measuring.
 * A paused deck does not move this number; the caller reads a frozen playhead.
 */
export function secondsUntilNextBar(deck) {
  const beat = usableBeat(deck);
  if (!beat) return null;
  const filePeriod = 60 / beat.bpm;
  const grid = (beat.position - beat.beatOffset) / filePeriod;
  if (!Number.isFinite(grid)) return null;
  const nextBar = Math.floor(grid / BAR_BEATS) * BAR_BEATS + BAR_BEATS;
  const fileDistance = beat.beatOffset + nextBar * filePeriod - beat.position;
  const heard = fileDistance / beat.rate;
  if (!Number.isFinite(heard) || heard < 0) return null;
  return heard;
}

export function barIsDue(deck) {
  const wait = secondsUntilNextBar(deck);
  if (wait == null) return { known: false, due: false, remaining: null };
  return { known: true, due: wait <= BAR_FIRE_SECONDS, remaining: wait };
}

export function remainingTrigger(trackRemaining, threshold) {
  if (typeof trackRemaining !== "number" || !Number.isFinite(trackRemaining)) {
    return { known: false, due: false, remaining: null };
  }
  const until = trackRemaining - threshold;
  return { known: true, due: trackRemaining <= threshold, remaining: Math.max(0, until) };
}

function round3(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}

/**
 * One sampler for crossfades, unit ramps, and scheduled plays.
 * `schedule` must not call its callback before returning.
 */
export function createAutomation({ clock, schedule } = {}) {
  const jobs = new Map();
  let seq = 0;
  let armed = false;

  function now() {
    const value = typeof clock === "function" ? clock() : 0;
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  function hasWork() {
    return jobs.size > 0;
  }

  function kick() {
    if (armed || !hasWork() || typeof schedule !== "function") return;
    armed = true;
    schedule(() => {
      armed = false;
      pump();
    });
  }

  function sampleRamp(job, time) {
    const elapsed = Math.max(0, time - job.started);
    const done = job.seconds <= 0 || elapsed >= job.seconds - 1e-4;
    const at = done ? job.seconds : elapsed;
    const value =
      job.kind === "crossfade"
        ? crossfadePosition(job.from, job.to, at, job.seconds, job.curve)
        : unitRamp(job.from, job.to, at, job.seconds);
    job.apply?.(value);
    return done;
  }

  function finish(job) {
    jobs.delete(job.id);
    try {
      job.onDone?.();
    } catch {
      /* a failed ending does not keep the job */
    }
  }

  function pump() {
    const time = now();
    for (const job of [...jobs.values()]) {
      if (!jobs.has(job.id)) continue;
      if (job.kind === "schedule") {
        let view = null;
        try {
          view = job.read?.();
        } catch {
          view = null;
        }
        if (!view || view.known === false) {
          jobs.delete(job.id);
          continue;
        }
        job.remaining = view.remaining;
        if (view.due) finish(job);
        continue;
      }
      if (sampleRamp(job, time)) finish(job);
    }
    kick();
  }

  function add(job) {
    job.started = now();
    jobs.set(job.id, job);
    if (job.kind !== "schedule") sampleRamp(job, job.started);
    kick();
    return job.id;
  }

  function nextId() {
    seq += 1;
    return String(seq);
  }

  function cancelIds(ids) {
    for (const id of ids) jobs.delete(id);
  }

  function crossfade(spec) {
    cancelCrossfade();
    return add({
      id: spec.id || nextId(),
      kind: "crossfade",
      group: spec.group || null,
      from: spec.from,
      to: spec.to,
      seconds: spec.seconds,
      curve: spec.curve === "linear" ? "linear" : "equal-power",
      apply: spec.apply,
      onDone: spec.onDone,
      transition: spec.transition || null,
    });
  }

  function ramp(spec) {
    cancelRamp(spec.deck, spec.param);
    return add({
      id: spec.id || nextId(),
      kind: "ramp",
      group: spec.group || null,
      deck: spec.deck,
      param: spec.param,
      from: spec.from,
      to: spec.to,
      seconds: spec.seconds,
      apply: spec.apply,
      onDone: spec.onDone,
    });
  }

  function schedulePlay(spec) {
    return add({
      id: spec.id || nextId(),
      kind: "schedule",
      deck: spec.deck,
      watch: spec.watch,
      when: spec.when,
      threshold: spec.threshold,
      read: spec.read,
      onDone: spec.onDone,
      remaining: null,
    });
  }

  function cancelCrossfade() {
    const groups = new Set();
    const drop = [];
    for (const job of jobs.values()) {
      if (job.kind !== "crossfade") continue;
      drop.push(job.id);
      if (job.group) groups.add(job.group);
    }
    for (const job of jobs.values()) {
      if (job.group && groups.has(job.group)) drop.push(job.id);
    }
    cancelIds(drop);
  }

  function cancelRamp(deck, param) {
    const drop = [];
    for (const job of jobs.values()) {
      if (job.kind === "ramp" && job.deck === deck && job.param === param) drop.push(job.id);
    }
    cancelIds(drop);
  }

  function snapshot() {
    const time = now();
    const ramps = [];
    let transition = null;
    const scheduled = [];
    for (const job of jobs.values()) {
      if (job.kind === "schedule") {
        let view = null;
        try {
          view = job.read?.();
        } catch {
          view = null;
        }
        const item = {
          id: job.id,
          deck: job.deck,
          watch: job.watch,
          when: job.when,
          remaining: view && typeof view.remaining === "number" ? round3(view.remaining) : null,
        };
        if (job.when === "remaining") item.seconds = job.threshold;
        scheduled.push(item);
        continue;
      }
      const remaining = round3(Math.max(0, job.seconds - Math.max(0, time - job.started)));
      if (job.kind === "crossfade") {
        ramps.push({
          id: job.id,
          kind: "crossfade",
          from: round3(clamp01(job.from)),
          to: round3(clamp01(job.to)),
          curve: job.curve,
          seconds: job.seconds,
          remaining,
        });
        if (job.transition) {
          transition = {
            id: job.id,
            deck: job.transition.deck,
            from_deck: job.transition.fromDeck,
            seconds: job.seconds,
            remaining,
            kill_low: job.transition.killLow === true,
            curve: job.curve,
          };
        }
        continue;
      }
      ramps.push({
        id: job.id,
        kind: job.param === "volume" ? "volume" : "eq",
        deck: job.deck,
        param: job.param,
        from: round3(job.from),
        to: round3(job.to),
        seconds: job.seconds,
        remaining,
      });
    }
    return { ramps, transition, scheduled };
  }

  return {
    crossfade,
    ramp,
    schedulePlay,
    cancelCrossfade,
    cancelRamp,
    snapshot,
    pump,
    get size() {
      return jobs.size;
    },
  };
}
