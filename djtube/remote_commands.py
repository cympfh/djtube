"""Remote command shapes.

The hub forwards a command after ``parse_command`` accepts it. It does not
know what the command does. A later operation (a timed crossfade, a
beat-aligned load) is a new ``CommandSpec`` registered here and a browser
handler of the same name. The spec's ``timeout`` is how long the hub waits
for that handler. Timeouts stay at or under ``MAX_TIMEOUT`` seconds.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from typing import Any

from djtube.ids import is_video_id, video_id_from_query
from djtube.playlists import NAME_MAX, TRACK_MAX, normalize_name

DEFAULT_TIMEOUT = 15.0
LOAD_TIMEOUT = 25.0
MAX_TIMEOUT = 120.0
SEEK_MAX_SECONDS = 48 * 60 * 60
_NAME = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_PLAYLIST_ID = re.compile(r"^[0-9a-f]{32}$")
_EQ_BANDS = {
    "hi": "high",
    "high": "high",
    "mid": "mid",
    "lo": "low",
    "low": "low",
}


class RemoteCommandError(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class RemoteCommand:
    def __init__(self, op: str, args: dict[str, Any], timeout: float):
        self.op = op
        self.args = args
        self.timeout = timeout


class CommandSpec:
    def __init__(
        self,
        name: str,
        normalize: Callable[[dict[str, Any]], dict[str, Any]],
        timeout: float = DEFAULT_TIMEOUT,
    ):
        self.name = name
        self.normalize = normalize
        self.timeout = timeout


def _finite(value: object, message: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RemoteCommandError(message)
    number = float(value)
    if not math.isfinite(number):
        raise RemoteCommandError(message)
    return number


def _unit(value: object, message: str) -> float:
    number = _finite(value, message)
    if number < 0 or number > 1:
        raise RemoteCommandError(message)
    return number


def _deck(payload: dict[str, Any]) -> str:
    deck = payload.get("deck")
    if deck not in ("A", "B"):
        raise RemoteCommandError("デッキは A か B です")
    return str(deck)


def _normalize_empty(payload: dict[str, Any]) -> dict[str, Any]:
    del payload
    return {}


def _normalize_deck(payload: dict[str, Any]) -> dict[str, Any]:
    return {"deck": _deck(payload)}


def _normalize_seek(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    if "seconds" not in payload:
        raise RemoteCommandError("秒数を指定してください")
    seconds = _finite(payload.get("seconds"), "秒数を指定してください")
    if seconds < 0:
        raise RemoteCommandError("秒数を指定してください")
    if seconds > SEEK_MAX_SECONDS:
        raise RemoteCommandError("秒数が大きすぎます")
    return {"deck": deck, "seconds": seconds}


def _normalize_volume(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    if "value" not in payload:
        raise RemoteCommandError("音量は 0 から 1 です")
    return {"deck": deck, "value": _unit(payload.get("value"), "音量は 0 から 1 です")}


def _normalize_rate(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    if "value" not in payload:
        raise RemoteCommandError("テンポは 0.50 から 2.00 です")
    rate = _finite(payload.get("value"), "テンポは 0.50 から 2.00 です")
    if rate < 0.5 or rate > 2:
        raise RemoteCommandError("テンポは 0.50 から 2.00 です")
    return {"deck": deck, "value": rate}


def _normalize_eq(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    band = payload.get("band")
    if not isinstance(band, str) or band not in _EQ_BANDS:
        raise RemoteCommandError("イコライザーのバンドは hi、mid、lo です")
    if "value" not in payload:
        raise RemoteCommandError("イコライザーは 0 から 1 です")
    value = _unit(payload.get("value"), "イコライザーは 0 から 1 です")
    return {"deck": deck, "band": _EQ_BANDS[band], "value": value}


def _normalize_sync(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    if not isinstance(payload.get("on"), bool):
        raise RemoteCommandError("同期は on か off です")
    return {"deck": deck, "on": payload["on"]}


def _normalize_crossfader(payload: dict[str, Any]) -> dict[str, Any]:
    has_value = "value" in payload
    has_position = "position" in payload
    if has_value and has_position:
        raise RemoteCommandError("クロスフェーダーの指定は一つにしてください")
    if not has_value and not has_position:
        raise RemoteCommandError("クロスフェーダーは 0 から 1 です")
    raw = payload.get("value") if has_value else payload.get("position")
    return {"value": _unit(raw, "クロスフェーダーは 0 から 1 です")}


def _normalize_stream(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload.get("on"), bool):
        raise RemoteCommandError("配信は on か off です")
    return {"on": payload["on"]}


_DURATION = "秒数は 0 より大きく 600 以下です"
_THRESHOLD = "残り秒数は 0 以上 600 以下です"
_RAMP_PARAMS = {
    "volume": "volume",
    "hi": "high",
    "high": "high",
    "mid": "mid",
    "lo": "low",
    "low": "low",
}


def _span(value: object, message: str, *, allow_zero: bool) -> float:
    number = _finite(value, message)
    if number < 0 or number > 600 or (number == 0 and not allow_zero):
        raise RemoteCommandError(message)
    return number


def _curve(payload: dict[str, Any]) -> str:
    if "curve" not in payload or payload.get("curve") in (None, ""):
        return "equal-power"
    curve = payload.get("curve")
    if curve not in ("linear", "equal-power"):
        raise RemoteCommandError("曲線は linear か equal-power です")
    return str(curve)


def _flag(payload: dict[str, Any], name: str, default: bool, message: str) -> bool:
    if name not in payload or payload.get(name) is None:
        return default
    if not isinstance(payload.get(name), bool):
        raise RemoteCommandError(message)
    return bool(payload[name])


def _normalize_crossfade(payload: dict[str, Any]) -> dict[str, Any]:
    if "seconds" not in payload:
        raise RemoteCommandError(_DURATION)
    args: dict[str, Any] = {
        "seconds": _span(payload.get("seconds"), _DURATION, allow_zero=False),
        "curve": _curve(payload),
    }
    has_value = "value" in payload
    has_position = "position" in payload
    if has_value and has_position:
        raise RemoteCommandError("クロスフェーダーの指定は一つにしてください")
    if has_value or has_position:
        raw = payload.get("value") if has_value else payload.get("position")
        args["value"] = _unit(raw, "クロスフェーダーは 0 から 1 です")
    return args


def _normalize_ramp(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    param = payload.get("param")
    if not isinstance(param, str) or param not in _RAMP_PARAMS:
        raise RemoteCommandError("音量か hi、mid、lo を指定してください")
    if "value" not in payload:
        raise RemoteCommandError("値は 0 から 1 です")
    if "seconds" not in payload:
        raise RemoteCommandError(_DURATION)
    return {
        "deck": deck,
        "param": _RAMP_PARAMS[param],
        "value": _unit(payload.get("value"), "値は 0 から 1 です"),
        "seconds": _span(payload.get("seconds"), _DURATION, allow_zero=False),
    }


def _normalize_transition(payload: dict[str, Any]) -> dict[str, Any]:
    if "seconds" not in payload:
        raise RemoteCommandError(_DURATION)
    return {
        "deck": _deck(payload),
        "seconds": _span(payload.get("seconds"), _DURATION, allow_zero=False),
        "curve": _curve(payload),
        "start": _flag(payload, "start", True, "開始は true か false です"),
        "sync": _flag(payload, "sync", True, "同期は true か false です"),
        "kill_low": _flag(payload, "kill_low", False, "低音のカットは true か false です"),
    }


def _watch(payload: dict[str, Any], deck: str) -> str:
    if "watch" not in payload or payload.get("watch") is None:
        return "B" if deck == "A" else "A"
    watch = payload.get("watch")
    if watch not in ("A", "B"):
        raise RemoteCommandError("見るデッキは A か B です")
    if watch == deck:
        raise RemoteCommandError("見るデッキは動かすデッキと別です")
    return str(watch)


def _normalize_cancel(payload: dict[str, Any]) -> dict[str, Any]:
    has_id = "id" in payload and payload.get("id") not in (None, "")
    has_deck = "deck" in payload and payload.get("deck") not in (None, "")
    if has_id and has_deck:
        raise RemoteCommandError("取り消しは全体か、番号か、デッキのどれかです")
    if has_id:
        if not isinstance(payload.get("id"), str):
            raise RemoteCommandError("操作の番号が違います")
        return {"id": payload["id"]}
    if has_deck:
        return {"deck": _deck(payload)}
    return {}


def _normalize_start_at(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    bar = payload.get("when") == "bar" or payload.get("bar") is True
    has_remaining = "seconds" in payload or "remaining" in payload
    if payload.get("bar") not in (None, True, False) and payload.get("when") != "bar":
        raise RemoteCommandError("予約は残り時間か小節のどちらかです")
    if bar and has_remaining:
        raise RemoteCommandError("予約は残り時間か小節のどちらかです")
    if not bar and not has_remaining:
        raise RemoteCommandError("予約は残り時間か小節のどちらかです")
    watch = _watch(payload, deck)
    if bar:
        return {"deck": deck, "watch": watch, "when": "bar"}
    raw = payload.get("seconds") if "seconds" in payload else payload.get("remaining")
    return {
        "deck": deck,
        "watch": watch,
        "when": "remaining",
        "seconds": _span(raw, _THRESHOLD, allow_zero=True),
    }


def _video_source(video: object, url: object) -> str:
    from_video = None
    if video is not None:
        if not isinstance(video, str) or not is_video_id(video):
            raise RemoteCommandError("動画 ID が違います")
        from_video = video
    from_url = None
    if url is not None:
        if not isinstance(url, str) or len(url) > 2000:
            raise RemoteCommandError("動画の URL を読めませんでした")
        from_url = video_id_from_query(url.strip())
        if from_url is None:
            raise RemoteCommandError("動画の URL を読めませんでした")
    if from_video and from_url and from_video != from_url:
        raise RemoteCommandError("曲の指定は一つにしてください")
    resolved = from_video or from_url
    if resolved is None:
        raise RemoteCommandError("曲を指定してください")
    return resolved


def _playlist_name(value: object) -> str:
    if not isinstance(value, str) or len(value) > 200:
        raise RemoteCommandError("プレイリストの指定が違います")
    if len(value.strip()) > NAME_MAX:
        raise RemoteCommandError("プレイリストの指定が違います")
    cleaned = normalize_name(value)
    if not cleaned:
        raise RemoteCommandError("プレイリストの指定が違います")
    return cleaned


def _normalize_load(payload: dict[str, Any]) -> dict[str, Any]:
    deck = _deck(payload)
    has_video = "video" in payload or "url" in payload
    has_id = "playlist_id" in payload
    has_name = "playlist" in payload
    has_playlist = has_id or has_name
    if has_video and has_playlist:
        raise RemoteCommandError("曲の指定は一つにしてください")
    if has_id and has_name:
        raise RemoteCommandError("曲の指定は一つにしてください")
    if not has_video and not has_playlist:
        raise RemoteCommandError("曲を指定してください")
    if has_video:
        if "index" in payload:
            raise RemoteCommandError("曲の指定は一つにしてください")
        video = _video_source(
            payload.get("video") if "video" in payload else None, payload.get("url") if "url" in payload else None
        )
        return {"deck": deck, "video": video}
    if "index" not in payload or isinstance(payload.get("index"), bool) or not isinstance(payload.get("index"), int):
        raise RemoteCommandError("プレイリストの曲番号が違います")
    index = payload["index"]
    if index < 0 or index >= TRACK_MAX:
        raise RemoteCommandError("プレイリストの曲番号が違います")
    if has_id:
        playlist_id = payload.get("playlist_id")
        if not isinstance(playlist_id, str) or _PLAYLIST_ID.fullmatch(playlist_id) is None:
            raise RemoteCommandError("プレイリストの指定が違います")
        return {"deck": deck, "playlist_id": playlist_id, "index": index}
    return {"deck": deck, "playlist": _playlist_name(payload.get("playlist")), "index": index}


def _spec(
    name: str, normalize: Callable[[dict[str, Any]], dict[str, Any]], timeout: float = DEFAULT_TIMEOUT
) -> CommandSpec:
    return CommandSpec(name, normalize, timeout)


COMMANDS: dict[str, CommandSpec] = {
    "state": _spec("state", _normalize_empty),
    "playlists": _spec("playlists", _normalize_empty),
    "load": _spec("load", _normalize_load, LOAD_TIMEOUT),
    "play": _spec("play", _normalize_deck),
    "pause": _spec("pause", _normalize_deck),
    "cue": _spec("cue", _normalize_deck),
    "stop": _spec("stop", _normalize_deck),
    "seek": _spec("seek", _normalize_seek),
    "volume": _spec("volume", _normalize_volume),
    "rate": _spec("rate", _normalize_rate),
    "eq": _spec("eq", _normalize_eq),
    "sync": _spec("sync", _normalize_sync),
    "crossfader": _spec("crossfader", _normalize_crossfader),
    "stream": _spec("stream", _normalize_stream),
    "crossfade": _spec("crossfade", _normalize_crossfade),
    "ramp": _spec("ramp", _normalize_ramp),
    "transition": _spec("transition", _normalize_transition),
    "start_at": _spec("start_at", _normalize_start_at),
    "cancel": _spec("cancel", _normalize_cancel),
}
BUILTIN_COMMANDS = frozenset(COMMANDS)


def register_command(spec: CommandSpec) -> None:
    """Add an operation the hub will forward. The browser needs a handler of the same name."""

    if not isinstance(spec, CommandSpec):
        raise TypeError("spec")
    if not isinstance(spec.name, str) or _NAME.fullmatch(spec.name) is None:
        raise ValueError("name")
    if spec.name in COMMANDS:
        raise ValueError(spec.name)
    if isinstance(spec.timeout, bool) or not isinstance(spec.timeout, (int, float)):
        raise ValueError("timeout")
    if not math.isfinite(spec.timeout) or spec.timeout <= 0 or spec.timeout > MAX_TIMEOUT:
        raise ValueError("timeout")
    if not callable(spec.normalize):
        raise TypeError("normalize")
    COMMANDS[spec.name] = spec


def unregister_command(name: str) -> None:
    if name in BUILTIN_COMMANDS or name not in COMMANDS:
        raise ValueError(name)
    del COMMANDS[name]


def parse_command(payload: object) -> RemoteCommand:
    if not isinstance(payload, dict):
        raise RemoteCommandError("操作を読めませんでした")
    op = payload.get("op")
    if not isinstance(op, str) or not op:
        raise RemoteCommandError("操作を指定してください")
    spec = COMMANDS.get(op)
    if spec is None:
        raise RemoteCommandError("その操作はありません")
    args = spec.normalize(payload)
    if not isinstance(args, dict):
        raise RemoteCommandError("その操作はありません")
    return RemoteCommand(op, args, float(spec.timeout))
