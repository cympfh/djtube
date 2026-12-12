from __future__ import annotations

import asyncio
import json
import logging
import threading

import httpx
import pytest
from fastapi.testclient import TestClient

from djtube.app import create_app
from djtube.paths import PUBLIC_PREFIX
from djtube.remote import RemoteClientError, build_parser, command_body, main
from djtube.remote_commands import (
    BUILTIN_COMMANDS,
    COMMANDS,
    CommandSpec,
    RemoteCommandError,
    parse_command,
    register_command,
    unregister_command,
)
from djtube.remote_hub import RemoteHTTPError, RemoteHub, _accept_result

VIDEO = "abcdefghijk"
PLAYLIST = "a" * 32


def test_builtin_commands_cover_the_basic_operations():
    assert BUILTIN_COMMANDS == {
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
    }


def test_parse_accepts_each_basic_command():
    assert parse_command({"op": "state"}).args == {}
    assert parse_command({"op": "playlists", "extra": True}).args == {}
    assert parse_command({"op": "play", "deck": "A"}).args == {"deck": "A"}
    assert parse_command({"op": "pause", "deck": "B"}).args == {"deck": "B"}
    assert parse_command({"op": "cue", "deck": "A"}).args == {"deck": "A"}
    assert parse_command({"op": "stop", "deck": "B"}).args == {"deck": "B"}
    assert parse_command({"op": "seek", "deck": "A", "seconds": 12.5}).args == {"deck": "A", "seconds": 12.5}
    assert parse_command({"op": "volume", "deck": "A", "value": 0}).args == {"deck": "A", "value": 0.0}
    assert parse_command({"op": "rate", "deck": "B", "value": 2}).args == {"deck": "B", "value": 2.0}
    assert parse_command({"op": "eq", "deck": "A", "band": "hi", "value": 1}).args == {
        "deck": "A",
        "band": "high",
        "value": 1.0,
    }
    assert parse_command({"op": "eq", "deck": "B", "band": "lo", "value": 0.25}).args["band"] == "low"
    assert parse_command({"op": "sync", "deck": "A", "on": False}).args == {"deck": "A", "on": False}
    assert parse_command({"op": "crossfader", "position": 0}).args == {"value": 0.0}
    assert parse_command({"op": "stream", "on": True}).args == {"on": True}
    loaded = parse_command({"op": "load", "deck": "A", "url": f"https://youtu.be/{VIDEO}"})
    assert loaded.args == {"deck": "A", "video": VIDEO}
    listed = parse_command({"op": "load", "deck": "B", "playlist_id": PLAYLIST, "index": 3})
    assert listed.args == {"deck": "B", "playlist_id": PLAYLIST, "index": 3}
    assert loaded.timeout > parse_command({"op": "play", "deck": "A"}).timeout


@pytest.mark.parametrize(
    ("payload", "message"),
    [
        ("play", "操作を読めませんでした"),
        ({}, "操作を指定してください"),
        ({"op": "crossfade_for"}, "その操作はありません"),
        ({"op": "play"}, "デッキは A か B です"),
        ({"op": "play", "deck": "C"}, "デッキは A か B です"),
        ({"op": "seek", "deck": "A"}, "秒数を指定してください"),
        ({"op": "seek", "deck": "A", "seconds": -1}, "秒数を指定してください"),
        ({"op": "seek", "deck": "A", "seconds": True}, "秒数を指定してください"),
        ({"op": "volume", "deck": "A", "value": 1.1}, "音量は 0 から 1 です"),
        ({"op": "volume", "deck": "A", "value": False}, "音量は 0 から 1 です"),
        ({"op": "rate", "deck": "A", "value": 0.49}, "テンポは 0.50 から 2.00 です"),
        ({"op": "eq", "deck": "A", "band": "air", "value": 0.5}, "イコライザーのバンドは hi、mid、lo です"),
        ({"op": "sync", "deck": "A", "on": 1}, "同期は on か off です"),
        ({"op": "sync", "deck": "A", "on": "on"}, "同期は on か off です"),
        ({"op": "crossfader"}, "クロスフェーダーは 0 から 1 です"),
        ({"op": "crossfader", "value": 0, "position": 1}, "クロスフェーダーの指定は一つにしてください"),
        ({"op": "stream"}, "配信は on か off です"),
        ({"op": "load", "deck": "A"}, "曲を指定してください"),
        ({"op": "load", "deck": "A", "video": "short"}, "動画 ID が違います"),
        ({"op": "load", "deck": "A", "url": "not a video"}, "動画の URL を読めませんでした"),
        (
            {"op": "load", "deck": "A", "video": VIDEO, "playlist_id": PLAYLIST, "index": 0},
            "曲の指定は一つにしてください",
        ),
        ({"op": "load", "deck": "A", "playlist": "夜", "index": -1}, "プレイリストの曲番号が違います"),
        ({"op": "load", "deck": "A", "playlist": "夜", "index": True}, "プレイリストの曲番号が違います"),
        ({"op": "load", "deck": "A", "playlist_id": "nope", "index": 0}, "プレイリストの指定が違います"),
    ],
)
def test_parse_rejects_bad_commands(payload, message):
    with pytest.raises(RemoteCommandError) as caught:
        parse_command(payload)
    assert caught.value.message == message


