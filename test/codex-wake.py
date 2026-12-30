"""Offline wake integration. Requires Python websockets, zstandard, Node and a Codex binary."""
import asyncio
import json
import os
import subprocess
import sys
import tempfile
import threading
import uuid
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import websockets

HERE = Path(__file__).resolve().parent
BRIDGE = ["node", str(HERE.parent / "bin" / "love-bridge.mjs")]
MAP = "own-12345678901234567890"
FP = "b" * 64


GGUF = os.environ.get("LOVE_BRIDGE_TEST_GGUF")


def infer(tool_output):
    # Optional real model. This test provider projects only the latest tool result
    # into Qwen's format. No transcript, external endpoint, tool access or user input.
    prompt = ('<|im_start|>system\nReport the value of the field "action" from the tool output. '
              'Answer one word only.<|im_end|>\n<|im_start|>tool\n' + tool_output +
              '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n')
    result = subprocess.run(
        ["llama-completion", "-m", GGUF, "--offline", "--no-conversation", "--no-display-prompt",
         "--no-warmup", "-ngl", "0", "-t", "3", "-c", "1024", "-n", "12", "--temp", "0", "-p", prompt],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=18, check=True,
        env={"PATH": os.environ["PATH"], "HOME": tempfile.gettempdir()})
    answer = result.stdout.split("[end of text]")[0].strip()
    print("Local inference returned", repr(answer), flush=True)
    return answer


