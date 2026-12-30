"""Small, synchronous Love Bridge v1 client. No third-party packages."""
from collections import deque
import json
import os
from pathlib import Path
import socket
import stat
from uuid import uuid4


class Peer:
    def __init__(self, identity, token=None, home=None):
        base = Path.home() / ".local/state"
        old = base / "love-bus"
        default = old if (old / "mail.sqlite").exists() else base / "love-bridge"
        root = Path(home or os.environ.get("LOVE_BRIDGE_HOME") or os.environ.get("LOVE_BUS_HOME") or default)
        path = root / "bus.sock"
        for p, kind in [(root, stat.S_ISDIR), (path, stat.S_ISSOCK)]:
            meta = p.lstat()
            if meta.st_uid != os.getuid() or meta.st_mode & 0o077 or not kind(meta.st_mode):
                raise PermissionError("UNSAFE_SOCKET")
        self.socket = socket.socket(socket.AF_UNIX)
        self.n = 0
        self.events = deque()
        self.socket.settimeout(10)
        self.socket.connect(str(path))
        self.reader = self.socket.makefile("rb")
        try:
            hello = self.call("hello", v=1, id=identity, token=token or os.environ.get("LOVE_BRIDGE_TOKEN") or os.environ.get("LOVE_BUS_TOKEN"))
            self.scoped = hello.get("scoped") is True
        except Exception:
            self.close()
            raise

    def read(self):
        raw = self.reader.readline(3 * 1024 * 1024)
        if not raw.endswith(b"\n"):
            raise ConnectionError("DISCONNECTED")
        return json.loads(raw)

    def call(self, op, **fields):
        if ("map" in fields or (op == "send" and fields.get("live")) or
                "maps" in (fields.get("profile") or {})) and not self.scoped:
            raise RuntimeError("BRIDGE_UPGRADE_REQUIRED")
        self.n += 1
        frame = json.dumps(dict(fields, op=op, n=self.n), ensure_ascii=False).encode() + b"\n"
        self.socket.sendall(frame)
        while True:
            row = self.read()
            if row.get("event") == "peer":
                self.events.append(row)
                continue
            if row.get("n") != self.n:
                raise ConnectionError("UNEXPECTED_RESPONSE")
            if "error" in row:
                raise RuntimeError(row["error"])
            return row["result"]

    def find(self, words="", **filters):
        return self.call("find", q=words, **filters)

    def send(self, target, text, key=None, *, map_id=None, live=False):
        # Pin the route so a disappearing subscription cannot cause a native send.
        options = {}
        if map_id is not None:
            options["map"] = map_id
        if live:
            options["live"] = True
        return self.call("send", id=key or str(uuid4()), to=target["id"],
                         route=target["route"], text=text, **options)

    def receive(self):
        if self.events:
            return self.events.popleft()
        self.socket.settimeout(None)
        try:
            msg = self.read()
            if msg.get("event") != "peer":
                raise ConnectionError("UNEXPECTED_EVENT")
            return msg
        finally:
            self.socket.settimeout(10)

    def close(self):
        self.reader.close()
        self.socket.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


if __name__ == "__main__":
    with Peer("app:python-example") as app:
        print(json.dumps(app.find(live=True, limit=5), ensure_ascii=False, indent=2))
