import assert from "node:assert/strict";
import test from "node:test";

import { createActions, freshState } from "../../djtube/static/actions.js";
import {
  REMOTE_OPS,
  beatSnapshot,
  compactPlaylists,
  createRemoteControl,
  createRemoteHandlers,
  readRemoteState,
  registerRemoteHandler,
  remoteEnabledFromLocation,
  remotePageUrl,
  remoteSocketUrl,
  runRemoteCommand,
} from "../../djtube/static/remote.js";

const VIDEO = "abcdefghijk";
const OTHER = "bcdefghijkl";

function fakeAudio() {
  return {
    paused: true,
    currentTime: 0,
    duration: 120,
    volume: 1,
    playbackRate: 1,
    videoId: "",
    play() {
      this.paused = false;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
    },
    loadVideo(id) {
      this.videoId = id;
      this.currentTime = 0;
      return true;
    },
  };
}

function page() {
  const state = freshState();
  const audios = { A: fakeAudio(), B: fakeAudio() };
  const actions = createActions({ state, audios, scheduleRender() {} });
  return { state, audios, actions };
}

function loadDeck(fixture, deck, id = VIDEO) {
  fixture.state.decks[deck].id = id;
  fixture.state.decks[deck].title = "tone";
  fixture.state.decks[deck].status = "ready";
  fixture.state.decks[deck].bpm = 120;
  fixture.state.decks[deck].beatOffset = 0;
  fixture.audios[deck].currentTime = 1.25;
  fixture.audios[deck].videoId = id;
}

function handlersFor(fixture, extra = {}) {
  return createRemoteHandlers({
    state: fixture.state,
    audios: fixture.audios,
    actions: fixture.actions,
    live: extra.live || { describe() { return { on: false, id: "", url: "", video_url: "" }; }, start() {}, stop() {} },
    resolveTrack: extra.resolveTrack,
    now: extra.now,
    sleep: extra.sleep,
  });
}

test("the socket url never carries the token", () => {
  assert.equal(remoteEnabledFromLocation("?remote=1"), true);
  assert.equal(remoteEnabledFromLocation("?remote=0"), false);
  assert.equal(remoteEnabledFromLocation(""), false);
  const url = remoteSocketUrl("/djtube", "https://s.cympfh.cc");
  assert.equal(url, "wss://s.cympfh.cc/djtube/api/remote/ws");
  assert.equal(url.includes("token"), false);
  assert.equal(remoteSocketUrl("/djtube", "http://127.0.0.1:8098"), "ws://127.0.0.1:8098/djtube/api/remote/ws");
  assert.equal(remotePageUrl("/djtube", "http://127.0.0.1:8098"), "http://127.0.0.1:8098/djtube");
});

test("beat info uses the heard phase and stays empty until it is measured", () => {
  const beat = beatSnapshot(120, 0, 1.25, 1);
  assert.equal(beat.index, 2);
  assert.equal(beat.bar_beat, 3);
  assert.equal(beat.seconds_into_beat, 0.25);
  assert.equal(beat.seconds_until_beat, 0.25);
  assert.equal(beatSnapshot(120, 0, 1.25, 2).seconds_into_beat, 0.125);
  assert.equal(beatSnapshot(null, 0, 1, 1), null);

  const fixture = page();
  loadDeck(fixture, "A");
  fixture.state.decks.A.bpmMeasuring = true;
  fixture.state.decks.A.rate = 1.05;
  const state = readRemoteState(fixture);
  assert.equal(state.decks.A.measuring, true);
  assert.equal(state.decks.A.bpm, null);
  assert.equal(state.decks.A.beat, null);
  assert.equal(state.decks.A.track.title, "tone");
  assert.equal(state.decks.A.position, 1.25);
  assert.equal(state.decks.A.duration, 120);
  assert.equal(state.decks.A.remaining, 118.75);
  assert.equal(state.decks.B.track, null);
  assert.equal(state.decks.B.playing, false);
});

test("transport commands use the deck actions and report an empty deck", async () => {
  const fixture = page();
  const handlers = handlersFor(fixture);
  await assert.rejects(() => runRemoteCommand(handlers, "play", { deck: "A" }, () => readRemoteState(fixture)), {
    message: "デッキ A に曲が載っていません",
  });
  loadDeck(fixture, "A");
  const played = await runRemoteCommand(handlers, "play", { deck: "A" }, () => readRemoteState(fixture));
  assert.equal(played.state.decks.A.playing, true);
  assert.equal(fixture.audios.A.paused, false);
  await runRemoteCommand(handlers, "pause", { deck: "A" }, () => readRemoteState(fixture));
  assert.equal(fixture.audios.A.paused, true);
  assert.equal(fixture.state.decks.A.playing, false);
  fixture.state.decks.A.cue = 2;
  fixture.audios.A.currentTime = 9;
  await runRemoteCommand(handlers, "stop", { deck: "A" }, () => readRemoteState(fixture));
  assert.equal(fixture.audios.A.currentTime, 2);
  assert.equal(fixture.audios.A.paused, true);
  await assert.rejects(() => runRemoteCommand(handlers, "seek", { deck: "A" }, () => ({})), {
    message: "秒数を指定してください",
  });
});

