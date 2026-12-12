// Remote control for one open mixer page.
// The page opts in, the server forwards a command, and the handler calls the
// same actions the buttons use. Timed fades and scheduled plays are extra
// handlers: they sample the audio clock in the page and do not wait on the
// remote client.

import { sourcePlaybackBlocked } from "./actions.js";
import { heardBpm } from "./bpm.js";
import { eqGainDb, eqUnitFromDb } from "./eq.js";
import { mixGains } from "./gains.js";
import { copyLiveUrl } from "./live.js";
import {
  audibleRemaining,
  barCrossing,
  createAutomation,
  nextBarFileTime,
  otherSide,
  rampValue,
  remainingTrigger,
} from "./ramps.js";

export const REMOTE_OPS = [
  "state",
  "playlists",
  "load",
  "play",
  "pause",
  "cue",
  "stop",
  "seek",
  "volume",
  "rate",
  "eq",
  "sync",
  "crossfader",
  "stream",
  "crossfade",
  "ramp",
  "transition",
  "start_at",
  "cancel",
];

const RAMP_MAX_SECONDS = 600;

const STREAM_WAIT_MS = 8000;
const MAX_RESULT_CHARS = 600_000;
const TEXT_OFF = "遠隔操作を始める";
const TEXT_WAIT = "接続しています";
const TEXT_ON = "遠隔操作を受け付けています";
const TEXT_FAIL = "サーバに接続できません";
const TEXT_DROP = "遠隔操作が切れました";
const TEXT_EXPIRED = "セッションの期限が切れました";
const TEXT_CAP = "遠隔操作の上限に達しました";
const TEXT_COPIED = "コピーしました";
const TEXT_COPY_FAIL = "コピーできませんでした";
const SYNC_REFUSED = "同期に入れません（BPM が無いか、測っているか、速さが範囲の外です）";

const EQ_BANDS = {
  hi: "high",
  high: "high",
  mid: "mid",
  lo: "low",
  low: "low",
};

export class RemoteError extends Error {
  constructor(message) {
    super(message);
    this.name = "RemoteError";
  }
}

export function messageOf(err) {
  const text = err && typeof err.message === "string" ? err.message.trim() : "";
  return text ? text.slice(0, 300) : "操作できませんでした";
}

export function remoteEnabledFromLocation(search) {
  const params = new URLSearchParams(String(search || "").replace(/^\?/, ""));
  return params.get("remote") === "1";
}

/** Socket URL. The token is not a query parameter. */
export function remoteSocketUrl(prefix, origin) {
  const path = `${prefix}/api/remote/ws`;
  const base = String(origin || "").replace(/\/$/, "");
  if (base.startsWith("https:")) return `wss:${base.slice("https:".length)}${path}`;
  if (base.startsWith("http:")) return `ws:${base.slice("http:".length)}${path}`;
  return path;
}

export function remotePageUrl(prefix, origin) {
  const base = String(origin || "").replace(/\/$/, "");
  return `${base}${prefix}`;
}

function roundTo(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function finiteNumber(value) {
  const numeric = Number(value);
  return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : null;
}

function mod(value, period) {
  if (!(period > 0) || !Number.isFinite(value)) return 0;
  const wrapped = value % period;
  return wrapped < 0 ? wrapped + period : wrapped;
}

/**
 * Beat position in heard time.
 * Seconds since the last beat are mod(position - beatOffset, 60 / bpm) / rate,
 * the same phase the sync lock uses.
 */
export function beatSnapshot(bpm, beatOffset, position, rate) {
  if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0) return null;
  if (typeof beatOffset !== "number" || !Number.isFinite(beatOffset)) return null;
  if (typeof position !== "number" || !Number.isFinite(position)) return null;
  const heardRate = typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : 1;
  const filePeriod = 60 / bpm;
  const intoFile = mod(position - beatOffset, filePeriod);
  const into = intoFile / heardRate;
  const heardPeriod = filePeriod / heardRate;
  const index = Math.floor((position - beatOffset) / filePeriod);
  const until = into <= 0.0005 ? 0 : heardPeriod - into;
  return {
    index,
    bar_beat: ((index % 4) + 4) % 4 + 1,
    seconds_into_beat: roundTo(into, 3),
    seconds_until_beat: roundTo(until, 3),
    period: roundTo(heardPeriod, 4),
  };
}

function mediaNumber(audio, key) {
  try {
    const element = audio?.audio;
    const fromElement = element?.[key];
    if (typeof fromElement === "number" && Number.isFinite(fromElement)) return fromElement;
  } catch {
    /* the element has no media yet */
  }
  return finiteNumber(audio?.[key]);
}

function elementPaused(audio) {
  try {
    const element = audio?.audio;
    if (element && typeof element.paused === "boolean") return !!element.paused;
  } catch {
    /* the element has no media yet */
  }
  if (audio && typeof audio.paused === "boolean") return !!audio.paused;
  return true;
}

function unit4(value) {
  const numeric = finiteNumber(value);
  return numeric == null ? null : roundTo(numeric, 4);
}

