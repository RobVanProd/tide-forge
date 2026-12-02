#!/usr/bin/env python3
"""Launch the stateless Tide Forge MCP server from any working directory."""
from forge_core.mcp import serve_stdio

if __name__ == "__main__":
    raise SystemExit(serve_stdio())
