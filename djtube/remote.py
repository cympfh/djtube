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
    if command == "load":
        return _load_body(args)
    raise RemoteClientError("その操作はありません")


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


def main(argv: list[str] | None = None, *, client_factory: Any = None) -> int:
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