export function compactPlaylists(playlists) {
  if (!Array.isArray(playlists)) return [];
  return playlists.map((playlist) => ({
    id: typeof playlist?.id === "string" ? playlist.id : "",
    name: typeof playlist?.name === "string" ? playlist.name : "",
    tracks: Array.isArray(playlist?.tracks)
      ? playlist.tracks.map((track) => ({
          id: typeof track?.id === "string" ? track.id : "",
          title: typeof track?.title === "string" && track.title ? track.title : track?.id || "",
          channel: typeof track?.channel === "string" ? track.channel : "",
          duration: finiteNumber(track?.duration),
        }))
      : [],
  }));
}

export function readDeckState(deckState, audio) {
  const position = mediaNumber(audio, "currentTime");
  const duration = mediaNumber(audio, "duration");
  const measuring = deckState?.bpmMeasuring === true;
  const bpm = !measuring && typeof deckState?.bpm === "number" && Number.isFinite(deckState.bpm) ? deckState.bpm : null;
  const beatOffset =
    !measuring && typeof deckState?.beatOffset === "number" && Number.isFinite(deckState.beatOffset)
      ? deckState.beatOffset
      : null;
  const rate = typeof deckState?.rate === "number" && Number.isFinite(deckState.rate) ? deckState.rate : 1;
  const error = deckState?.playError || deckState?.error || "";
  return {
    track: deckState?.id ? { id: deckState.id, title: deckState.title || deckState.id } : null,
    status: deckState?.status || "empty",
    playing: !!deckState?.id && !elementPaused(audio),
    position: position == null ? null : roundTo(position, 3),
    duration: duration == null ? null : roundTo(duration, 3),
    remaining: position == null || duration == null ? null : roundTo(Math.max(0, duration - position), 3),
    audible_remaining:
      position == null || duration == null
        ? null
        : roundTo(audibleRemaining(Math.max(0, duration - position), rate), 3),
    bpm,
    heard_bpm: measuring ? null : heardBpm(bpm, rate),
    beat_offset: beatOffset,
    beat: measuring ? null : beatSnapshot(bpm, beatOffset, position, rate),
    measuring,
    volume: unit4(deckState?.volume),
    rate: roundTo(rate, 4),
    eq: {
      hi: unit4(deckState?.eq?.high),
      mid: unit4(deckState?.eq?.mid),
      lo: unit4(deckState?.eq?.low),
    },
    sync: deckState?.syncing === true,
    error: typeof error === "string" ? error : "",
  };
}

function describeStream(live) {
  if (!live || typeof live.describe !== "function") {
    return { on: false, id: "", url: "", video_url: "" };
  }
  try {
    return live.describe() || { on: false, id: "", url: "", video_url: "" };
  } catch {
    return { on: false, id: "", url: "", video_url: "" };
  }
}

export function publicStream(stream) {
  const body = {
    on: stream?.on === true,
    id: typeof stream?.id === "string" ? stream.id : "",
    url: typeof stream?.url === "string" ? stream.url : "",
    video_url: typeof stream?.video_url === "string" ? stream.video_url : "",
  };
  if (!body.on && typeof stream?.error === "string" && stream.error) body.error = stream.error;
  return body;
}

export function audioNow(deps) {
  const time = deps?.bus?.context?.currentTime;
  if (typeof time === "number" && Number.isFinite(time)) return time;
  if (typeof deps?.clock === "function") {
    const value = deps.clock();
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  if (typeof performance !== "undefined" && typeof performance.now === "function") return performance.now() / 1000;
  return Date.now() / 1000;
}

export function audioRunning(deps) {
  return deps?.bus?.context?.state === "running";
}

function timerFrame(fn) {
  const id = setInterval(() => {
    clearInterval(id);
    fn();
  }, 20);
  if (typeof id?.unref === "function") id.unref();
}

export function readRemoteState(deps) {
  const motion = deps?.automation?.snapshot?.() || { ramps: [], transition: null, scheduled: [] };
  return {
    crossfader: unit4(deps?.state?.crossfader),
    decks: {
      A: readDeckState(deps?.state?.decks?.A, deps?.audios?.A),
      B: readDeckState(deps?.state?.decks?.B, deps?.audios?.B),
    },
    streaming: publicStream(describeStream(deps?.live)),
    audio_running: audioRunning(deps),
    ramps: motion.ramps,
    transition: motion.transition,
    scheduled: motion.scheduled,
  };
}

/**
 * Stop one AudioParam without jumping back to the value from before the curve.
 * cancelAndHoldAtTime keeps the value at `time`. Without it, cancel the
 * events and write that value explicitly. cancelScheduledValues alone reverts.
 */
export function holdAudioParam(param, value, time) {
  if (!param) return false;
  const when = typeof time === "number" && Number.isFinite(time) ? time : 0;
  if (typeof param.cancelAndHoldAtTime === "function") {
    param.cancelAndHoldAtTime(when);
    return true;
  }
  if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(when);
  if (typeof param.setValueAtTime === "function") param.setValueAtTime(value, when);
  else if ("value" in param) param.value = value;
  return false;
}

function scrub(value, depth = 0) {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.slice(0, 20000).map((item) => scrub(item, depth + 1));
  if (value && typeof value === "object") {
    const next = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "token") continue;
      next[key] = scrub(item, depth + 1);
    }
    return next;
  }
  return value;
}

