"""Stateless Tide Forge tools over stdio MCP 2025-06-18.

No network listener or file paths. Each call takes scene data and returns a
value; the client controls persistence. Stdout contains protocol messages only.
"""
from __future__ import annotations

import base64
import json
import sys

from .agent import AgentError, call_tool, tool_definitions
from .core import SceneError
from . import __version__

PROTOCOL_VERSION = "2025-06-18"
MAX_MESSAGE_BYTES = 1024 * 1024


def _error(request_id, code, message):
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def _tool_result(value, png=None, error=False):
    content = [{"type": "text", "text": json.dumps(value, allow_nan=False, separators=(",", ":"))}]
    if png is not None:
        content.append({"type": "image", "mimeType": "image/png", "data": base64.b64encode(png).decode("ascii")})
    return {"content": content, "structuredContent": value, "isError": error}


class Session:
    def __init__(self):
        self.initialized = False
        self.ready = False

    def handle(self, message):
        if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
            return _error(None, -32600, "Expected one JSON-RPC 2.0 object")
        notification = "id" not in message
        request_id = message.get("id")
        if not notification and (isinstance(request_id, bool) or not isinstance(request_id, (str, int))):
            return _error(None, -32600, "Request id must be a string or integer")
        method = message.get("method")
        if not isinstance(method, str):
            return None if notification else _error(request_id, -32600, "Request method must be a string")
        params = message.get("params", {})
        if not isinstance(params, dict):
            return None if notification else _error(request_id, -32602, "params must be an object")
        if notification:
            if method == "notifications/initialized" and self.initialized:
                self.ready = True
            # Tools execute synchronously with bounded inputs; closing stdin
            # ends the session when the current request is complete.
            return None
        if method == "ping":
            result = {}
        elif method == "initialize":
            if self.initialized:
                return _error(request_id, -32600, "Session is already initialized")
            if not isinstance(params.get("protocolVersion"), str) or not isinstance(params.get("capabilities"), dict) or not isinstance(params.get("clientInfo"), dict):
                return _error(request_id, -32602, "initialize requires protocolVersion, capabilities and clientInfo")
            self.initialized = True
            result = {"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {"listChanged": False}},
                      "serverInfo": {"name": "tide-forge", "version": __version__},
                      "instructions": "Inspect first. Use tide_construct to append named geometry and new modeling intent; use tide_feedback for measured errors and guarded candidates. Declare assembly intent. Unknown checks are not passes. Edits return copies and require the inspected revision. Use tide_diagnostics and its saved frame with tide_pick to identify visible native parts; refresh diagnostics after edits. Use the same camera for before/after previews."}
        elif not self.ready:
            return _error(request_id, -32002, "Initialize and send notifications/initialized before using tools")
        elif method == "tools/list":
            if params.get("cursor") is not None:
                return _error(request_id, -32602, "This tool list is not paginated; omit cursor")
            result = {"tools": tool_definitions()}
        elif method == "tools/call":
            name = params.get("name")
            if not isinstance(name, str) or name not in {tool["name"] for tool in tool_definitions()}:
                return _error(request_id, -32602, "Unknown tool")
            try:
                value, png = call_tool(name, params.get("arguments", {}))
                result = _tool_result(value, png)
            except AgentError as error:
                result = _tool_result(error.as_dict(), error=True)
            except (SceneError, ValueError, TypeError, OverflowError) as error:
                result = _tool_result({"error": {"code": "invalid_input", "message": str(error)}}, error=True)
        else:
            return _error(request_id, -32601, "Method not found")
        return {"jsonrpc": "2.0", "id": request_id, "result": result}


def _reject_constant(value):
    raise ValueError(f"Non-finite JSON value: {value}")


def serve_stdio(stdin=None, stdout=None):
    source = stdin if stdin is not None else sys.stdin.buffer
    destination = stdout if stdout is not None else sys.stdout
    session = Session()
    while True:
        line = source.readline(MAX_MESSAGE_BYTES + 1)
        if not line:
            return 0
        if len(line) > MAX_MESSAGE_BYTES:
            while line and not line.endswith(b"\n" if isinstance(line, bytes) else "\n"):
                line = source.readline(MAX_MESSAGE_BYTES + 1)
            reply = _error(None, -32600, "Message exceeds the 1 MiB transport limit")
        else:
            try:
                message = json.loads(line, parse_constant=_reject_constant)
            except (json.JSONDecodeError, UnicodeError, ValueError, RecursionError):
                reply = _error(None, -32700, "Invalid finite UTF-8 JSON")
            else:
                try:
                    reply = session.handle(message)
                except Exception as error:
                    print(f"Tide Forge tool error: {type(error).__name__}", file=sys.stderr)
                    request_id = message.get("id") if isinstance(message, dict) else None
                    reply = _error(request_id, -32603, "Internal tool error")
        if reply is not None:
            destination.write(json.dumps(reply, allow_nan=False, separators=(",", ":")) + "\n")
            destination.flush()


if __name__ == "__main__":
    raise SystemExit(serve_stdio())