def test_a_registered_command_is_forwarded_without_a_hub_change():
    def normalize(payload):
        if not isinstance(payload.get("seconds"), int) or isinstance(payload.get("seconds"), bool):
            raise RemoteCommandError("秒数を指定してください")
        return {"seconds": payload["seconds"]}

    register_command(CommandSpec("glide", normalize, timeout=30))
    try:
        command = parse_command({"op": "glide", "seconds": 4})
        assert command.op == "glide"
        assert command.args == {"seconds": 4}
        assert command.timeout == 30
    finally:
        unregister_command("glide")
    assert "glide" not in COMMANDS


class FakeSocket:
    def __init__(self):
        self.sent = []
        self.incoming = asyncio.Queue()
        self.closed = None
        self.accepted = False

    async def accept(self):
        self.accepted = True

    async def send_json(self, data):
        self.sent.append(data)

    async def receive(self):
        item = await self.incoming.get()
        if item is None:
            return {"type": "websocket.disconnect", "code": 1000}
        return {"type": "websocket.receive", "text": item}

    async def close(self, code=1000):
        self.closed = code


async def _opened(hub: RemoteHub | None = None):
    hub = hub or RemoteHub()
    socket = FakeSocket()
    task = asyncio.create_task(hub.handle(socket))
    for _ in range(20):
        if socket.sent:
            break
        await asyncio.sleep(0)
    hello = socket.sent[0]
    return hub, socket, task, hello


def test_relay_returns_the_page_result_and_drops_the_token(caplog):
    async def scenario():
        caplog.set_level(logging.DEBUG)
        hub, socket, task, hello = await _opened()
        token = hello["token"]
        assert hello["type"] == "session"
        assert token
        session = next(iter(hub._sessions.values()))
        assert "token" not in session.__dict__
        assert token not in repr(session)
        assert token not in caplog.text

        async def answer():
            while not any(item.get("type") == "command" for item in socket.sent):
                await asyncio.sleep(0)
            command = next(item for item in socket.sent if item.get("type") == "command")
            await socket.incoming.put(
                json.dumps(
                    {
                        "type": "result",
                        "rid": command["rid"],
                        "ok": False,
                        "error": "デッキ A に曲が載っていません",
                        "state": {"crossfader": 0.5, "token": token},
                    }
                )
            )

        asyncio.create_task(answer())
        with pytest.raises(RemoteHTTPError) as caught:
            await hub.invoke(token, {"op": "play", "deck": "A"})
        assert caught.value.status == 409
        assert caught.value.body["error"] == "デッキ A に曲が載っていません"
        assert caught.value.body["state"]["crossfader"] == 0.5
        assert "token" not in caught.value.body["state"]
        assert token not in caplog.text
        assert f"remote {hello['id']} play" in caplog.text

        async def ok():
            while sum(item.get("type") == "command" for item in socket.sent) < 2:
                await asyncio.sleep(0)
            command = [item for item in socket.sent if item.get("type") == "command"][-1]
            assert command["op"] == "glide"
            assert command["args"] == {"seconds": 2}
            await socket.incoming.put(json.dumps({"type": "result", "rid": command["rid"], "ok": True, "state": {}}))

        register_command(CommandSpec("glide", lambda payload: {"seconds": payload["seconds"]}))
        try:
            asyncio.create_task(ok())
            body = await hub.invoke(token, {"op": "glide", "seconds": 2})
        finally:
            unregister_command("glide")
        assert body == {"ok": True, "op": "glide", "state": {}}

        await socket.incoming.put(json.dumps({"type": "ping"}))
        for _ in range(20):
            if any(item.get("type") == "pong" for item in socket.sent):
                break
            await asyncio.sleep(0)
        assert any(item.get("type") == "pong" for item in socket.sent)

        await socket.incoming.put(None)
        await task
        with pytest.raises(RemoteHTTPError) as missing:
            await hub.invoke(token, {"op": "state"})
        assert missing.value.status == 401
        assert missing.value.message == "セッションがありません"
        assert token not in caplog.text

    asyncio.run(scenario())