function deckName(args) {
  if (args?.deck !== "A" && args?.deck !== "B") throw new RemoteError("デッキは A か B です");
  return args.deck;
}

function requireLoaded(state, deck) {
  const deckState = state?.decks?.[deck];
  if (!deckState?.id || deckState.status === "empty") {
    throw new RemoteError(`デッキ ${deck} に曲が載っていません`);
  }
  return deckState;
}

function requireTransport(state, deck) {
  const deckState = requireLoaded(state, deck);
  if (deckState.status !== "ready" && deckState.status !== "error") {
    throw new RemoteError(`デッキ ${deck} はまだ再生できません`);
  }
  return deckState;
}

function requireReady(state, deck) {
  const deckState = requireLoaded(state, deck);
  if (deckState.status !== "ready") throw new RemoteError(`デッキ ${deck} はまだ再生できません`);
  return deckState;
}

function requireUnit(value, message) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) throw new RemoteError(message);
  return numeric;
}

function findPlaylist(playlists, args) {
  const list = Array.isArray(playlists) ? playlists : [];
  if (args.playlist_id) return list.find((item) => item?.id === args.playlist_id) || null;
  const name = typeof args.playlist === "string" ? args.playlist : "";
  const matches = list.filter((item) => item?.name === name);
  if (matches.length > 1) throw new RemoteError("同じ名前のプレイリストが複数あります");
  return matches[0] || null;
}

async function waitForStream(live, now, sleep) {
  if (!live || typeof live.describe !== "function" || typeof live.start !== "function") {
    throw new RemoteError("配信を操作できません");
  }
  const deadline = now() + STREAM_WAIT_MS;
  let snap = live.describe() || {};
  if (!snap.on && !snap.starting) {
    try {
      const pending = live.start();
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch (err) {
      throw new RemoteError(messageOf(err));
    }
  }
  for (let step = 0; step < 200 && now() <= deadline; step += 1) {
    snap = live.describe() || {};
    if (snap.on) return publicStream(snap);
    if (snap.error && !snap.starting) throw new RemoteError(snap.error);
    if (now() >= deadline) break;
    await sleep(50);
  }
  snap = live.describe() || {};
  if (snap.on) return publicStream(snap);
  if (snap.error) throw new RemoteError(snap.error);
  throw new RemoteError("配信を始められませんでした");
}

function requireSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > RAMP_MAX_SECONDS) {
    throw new RemoteError("秒数は 0 より大きく 600 以下です");
  }
  return seconds;
}

function requireThreshold(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > RAMP_MAX_SECONDS) {
    throw new RemoteError("残り秒数は 0 以上 600 以下です");
  }
  return seconds;
}

function otherDeckName(deck) {
  return deck === "A" ? "B" : "A";
}

