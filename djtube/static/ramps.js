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

/** Fader position moves in a straight line. The gain law is applied separately. */
export function faderLinear(from, to, progress) {
  const t = clamp(progress, 0, 1);
  const start = clamp01(from);
  const end = clamp01(to);
  return start + (end - start) * t;
}

/**
 * Mix position moves in a straight line for both curves.
 * `equal-power` then uses the mixer's cos/sin law.
 * `linear` uses gains A = 1 - position and B = position, so a full fade is A=1-t, B=t.
 */
export function crossfadePosition(from, to, elapsed, seconds) {
  return faderLinear(from, to, rampProgress(elapsed, seconds));
}

/** Position or unit at `time`, clamped to the job. */
export function rampValue(job, time) {
  const started = typeof job?.started === "number" && Number.isFinite(job.started) ? job.started : 0;
  const elapsed = Math.max(0, (Number(time) || 0) - started);
  const seconds = Number(job?.seconds) || 0;
  if (job?.kind === "crossfade") return crossfadePosition(job.from, job.to, elapsed, seconds);
  return unitRamp(job?.from, job?.to, elapsed, seconds);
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

/** File time of the next bar line, strictly ahead of the playhead. */
export function nextBarFileTime(deck) {
  const beat = usableBeat(deck);
  if (!beat) return null;
  const filePeriod = 60 / beat.bpm;
  const grid = (beat.position - beat.beatOffset) / filePeriod;
  if (!Number.isFinite(grid)) return null;
  const nextBar = Math.floor(grid / BAR_BEATS) * BAR_BEATS + BAR_BEATS;
  return beat.beatOffset + nextBar * filePeriod;
}

/**
 * Due once the playhead has reached the bar that was chosen when the wait started.
 * A late sample that is already past that bar still fires. It does not wait for the bar after.
 */
export function barCrossing(position, targetFile, rate) {
  if (!finiteNumber(position) || !finiteNumber(targetFile)) {
    return { known: false, due: false, remaining: null, reason: "拍が分からなくなりました" };
  }
  const speed = finiteNumber(rate) && rate > 0 ? rate : 1;
  if (position >= targetFile - 1e-4) return { known: true, due: true, remaining: 0 };
  return { known: true, due: false, remaining: Math.max(0, (targetFile - position) / speed) };
}

export function barIsDue(deck) {
  const wait = secondsUntilNextBar(deck);
  if (wait == null) return { known: false, due: false, remaining: null, reason: "拍が分からなくなりました" };
  return { known: true, due: wait <= BAR_FIRE_SECONDS, remaining: wait };
}

/** `audible` is heard seconds left (track seconds divided by tempo). */
export function audibleRemaining(trackSeconds, rate) {
  if (!finiteNumber(trackSeconds)) return null;
  const speed = finiteNumber(rate) && rate > 0 ? rate : 1;
  return Math.max(0, trackSeconds) / speed;
}

export function remainingTrigger(audible, threshold) {
  if (typeof audible !== "number" || !Number.isFinite(audible)) {
    return { known: false, due: false, remaining: null, reason: "長さが分からなくなりました" };
  }
  const until = audible - threshold;
  return { known: true, due: audible <= threshold, remaining: Math.max(0, until) };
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

  function activeJobs() {
    return [...jobs.values()].filter((job) => !job.cancelled);
  }

  function hasWork() {
    return activeJobs().length > 0;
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
    dropJob(job, true);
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
        if (job.cancelled) continue;
        if (!view || view.known === false) {
          job.cancelled = true;
          job.reason = view?.reason || "拍が分からなくなりました";
          job.remaining = null;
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

  function dropJob(job, done) {
    if (!jobs.has(job.id)) return;
    jobs.delete(job.id);
    try {
      if (done) job.onDone?.(job);
      else job.onCancel?.(job);
    } catch {
      /* ending a job must not leave it in the map */
    }
  }

  function cancelIds(ids, done = false) {
    const ordered = [...new Set(ids)];
    ordered.sort((left, right) => {
      const rank = (id) => (jobs.get(id)?.kind === "crossfade" ? 1 : 0);
      return rank(left) - rank(right);
    });
    for (const id of ordered) {
      const job = jobs.get(id);
      if (job) dropJob(job, done);
    }
  }

  function crossfade(spec) {
    cancelCrossfade();
    const from = typeof spec.from === "function" ? spec.from() : spec.from;
    const to = typeof spec.to === "function" ? spec.to(from) : spec.to;
    return add({
      id: spec.id || nextId(),
      kind: "crossfade",
      group: spec.group || null,
      from,
      to,
      seconds: spec.seconds,
      curve: spec.curve === "linear" ? "linear" : "equal-power",
      apply: spec.apply,
      onDone: spec.onDone,
      onCancel: spec.onCancel,
      transition: spec.transition || null,
    });
  }

  function ramp(spec) {
    cancelRamp(spec.deck, spec.param);
    const from = typeof spec.from === "function" ? spec.from() : spec.from;
    return add({
      id: spec.id || nextId(),
      kind: "ramp",
      group: spec.group || null,
      deck: spec.deck,
      param: spec.param,
      from,
      to: spec.to,
      seconds: spec.seconds,
      apply: spec.apply,
      onDone: spec.onDone,
      onCancel: spec.onCancel,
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
      onCancel: spec.onCancel,
      remaining: null,
    });
  }

  function groupedIds(match) {
    const groups = new Set();
    const drop = [];
    for (const job of jobs.values()) {
      if (job.cancelled || !match(job)) continue;
      drop.push(job.id);
      if (job.group) groups.add(job.group);
    }
    for (const job of jobs.values()) {
      if (job.group && groups.has(job.group)) drop.push(job.id);
    }
    return drop;
  }

  function cancelCrossfade() {
    cancelIds(groupedIds((job) => job.kind === "crossfade"));
  }

  function cancelAll() {
    cancelIds([...jobs.keys()]);
  }

  function cancelJob(id) {
    const job = jobs.get(id);
    if (!job) return false;
    if (job.group) cancelIds(groupedIds((item) => item.group === job.group || item.id === id));
    else cancelIds([id]);
    return true;
  }

  function cancelDeck(deck) {
    cancelIds(
      groupedIds(
        (job) =>
          job.deck === deck ||
          job.watch === deck ||
          job.transition?.deck === deck ||
          job.transition?.fromDeck === deck,
      ),
    );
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
          remaining: job.cancelled
            ? null
            : view && typeof view.remaining === "number"
              ? round3(view.remaining)
              : null,
        };
        if (job.when === "remaining") item.seconds = job.threshold;
        if (job.cancelled) {
          item.cancelled = true;
          item.reason = job.reason || "拍が分からなくなりました";
        }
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
    cancelAll,
    cancelJob,
    cancelDeck,
    snapshot,
    pump,
    get size() {
      return jobs.size;
    },
  };
}