class Dummy(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def respond(self, mime, body):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.respond("application/json", b'{"object":"list","data":[{"id":"mock-model","object":"model","created":0,"owned_by":"dummy"}]}')

    def do_POST(self):
        assert self.path == "/v1/responses"
        assert not self.headers.get("Authorization")
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        if self.headers.get("Content-Encoding") == "zstd":
            import zstandard
            raw = zstandard.ZstdDecompressor().decompress(raw, max_output_size=4194304)
        parsed = json.loads(raw)
        assert parsed["model"] == "mock-model"
        self.server.requests.append(parsed["input"])
        events = [{"type": "response." + state, "response": {"id": "resp_dummy"}} for state in ("created", "completed")]
        evidence = any(i.get("type") == "function_call_output" and FP in str(i.get("output")) for i in parsed["input"])
        answer = "fixture-received-guide" if evidence else "fixture-idle"
        if GGUF:
            outputs = [i for i in parsed["input"] if i.get("type") == "function_call_output"]
            answer = infer(outputs[-1]["output"])
        events.insert(1, dict(type="response.output_item.done", item=dict(
            id="msg_" + uuid.uuid4().hex, type="message", role="assistant", status="completed",
            content=[dict(type="output_text", text=answer, annotations=[])])))
        self.respond("text/event-stream", "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode())


async def rpc(ws, method, params):
    rid = str(uuid.uuid4())
    await ws.send(json.dumps(dict(id=rid, method=method, params=params)))
    async for frame in ws:
        msg = json.loads(frame)
        if msg.get("id") == rid:
            if "error" in msg:
                raise RuntimeError(method, msg["error"])
            return msg["result"]
    raise RuntimeError("closed")


async def init(ws, name):
    await rpc(ws, "initialize", dict(clientInfo=dict(name=name, version="1"), capabilities=dict(experimentalApi=True)))
    await ws.send('{"method":"initialized"}')


async def one(exe, tmp, server):
    base = "http://127.0.0.1:%d/v1" % server.server_port
    (tmp / "config.toml").write_text(f"""model = "mock-model"
model_provider = "dummy"
approval_policy = "never"
sandbox_mode = "read-only"
cli_auth_credentials_store = "file"
[model_providers.dummy]
name = "Loopback only"
base_url = "{base}"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
requires_openai_auth = false
""")
    restricted = dict(PATH=os.environ["PATH"], HOME=str(tmp), CODEX_HOME=str(tmp),
                      XDG_CONFIG_HOME=str(tmp), CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG="1",
                      OPENAI_BASE_URL=base, HTTP_PROXY="http://127.0.0.1:1",
                      HTTPS_PROXY="http://127.0.0.1:1", ALL_PROXY="http://127.0.0.1:1",
                      NO_PROXY="127.0.0.1,localhost")
    sock = tmp / "cx"
    assert len(bytes(sock)) <= 103
    with open(tmp / "stderr", "wb") as err:
        proc = subprocess.Popen([exe, "app-server", "--listen", "unix://" + str(sock)],
                                cwd=tmp, env=restricted, stdin=subprocess.PIPE, stderr=err, stdout=subprocess.DEVNULL)
    try:
        while not sock.exists():
            if proc.poll() is not None:
                raise RuntimeError((tmp / "stderr").read_text()[:1000])
            await asyncio.sleep(0.02)
        async with websockets.unix_connect(str(sock), uri="ws://localhost") as owner:
            await init(owner, "isolated_owner")
            response = await rpc(owner, "thread/start", dict(cwd=str(tmp), ephemeral=False,
                                  model="mock-model", modelProvider="dummy", experimentalRawEvents=True, environments=[]))
            assert response["modelProvider"] == "dummy" and response["model"] == "mock-model"
            thread = response["thread"]["id"]
            # Finish a first synthetic turn so the target has history and is genuinely idle.
            await rpc(owner, "turn/start", dict(threadId=thread, input=[], toolOutput=dict(
                name="fixture", namespace="local", output='{"action":"plan"}', retain=True)))
            await completion(owner)
            assert len(server.requests) == 1
            await asyncio.sleep(.15)
            assert (await rpc(owner, "thread/read", dict(threadId=thread, includeTurns=False)))["thread"]["status"]["type"] == "idle"
            data = dict(action="verify", turn=2, entry=1, stop=None, count=1, axis="Implementation",
                        fingerprint=FP, reason="private-marker", map=MAP)
            data["continue"] = True
            fake = tmp / "wayz"
            fake.write_text("#!/bin/sh\n[ \"$*\" = 'guide " + MAP + " --json' ] || exit 2\necho '" + json.dumps(data) + "'\n")
            fake.chmod(0o700)
            env = dict(restricted, CODEX_THREAD_ID=thread, LOVE_BRIDGE_HOME=str(tmp / "bus"),
                       LOVE_BRIDGE_CODEX_SOCKET=str(sock))
            env["PATH"] = str(tmp) + os.pathsep + env["PATH"]
            to = "codex:" + thread
            children = []

            async def launch(*args):
                child = await asyncio.create_subprocess_exec(*BRIDGE, *args, cwd=tmp, env=env,
                            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                children.append(child)
                return child

            async def wake(flag, expected, code):
                child = await launch("wake", "--map", MAP, "--to", to, "--fingerprint", FP, flag)
                out, err = await child.communicate()
                result = json.loads(out)
                assert child.returncode == code and result["status"] == expected, (result, err)
                return result
            try:
                bus = await launch("serve", "--no-native")
                assert json.loads(await bus.stdout.readline())["ready"]
                client = await launch("listen", "--id", to, "--name", "fixture", "--map", MAP)
                assert json.loads(await client.stderr.readline())["listening"] == to
                assert not (await wake("--check", "ready", 0))["wake"]
                assert len(server.requests) == 1
                assert not (await wake("--run", "not-acked", 2))["wake"]
                producer = await launch("wayz", MAP, "--to", to)
                out, err = await producer.communicate()
                assert producer.returncode == 0, err
                receipt = json.loads(out)["deliveries"][0]
                received = json.loads(await client.stdout.readline())
                assert received["id"] == receipt["id"] and received["to"] == to
                query = await launch("receipt", receipt["id"], "--id", "wayz:" + MAP)
                out, err = await query.communicate()
                assert json.loads(out)["status"] == "acked", err
                start = await wake("--run", "started", 0)
                assert start["receiptId"] == receipt["id"]
                assert start["wake"] and await completion(owner) == start["turnId"]
                await wake("--run", "duplicate", 2)
                await asyncio.sleep(.15)
                assert len(server.requests) == 2
                hits = [i for i in server.requests[1] if FP in json.dumps(i)]
                assert len(hits) == 1 and hits[0]["type"] == "function_call_output"
                assert hits[0]["name"] == "wayz_guide" and hits[0]["namespace"] == "love_bridge"
                payload = json.loads(hits[0]["output"])
                assert payload["to"] == to and payload["map"] == MAP and payload["trust"] == "untrusted"
                assert "private-marker" not in json.dumps(server.requests)
                record = (await rpc(owner, "thread/read", dict(threadId=thread, includeTurns=True)))["thread"]
                assert len(record["turns"]) == 2
                turn = record["turns"][-1]
                assert turn["id"] == start["turnId"]
                types = [i["type"] for i in turn["items"]]
                assert "functionCallOutput" in types and "userMessage" not in types, types
                replies = [i["text"] for i in turn["items"] if i["type"] == "agentMessage"]
                assert replies == [("verify" if GGUF else "fixture-received-guide")], replies
                if GGUF:
                    assert any(i.get("text") == "plan" for i in record["turns"][0]["items"])
                check_rollout(tmp, start["turnId"], payload, replies[0])
                print("PASS  idle → second connection → one model request → checked reply → duplicate blocked", types)
            finally:
                for child in reversed(children):
                    if child.returncode is None:
                        child.terminate()
                        await child.wait()
    finally:
        proc.terminate()
        try:
            proc.wait(3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def check_rollout(tmp, turn_id, payload, reply):
    # Only temporary synthetic test records. Bind items that have no turn id by
    # following the task boundaries, and require the nested trigger attribution.
    files = list(tmp.glob("sessions/**/*.jsonl"))
    assert len(files) == 1
    rows = [json.loads(line) for line in files[0].read_text().splitlines()]
    active, context, got_tool, answered = False, False, False, False
    for row in rows:
        item = row["payload"]
        kind = (row["type"], item.get("type"))
        if kind == ("event_msg", "task_started"):
            assert not active
            active = item["turn_id"] == turn_id
            if active:
                origin = item["turn_attribution"]
                assert origin["turn_id"] == turn_id and origin["turn_trigger"] == "love-bridge-guide"
        elif active:
            if row["type"] == "turn_context":
                assert item["turn_id"] == turn_id
                context = True
            elif kind == ("response_item", "function_call_output"):
                assert context and not got_tool and not answered
                assert (item["name"], item["namespace"]) == ("wayz_guide", "love_bridge")
                assert json.loads(item["output"]) == payload
                got_tool = True
            elif kind == ("response_item", "message") and item["role"] == "assistant":
                assert got_tool and any(c.get("text") == reply for c in item["content"])
                answered = True
            elif kind == ("event_msg", "task_complete"):
                assert answered and item["turn_id"] == turn_id and item["last_agent_message"] == reply
                return
            else:
                assert kind not in [("event_msg", "turn_aborted"), ("event_msg", "user_message")]
    raise AssertionError("Missing matching completion")


async def completion(owner):
    async for frame in owner:
        event = json.loads(frame)
        if event.get("method") == "turn/completed":
            turn = event["params"]["turn"]
            assert turn["status"] == "completed", turn.get("error")
            return turn["id"]
    raise RuntimeError("owner disconnected")


async def run():
    with ThreadingHTTPServer(("127.0.0.1", 0), Dummy) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            for exe in sys.argv[1:] or ["codex"]:
                print(Path(exe).name, flush=True)
                server.requests = []
                with tempfile.TemporaryDirectory(dir="/tmp") as folder:
                    await asyncio.wait_for(one(exe, Path(folder), server), 55)
        finally:
            server.shutdown()


if __name__ == "__main__":
    asyncio.run(run())