export function createRemoteHandlers(deps) {
  const { state, actions } = deps;
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const automation =
    deps.automation ||
    createAutomation({
      clock: () => audioNow(deps),
      schedule: deps.scheduleFrame || timerFrame,
    });
  deps.automation = automation;
  let transitionSeq = 0;

  function deckIsPlaying(deck) {
    const audio = deps.audios?.[deck];
    try {
      const element = audio?.audio;
      if (element && typeof element.paused === "boolean") return !element.paused;
    } catch {
      /* the element has no media yet */
    }
    if (audio && typeof audio.paused === "boolean") return audio.paused === false;
    return !!state.decks?.[deck]?.playing;
  }

  function deckView(deck) {
    const deckState = state.decks?.[deck] || {};
    const audio = deps.audios?.[deck];
    const position = mediaNumber(audio, "currentTime");
    const duration = mediaNumber(audio, "duration");
    const rate = typeof deckState.rate === "number" && Number.isFinite(deckState.rate) ? deckState.rate : 1;
    return {
      bpm: deckState.bpm,
      beatOffset: deckState.beatOffset,
      measuring: deckState.bpmMeasuring === true,
      position,
      rate,
      trackRemaining: position == null || duration == null ? null : Math.max(0, duration - position),
      audible: audibleRemaining(
        position == null || duration == null ? null : Math.max(0, duration - position),
        rate,
      ),
      playing: deckIsPlaying(deck),
    };
  }

  function holdGuard(fn) {
    const guard = deps.controlGuard;
    if (!guard) return fn();
    const previous = guard.hold;
    guard.hold = true;
    try {
      return fn();
    } finally {
      guard.hold = previous;
    }
  }

  function mixParam(deck) {
    return deps.audios?.[deck]?.mixParam?.() || null;
  }

  function eqAudioParam(deck, band) {
    return deps.audios?.[deck]?.eqParam?.(band) || null;
  }

  function deckVolume(deck) {
    const value = Number(state.decks?.[deck]?.volume);
    return Number.isFinite(value) ? value : 1;
  }

  function deckShare(deck) {
    const position = Number(state.crossfader);
    const law = state.fadeLaw === "linear" ? "linear" : "equal-power";
    const gains = mixGains(Number.isFinite(position) ? position : 0.5, law);
    return deck === "A" ? gains.a : gains.b;
  }

  function anchorCurve(param, values, start, seconds) {
    if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(start);
    if (typeof param.setValueAtTime === "function") param.setValueAtTime(values[0], start);
    try {
      param.setValueCurveAtTime(values, start, seconds);
    } catch {
      // An event already sits at `start`. The curve is the explicit start value.
      if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(start);
      param.setValueCurveAtTime(values, start, seconds);
    }
  }

  function holdCrossfade(job) {
    const time = audioNow(deps);
    const position = Math.min(1, Math.max(0, rampValue(job, time)));
    const curve = job.curve === "linear" ? "linear" : "equal-power";
    const gains = mixGains(position, curve);
    const left = mixParam("A");
    const right = mixParam("B");
    if (left || right) {
      holdAudioParam(left, gains.a * deckVolume("A"), time);
      holdAudioParam(right, gains.b * deckVolume("B"), time);
      holdGuard(() => {
        if (curve === "linear") state.fadeLaw = "linear";
        actions.setCrossfader(position, true);
      });
      return;
    }
    holdGuard(() => {
      if (curve === "linear") state.fadeLaw = "linear";
      actions.setCrossfader(position, false);
    });
  }

  function holdVolume(job) {
    const time = audioNow(deps);
    const value = Math.min(1, Math.max(0, rampValue(job, time)));
    const param = mixParam(job.deck);
    if (param) {
      holdAudioParam(param, deckShare(job.deck) * value, time);
      holdGuard(() => actions.setVolume(job.deck, value, true));
      return;
    }
    holdGuard(() => actions.setVolume(job.deck, value, false));
  }

  function holdEq(job) {
    const time = audioNow(deps);
    const elapsed = Math.max(0, time - (Number(job.started) || 0));
    const progress = job.seconds > 0 ? Math.min(1, elapsed / job.seconds) : 1;
    const db = eqGainDb(job.from) + (eqGainDb(job.to) - eqGainDb(job.from)) * progress;
    const unit = eqUnitFromDb(db);
    const param = eqAudioParam(job.deck, job.param);
    if (param) {
      holdAudioParam(param, db, time);
      holdGuard(() => actions.setEq(job.deck, job.param, unit, true));
      return;
    }
    holdGuard(() => actions.setEq(job.deck, job.param, unit, false));
  }

  function holdJob(job) {
    if (!job || job.kind === "schedule") return;
    if (job.kind === "crossfade") holdCrossfade(job);
    else if (job.param === "volume") holdVolume(job);
    else holdEq(job);
  }

  function commitMixCurve(from, to, seconds, curve) {
    const start = audioNow(deps);
    const left = mixParam("A");
    const right = mixParam("B");
    if (start == null || !left?.setValueCurveAtTime || !right?.setValueCurveAtTime) return false;
    const steps = Math.max(2, Math.round(seconds * 40));
    const a = new Float32Array(steps);
    const b = new Float32Array(steps);
    const volA = deckVolume("A");
    const volB = deckVolume("B");
    for (let i = 0; i < steps; i += 1) {
      const progress = i / (steps - 1);
      const position = from + (to - from) * progress;
      const gains = mixGains(position, curve);
      a[i] = gains.a * volA;
      b[i] = gains.b * volB;
    }
    anchorCurve(left, a, start, seconds);
    anchorCurve(right, b, start, seconds);
    return true;
  }

  function commitVolumeCurve(deck, fromVol, toVol, seconds) {
    const start = audioNow(deps);
    const param = mixParam(deck);
    if (start == null || !param?.setValueCurveAtTime) return false;
    const steps = Math.max(2, Math.round(seconds * 40));
    const values = new Float32Array(steps);
    const share = deckShare(deck);
    for (let i = 0; i < steps; i += 1) {
      const progress = i / (steps - 1);
      values[i] = share * (fromVol + (toVol - fromVol) * progress);
    }
    anchorCurve(param, values, start, seconds);
    return true;
  }

  function commitEqCurve(deck, band, from, to, seconds) {
    const start = audioNow(deps);
    const param = eqAudioParam(deck, band);
    if (start == null || !param?.linearRampToValueAtTime || !param.setValueAtTime) return false;
    const fromDb = eqGainDb(from);
    if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(start);
    param.setValueAtTime(fromDb, start);
    param.linearRampToValueAtTime(eqGainDb(to), start + seconds);
    return true;
  }

  function previewCrossfader(value, curve, audio) {
    holdGuard(() => {
      if (curve === "linear") state.fadeLaw = "linear";
      actions.setCrossfader(value, audio);
    });
  }

  function personMoved(event) {
    if (event?.control === "crossfader") automation.cancelCrossfade();
    else if (event?.control === "volume") automation.cancelRamp(event.deck, "volume");
    else if (event?.control === "eq") automation.cancelRamp(event.deck, event.band);
    else if (event?.control === "load") automation.cancelDeck(event.deck);
  }

  if (deps.controlGuard) deps.controlGuard.notify = personMoved;

  function startDeck(deck) {
    const deckState = requireTransport(state, deck);
    if (sourcePlaybackBlocked(deckState)) {
      throw new RemoteError(deckState.playError || deckState.error || "音源を再生できませんでした");
    }
    actions.play(deck);
    if (!state.decks[deck].playing) {
      throw new RemoteError(state.decks[deck].playError || `デッキ ${deck} を再生できませんでした`);
    }
  }

  async function load(args) {
    const deck = deckName(args);
    if (args?.video) {
      if (typeof deps.resolveTrack !== "function") throw new RemoteError("その動画は見つかりませんでした");
      let found = null;
      try {
        found = await deps.resolveTrack(args.video);
      } catch (err) {
        throw new RemoteError(messageOf(err));
      }
      if (!found?.id || found.id !== args.video) throw new RemoteError("その動画は見つかりませんでした");
      await actions.loadTrack(deck, found);
      if (state.decks[deck].id !== found.id) throw new RemoteError("デッキに載せられませんでした");
      return {};
    }
    const listed = await actions.loadPlaylists();
    if (!listed) throw new RemoteError(state.playlistError || "プレイリストを読めませんでした");
    const playlist = findPlaylist(state.playlists, args || {});
    if (!playlist) throw new RemoteError("そのプレイリストがありません");
    const track = playlist.tracks?.[args.index];
    if (!track?.id) throw new RemoteError("その曲はありません");
    await actions.loadTrack(deck, track);
    if (state.decks[deck].id !== track.id) throw new RemoteError("デッキに載せられませんでした");
    return {};
  }

  return {
    async state() {
      return {};
    },
    async playlists() {
      const listed = await actions.loadPlaylists();
      if (!listed) throw new RemoteError(state.playlistError || "プレイリストを読めませんでした");
      return { playlists: compactPlaylists(state.playlists) };
    },
    load,
    async play(args) {
      startDeck(deckName(args));
      return {};
    },
    async pause(args) {
      const deck = deckName(args);
      requireTransport(state, deck);
      actions.pause(deck);
      if (state.decks[deck].playing) throw new RemoteError(`デッキ ${deck} を止められませんでした`);
      return {};
    },
    async cue(args) {
      const deck = deckName(args);
      requireReady(state, deck);
      actions.cue(deck);
      return {};
    },
    async stop(args) {
      const deck = deckName(args);
      const deckState = requireReady(state, deck);
      const cuePoint = finiteNumber(deckState.cue);
      actions.pause(deck);
      actions.seek(deck, cuePoint == null || cuePoint < 0 ? 0 : cuePoint);
      return {};
    },
    async seek(args) {
      const deck = deckName(args);
      requireReady(state, deck);
      const seconds = Number(args?.seconds);
      if (!Number.isFinite(seconds) || seconds < 0) throw new RemoteError("秒数を指定してください");
      actions.seek(deck, seconds);
      return {};
    },
    async volume(args) {
      const deck = deckName(args);
      automation.cancelRamp(deck, "volume");
      actions.setVolume(deck, requireUnit(args?.value, "音量は 0 から 1 です"));
      return {};
    },
    async rate(args) {
      const deck = deckName(args);
      const value = Number(args?.value);
      if (!Number.isFinite(value) || value < 0.5 || value > 2) {
        throw new RemoteError("テンポは 0.50 から 2.00 です");
      }
      actions.setRate(deck, value);
      return {};
    },
    async eq(args) {
      const deck = deckName(args);
      const band = EQ_BANDS[args?.band];
      if (!band) throw new RemoteError("イコライザーのバンドは hi、mid、lo です");
      automation.cancelRamp(deck, band);
      actions.setEq(deck, band, requireUnit(args?.value, "イコライザーは 0 から 1 です"));
      return {};
    },
    async sync(args) {
      const deck = deckName(args);
      if (typeof args?.on !== "boolean") throw new RemoteError("同期は on か off です");
      if (!!state.decks[deck].syncing === args.on) return {};
      actions.syncBeat(deck);
      if (!!state.decks[deck].syncing !== args.on) throw new RemoteError(SYNC_REFUSED);
      return {};
    },
    async crossfader(args) {
      automation.cancelCrossfade();
      actions.setCrossfader(requireUnit(args?.value, "クロスフェーダーは 0 から 1 です"));
      return {};
    },
    async crossfade(args) {
      const seconds = requireSeconds(args?.seconds);
      const curve = args?.curve === "linear" ? "linear" : "equal-power";
      const explicit = args?.value == null ? null : requireUnit(args.value, "クロスフェーダーは 0 から 1 です");
      let audio = false;
      automation.crossfade({
        from: () => {
          const value = Number(state.crossfader);
          return Number.isFinite(value) ? value : 0.5;
        },
        to: (from) => (explicit == null ? otherSide(from) : explicit),
        seconds,
        curve,
        apply: (value) => previewCrossfader(value, curve, audio),
        onCancel: (job) => holdJob(job),
      });
      const start = Number(state.crossfader);
      const origin = Number.isFinite(start) ? start : 0.5;
      audio = commitMixCurve(origin, explicit == null ? otherSide(origin) : explicit, seconds, curve);
      return {};
    },
    async ramp(args) {
      const deck = deckName(args);
      const seconds = requireSeconds(args?.seconds);
      const value = requireUnit(args?.value, "値は 0 から 1 です");
      const param = args?.param === "volume" ? "volume" : EQ_BANDS[args?.param];
      if (!param) throw new RemoteError("音量か hi、mid、lo を指定してください");
      let audio = false;
      let drawn = false;
      automation.ramp({
        deck,
        param,
        from: () => {
          const current = param === "volume" ? Number(state.decks[deck].volume) : Number(state.decks[deck].eq?.[param]);
          return Number.isFinite(current) ? current : param === "volume" ? 1 : 0.5;
        },
        to: value,
        seconds,
        apply: (next) => {
          // add() samples once before the curve is armed. Writing gain.value
          // then runs applyGains and cancels a curve on the other deck.
          const preview = audio || !drawn;
          drawn = true;
          holdGuard(() => {
            if (param === "volume") actions.setVolume(deck, next, preview);
            else actions.setEq(deck, param, next, preview);
          });
        },
        onCancel: (job) => holdJob(job),
      });
      const origin = param === "volume" ? Number(state.decks[deck].volume) : Number(state.decks[deck].eq?.[param]);
      const from = Number.isFinite(origin) ? origin : param === "volume" ? 1 : 0.5;
      audio =
        param === "volume"
          ? commitVolumeCurve(deck, from, value, seconds)
          : commitEqCurve(deck, param, from, value, seconds);
      return {};
    },
    async transition(args) {
      const incoming = deckName(args);
      const outgoing = otherDeckName(incoming);
      const seconds = requireSeconds(args?.seconds);
      const curve = args?.curve === "linear" ? "linear" : "equal-power";
      const start = args?.start !== false;
      const sync = args?.sync !== false;
      const killLow = args?.kill_low === true;
      if (!start && (!state.decks[incoming]?.id || state.decks[incoming].status === "empty")) {
        throw new RemoteError(`デッキ ${incoming} に曲が載っていません`);
      }
      if (start) {
        if (sync && !state.decks[incoming].syncing) actions.syncBeat(incoming);
        if (!deckIsPlaying(incoming)) startDeck(incoming);
      }
      automation.cancelCrossfade();
      const group = `transition-${++transitionSeq}`;
      const fromLow = Number(state.decks[outgoing]?.eq?.low);
      const restoreLow = Number.isFinite(fromLow) ? fromLow : 0.5;
      const transition = { deck: incoming, fromDeck: outgoing, killLow, restore: killLow };
      const restoreEq = () => {
        if (!transition.restore) return;
        transition.restore = false;
        holdGuard(() => actions.setEq(outgoing, "low", restoreLow));
      };
      if (killLow) {
        let eqAudio = false;
        automation.ramp({
          deck: outgoing,
          param: "low",
          group,
          from: restoreLow,
          to: 0,
          seconds,
          apply: (next) => {
            holdGuard(() => actions.setEq(outgoing, "low", next, eqAudio));
          },
          onCancel: (job) => holdJob(job),
        });
        eqAudio = commitEqCurve(outgoing, "low", restoreLow, 0, seconds);
      }
      const endPos = incoming === "A" ? 0 : 1;
      let mixAudio = false;
      automation.crossfade({
        from: () => {
          const value = Number(state.crossfader);
          return Number.isFinite(value) ? value : 0.5;
        },
        to: endPos,
        seconds,
        curve,
        group,
        transition,
        apply: (value) => previewCrossfader(value, curve, mixAudio),
        onDone: () => {
          restoreEq();
          if (!state.decks[outgoing]?.id) return;
          if (state.decks[outgoing].status !== "ready" && state.decks[outgoing].status !== "error") return;
          actions.pause(outgoing);
        },
        onCancel: (job) => {
          holdJob(job);
          restoreEq();
        },
      });
      const startPos = Number(state.crossfader);
      mixAudio = commitMixCurve(Number.isFinite(startPos) ? startPos : 0.5, endPos, seconds, curve);
      return {};
    },
    async start_at(args) {
      const deck = deckName(args);
      const watch = args?.watch === "A" || args?.watch === "B" ? args.watch : otherDeckName(deck);
      if (watch === deck) throw new RemoteError("見るデッキは動かすデッキと別です");
      requireTransport(state, deck);
      if (args?.when === "bar") {
        const view = deckView(watch);
        const target = nextBarFileTime(view);
        if (target == null) return { detail: "拍が分からないので予約しませんでした" };
        const dueNow = barCrossing(view.position, target, view.rate);
        if (dueNow.due) {
          startDeck(deck);
          return {};
        }
        const deadline = audioNow(deps) + dueNow.remaining;
        automation.schedulePlay({
          deck,
          watch,
          when: "bar",
          read: () => {
            const live = deckView(watch);
            if (live.measuring || !Number.isFinite(live.bpm) || !Number.isFinite(live.beatOffset)) {
              return { known: false, reason: "拍が分からなくなりました" };
            }
            const cross = barCrossing(live.position, target, live.rate);
            if (cross.due) return cross;
            if (live.playing && audioNow(deps) >= deadline) return { known: true, due: true, remaining: 0 };
            return cross;
          },
          onDone: () => {
            try {
              startDeck(deck);
            } catch {
              /* the deck was not ready when the bar arrived */
            }
          },
        });
        return {};
      }
      const threshold = requireThreshold(args?.seconds);
      const gate = remainingTrigger(deckView(watch).audible, threshold);
      if (!gate.known) return { detail: "長さが分からないので予約しませんでした" };
      if (gate.due) {
        startDeck(deck);
        return {};
      }
      automation.schedulePlay({
        deck,
        watch,
        when: "remaining",
        threshold,
        read: () => {
          const live = deckView(watch);
          if (live.audible == null) return { known: false, reason: "長さが分からなくなりました" };
          return remainingTrigger(live.audible, threshold);
        },
        onDone: () => {
          try {
            startDeck(deck);
          } catch {
            /* the deck was not ready when the remaining time arrived */
          }
        },
      });
      return {};
    },
    async cancel(args) {
      if (typeof args?.id === "string" && args.id) {
        if (!automation.cancelJob(args.id)) throw new RemoteError("その操作はありません");
        return {};
      }
      if (args?.deck === "A" || args?.deck === "B") {
        automation.cancelDeck(args.deck);
        return {};
      }
      automation.cancelAll();
      return {};
    },
    async stream(args) {
      if (typeof args?.on !== "boolean") throw new RemoteError("配信は on か off です");
      if (!args.on) {
        if (!deps.live || typeof deps.live.stop !== "function") throw new RemoteError("配信を操作できません");
        deps.live.stop();
        const snap = describeStream(deps.live);
        if (snap.on) throw new RemoteError("配信を止められませんでした");
        return { stream: publicStream({ on: false, id: "", url: "", video_url: "" }) };
      }
      return { stream: await waitForStream(deps.live, now, sleep) };
    },
  };
}