test("seek, level, eq, sync, and the crossfader reach the mixer", async () => {
  const fixture = page();
  loadDeck(fixture, "A");
  loadDeck(fixture, "B", OTHER);
  fixture.audios.A.currentTime = 0;
  fixture.audios.B.currentTime = 0;
  const handlers = handlersFor(fixture);
  await runRemoteCommand(handlers, "seek", { deck: "A", seconds: 4.5 }, () => ({}));
  assert.equal(fixture.audios.A.currentTime, 4.5);
  await runRemoteCommand(handlers, "volume", { deck: "B", value: 0.4 }, () => ({}));
  assert.equal(fixture.state.decks.B.volume, 0.4);
  await runRemoteCommand(handlers, "rate", { deck: "A", value: 1.05 }, () => ({}));
  assert.equal(fixture.state.decks.A.rate, 1.05);
  assert.equal(fixture.audios.A.playbackRate, 1.05);
  await runRemoteCommand(handlers, "eq", { deck: "A", band: "hi", value: 0.8 }, () => ({}));
  assert.equal(fixture.state.decks.A.eq.high, 0.8);
  await runRemoteCommand(handlers, "crossfader", { value: 1 }, () => ({}));
  assert.equal(fixture.state.crossfader, 1);
  const synced = await runRemoteCommand(handlers, "sync", { deck: "A", on: true }, () => readRemoteState(fixture));
  assert.equal(fixture.state.decks.A.syncing, true);
  assert.equal(synced.state.decks.A.sync, true);
  assert.equal(synced.state.decks.A.bpm, 120);
  assert.ok(synced.state.decks.A.beat);
  await runRemoteCommand(handlers, "sync", { deck: "A", on: false }, () => ({}));
  assert.equal(fixture.state.decks.A.syncing, false);
  fixture.state.decks.A.bpm = null;
  await assert.rejects(() => runRemoteCommand(handlers, "sync", { deck: "A", on: true }, () => ({})), /同期に入れません/);
});

test("load uses a resolved video or a playlist row", async () => {
  const fixture = page();
  const track = { id: VIDEO, title: "generated", channel: "tone", duration: 30 };
  fixture.state.playlists = [
    {
      id: "p" + "a".repeat(31),
      name: "夜",
      tracks: [track, { id: OTHER, title: "other", channel: "", duration: 10 }],
    },
  ];
  const handlers = handlersFor(fixture, {
    resolveTrack: async (id) => (id === VIDEO ? track : null),
  });
  fixture.actions.loadPlaylists = async () => true;
  await runRemoteCommand(handlers, "load", { deck: "B", video: VIDEO }, () => ({}));
  assert.equal(fixture.state.decks.B.id, VIDEO);
  assert.equal(fixture.state.decks.B.title, "generated");
  assert.equal(fixture.audios.B.videoId, VIDEO);
  await runRemoteCommand(
    handlers,
    "load",
    { deck: "A", playlist: "夜", index: 1 },
    () => ({}),
  );
  assert.equal(fixture.state.decks.A.id, OTHER);
  await assert.rejects(
    () => runRemoteCommand(handlers, "load", { deck: "A", video: "zzzzzzzzzzz" }, () => ({})),
    { message: "その動画は見つかりませんでした" },
  );
  const listed = await runRemoteCommand(handlers, "playlists", {}, () => readRemoteState(fixture));
  assert.equal(listed.playlists[0].tracks[1].id, OTHER);
  assert.equal(listed.playlists[0].tracks[0].thumbnail, undefined);
  assert.deepEqual(compactPlaylists([{ id: "x", name: "n", tracks: [] }])[0].name, "n");
});

test("stream start waits for the live id and stop clears it", async () => {
  let calls = 0;
  const live = {
    describe() {
      calls += 1;
      if (calls < 3) return { on: false, starting: calls > 1 };
      return {
        on: true,
        id: "ABCD",
        url: "http://127.0.0.1:8098/djtube/stream/ABCD",
        video_url: "http://127.0.0.1:8098/djtube/stream/ABCD?thumbnail=1",
      };
    },
    start() {
      return Promise.resolve();
    },
    stop() {
      calls = 0;
    },
  };
  let clock = 0;
  const fixture = page();
  const handlers = handlersFor(fixture, {
    live,
    now: () => clock,
    sleep: async () => {
      clock += 50;
    },
  });
  const started = await runRemoteCommand(handlers, "stream", { on: true }, () => readRemoteState({ ...fixture, live }));
  assert.equal(started.stream.id, "ABCD");
  assert.equal(started.stream.url.endsWith("/stream/ABCD"), true);
  live.describe = () => ({ on: false, id: "", url: "", video_url: "" });
  const stopped = await runRemoteCommand(handlers, "stream", { on: false }, () => ({}));
  assert.equal(stopped.stream.on, false);
});