def test_unknown_token_and_bad_command_and_timeout_and_cap():
    async def scenario():
        hub, socket, task, hello = await _opened()
        token = hello["token"]
        with pytest.raises(RemoteHTTPError) as unknown:
            await hub.invoke("not-the-token", {"op": "state"})
        assert unknown.value.status == 401
        assert unknown.value.message == "セッションがありません"

        with pytest.raises(RemoteHTTPError) as bad:
            await hub.invoke(token, {"op": "nope"})
        assert bad.value.status == 400
        assert bad.value.message == "その操作はありません"

        original = COMMANDS["state"].timeout
        COMMANDS["state"].timeout = 0.05
        try:
            with pytest.raises(RemoteHTTPError) as timed:
                await hub.invoke(token, {"op": "state"})
        finally:
            COMMANDS["state"].timeout = original
        assert timed.value.status == 504
        assert timed.value.message == "ページが応答しませんでした"

        holders = []
        for _ in range(hub.max_inflight):
            holders.append(asyncio.create_task(hub.invoke(token, {"op": "pause", "deck": "B"})))
        for _ in range(30):
            if sum(item.get("type") == "command" for item in socket.sent) >= hub.max_inflight:
                break
            await asyncio.sleep(0)
        with pytest.raises(RemoteHTTPError) as busy:
            await hub.invoke(token, {"op": "pause", "deck": "B"})
        assert busy.value.status == 429
        for item in socket.sent:
            if item.get("type") != "command":
                continue
            await socket.incoming.put(json.dumps({"type": "result", "rid": item["rid"], "ok": True}))
        done = await asyncio.gather(*holders)
        assert all(item["ok"] for item in done)

        hub.ttl = 0
        with pytest.raises(RemoteHTTPError) as expired:
            await hub.invoke(token, {"op": "state"})
        assert expired.value.status == 401
        await socket.incoming.put(None)
        await task

    asyncio.run(scenario())


def test_session_cap_rejects_without_a_token():
    async def scenario():
        hub = RemoteHub()
        hub.max_sessions = 1
        _hub, first, first_task, hello = await _opened(hub)
        second = FakeSocket()
        second_task = asyncio.create_task(hub.handle(second))
        for _ in range(20):
            if second.sent or second.closed:
                break
            await asyncio.sleep(0)
        assert second.sent[0] == {"type": "error", "error": "遠隔操作の上限に達しました"}
        assert second.closed == 4429
        assert hello["token"] not in json.dumps(second.sent)
        await second_task
        await first.incoming.put(None)
        await first_task

    asyncio.run(scenario())


