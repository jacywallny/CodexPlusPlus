"""Expose the legacy Python tool handlers on a Codex project-scoped connection."""
import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import sys

import anyio


PROTOCOL = "2026-07-28"
THREAD_ID = re.compile(r"[a-zA-Z0-9_-]{1,128}\Z")


def emit(response):
    sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False).encode("utf-8") + b"\n")
    sys.stdout.buffer.flush()


async def serve(args):
    sys.path.insert(0, str(args.source))
    if args.server == "virtuoso":
        from virtuoso_mcp.server import create_project_tools
    else:
        from ledit_mcp.server import create_project_tools

    identity = {"name": f"codexpp-{args.server}", "version": "1"}
    discovery = {"capabilities": {"tools": {}}, "serverInfo": identity, "protocolVersion": PROTOCOL}

    key = hashlib.sha256(os.path.normcase(str(args.project.resolve())).encode()).hexdigest()
    args.state = args.state / args.server / key
    args.state.mkdir(parents=True, exist_ok=True)
    with (args.state / "processes.log").open("a", encoding="ascii") as log:
        print(os.getpid(), file=log)
    with ExitStack() as stack:
        catalog = stack.enter_context(create_project_tools(args.state / "catalog"))
        chats = {}
        async for line in anyio.wrap_file(sys.stdin.buffer):
            request = json.loads(line)
            if "id" not in request:
                continue
            reply = {"jsonrpc": "2.0", "id": request["id"]}
            method = request.get("method")
            params = request.get("params") or {}
            if method == "initialize":
                reply["result"] = discovery
            elif method == "server/discover":
                # The installed Codex also probes the initialize-era wire shape.
                reply["error"] = {"code": -32601, "message": "Use initialize"}
            elif method == "tools/list":
                tools = await catalog.list_tools()
                reply["result"] = {"tools": [tool.model_dump(mode="json", by_alias=True, exclude_none=True)
                                             for tool in tools]}
            elif method == "tools/call":
                thread = (params.get("_meta") or {}).get("threadId")
                if not isinstance(thread, str) or not THREAD_ID.fullmatch(thread):
                    reply["error"] = {"code": -32602, "message": "This project MCP requires a Codex thread ID"}
                else:
                    if thread not in chats:
                        chats[thread] = stack.enter_context(create_project_tools(args.state / thread))
                    try:
                        output = await chats[thread].call_tool(params["name"], params.get("arguments") or {})
                        if isinstance(output, tuple):
                            content, structured = output
                        else:
                            content, structured = output, None
                        reply["result"] = {"content": [part.model_dump(mode="json", by_alias=True, exclude_none=True)
                                                       for part in content]}
                        if structured is not None:
                            reply["result"]["structuredContent"] = structured
                    except Exception as error:
                        reply["error"] = {"code": -32603, "message": str(error)}
            elif method == "ping":
                reply["result"] = {}
            else:
                reply["error"] = {"code": -32601, "message": "Method not found"}
            emit(reply)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("server", choices=("virtuoso", "ledit"))
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--project", required=True, type=Path)
    parser.add_argument("--state", required=True, type=Path)
    args = parser.parse_args()
    if not args.project.is_dir() or not args.source.is_dir():
        parser.error("project or MCP source directory is missing")
    anyio.run(serve, args)


if __name__ == "__main__":
    main()
