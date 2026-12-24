"""Expose the legacy Python tool handlers on a Codex project-scoped connection."""
import argparse
from collections import OrderedDict
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import sys

import anyio


PROTOCOL = "2026-07-28"
MAX_CHATS = 64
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

    key = hashlib.sha256(os.path.normcase(str(args.project.resolve())).encode()).hexdigest()
    args.state = args.state / args.server / key
    args.state.mkdir(parents=True, exist_ok=True)
    with (args.state / "processes.log").open("a", encoding="ascii") as log:
        print(os.getpid(), file=log)
    stdout_lock = anyio.Lock()
    chats_lock = anyio.Lock()

    async def safe_emit(response):
        async with stdout_lock:
            emit(response)

    with ExitStack() as catalog_stack:
        catalog = catalog_stack.enter_context(create_project_tools(args.state / "catalog"))
        # thread -> {"session": session, "stack": ExitStack, "active": int, "evicted": bool}
        chats = OrderedDict()

        async def acquire_chat(thread):
            to_close = []
            async with chats_lock:
                if thread in chats:
                    chats.move_to_end(thread)
                    entry = chats[thread]
                    entry["active"] += 1
                    return entry
                chat_stack = ExitStack()
                session = chat_stack.enter_context(create_project_tools(args.state / thread))
                entry = {"session": session, "stack": chat_stack, "active": 1, "evicted": False}
                chats[thread] = entry
                while len(chats) > MAX_CHATS:
                    victim_key = next((k for k, v in chats.items() if k != thread and v["active"] == 0), None)
                    if victim_key is None:
                        victim_key = next(iter(chats))
                    victim = chats.pop(victim_key)
                    victim["evicted"] = True
                    if victim["active"] == 0:
                        to_close.append(victim["stack"])
            for dead_stack in to_close:
                try:
                    dead_stack.close()
                except Exception:
                    pass
            return entry

        async def release_chat(entry):
            close_stack = None
            async with chats_lock:
                entry["active"] -= 1
                if entry["evicted"] and entry["active"] <= 0:
                    close_stack = entry["stack"]
            if close_stack is not None:
                try:
                    close_stack.close()
                except Exception:
                    pass

        async def handle_request(request):
            if not isinstance(request, dict) or "id" not in request:
                return
            reply = {"jsonrpc": "2.0", "id": request["id"]}
            method = request.get("method")
            raw_params = request.get("params")
            if raw_params is None:
                params = {}
            elif isinstance(raw_params, dict):
                params = raw_params
            else:
                reply["error"] = {"code": -32602, "message": "Invalid params: expected JSON object"}
                await safe_emit(reply)
                return
            try:
                if method == "initialize":
                    requested_protocol = params.get("protocolVersion")
                    protocol = (
                        requested_protocol
                        if isinstance(requested_protocol, str) and requested_protocol.strip()
                        else PROTOCOL
                    )
                    reply["result"] = {
                        "capabilities": {"tools": {}},
                        "serverInfo": identity,
                        "protocolVersion": protocol,
                    }
                elif method == "server/discover":
                    # The installed Codex also probes the initialize-era wire shape.
                    reply["error"] = {"code": -32601, "message": "Use initialize"}
                elif method == "tools/list":
                    tools = await catalog.list_tools()
                    reply["result"] = {
                        "tools": [
                            tool.model_dump(mode="json", by_alias=True, exclude_none=True)
                            for tool in tools
                        ]
                    }
                elif method == "tools/call":
                    meta = params.get("_meta")
                    thread = meta.get("threadId") if isinstance(meta, dict) else None
                    tool_name = params.get("name")
                    tool_args = params.get("arguments")
                    if not isinstance(thread, str) or not THREAD_ID.fullmatch(thread):
                        reply["error"] = {"code": -32602, "message": "This project MCP requires a Codex thread ID"}
                    elif not isinstance(tool_name, str) or not tool_name:
                        reply["error"] = {"code": -32602, "message": "Missing tool name"}
                    elif tool_args is not None and not isinstance(tool_args, dict):
                        reply["error"] = {"code": -32602, "message": "Tool arguments must be a JSON object"}
                    else:
                        entry = await acquire_chat(thread)
                        try:
                            output = await entry["session"].call_tool(tool_name, tool_args or {})
                        finally:
                            await release_chat(entry)
                        if isinstance(output, tuple):
                            content, structured = output
                        else:
                            content, structured = output, None
                        reply["result"] = {
                            "content": [
                                part.model_dump(mode="json", by_alias=True, exclude_none=True)
                                for part in content
                            ]
                        }
                        if structured is not None:
                            reply["result"]["structuredContent"] = structured
                elif method == "ping":
                    reply["result"] = {}
                else:
                    reply["error"] = {"code": -32601, "message": "Method not found"}
            except Exception as error:
                reply["error"] = {"code": -32603, "message": str(error)}
            await safe_emit(reply)

        try:
            async with anyio.create_task_group() as tg:
                async for line in anyio.wrap_file(sys.stdin.buffer):
                    if not line.strip():
                        continue
                    try:
                        request = json.loads(line)
                    except Exception as error:
                        await safe_emit(
                            {
                                "jsonrpc": "2.0",
                                "id": None,
                                "error": {"code": -32700, "message": f"Parse error: {error}"},
                            }
                        )
                        continue
                    tg.start_soon(handle_request, request)
        finally:
            for entry in list(chats.values()):
                try:
                    entry["stack"].close()
                except Exception:
                    pass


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
