from __future__ import annotations

import logging
import sys
import types
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from djtube.app import create_app
from djtube.audio import (
    AudioError,
    AudioExpired,
    AudioSource,
    clear_audio_cache,
    content_type_for,
    host_allowed,
    open_audio,
    open_upstream,
    resolve_audio,
    select_audio_format,
)
from djtube.ids import watch_url

VIDEO_ID = "abcdefghijk"
MEDIA = "https://rr1---sn-example.googlevideo.com/videoplayback?id=1"


def _fmt(ext="m4a", abr=128, url=MEDIA, protocol="https", acodec="mp4a.40.2", **extra):
    fmt = {
        "url": url,
        "ext": ext,
        "protocol": protocol,
        "vcodec": "none",
        "acodec": acodec,
        "abr": abr,
    }
    fmt.update(extra)
    return fmt


def test_select_audio_format_prefers_progressive_m4a():
    info = {
        "formats": [
            _fmt("webm", 160, acodec="opus"),
            _fmt("m4a", 128),
            _fmt("m4a", 256, fragments=[{"url": MEDIA}]),
            _fmt("m4a", 999, url="https://evil.example/audio"),
            _fmt("mp4", 999, protocol="m3u8_native"),
            _fmt("m4a", 64, vcodec="avc1"),
        ]
    }
    chosen = select_audio_format(info)
    assert chosen["ext"] == "m4a"
    assert chosen["abr"] == 128
    assert content_type_for(chosen) == "audio/mp4"
    assert select_audio_format({"formats": []}) is None
    assert host_allowed(MEDIA) is True
    assert host_allowed("http://rr1.googlevideo.com/a") is False
    assert host_allowed("https://user:pass@rr1.googlevideo.com/a") is False
    assert host_allowed("https://evil.example/a") is False


def test_resolve_audio_caches_and_rejects_other_hosts():
    clear_audio_cache()
    calls = []

    def extract(video_id):
        calls.append(video_id)
        assert video_id == VIDEO_ID
        return {"formats": [_fmt()], "http_headers": {"User-Agent": "djtube-test"}}

    source = resolve_audio(VIDEO_ID, extract=extract)
    assert source.url == MEDIA
    assert source.content_type == "audio/mp4"
    assert source.headers["User-Agent"] == "djtube-test"
    assert watch_url(VIDEO_ID).startswith("https://www.youtube.com/watch?v=")
    again = resolve_audio(VIDEO_ID, extract=extract)
    assert again.url == source.url
    assert calls == [VIDEO_ID]

    def foreign(_video_id):
        return {"formats": [_fmt(url="https://evil.example/secret-audio")]}

    clear_audio_cache()
    with pytest.raises(AudioError) as caught:
        resolve_audio("zzzzzzzzzzz", extract=foreign)
    assert caught.value.status == 502
    assert "evil.example" not in str(caught.value)

    with pytest.raises(AudioError) as missing:
        resolve_audio("short", extract=extract)
    assert missing.value.status == 404


def test_resolved_audio_is_reused_at_exactly_one_hour():
    clear_audio_cache()
    calls = []

    def extract(video_id):
        calls.append(video_id)
        return {"formats": [_fmt(url=f"{MEDIA}&n={len(calls)}")]}

    now = 10_000.0
    first = resolve_audio(VIDEO_ID, extract=extract, now=now)
    assert first.url == f"{MEDIA}&n=1"

    held = resolve_audio(VIDEO_ID, extract=extract, now=now + 3600)
    assert held.url == first.url
    assert calls == [VIDEO_ID]

    fresh = resolve_audio(VIDEO_ID, extract=extract, now=now + 3600 + 1)
    assert fresh.url == f"{MEDIA}&n=2"
    assert calls == [VIDEO_ID, VIDEO_ID]


