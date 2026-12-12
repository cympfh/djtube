"""Command-line client for a djtube page that has opted in to remote control.

The base URL and the token come from the environment or from flags. The token
is sent only in the Authorization header. It is not written to the URL.

    export DJTUBE_REMOTE_URL=http://127.0.0.1:8098/djtube
    export DJTUBE_REMOTE_TOKEN='(the token shown on the page)'
    uv run python -m djtube.remote state
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Any

import httpx

STATE_PATH = "/api/remote/state"
PLAYLISTS_PATH = "/api/remote/playlists"
COMMAND_PATH = "/api/remote/command"


class RemoteClientError(Exception):
    def __init__(self, message: str, code: int = 1):
        super().__init__(message)
        self.message = message
        self.code = code


def _scrub(value: object, depth: int = 0) -> object:
    if depth > 12:
        return None
    if isinstance(value, dict):
        return {key: _scrub(item, depth + 1) for key, item in value.items() if isinstance(key, str) and key != "token"}
    if isinstance(value, list):
        return [_scrub(item, depth + 1) for item in value[:20000]]
    if isinstance(value, str):
        return value[:4000]
    if isinstance(value, bool) or value is None or isinstance(value, int):
        return value
    if isinstance(value, float):
        return value
    return None


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="djtube.remote",
        description="Operate a djtube page that has remote control turned on.",
    )
    parser.add_argument(
        "--base",
        "--url",
        dest="base",
        default=os.environ.get("DJTUBE_REMOTE_URL", ""),
        help="Page origin plus /djtube. Defaults to DJTUBE_REMOTE_URL.",
    )
    parser.add_argument(
        "--token",
        default=os.environ.get("DJTUBE_REMOTE_TOKEN", ""),
        help="Session token. Defaults to DJTUBE_REMOTE_TOKEN. Prefer the environment.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    commands.add_parser("state", help="Print the mixer state.")
    commands.add_parser("playlists", help="List playlists and their tracks.")

    load = commands.add_parser("load", help="Load a track into a deck.")
    load.add_argument("deck", choices=("A", "B"))
    load.add_argument("video", nargs="?", default="")
    load.add_argument("--video-url", default="")
    load.add_argument("--playlist-id", default="")
    load.add_argument("--playlist", default="")
    load.add_argument("--index", type=int, default=None)

    for name, help_text in (
        ("play", "Start playback."),
        ("pause", "Pause. Leaves the playhead where it is."),
        ("cue", "Press the cue button."),
        ("stop", "Pause and return to the cue point."),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("deck", choices=("A", "B"))

    seek = commands.add_parser("seek", help="Move the playhead to a time in seconds.")
    seek.add_argument("deck", choices=("A", "B"))
    seek.add_argument("seconds", type=float)

    volume = commands.add_parser("volume", help="Set a deck volume from 0 to 1.")
    volume.add_argument("deck", choices=("A", "B"))
    volume.add_argument("value", type=float)

    rate = commands.add_parser("rate", help="Set a deck tempo from 0.50 to 2.00.")
    rate.add_argument("deck", choices=("A", "B"))
    rate.add_argument("value", type=float)

    eq = commands.add_parser("eq", help="Set one EQ band. 0.5 is 0 dB.")
    eq.add_argument("deck", choices=("A", "B"))
    eq.add_argument("band", choices=("hi", "high", "mid", "lo", "low"))
    eq.add_argument("value", type=float)

    sync = commands.add_parser("sync", help="Turn beat sync on or off.")
    sync.add_argument("deck", choices=("A", "B"))
    sync.add_argument("switch", choices=("on", "off"))

    crossfader = commands.add_parser("crossfader", help="Set the crossfader. 0 is A, 1 is B.")
    crossfader.add_argument("value", type=float)

    stream = commands.add_parser("stream", help="Start or stop the live stream.")
    stream.add_argument("action", choices=("start", "stop"))

    crossfade = commands.add_parser("crossfade", help="Move the crossfader over N seconds.")
    crossfade.add_argument("seconds", type=float)
    crossfade.add_argument("--value", type=float, default=None)
    crossfade.add_argument("--curve", choices=("linear", "equal-power"), default="equal-power")

    ramp = commands.add_parser("ramp", help="Move a volume or EQ band over N seconds.")
    ramp.add_argument("deck", choices=("A", "B"))
    ramp.add_argument("param", choices=("volume", "hi", "high", "mid", "lo", "low"))
    ramp.add_argument("value", type=float)
    ramp.add_argument("seconds", type=float)

    transition = commands.add_parser("transition", help="Start the next deck and crossfade to it.")
    transition.add_argument("deck", choices=("A", "B"))
    transition.add_argument("seconds", type=float)
    transition.add_argument("--curve", choices=("linear", "equal-power"), default="equal-power")
    transition.add_argument("--no-start", action="store_true")
    transition.add_argument("--no-sync", action="store_true")
    transition.add_argument("--kill-low", action="store_true")

    start_at = commands.add_parser("start-at", help="Start a deck at a remaining time or the next bar.")
    start_at.add_argument("deck", choices=("A", "B"))
    start_at.add_argument("--watch", choices=("A", "B"))
    start_at.add_argument("--remaining", type=float, default=None)
    start_at.add_argument("--bar", action="store_true")

    waiting = commands.add_parser("wait", help="Block until a deck's audible time left is short, or a transition ends.")
    waiting.add_argument("--deck", choices=("A", "B"))
    waiting.add_argument("--remaining", type=float, default=None)
    waiting.add_argument("--transition", action="store_true")
    waiting.add_argument("--timeout", type=float, default=3600)
    waiting.add_argument("--interval", type=float, default=0.25)

    cancel = commands.add_parser("cancel", help="Stop fades and scheduled starts.")
    cancel.add_argument("--id", default="")
    cancel.add_argument("--deck", choices=("A", "B"))
    return parser


def command_body(args: argparse.Namespace) -> dict[str, Any]:
    command = args.command
    if command in {"play", "pause", "cue", "stop"}:
        return {"op": command, "deck": args.deck}
    if command == "seek":
        return {"op": "seek", "deck": args.deck, "seconds": args.seconds}
    if command in {"volume", "rate"}:
        return {"op": command, "deck": args.deck, "value": args.value}
    if command == "eq":
        return {"op": "eq", "deck": args.deck, "band": args.band, "value": args.value}
    if command == "sync":
        return {"op": "sync", "deck": args.deck, "on": args.switch == "on"}
    if command == "crossfader":
        return {"op": "crossfader", "value": args.value}
    if command == "stream":
        return {"op": "stream", "on": args.action == "start"}
    if command == "crossfade":
        body: dict[str, Any] = {"op": "crossfade", "seconds": args.seconds, "curve": args.curve}
        if args.value is not None:
            body["value"] = args.value
        return body
    if command == "ramp":
        return {
            "op": "ramp",
            "deck": args.deck,
            "param": args.param,
            "value": args.value,
            "seconds": args.seconds,
        }
    if command == "transition":
        return {
            "op": "transition",
            "deck": args.deck,
            "seconds": args.seconds,
            "curve": args.curve,
            "start": not args.no_start,
            "sync": not args.no_sync,
            "kill_low": bool(args.kill_low),
        }
    if command == "start-at":
        return _start_at_body(args)
    if command == "cancel":
        body = {"op": "cancel"}
        if args.id and args.deck:
            raise RemoteClientError("取り消しは全体か、番号か、デッキのどれかです")
        if args.id:
            body["id"] = args.id
        elif args.deck:
            body["deck"] = args.deck
        return body
    if command == "load":
        return _load_body(args)
    raise RemoteClientError("その操作はありません")


def _start_at_body(args: argparse.Namespace) -> dict[str, Any]:
    if args.bar == (args.remaining is not None):
        raise RemoteClientError("予約は残り時間か小節のどちらかです")
    body: dict[str, Any] = {"op": "start_at", "deck": args.deck}
    if args.watch:
        body["watch"] = args.watch
    if args.bar:
        body["when"] = "bar"
        return body
    body["when"] = "remaining"
    body["seconds"] = args.remaining
    return body


def _load_body(args: argparse.Namespace) -> dict[str, Any]:
    body: dict[str, Any] = {"op": "load", "deck": args.deck}
    sources = 0
    if args.video:
        body["video"] = args.video
        sources += 1
    if args.video_url:
        body["url"] = args.video_url
        sources += 1
    if args.playlist_id:
        body["playlist_id"] = args.playlist_id
        sources += 1
    if args.playlist:
        body["playlist"] = args.playlist
        sources += 1
    if sources != 1:
        raise RemoteClientError("曲の指定は一つにしてください")
    if "playlist_id" in body or "playlist" in body:
        if args.index is None:
            raise RemoteClientError("プレイリストの曲番号が違います")
        body["index"] = args.index
    elif args.index is not None:
        raise RemoteClientError("曲の指定は一つにしてください")
    return body


def endpoint(base: str, command: str) -> str:
    root = base.strip().rstrip("/")
    if not root:
        raise RemoteClientError("DJTUBE_REMOTE_URL がありません", 2)
    if "token=" in root.lower():
        raise RemoteClientError("トークンは URL に載せません", 2)
    if command == "state":
        path = STATE_PATH
    elif command == "playlists":
        path = PLAYLISTS_PATH
    else:
        path = COMMAND_PATH
    return root + path


_TRANSIENT_HTTP = {502, 503, 504}
_WAIT_RETRIES = 4


def _audible_left(deck: dict[str, Any]) -> float | None:
    heard = deck.get("audible_remaining")
    if isinstance(heard, bool) or not isinstance(heard, (int, float)):
        remaining = deck.get("remaining")
        rate = deck.get("rate", 1)
        if isinstance(remaining, bool) or not isinstance(remaining, (int, float)):
            return None
        if isinstance(rate, bool) or not isinstance(rate, (int, float)) or rate <= 0:
            rate = 1
        return float(remaining) / float(rate)
    return float(heard)


def _wait_met(args: argparse.Namespace, body: object) -> bool:
    if not isinstance(body, dict) or body.get("ok") is not True:
        return False
    state = body.get("state")
    if not isinstance(state, dict):
        return False
    if args.transition:
        if state.get("audio_running") is False and state.get("transition") is not None:
            raise RemoteClientError("音声が止まっているので移行は進みません")
        return state.get("transition") is None
    decks = state.get("decks")
    deck = decks.get(args.deck) if isinstance(decks, dict) else None
    if not isinstance(deck, dict):
        raise RemoteClientError(f"デッキ {args.deck} に曲が載っていません")
    if deck.get("track") is None or deck.get("status") == "empty":
        raise RemoteClientError(f"デッキ {args.deck} に曲が載っていません")
    remaining = _audible_left(deck)
    if remaining is None:
        raise RemoteClientError(f"デッキ {args.deck} に曲が載っていません")
    return remaining <= args.remaining


def perform_wait(
    client: httpx.Client,
    base: str,
    token: str,
    args: argparse.Namespace,
    *,
    sleeper: Any = None,
    monotonic: Any = None,
) -> httpx.Response:
    if not token.strip():
        raise RemoteClientError("DJTUBE_REMOTE_TOKEN がありません", 2)
    wants_remaining = args.deck is not None or args.remaining is not None
    if args.transition == wants_remaining:
        raise RemoteClientError("待ち方を指定してください")
    if not args.transition and (args.deck is None or args.remaining is None):
        raise RemoteClientError("待ち方を指定してください")
    if not args.transition and (isinstance(args.remaining, bool) or args.remaining < 0):
        raise RemoteClientError("残り秒数は 0 以上です")
    if isinstance(args.timeout, bool) or args.timeout < 0:
        raise RemoteClientError("待ち時間が過ぎました")
    sleep = sleeper or time.sleep
    clock = monotonic or time.monotonic
    deadline = clock() + args.timeout
    interval = 0 if args.interval is None or args.interval < 0 else args.interval
    headers = {"authorization": f"Bearer {token.strip()}", "accept": "application/json"}
    url = endpoint(base, "state")
    last: httpx.Response | None = None
    failures = 0
    while True:
        try:
            last = client.get(url, headers=headers)
        except httpx.HTTPError:
            failures += 1
            if failures > _WAIT_RETRIES:
                raise RemoteClientError("サーバに接続できませんでした") from None
            sleep(interval * (2 ** (failures - 1)) if interval else 0.05 * (2 ** (failures - 1)))
            continue
        if last.status_code in _TRANSIENT_HTTP:
            failures += 1
            if failures > _WAIT_RETRIES:
                break
            sleep(interval * (2 ** (failures - 1)) if interval else 0.05 * (2 ** (failures - 1)))
            continue
        failures = 0
        try:
            body = last.json()
        except Exception:
            body = None
        if isinstance(body, dict) and body.get("ok") is True and _wait_met(args, body):
            return last
        if last.status_code == 401:
            return last
        if clock() >= deadline:
            raise RemoteClientError("待ち時間が過ぎました")
        sleep(interval)
    if last is None:
        raise RemoteClientError("サーバに接続できませんでした")
    return last


def perform(client: httpx.Client, base: str, token: str, args: argparse.Namespace) -> httpx.Response:
    if not token.strip():
        raise RemoteClientError("DJTUBE_REMOTE_TOKEN がありません", 2)
    url = endpoint(base, args.command)
    headers = {"authorization": f"Bearer {token.strip()}", "accept": "application/json"}
    if args.command == "state":
        return client.get(url, headers=headers)
    if args.command == "playlists":
        return client.get(url, headers=headers)
    return client.post(url, headers=headers, json=command_body(args))


def emit(response: httpx.Response) -> int:
    try:
        body = response.json()
    except Exception:
        print("ページの応答を読めませんでした", file=sys.stderr)
        return 1
    cleaned = _scrub(body)
    text = json.dumps(cleaned, ensure_ascii=False, indent=2)
    if response.status_code == 200 and isinstance(body, dict) and body.get("ok") is True:
        print(text)
        return 0
    error = "操作できませんでした"
    if isinstance(body, dict):
        raw = body.get("error") or body.get("detail")
        if isinstance(raw, str) and raw.strip():
            error = raw.strip()
    print(error, file=sys.stderr)
    print(text, file=sys.stderr)
    return 1


def main(
    argv: list[str] | None = None,
    *,
    client_factory: Any = None,
    sleeper: Any = None,
    monotonic: Any = None,
) -> int:
    parser = build_parser()
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        code = exc.code
        if code is None or code == 0:
            return 0
        return int(code)
    try:
        factory = client_factory or (lambda: httpx.Client(timeout=30.0, follow_redirects=False))
        with factory() as client:
            if args.command == "wait":
                response = perform_wait(client, args.base, args.token, args, sleeper=sleeper, monotonic=monotonic)
            else:
                response = perform(client, args.base, args.token, args)
    except RemoteClientError as exc:
        print(exc.message, file=sys.stderr)
        return exc.code
    except httpx.HTTPError:
        print("サーバに接続できませんでした", file=sys.stderr)
        return 1
    return emit(response)


if __name__ == "__main__":
    raise SystemExit(main())
