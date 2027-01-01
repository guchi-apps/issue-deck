#!/usr/bin/env python3
"""Codexの作業場所を変えずに、Issueセッションをリポジトリ単位へ分類する。"""
import importlib.util
import json
import os
import sys
import time

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("codex_rpc", os.path.join(os.path.dirname(__file__), "codex-app-server-rpc.py"))
rpc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rpc)


def call(channel, request_id, method, params):
    channel.send({"id": request_id, "method": method, "params": params})
    while True:
        message = json.loads(channel.recv())
        if message.get("id") == request_id:
            if "error" in message:
                raise RuntimeError(message["error"].get("message", "RPC error"))
            return message["result"]


def main():
    if len(sys.argv) != 3 or not sys.argv[1] or not sys.argv[2]:
        return 2
    thread, repo = sys.argv[1:]
    deadline = time.time() + rpc.TIMEOUT_SECONDS
    try:
        try:
            channel = rpc.WebSocketChannel(rpc.socket_path(), deadline)
        except OSError:
            channel = rpc.StdioChannel()
        try:
            channel.send({"id": 1, "method": "initialize", "params": {
                "clientInfo": {"name": "issue-deck", "version": "1"},
                "capabilities": {"experimentalApi": True},
            }})
            channel.send(rpc.INITIALIZED)
            # 安定したキーにより同じリポジトリの同時起動でも同じプロジェクトを使う。
            project = call(channel, 2, "project/create", {
                "idempotencyKey": "issue-deck-repo:" + repo.lower(),
                "name": repo, "roots": [],
            })["project"]
            # SessionStart直後は転記がまだ作られていないことがある。
            for attempt in range(3):
                try:
                    call(channel, 3 + attempt, "thread/metadata/update", {"threadId": thread, "projectId": project["id"]})
                    break
                except RuntimeError as error:
                    if "no rollout found" not in str(error) or attempt == 2:
                        raise
                    time.sleep(2)
        finally:
            channel.close()
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        print(f"Codexのプロジェクト分類に失敗しました: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