export function registerRemoteHandler(handlers, name, fn) {
  if (!handlers || typeof name !== "string" || !name || typeof fn !== "function") {
    throw new TypeError("handler");
  }
  handlers[name] = fn;
}

export async function runRemoteCommand(handlers, op, args, readState) {
  const handler = handlers?.[op];
  if (typeof handler !== "function") throw new RemoteError("その操作はありません");
  const result = await handler(args || {});
  const body = result && typeof result === "object" ? { ...result } : {};
  body.state = typeof readState === "function" ? readState() : null;
  return scrub(body);
}

function closeText(code) {
  if (code === 4411) return TEXT_EXPIRED;
  if (code === 4429) return TEXT_CAP;
  return TEXT_DROP;
}

function sendResult(current, socket, body) {
  if (socket !== current) return;
  let text = "";
  try {
    text = JSON.stringify(scrub(body));
  } catch {
    text = JSON.stringify({
      type: "result",
      rid: body?.rid,
      op: body?.op,
      ok: false,
      error: "操作できませんでした",
    });
  }
  if (text.length > MAX_RESULT_CHARS) {
    text = JSON.stringify({
      type: "result",
      rid: body?.rid,
      op: body?.op,
      ok: false,
      error: "応答が大きすぎます",
    });
  }
  try {
    current.send(text);
  } catch {
    /* onclose reports the drop */
  }
}