def test_open_audio_retries_when_the_media_url_expires(tmp_path, monkeypatch):
    monkeypatch.setenv("DJTUBE_AUDIO_CACHE_DIR", str(tmp_path))
    clear_audio_cache()
    calls = {"n": 0}

    def resolve(_video_id):
        calls["n"] += 1
        return AudioSource(url=f"{MEDIA}&n={calls['n']}", content_type="audio/mp4", headers={})

    def download(destination, source):
        if calls["n"] == 1:
            destination.write_bytes(b"partial")
            raise AudioExpired("音源を取得できませんでした")
        destination.write_bytes(b"0123456789")

    monkeypatch.setattr("djtube.audio.resolve_audio", resolve)
    opened = open_audio(VIDEO_ID, "bytes=0-1", download=download)
    assert opened.status_code == 206
    assert b"".join(opened.iter_bytes()) == b"01"
    assert calls["n"] == 2
    assert (tmp_path / f"{VIDEO_ID}.m4a").read_bytes() == b"0123456789"
    assert not (tmp_path / f".{VIDEO_ID}.m4a.partial").exists()


def test_audio_route_proxies_bytes_and_hides_the_upstream(monkeypatch):
    class Fake:
        status_code = 206

        def response_headers(self):
            return {
                "Content-Type": "audio/mp4",
                "Content-Range": "bytes 0-3/9",
                "Content-Length": "4",
                "Accept-Ranges": "bytes",
            }

        def iter_bytes(self):
            yield b"test"

    seen = {}

    def fake_open(video_id, range_header):
        seen["id"] = video_id
        seen["range"] = range_header
        return Fake()

    monkeypatch.setattr("djtube.app.open_audio", fake_open)
    client = TestClient(create_app())
    response = client.get(f"/djtube/api/audio/{VIDEO_ID}", headers={"Range": "bytes=0-3"})
    assert response.status_code == 206
    assert response.content == b"test"
    assert response.headers["content-type"] == "audio/mp4"
    assert seen == {"id": VIDEO_ID, "range": "bytes=0-3"}
    assert "googlevideo" not in response.text

    missing = client.get("/api/audio/not-an-id")
    assert missing.status_code == 404
    assert "googlevideo" not in missing.text


SIGNED = MEDIA + "&sig=supersecret&lsig=aaa"
YTDLP_TEXT = (
    "ERROR: [youtube] abcdefghijk: Sign in to confirm you're not a bot. "
    "HTTP Error 403: Forbidden "
    f"{SIGNED} "
    "Cookie: VISITOR_INFO1_LIVE=secretcookie "
    "AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
)


class _Resp:
    def __init__(self, status_code, headers=None):
        self.status_code = status_code
        self.headers = headers or {}

    def close(self):
        return None


@pytest.fixture
def audio_logs():
    records = []

    class Capture(logging.Handler):
        def emit(self, record):
            records.append(record.getMessage())

    handler = Capture()
    handler.setLevel(logging.INFO)
    logger = logging.getLogger("djtube.audio")
    logger.addHandler(handler)
    try:
        yield records
    finally:
        logger.removeHandler(handler)


def _text(records) -> str:
    return "\n".join(records)


def _install_ytdlp(monkeypatch, extract_info):
    class FakeYDL:
        def __init__(self, options):
            self.options = options

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def extract_info(self, url, download=False):
            return extract_info(self, url, download)

    monkeypatch.setitem(sys.modules, "yt_dlp", types.SimpleNamespace(YoutubeDL=FakeYDL))


def test_playback_error_text_stays_on_screen():
    root = Path(__file__).resolve().parents[1]
    actions = (root / "djtube" / "static" / "actions.js").read_text(encoding="utf-8")
    app = (root / "djtube" / "static" / "app.js").read_text(encoding="utf-8")
    assert 'SOURCE_UNAVAILABLE = "音源を再生できませんでした"' in actions
    assert "deckState.error = SOURCE_UNAVAILABLE" in app
    assert "play.disabled = sourcePlaybackBlocked(deckState)" in app


def test_audio_source_does_not_rewrite_log_text():
    source = (Path(__file__).resolve().parents[1] / "djtube" / "audio.py").read_text(encoding="utf-8")
    assert "_signal_labels" not in source
    assert "_redact" not in source
    assert "_YtdlpCapture" not in source
    assert "Bot判定" not in source
    assert "同意画面" not in source


def test_audio_logger_reaches_stderr():
    logger = logging.getLogger("djtube.audio")
    assert logger.level <= logging.INFO
    assert logger.propagate is False
    assert any(handler.name == "djtube-audio" for handler in logger.handlers)