def test_http_api_requires_the_bearer_token_and_relays():
    with TestClient(create_app()) as client:
        missing = client.get("/api/remote/state")
        assert missing.status_code == 401
        assert missing.json() == {"ok": False, "error": "トークンが必要です"}
        assert missing.headers["cache-control"] == "no-store"

        query = client.get("/api/remote/state?token=secret")
        assert query.status_code == 401
        assert query.json()["error"] == "トークンが必要です"

        with client.websocket_connect("/api/remote/ws") as socket:
            hello = socket.receive_json()
            token = hello["token"]
            headers = {"Authorization": f"Bearer {token}"}
            wrong = client.get("/api/remote/state", headers={"Authorization": "Bearer other"})
            assert wrong.status_code == 401
            assert wrong.json()["error"] == "セッションがありません"

            box = {}
            thread = threading.Thread(
                target=lambda: box.setdefault(
                    "response",
                    client.post(
                        "/api/remote/command",
                        headers=headers,
                        json={"op": "volume", "deck": "A", "value": 0.4},
                    ),
                )
            )
            thread.start()
            command = socket.receive_json()
            assert command["op"] == "volume"
            assert command["args"] == {"deck": "A", "value": 0.4}
            assert "token" not in command
            socket.send_json(
                {
                    "type": "result",
                    "rid": command["rid"],
                    "ok": True,
                    "state": {"crossfader": 1, "token": token},
                }
            )
            thread.join(5)
            assert thread.is_alive() is False
            body = box["response"].json()
            assert box["response"].status_code == 200
            assert body["ok"] is True
            assert body["op"] == "volume"
            assert body["state"] == {"crossfader": 1}
            assert token not in box["response"].text

            listed = {}
            thread = threading.Thread(
                target=lambda: listed.setdefault(
                    "response",
                    client.get(f"{PUBLIC_PREFIX}/api/remote/playlists", headers=headers),
                )
            )
            thread.start()
            command = socket.receive_json()
            assert command["op"] == "playlists"
            socket.send_json(
                {
                    "type": "result",
                    "rid": command["rid"],
                    "ok": True,
                    "playlists": [{"id": PLAYLIST, "name": "夜", "tracks": [{"id": VIDEO, "title": "tone"}]}],
                    "state": {"crossfader": 0.5},
                }
            )
            thread.join(5)
            assert listed["response"].status_code == 200
            assert listed["response"].json()["playlists"][0]["name"] == "夜"

            broken = client.post("/api/remote/command", headers=headers, content=b"nope")
            assert broken.status_code == 400
            assert broken.json()["error"] == "操作を読めませんでした"

        gone = client.get("/api/remote/state", headers={"Authorization": f"Bearer {token}"})
        assert gone.status_code == 401
        assert gone.json()["error"] == "セッションがありません"


def test_cli_sends_the_token_only_in_the_header(capsys):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = request.content.decode()
        return httpx.Response(200, json={"ok": True, "op": "state", "state": {"crossfader": 0.5}})

    def factory():
        return httpx.Client(transport=httpx.MockTransport(handler))

    code = main(
        ["--base", "http://127.0.0.1:8098/djtube", "--token", "secret-token", "state"],
        client_factory=factory,
    )
    assert code == 0
    assert seen["auth"] == "Bearer secret-token"
    assert "secret-token" not in seen["url"]
    output = capsys.readouterr().out
    assert "0.5" in output
    assert "secret-token" not in output


def test_cli_posts_commands_and_reports_page_errors(capsys):
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode())
        assert request.url.path == "/djtube/api/remote/command"
        assert "secret-token" not in str(request.url)
        if body["op"] == "play":
            return httpx.Response(
                409,
                json={"ok": False, "op": "play", "error": "デッキ A に曲が載っていません"},
            )
        return httpx.Response(200, json={"ok": True, "op": body["op"], "stream": {"on": True, "id": "ABCD"}})

    def factory():
        return httpx.Client(transport=httpx.MockTransport(handler))

    code = main(
        ["--base", "http://127.0.0.1:8098/djtube", "--token", "secret-token", "play", "A"],
        client_factory=factory,
    )
    assert code == 1
    error = capsys.readouterr().err
    assert "デッキ A に曲が載っていません" in error
    assert "secret-token" not in error