export function createRemoteControl(options) {
  const button = options.button;
  const panel = options.panel;
  const sessionNode = options.sessionNode;
  const tokenInput = options.tokenInput;
  const note = options.note;
  const status = options.status;
  const copyButton = options.copyButton;
  const prefix = options.prefix || "";
  const origin = options.origin || "";
  const handlers = options.handlers;
  const readState = options.readState;
  const connectSocket = options.connectSocket;
  const schedule =
    options.schedule ||
    ((fn, ms) => {
      const id = setInterval(fn, ms);
      if (typeof id?.unref === "function") id.unref();
      return id;
    });
  const unschedule = options.unschedule || ((id) => clearInterval(id));
  const pingMs = options.pingMs || 20000;
  let socket = null;
  let sessionId = "";
  let heldToken = "";
  let pingTimer = 0;

  function stopPing() {
    if (!pingTimer) return;
    unschedule(pingTimer);
    pingTimer = 0;
  }

  function paint(mode, noteText) {
    const open = mode === "on" || mode === "wait" || mode === "error";
    if (button.dataset.remote !== mode) button.dataset.remote = mode;
    const title =
      mode === "on" ? "" : mode === "wait" ? TEXT_WAIT : mode === "error" ? noteText || TEXT_DROP : TEXT_OFF;
    if (button.title !== title) button.title = title;
    const expanded = open ? "true" : "false";
    if (button.getAttribute("aria-expanded") !== expanded) button.setAttribute("aria-expanded", expanded);
    if (panel) panel.hidden = !open;
    if (sessionNode) {
      const line = mode === "on" && sessionId ? `セッション ${sessionId}` : "";
      if (sessionNode.textContent !== line) sessionNode.textContent = line;
    }
    if (note && note.textContent !== (noteText || "")) note.textContent = noteText || "";
    const announced = mode === "on" ? TEXT_ON : mode === "wait" ? TEXT_WAIT : mode === "error" ? noteText || TEXT_DROP : "";
    if (status && status.textContent !== announced) status.textContent = announced;
    if (tokenInput && mode !== "on") tokenInput.value = "";
  }

  function release(current) {
    try {
      options.onRelease?.();
    } catch {
      /* clearing a fade must not keep the socket open */
    }
    if (current) {
      current.onmessage = null;
      current.onclose = null;
      try {
        current.close();
      } catch {
        /* already closed */
      }
    }
    heldToken = "";
    sessionId = "";
    stopPing();
    if (tokenInput) tokenInput.value = "";
  }

  function disconnect() {
    const current = socket;
    socket = null;
    release(current);
    paint("off", "");
  }

  function fail(current, reason) {
    if (socket !== current) return;
    socket = null;
    release(current);
    paint("error", reason);
  }

  async function onMessage(current, event) {
    if (socket !== current || typeof event?.data !== "string") return;
    let payload = null;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!payload || typeof payload !== "object") return;
    if (payload.type === "session") {
      if (socket !== current) return;
      if (typeof payload.id !== "string" || typeof payload.token !== "string" || !payload.token) return;
      sessionId = payload.id;
      heldToken = payload.token;
      if (tokenInput) tokenInput.value = heldToken;
      paint("on", "");
      return;
    }
    if (payload.type === "expired") {
      fail(current, TEXT_EXPIRED);
      return;
    }
    if (payload.type === "error") {
      const reason = typeof payload.error === "string" && payload.error ? payload.error : TEXT_CAP;
      fail(current, reason);
      return;
    }
    if (payload.type === "pong" || payload.type !== "command") return;
    let body;
    try {
      const result = await runRemoteCommand(handlers, payload.op, payload.args || {}, readState);
      body = { type: "result", rid: payload.rid, op: payload.op, ok: true, ...result };
    } catch (err) {
      body = {
        type: "result",
        rid: payload.rid,
        op: payload.op,
        ok: false,
        error: messageOf(err),
      };
      try {
        const snapshot = readState();
        if (snapshot && typeof snapshot === "object") body.state = snapshot;
      } catch {
        /* the error still goes back */
      }
    }
    sendResult(current, socket, body);
  }

  function startPing(current) {
    stopPing();
    pingTimer = schedule(() => {
      if (socket !== current || current.readyState !== 1) return;
      try {
        current.send(JSON.stringify({ type: "ping" }));
      } catch {
        /* onclose reports the drop */
      }
    }, pingMs);
  }

  function connect() {
    disconnect();
    paint("wait", TEXT_WAIT);
    let opened = null;
    try {
      opened = connectSocket(remoteSocketUrl(prefix, origin));
    } catch {
      paint("error", TEXT_FAIL);
      return;
    }
    if (!opened) {
      paint("error", TEXT_FAIL);
      return;
    }
    socket = opened;
    opened.onmessage = (event) => {
      const pending = Promise.resolve(onMessage(opened, event));
      pending.catch(() => {});
      return pending;
    };
    opened.onclose = (event) => fail(opened, closeText(event?.code));
    startPing(opened);
  }

  button.addEventListener("click", () => {
    const mode = button.dataset.remote;
    if (mode === "on" || mode === "wait") {
      disconnect();
      return;
    }
    try {
      options.primeAudio?.();
    } catch {
      /* streaming reports a missing audio graph itself */
    }
    connect();
  });

  if (copyButton) {
    copyButton.addEventListener("click", () => {
      if (!heldToken) return;
      const text = `DJTUBE_REMOTE_URL=${remotePageUrl(prefix, origin)}\nDJTUBE_REMOTE_TOKEN=${heldToken}\n`;
      const write = options.copyText || copyLiveUrl;
      try {
        Promise.resolve(write(text)).then(
          () => {
            if (socket && note) note.textContent = TEXT_COPIED;
          },
          () => {
            if (socket && note) note.textContent = TEXT_COPY_FAIL;
          },
        );
      } catch {
        if (note) note.textContent = TEXT_COPY_FAIL;
      }
    });
  }

  paint("off", "");
  if (options.enabled) connect();

  return { connect, disconnect };
}

export function bindRemote(options) {
  const button = options?.button;
  if (!button) return { connect() {}, disconnect() {} };
  const search = options.search ?? (typeof location === "undefined" ? "" : location.search);
  const origin = options.origin ?? (typeof location === "undefined" ? "" : location.origin);
  const automation =
    options.automation ||
    createAutomation({
      clock: () => audioNow(options),
      schedule: options.scheduleFrame || timerFrame,
    });
  const deps = {
    ...options,
    origin,
    automation,
    onRelease: () => {
      const guard = options.controlGuard;
      if (guard) guard.hold = true;
      try {
        automation.cancelAll();
      } finally {
        if (guard) guard.hold = false;
      }
    },
  };
  return createRemoteControl({
    ...deps,
    handlers: options.handlers || createRemoteHandlers(deps),
    readState: options.readState || (() => readRemoteState(deps)),
    enabled: options.enabled ?? remoteEnabledFromLocation(search),
    connectSocket: options.connectSocket || ((url) => new WebSocket(url)),
  });
}
