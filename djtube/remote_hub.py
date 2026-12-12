"""Relay remote-control commands to the browser page that opted in.

The page opens ``/api/remote/ws``. The first text frame is the session id and
the secret token. The token is not put on the URL, and it is not kept after
that frame is sent. Callers present it in the ``Authorization: Bearer`` header.
A command is checked by ``parse_command`` and then forwarded. The hub waits
for the page to run it and return one result. Adding an operation does not
change this relay.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import math
import secrets
import time
from typing import Any

from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import JSONResponse
from starlette.websockets import WebSocketDisconnect, WebSocketDisconnected, WebSocketState

from djtube.remote_commands import RemoteCommandError, parse_command

log = logging.getLogger("djtube.remote")

SESSION_ID_LENGTH = 8
SESSION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
MAX_SESSIONS = 8
MAX_INFLIGHT = 4
SESSION_TTL = 12 * 60 * 60
MAX_TEXT = 700_000
READ_IDLE = 30.0
NO_STORE = {"cache-control": "no-store"}


class RemoteHTTPError(Exception):
    def __init__(self, status: int, message: str, body: dict[str, Any] | None = None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.body = body if body is not None else {"ok": False, "error": message}


class RemoteRejected(RemoteHTTPError):
    def __init__(self, body: dict[str, Any]):
        message = body.get("error")
        text = message.strip() if isinstance(message, str) else ""
        super().__init__(409, text or "操作できませんでした", body)


class Session:
    def __init__(self, session_id: str, token_hash: str, websocket: WebSocket):
        self.id = session_id
        self.token_hash = token_hash
        self.websocket = websocket
        self.created = time.monotonic()
        self.pending: dict[str, asyncio.Future[Any]] = {}
        self.closed = False
        self.announced = False

    def __repr__(self) -> str:
        return f"Session({self.id})"


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _scrub(value: object, depth: int = 0) -> object:
    if depth > 12:
        return None
    if isinstance(value, dict):
        cleaned: dict[str, object] = {}
        for key, item in value.items():
            if not isinstance(key, str) or key == "token":
                continue
            cleaned[key] = _scrub(item, depth + 1)
        return cleaned
    if isinstance(value, list):
        return [_scrub(item, depth + 1) for item in value[:20000]]
    if isinstance(value, str):
        return value[:4000]
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    return None


class RemoteHub:
    def __init__(self) -> None:
        self.max_sessions = MAX_SESSIONS
        self.max_inflight = MAX_INFLIGHT
        self.ttl = SESSION_TTL
        self.now = time.monotonic
        self._sessions: dict[str, Session] = {}
        self._by_hash: dict[str, Session] = {}

    def _mint_id(self) -> str:
        for _ in range(8):
            session_id = "".join(secrets.choice(SESSION_ALPHABET) for _ in range(SESSION_ID_LENGTH))
            if session_id not in self._sessions:
                return session_id
        return secrets.token_hex(4)

    def _expired(self, session: Session) -> bool:
        return self.now() - session.created >= self.ttl

    def _find(self, token: str) -> Session | None:
        if not isinstance(token, str) or not token or len(token) > 512:
            return None
        digest = _token_hash(token)
        session = self._by_hash.get(digest)
        if session is None or session.closed:
            return None
        if not hmac.compare_digest(session.token_hash, digest):
            return None
        return session

    def _fail(self, session: Session, exc: RemoteHTTPError) -> None:
        for future in list(session.pending.values()):
            if not future.done():
                future.set_exception(exc)

    def _drop(self, session: Session) -> None:
        if session.closed:
            return
        session.closed = True
        self._sessions.pop(session.id, None)
        self._by_hash.pop(session.token_hash, None)
        self._fail(session, RemoteHTTPError(401, "セッションがありません"))
        if session.announced:
            log.info("remote %s end", session.id)

    async def handle(self, websocket: WebSocket) -> None:
        await websocket.accept()
        if len(self._sessions) >= self.max_sessions:
            await _send_quiet(websocket, {"type": "error", "error": "遠隔操作の上限に達しました"})
            await _close_quiet(websocket, 4429)
            return
        token = secrets.token_urlsafe(32)
        session = Session(self._mint_id(), _token_hash(token), websocket)
        self._sessions[session.id] = session
        self._by_hash[session.token_hash] = session
        try:
            await websocket.send_json({"type": "session", "id": session.id, "token": token})
            session.announced = True
            log.info("remote %s start", session.id)
            await self._read(websocket, session)
        except (WebSocketDisconnect, WebSocketDisconnected):
            return
        finally:
            del token
            self._drop(session)

    async def _read(self, websocket: WebSocket, session: Session) -> None:
        while not session.closed:
            if self._expired(session):
                await _send_quiet(websocket, {"type": "expired"})
                await _close_quiet(websocket, 4411)
                return
            try:
                message = await asyncio.wait_for(websocket.receive(), READ_IDLE)
            except TimeoutError:
                continue
            except (WebSocketDisconnect, WebSocketDisconnected):
                return
            if not isinstance(message, dict):
                continue
            if message.get("type") == "websocket.disconnect":
                return
            text = message.get("text")
            if not isinstance(text, str):
                continue
            if len(text.encode("utf-8")) > MAX_TEXT:
                self._fail(session, RemoteHTTPError(502, "応答が大きすぎます"))
                await _close_quiet(websocket, 1009)
                return
            if self._on_text(session, text) == "pong":
                await _send_quiet(websocket, {"type": "pong"})

    def _on_text(self, session: Session, text: str) -> str | None:
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            return None
        if not isinstance(payload, dict):
            return None
        kind = payload.get("type")
        if kind == "ping":
            return "pong"
        if kind != "result":
            return None
        rid = payload.get("rid")
        if not isinstance(rid, str):
            return None
        future = session.pending.get(rid)
        if future is None or future.done():
            return None
        future.set_result(payload)
        return None

    async def invoke(self, token: str, payload: object) -> dict[str, Any]:
        session = self._find(token)
        if session is None or self._expired(session):
            if session is not None:
                self._drop(session)
            raise RemoteHTTPError(401, "セッションがありません")
        try:
            command = parse_command(payload)
        except RemoteCommandError as exc:
            raise RemoteHTTPError(400, exc.message) from None
        if len(session.pending) >= self.max_inflight:
            raise RemoteHTTPError(429, "操作が混み合っています")
        rid = secrets.token_hex(8)
        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        session.pending[rid] = future
        log.info("remote %s %s", session.id, command.op)
        try:
            await session.websocket.send_json({"type": "command", "rid": rid, "op": command.op, "args": command.args})
            result = await asyncio.wait_for(future, command.timeout)
        except TimeoutError:
            raise RemoteHTTPError(504, "ページが応答しませんでした") from None
        except RemoteHTTPError:
            raise
        except (WebSocketDisconnect, WebSocketDisconnected):
            raise RemoteHTTPError(401, "セッションがありません") from None
        finally:
            session.pending.pop(rid, None)
        return _accept_result(command.op, result)


def _accept_result(op: str, result: object) -> dict[str, Any]:
    if not isinstance(result, dict):
        raise RemoteHTTPError(502, "ページの応答を読めませんでした")
    if result.get("ok") is True:
        body: dict[str, Any] = {"ok": True, "op": op}
        state = result.get("state")
        if isinstance(state, dict):
            body["state"] = _scrub(state)
        playlists = result.get("playlists")
        if isinstance(playlists, list):
            body["playlists"] = _scrub(playlists)
        stream = result.get("stream")
        if isinstance(stream, dict):
            body["stream"] = _scrub(stream)
        detail = result.get("detail")
        if isinstance(detail, str) and detail.strip():
            body["detail"] = detail.strip()[:500]
        return body
    error = result.get("error")
    text = error.strip() if isinstance(error, str) else ""
    if not text:
        text = "操作できませんでした"
    rejected: dict[str, Any] = {"ok": False, "op": op, "error": text[:500]}
    state = result.get("state")
    if isinstance(state, dict):
        rejected["state"] = _scrub(state)
    raise RemoteRejected(rejected)


async def _send_quiet(websocket: WebSocket, payload: dict[str, Any]) -> None:
    try:
        if getattr(websocket, "client_state", None) == WebSocketState.DISCONNECTED:
            return
        await websocket.send_json(payload)
    except (WebSocketDisconnect, WebSocketDisconnected, OSError):
        return


async def _close_quiet(websocket: WebSocket, code: int) -> None:
    try:
        if getattr(websocket, "application_state", None) == WebSocketState.DISCONNECTED:
            return
        await websocket.close(code=code)
    except (WebSocketDisconnect, WebSocketDisconnected, OSError):
        return


def _bearer(request: Request) -> str:
    header = request.headers.get("authorization") or ""
    scheme, _, rest = header.partition(" ")
    if scheme.lower() != "bearer" or not rest.strip():
        raise RemoteHTTPError(401, "トークンが必要です")
    return rest.strip()


def _json_error(exc: RemoteHTTPError) -> JSONResponse:
    return JSONResponse(status_code=exc.status, content=exc.body, headers=NO_STORE)


async def _dispatch(hub: RemoteHub, token: str, payload: object) -> JSONResponse:
    try:
        body = await hub.invoke(token, payload)
    except RemoteHTTPError as exc:
        return _json_error(exc)
    return JSONResponse(status_code=200, content=body, headers=NO_STORE)


async def _authed(hub: RemoteHub, request: Request, payload: object) -> JSONResponse:
    try:
        token = _bearer(request)
    except RemoteHTTPError as exc:
        return _json_error(exc)
    return await _dispatch(hub, token, payload)


def mount_remote(app: FastAPI, hub: RemoteHub | None = None) -> RemoteHub:
    remote = hub if hub is not None else RemoteHub()
    app.state.remote = remote

    @app.websocket("/api/remote/ws")
    async def remote_ws(websocket: WebSocket) -> None:
        await remote.handle(websocket)

    @app.get("/api/remote/state")
    async def remote_state(request: Request) -> JSONResponse:
        return await _authed(remote, request, {"op": "state"})

    @app.get("/api/remote/playlists")
    async def remote_playlists(request: Request) -> JSONResponse:
        return await _authed(remote, request, {"op": "playlists"})

    @app.post("/api/remote/command")
    async def remote_command(request: Request) -> JSONResponse:
        try:
            token = _bearer(request)
        except RemoteHTTPError as exc:
            return _json_error(exc)
        try:
            payload = await request.json()
        except Exception:
            return _json_error(RemoteHTTPError(400, "操作を読めませんでした"))
        return await _dispatch(remote, token, payload)

    return remote