def test_cli_stream_and_load_bodies(capsys):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = json.loads(request.content.decode() or "null")
        seen["path"] = request.url.path
        return httpx.Response(200, json={"ok": True, "op": seen["body"]["op"] if seen["body"] else "state"})

    def factory():
        return httpx.Client(transport=httpx.MockTransport(handler))

    args = [
        "--base",
        "http://127.0.0.1:8098/djtube",
        "--token",
        "secret-token",
    ]
    assert main([*args, "stream", "start"], client_factory=factory) == 0
    assert seen["body"] == {"op": "stream", "on": True}
    assert main([*args, "load", "B", "--video-url", f"https://youtu.be/{VIDEO}"], client_factory=factory) == 0
    assert seen["body"]["url"] == f"https://youtu.be/{VIDEO}"
    assert seen["body"]["deck"] == "B"
    assert main([*args, "load", "A", "--playlist", "夜", "--index", "1"], client_factory=factory) == 0
    assert seen["body"] == {"op": "load", "deck": "A", "playlist": "夜", "index": 1}
    assert main([*args, "crossfader", "0"], client_factory=factory) == 0
    assert seen["body"] == {"op": "crossfader", "value": 0.0}
    assert main([*args, "sync", "A", "off"], client_factory=factory) == 0
    assert seen["body"] == {"op": "sync", "deck": "A", "on": False}
    assert "secret-token" not in capsys.readouterr().out


def test_cli_refuses_a_missing_token_or_a_token_in_the_url(capsys, monkeypatch):
    monkeypatch.delenv("DJTUBE_REMOTE_TOKEN", raising=False)
    monkeypatch.delenv("DJTUBE_REMOTE_URL", raising=False)
    code = main(["--base", "http://127.0.0.1:8098/djtube", "state"])
    assert code == 2
    assert capsys.readouterr().err.strip() == "DJTUBE_REMOTE_TOKEN がありません"
    code = main(["--base", "http://127.0.0.1:8098/djtube?token=secret", "--token", "secret", "state"])
    assert code == 2
    assert "URL" in capsys.readouterr().err


def test_cli_command_bodies_from_the_parser():
    parser = build_parser()
    seek = parser.parse_args(["seek", "A", "3.5"])
    assert command_body(seek) == {"op": "seek", "deck": "A", "seconds": 3.5}
    eq = parser.parse_args(["eq", "B", "mid", "0.5"])
    assert command_body(eq) == {"op": "eq", "deck": "B", "band": "mid", "value": 0.5}
    with pytest.raises(RemoteClientError) as caught:
        command_body(parser.parse_args(["load", "A", VIDEO, "--playlist", "夜", "--index", "0"]))
    assert caught.value.message == "曲の指定は一つにしてください"
    fade = parser.parse_args(["crossfade", "8", "--curve", "linear"])
    assert command_body(fade) == {"op": "crossfade", "seconds": 8.0, "curve": "linear"}
    ramp = parser.parse_args(["ramp", "A", "lo", "0", "8"])
    assert command_body(ramp)["param"] == "lo"
    move = parser.parse_args(["transition", "B", "8", "--kill-low", "--no-sync"])
    assert command_body(move)["kill_low"] is True
    assert command_body(move)["sync"] is False
    later = parser.parse_args(["start-at", "B", "--watch", "A", "--remaining", "30"])
    assert command_body(later) == {"op": "start_at", "deck": "B", "watch": "A", "when": "remaining", "seconds": 30.0}
    assert command_body(parser.parse_args(["cancel"])) == {"op": "cancel"}
    assert command_body(parser.parse_args(["cancel", "--deck", "B"])) == {"op": "cancel", "deck": "B"}
    with pytest.raises(RemoteClientError):
        command_body(parser.parse_args(["cancel", "--id", "1", "--deck", "A"]))


def test_a_fallback_note_is_returned_with_the_ack():
    body = _accept_result(
        "start_at",
        {"ok": True, "detail": "拍が分からないので予約しませんでした", "state": {"token": "nope"}},
    )
    assert body["ok"] is True
    assert body["detail"] == "拍が分からないので予約しませんでした"
    assert body["state"] == {}


def test_convenience_commands_reject_a_mixed_schedule_and_accept_a_bar():
    parsed = parse_command({"op": "crossfade", "seconds": 8})
    assert parsed.args == {"seconds": 8.0, "curve": "equal-power"}
    assert "value" not in parsed.args
    assert parse_command({"op": "ramp", "deck": "A", "param": "lo", "value": 0, "seconds": 8}).args["param"] == "low"
    assert parse_command({"op": "transition", "deck": "B", "seconds": 4}).args["start"] is True
    assert parse_command({"op": "transition", "deck": "B", "seconds": 4, "kill_low": True}).args["kill_low"] is True
    assert parse_command({"op": "start_at", "deck": "B", "when": "bar"}).args == {
        "deck": "B",
        "watch": "A",
        "when": "bar",
    }
    assert parse_command({"op": "start_at", "deck": "A", "remaining": 0}).args["seconds"] == 0
    with pytest.raises(RemoteCommandError) as mixed:
        parse_command({"op": "start_at", "deck": "B", "when": "bar", "seconds": 10})
    assert mixed.value.message == "予約は残り時間か小節のどちらかです"
    with pytest.raises(RemoteCommandError) as curve:
        parse_command({"op": "crossfade", "seconds": 1, "curve": "scurve"})
    assert curve.value.message == "曲線は linear か equal-power です"
    with pytest.raises(RemoteCommandError):
        parse_command({"op": "ramp", "deck": "A", "param": "volume", "value": 0, "seconds": 0})


