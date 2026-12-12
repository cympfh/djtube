"""A real uvicorn process, a WebSocket page, and a fake mixer.

The page answers the remote protocol. No copyrighted audio is loaded.
"""

from __future__ import annotations

import json
import socket
import threading
import time

import httpx
import uvicorn
from websockets.sync.client import connect

from djtube.app import create_app

VIDEO = "abcdefghijk"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _wait_until(predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("timed out")


def test_uvicorn_page_runs_a_fade_and_a_cancel():
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        _wait_until(lambda: server.started)
        seen = {"jobs": []}

        def page() -> None:
            try:
                with connect(f"ws://127.0.0.1:{port}/api/remote/ws", open_timeout=5) as ws:
                    hello = json.loads(ws.recv())
                    seen["token"] = hello["token"]
                    while True:
                        message = json.loads(ws.recv())
                        if message.get("type") != "command":
                            continue
                        args = message.get("args") or {}
                        op = message["op"]
                        if op == "cancel":
                            if args.get("id"):
                                seen["jobs"] = [job for job in seen["jobs"] if job["id"] != args["id"]]
                            elif args.get("deck"):
                                seen["jobs"] = [job for job in seen["jobs"] if job.get("deck") != args["deck"]]
                            else:
                                seen["jobs"] = []
                        elif op == "crossfade":
                            seen["jobs"].append({"id": "fade-1", "kind": "crossfade", "seconds": args["seconds"]})
                        elif op == "start_at":
                            seen["jobs"].append({"id": "when-1", "kind": "schedule", "deck": args["deck"]})
                        ws.send(
                            json.dumps(
                                {
                                    "type": "result",
                                    "rid": message["rid"],
                                    "ok": True,
                                    "state": {
                                        "audio_running": True,
                                        "ramps": [job for job in seen["jobs"] if job["kind"] == "crossfade"],
                                        "scheduled": [job for job in seen["jobs"] if job["kind"] == "schedule"],
                                        "transition": None,
                                        "decks": {
                                            "B": {
                                                "status": "ready",
                                                "track": {"id": VIDEO, "title": "tone"},
                                                "remaining": 40,
                                                "rate": 1,
                                            }
                                        },
                                    },
                                }
                            )
                        )
            except Exception:
                return

        page_thread = threading.Thread(target=page, daemon=True)
        page_thread.start()
        _wait_until(lambda: "token" in seen)
        headers = {"Authorization": f"Bearer {seen['token']}"}
        with httpx.Client(base_url=base, timeout=5) as client:
            started = client.post(
                "/api/remote/command",
                headers=headers,
                json={"op": "crossfade", "seconds": 4, "value": 1},
            )
            assert started.status_code == 200
            assert started.json()["state"]["ramps"][0]["id"] == "fade-1"
            waiting = client.post(
                "/api/remote/command",
                headers=headers,
                json={"op": "start_at", "deck": "B", "watch": "A", "when": "remaining", "seconds": 10},
            )
            assert waiting.status_code == 200
            assert waiting.json()["state"]["scheduled"][0]["deck"] == "B"
            cleared = client.post("/api/remote/command", headers=headers, json={"op": "cancel"})
            assert cleared.status_code == 200
            body = cleared.json()
            assert body["state"]["ramps"] == []
            assert body["state"]["scheduled"] == []
            assert seen["jobs"] == []
            gone = client.get("/api/remote/state", headers={"Authorization": "Bearer nope"})
            assert gone.status_code == 401
        page_thread.join(timeout=1)
    finally:
        server.should_exit = True
        thread.join(timeout=5)