def test_ytdlp_failure_logs_the_message_as_it_is(monkeypatch, audio_logs):
    clear_audio_cache()

    def extract_info(ydl, url, download):
        assert download is False
        assert url == watch_url(VIDEO_ID)
        assert ydl.options["quiet"] is True
        assert ydl.options["skip_download"] is True
        assert "logger" not in ydl.options
        raise RuntimeError(YTDLP_TEXT)

    _install_ytdlp(monkeypatch, extract_info)
    with pytest.raises(AudioError) as caught:
        resolve_audio(VIDEO_ID)
    assert str(caught.value) == "音源を取得できませんでした"
    assert caught.value.status == 502
    text = _text(audio_logs)
    assert f"video={VIDEO_ID} path=ytdlp failure {YTDLP_TEXT}" in text
    assert "Bot判定" not in text
    assert "同意画面" not in text
    assert "signals=" not in text


def test_ytdlp_success_logs_path_and_cache(monkeypatch, audio_logs):
    clear_audio_cache()
    calls = {"n": 0}

    def extract_info(ydl, url, download):
        calls["n"] += 1
        assert "logger" not in ydl.options
        return {"formats": [_fmt(format_id="140", url=SIGNED)], "http_headers": {"User-Agent": "djtube-test"}}

    _install_ytdlp(monkeypatch, extract_info)
    source = resolve_audio(VIDEO_ID)
    assert source.url == SIGNED
    assert source.headers["User-Agent"] == "djtube-test"
    again = resolve_audio(VIDEO_ID)
    assert again.url == source.url
    assert calls["n"] == 1
    text = _text(audio_logs)
    assert f"video={VIDEO_ID} path=ytdlp success client=- format=140" in text
    assert SIGNED not in text
    assert "sig=" not in text
    assert f"video={VIDEO_ID} path=cache success" in text


def test_upstream_403_drops_the_cached_url(tmp_path, monkeypatch):
    monkeypatch.setenv("DJTUBE_AUDIO_CACHE_DIR", str(tmp_path))
    clear_audio_cache()
    calls = {"n": 0}

    def extract_info(ydl, url, download):
        calls["n"] += 1
        return {"formats": [_fmt(url=f"{SIGNED}&n={calls['n']}", format_id="140")]}

    def download(destination, _source):
        destination.write_bytes(b"partial")
        raise AudioExpired("音源を取得できませんでした")

    _install_ytdlp(monkeypatch, extract_info)
    with pytest.raises(AudioError):
        open_audio(VIDEO_ID, None, download=download)
    failed = calls["n"]
    assert failed == 2
    assert not (tmp_path / f"{VIDEO_ID}.m4a").exists()
    assert not (tmp_path / f".{VIDEO_ID}.m4a.partial").exists()
    resolve_audio(VIDEO_ID)
    assert calls["n"] == failed + 1


def test_file_cache_hit_skips_youtube(tmp_path, monkeypatch, audio_logs):
    monkeypatch.setenv("DJTUBE_AUDIO_CACHE_DIR", str(tmp_path))
    clear_audio_cache()
    calls = {"download": 0}

    def extract_info(ydl, url, download):
        calls["extract"] = calls.get("extract", 0) + 1
        return {"formats": [_fmt(url=SIGNED, format_id="140")]}

    def download(destination, source):
        calls["download"] += 1
        assert source.url == SIGNED
        destination.write_bytes(b"0123456789")

    _install_ytdlp(monkeypatch, extract_info)
    first = open_audio(VIDEO_ID, None, download=download)
    assert first.status_code == 200
    assert first.response_headers()["Accept-Ranges"] == "bytes"
    assert first.response_headers()["Content-Type"] == "audio/mp4"
    assert "Content-Range" not in first.response_headers()
    assert b"".join(first.iter_bytes()) == b"0123456789"
    second = open_audio(VIDEO_ID, "bytes=2-5", download=download)
    assert second.status_code == 206
    headers = second.response_headers()
    assert headers["Content-Range"] == "bytes 2-5/10"
    assert headers["Content-Length"] == "4"
    assert headers["Accept-Ranges"] == "bytes"
    assert b"".join(second.iter_bytes()) == b"2345"
    assert calls == {"extract": 1, "download": 1}
    text = _text(audio_logs)
    assert f"video={VIDEO_ID} path=file miss" in text
    assert f"video={VIDEO_ID} path=file hit" in text
    assert SIGNED not in text
    assert "sig=" not in text

    client = TestClient(create_app())
    response = client.get(f"/api/audio/{VIDEO_ID}", headers={"Range": "bytes=0-3"})
    assert response.status_code == 206
    assert response.content == b"0123"
    assert response.headers["content-range"] == "bytes 0-3/10"
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["content-type"].startswith("audio/mp4")
    assert SIGNED not in response.text
    assert calls["download"] == 1