def test_cli_wait_polls_until_the_deck_is_close_or_the_transition_ends(capsys):
    polls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        polls["n"] += 1
        remaining = 40 if polls["n"] == 1 else 12
        transition = {"deck": "B"} if polls["n"] < 3 else None
        return httpx.Response(
            200,
            json={
                "ok": True,
                "op": "state",
                "state": {
                    "audio_running": True,
                    "decks": {
                        "A": {
                            "remaining": remaining,
                            "rate": 1,
                            "status": "ready",
                            "track": {"id": VIDEO, "title": "t"},
                        },
                        "B": {"remaining": 90, "rate": 1, "status": "ready", "track": {"id": VIDEO, "title": "t"}},
                    },
                    "transition": transition,
                },
            },
        )

    def factory():
        return httpx.Client(transport=httpx.MockTransport(handler))

    args = ["--base", "http://127.0.0.1:8098/djtube", "--token", "secret-token"]
    code = main(
        [*args, "wait", "--deck", "A", "--remaining", "30", "--timeout", "5", "--interval", "0"],
        client_factory=factory,
        sleeper=lambda _seconds: None,
    )
    assert code == 0
    assert polls["n"] == 2
    assert "secret-token" not in capsys.readouterr().out
    polls["n"] = 0
    code = main(
        [*args, "wait", "--transition", "--timeout", "0", "--interval", "0"],
        client_factory=factory,
        sleeper=lambda _seconds: None,
    )
    assert code == 1
    assert "待ち時間が過ぎました" in capsys.readouterr().err


def test_cli_wait_retries_then_reports_an_empty_deck_or_a_stopped_context(capsys):
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        if calls["n"] < 3:
            return httpx.Response(503, json={"ok": False, "error": "temporary"})
        return httpx.Response(
            200,
            json={
                "ok": True,
                "op": "state",
                "state": {
                    "audio_running": True,
                    "decks": {
                        "A": {
                            "remaining": 10,
                            "audible_remaining": 5,
                            "rate": 2,
                            "status": "ready",
                            "track": {"id": VIDEO, "title": "t"},
                        }
                    },
                    "transition": None,
                },
            },
        )

    def factory():
        return httpx.Client(transport=httpx.MockTransport(handler))

    args = ["--base", "http://127.0.0.1:8098/djtube", "--token", "secret-token"]
    code = main(
        [*args, "wait", "--deck", "A", "--remaining", "5", "--interval", "0"],
        client_factory=factory,
        sleeper=lambda _seconds: None,
    )
    assert code == 0
    assert calls["n"] == 3

    def empty(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "ok": True,
                "op": "state",
                "state": {"decks": {"A": {"track": None, "status": "empty", "remaining": None}}},
            },
        )

    code = main(
        [*args, "wait", "--deck", "A", "--remaining", "10", "--interval", "0"],
        client_factory=lambda: httpx.Client(transport=httpx.MockTransport(empty)),
        sleeper=lambda _seconds: None,
    )
    assert code == 1
    assert "デッキ A に曲が載っていません" in capsys.readouterr().err

    def stopped(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"ok": True, "op": "state", "state": {"audio_running": False, "transition": {"deck": "B"}}},
        )

    code = main(
        [*args, "wait", "--transition", "--interval", "0"],
        client_factory=lambda: httpx.Client(transport=httpx.MockTransport(stopped)),
        sleeper=lambda _seconds: None,
    )
    assert code == 1
    assert "音声が止まっている" in capsys.readouterr().err