test("an added handler is dispatched and an unknown operation is refused", async () => {
  const fixture = page();
  const handlers = handlersFor(fixture);
  let seen = null;
  registerRemoteHandler(handlers, "glide", async (args) => {
    seen = args;
    return { glide: true };
  });
  const result = await runRemoteCommand(handlers, "glide", { seconds: 4 }, () => ({ crossfader: 0.5, token: "nope" }));
  assert.equal(seen.seconds, 4);
  assert.equal(result.glide, true);
  assert.equal(result.state.token, undefined);
  assert.equal(Object.hasOwn(result.state, "token"), false);
  await assert.rejects(() => runRemoteCommand(handlers, "crossfade_for", {}, () => ({})), {
    message: "その操作はありません",
  });
  assert.deepEqual(REMOTE_OPS.includes("crossfade_for"), false);
  assert.equal(REMOTE_OPS.length, 18);
});

function fakeButton() {
  const listeners = {};
  return {
    dataset: { remote: "" },
    title: "",
    setAttribute(name, value) {
      this[name] = value;
    },
    getAttribute(name) {
      return this[name];
    },
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    click() {
      return listeners.click?.();
    },
  };
}

test("the page opts in and answers a command without echoing the token", async () => {
  const button = fakeButton();
  const panel = { hidden: true };
  const sessionNode = { textContent: "" };
  const tokenInput = { value: "" };
  const note = { textContent: "" };
  const status = { textContent: "" };
  const copies = [];
  let opened = null;
  const fixture = page();
  const copyButton = {
    fire: null,
    addEventListener(_type, fn) {
      this.fire = fn;
    },
  };
  createRemoteControl({
    button,
    panel,
    sessionNode,
    tokenInput,
    note,
    status,
    copyButton,
    prefix: "/djtube",
    origin: "http://127.0.0.1:8098",
    handlers: handlersFor(fixture),
    readState: () => readRemoteState(fixture),
    connectSocket(url) {
      assert.equal(url.includes("token"), false);
      opened = {
        url,
        readyState: 1,
        sent: [],
        send(text) {
          this.sent.push(text);
        },
        close() {
          this.closed = true;
          this.onclose?.({ code: 1000 });
        },
      };
      return opened;
    },
    copyText: async (text) => {
      copies.push(text);
    },
    schedule() {
      return 0;
    },
    unschedule() {},
  });
  assert.equal(button.dataset.remote, "off");
  assert.equal(panel.hidden, true);
  button.click();
  assert.equal(button.dataset.remote, "wait");
  assert.equal(status.textContent.includes("secret-token"), false);
  opened.onmessage({ data: JSON.stringify({ type: "session", id: "ABCD2345", token: "secret-token" }) });
  assert.equal(button.dataset.remote, "on");
  assert.equal(sessionNode.textContent, "セッション ABCD2345");
  assert.equal(tokenInput.value, "secret-token");
  assert.equal(status.textContent.includes("secret-token"), false);
  assert.equal(button.title.includes("secret-token"), false);
  copyButton.fire();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(copies[0], /^DJTUBE_REMOTE_URL=http:\/\/127\.0\.0\.1:8098\/djtube\nDJTUBE_REMOTE_TOKEN=secret-token\n$/);
  assert.equal(note.textContent, "コピーしました");
  assert.equal(status.textContent.includes("secret-token"), false);
  loadDeck(fixture, "A");
  await opened.onmessage({ data: JSON.stringify({ type: "command", rid: "1", op: "pause", args: { deck: "A" } }) });
  const reply = JSON.parse(opened.sent.at(-1));
  assert.equal(reply.ok, true);
  assert.equal(reply.op, "pause");
  assert.equal(reply.token, undefined);
  assert.equal(JSON.stringify(reply).includes("secret-token"), false);
  await opened.onmessage({ data: JSON.stringify({ type: "command", rid: "2", op: "play", args: { deck: "B" } }) });
  const refused = JSON.parse(opened.sent.at(-1));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "デッキ B に曲が載っていません");
  button.click();
  assert.equal(button.dataset.remote, "off");
  assert.equal(tokenInput.value, "");
  assert.equal(panel.hidden, true);
});