def test_failed_download_does_not_look_complete(tmp_path, monkeypatch):
    monkeypatch.setenv("DJTUBE_AUDIO_CACHE_DIR", str(tmp_path))
    clear_audio_cache()

    def extract_info(ydl, url, download):
        return {"formats": [_fmt(format_id="140")]}

    def download(destination, _source):
        destination.write_bytes(b"partial")
        raise AudioError("音源を取得できませんでした")

    _install_ytdlp(monkeypatch, extract_info)
    with pytest.raises(AudioError):
        open_audio(VIDEO_ID, None, download=download)
    assert list(tmp_path.iterdir()) == []


def test_ytdlp_downloader_writes_generated_bytes(tmp_path):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from djtube.audio import _download_format

    body = b"generated-audio-bytes"

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "audio/mp4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    destination = tmp_path / ".abcdefghijk.m4a.partial"
    try:
        source = AudioSource(
            url=f"http://127.0.0.1:{server.server_address[1]}/audio",
            content_type="audio/mp4",
            headers={},
        )
        _download_format(destination, source)
        assert destination.read_bytes() == body
    finally:
        server.shutdown()


def test_unsatisfiable_range_is_416(tmp_path, monkeypatch):
    monkeypatch.setenv("DJTUBE_AUDIO_CACHE_DIR", str(tmp_path))
    (tmp_path / f"{VIDEO_ID}.m4a").write_bytes(b"0123456789")
    opened = open_audio(VIDEO_ID, "bytes=20-30")
    assert opened.status_code == 416
    assert opened.response_headers()["Content-Range"] == "bytes */10"
    assert b"".join(opened.iter_bytes()) == b""


def test_upstream_logs_redirect_and_transport_text(monkeypatch, audio_logs):
    source = AudioSource(url=SIGNED, content_type="audio/mp4", headers={})

    def reject(client, url, headers):
        return _Resp(302, {"location": "https://evil.example/secret-audio?sig=supersecret"})

    monkeypatch.setattr("djtube.audio._send", reject)
    with pytest.raises(AudioError) as rejected:
        open_upstream(source, None, VIDEO_ID)
    assert str(rejected.value) == "音源を取得できませんでした"
    assert f"video={VIDEO_ID} path=upstream failure 302" in _text(audio_logs)

    audio_logs.clear()

    def follow(client, url, headers):
        if url == SIGNED:
            return _Resp(302, {"location": SIGNED + "&redirect=1"})
        return _Resp(206)

    monkeypatch.setattr("djtube.audio._send", follow)
    opened = open_upstream(source, "bytes=0-1", VIDEO_ID)
    opened.close()
    assert f"video={VIDEO_ID} path=upstream success 206" in _text(audio_logs)

    audio_logs.clear()

    def boom(client, url, headers):
        raise httpx.TransportError(f"failed {url}")

    monkeypatch.setattr("djtube.audio._send", boom)
    with pytest.raises(AudioError) as failed:
        open_upstream(source, None, VIDEO_ID)
    assert str(failed.value) == "音源を取得できませんでした"
    assert f"failed {SIGNED}" in _text(audio_logs)
    assert "path=upstream failure" in _text(audio_logs)


def test_audio_route_reports_resolve_failure(monkeypatch):
    def fake_open(_video_id, _range_header):
        raise AudioError("音源を取得できませんでした")

    monkeypatch.setattr("djtube.app.open_audio", fake_open)
    client = TestClient(create_app())
    response = client.get(f"/api/audio/{VIDEO_ID}")
    assert response.status_code == 502
    assert response.json()["detail"] == "音源を取得できませんでした"
