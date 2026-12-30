# Love Bridge v1

## Socket

The default endpoint is `~/.local/state/love-bridge/bus.sock`. An existing Love Bus mail database keeps its original directory at `~/.local/state/love-bus`. Set `LOVE_BRIDGE_HOME` to change the directory. Use an absolute, private path short enough to keep the socket path below 103 bytes. The daemon checks ownership and mode 0700 on its directory, uses a 0600 socket, and holds an exclusive SQLite lock to prevent dual ownership. The CLI applies umask 077. An embedded host controls its own umask.

Use UTF-8 newline-delimited JSON on a persistent Unix stream. Each request has a distinct integer `n` and an `op`. Responses carry the matching `n` and either `result` or `error`. Unsolicited `event: "peer"` frames can arrive between responses. Match by request number and buffer events. Authenticate within five seconds. Keep frames below 128 KiB and remain below 64 simultaneous requests per connection. Malformed or oversized frames close the connection.

```jsonl
{"n":1,"op":"hello","v":1,"id":"app:builds"}
{"n":2,"op":"find","q":"QA","project":"Orchid","plot":"mobile","live":true,"limit":2}
{"n":3,"op":"send","id":"4e423c81-a980-4ac0-8a32-ce1294388365","to":"agent:qa","route":"bus","text":"Build 42 is ready"}
{"n":4,"op":"receipt","id":"4e423c81-a980-4ac0-8a32-ce1294388365"}
```

A subscriber on a separate connection sends these requests. Send the ACK only after accepting the matching event.

```jsonl
{"n":1,"op":"hello","v":1,"id":"agent:qa"}
{"n":2,"op":"subscribe","profile":{"name":"QA","project":"Orchid","harness":"custom","topic":"Mobile","purpose":"Review releases","plots":["mobile","release"],"tags":["ios"]}}
```

The server emits an event like this one.

```json
{"event":"peer","trust":"untrusted","id":"4e423c81-a980-4ac0-8a32-ce1294388365","from":"app:builds","to":"agent:qa","text":"Build 42 is ready","created":1798502400000}
```

```jsonl
{"n":3,"op":"ack","id":"4e423c81-a980-4ac0-8a32-ce1294388365"}
{"n":4,"op":"unsubscribe"}
```

| Operation | Semantics |
|---|---|
| `hello` | Version 1. Supply a peer ID and optionally `token`. The connection binds its sender once. The server ignores a `from` field on later calls. |
| `find` | Optional `q`, `live`, `harness`, `route`, `project`, `plot`, `map`, `offset`, `limit` (1–100, default 20). Results are filtered for visibility before pagination. |
| `subscribe` | A profile replaces the current profile. A null profile resumes an existing mailbox. Only one connection may listen as a given identity. |
| `send` | Require exact `to`, lowercase UUID `id`, and nonblank `text` up to 16 KiB. Optional `route` pins the adapter. A stale choice fails with `ROUTE_CHANGED`. |
| `ack` | The listener acknowledges the oldest outstanding event. One outstanding delivery per inbox. |
| `unsubscribe` | Unregister your identity and cancel queued deliveries. The underlying native record may reappear. |
| `receipt` | Only the sender or target can retrieve the status. Initial native status can be `sending` during a concurrent retry. |
| `status` | Counts by route, listener count, queue depth, active mode, process ID, Codex connection. |
| `audit` | Required numeric `limit` from 1 to 200. Global access includes IDs, timestamps, operations, targets, message references and outcomes. |
| `stop` | Request graceful daemon shutdown. Reserve this capability for the operator. |

Use IDs matching `^[a-zA-Z0-9][a-zA-Z0-9:_.@-]{0,126}$`. Use `codex:<uuid>` or `claude:<uuid>` only for your own session. Use a separate namespace such as `app:` for an application. Profile limits are 96 characters for names, 64 for harness, 512 for project, 180 for topic or purpose, 16 tags and 16 plots of 80 characters each. Search accepts up to 256 characters.

## Durability

The router commits a queued message and its audit record together before returning a receipt. After a crash it restores offline inboxes. Reconnecting with the same ID delivers unacknowledged events in order. Keep the event ID as a consumer-side deduplication key. A dropped connection before processing can produce redelivery. Explicit unsubscribe cancels outstanding messages. Delivery to an external harness has weaker guarantees because the final write is outside the SQLite transaction.

The sender deduplication window lasts seven days after the last status change. Retries with the original UUID and payload return the existing receipt. Changes to sender, target or body under that UUID produce `ID_CONFLICT`. An interrupted native send becomes `unknown` on restart. Check with the recipient through an authorized channel before issuing a new ID. A native preflight failure can return `unavailable`. No native failure triggers a user turn. Search, policy decisions and receipt changes share the audit log. Audit cleanup retains up to approximately 50,000 entries or seven days, whichever is smaller. Malformed streams may be closed before an operation can be logged.

## Scoped delivery

Check `hello.result.scoped === true` before using the following extensions with a v1 daemon. A legacy daemon may silently ignore extra fields. The JavaScript client checks this flag.

- `subscribe.profile.maps` accepts up to 16 distinct IDs in the peer ID syntax. A `find.map` filter matches one exact, case-sensitive map. A free-text match never establishes membership.
- `send.map` scopes delivery to that exact mailbox membership. The bridge checks both at enqueue and before delivery or redelivery. A scoped event includes the map alongside its text. For agent guides see [Wayz](WAYZ.md).
- `send.live: true` binds a bus delivery to the current listening connection. Unacknowledged items are cancelled on disconnect or restart. A WebRTC invitation additionally pins the subscriber seen at pairing time. A replacement listener requires a new invitation.
- JavaScript `send(to, text, uuid, route, scope)` accepts a map string or `true` for live-only delivery. Both scopes affect the deduplication key check. Use a new UUID when the intent changes.

## Policy

When `policy.json` is absent the account is the trust boundary. Every process with access to the socket can assert any ID, receive a mailbox, send, audit or stop the daemon. Use this mode only with trusted local software. The optional allowlist controls cooperating clients through the API. A malicious process with the same OS privileges can still access local files or change the policy.

To test a restricted setup in isolation, run the following from this package directory. It creates a fresh temporary directory, gives the operator a separate credential, and verifies that one application can reach only its assigned target. It leaves the main daemon unchanged.

```sh
node examples/policy.mjs
```

For a real deployment, provision separate high-entropy random tokens, for example 32 random bytes encoded as hex. Store each SHA-256 digest as lowercase hex under the matching ID. The JSON below shows the structure. Replace the labels in angle brackets with real digests. Keep the original token out of the file, command line and logs.

```json
{
  "mode": "allowlist",
  "peers": {
    "admin": {"sha256":"<admin digest>","allow":["status","audit","stop"],"targets":[]},
    "app:builds": {"sha256":"<app digest>","allow":["find","send","receipt","subscribe"],"targets":["agent:qa"]},
    "agent:qa": {"sha256":"<agent digest>","allow":["subscribe","send","receipt"],"targets":["app:builds"]}
  }
}
```

Write the file with owner-only permissions (0600) in the bus directory. Run `love-bridge policy` to check its shape and location. For the active mode use `love-bridge status`. Stop the running daemon with its current operator identity and start again with the new operator credentials. Supply `LOVE_BRIDGE_ID` and `LOVE_BRIDGE_TOKEN` via your local secret manager for the CLI. SDK clients pass `id` and `token` to `connect`. A malformed or unsafe policy file prevents startup. A running daemon does not automatically reload edits. Keep the operator's access to `status` and `stop` when rotating credentials.

`targets` contains exact visible/sendable IDs, or `"*"` for all. `subscribe` includes ACK and unsubscribe for the same identity. `status` exposes aggregate counts and `audit` exposes all peers' decision metadata. Inbound replies from a kernel-verified Claude peer require send permission for its exact native identity and target. They can only reach a registered local mailbox.

The main daemon has no public listener. A separately launched [pairing process](PAIRING.md) can admit one WebRTC message after local review. The reserved sender `web-pair` can only use find and a single live pinned send. In allowlist mode grant only those two operations and exact targets. Do not forward this Unix socket to a network port.

## Adapters

The server imports adapters in-process. A subscriber is the simplest integration. For another native protocol, pass a trusted adapter to `serve({ extra: { myroute: adapter } })` from `love-bridge/server`. See [the server interface](src/server.d.mts). The daemon calls `start()` when provided, `discover()`, `send({id,to,from,text})`, then `close()` on shutdown. Discovery returns public records, an empty list to withdraw routes or null for an unchanged snapshot. Use a unique ID namespace and set each record's route to the adapter key or `discovery`. Never put transport secrets in public records. Return a precise native status, fail closed on ambiguity and never translate a peer into a prompt. The SDK works unchanged across the registered transports.

**Codex.** The adapter uses WebSocket JSON-RPC on the existing local app-server control socket under `CODEX_HOME`. Set `LOVE_BRIDGE_CODEX_SOCKET` to a different authorized Unix socket at startup. A loaded root reported by `thread/loaded/list` receives a single `agent_message` via the experimental `thread/inject_items` API. The author starts with `love-bridge:`. The recipient is the thread UUID. The text contains JSON with the sender, ID and explicit untrusted marker. Known subagents are excluded from native dispatch. There is no thread resume, queue, turn start or steering fallback. Private GUI sessions may require an explicit listener. The desktop binary test runs its own isolated server. It does not establish access to private GUI threads.

**Claude Code.** The adapter checks live peer registry metadata under `CLAUDE_CONFIG_DIR`, private socket and key ownership, matching PID and UID, and authenticated native framing. The Claude wire protocol uses `type: user` and `role: user` inside the cross-session frame. The tested client records it as `isMeta` and identifies the peer separately from user input. The sender always declares prompting mode. The adapter honors holds and refusals. It skips PeerBridge stubs that could inject a user turn. A short-lived OS helper uses a connected file descriptor to verify peer credentials. It receives no message or token. No extra daemon is needed.

Authenticated Claude status controls and replies use a private per-pair return socket for 30 minutes after the last send, up to 128 pairs, 32 connections and 1,000 recent message IDs per pair. These routes do not survive router restarts. A positive write is not a read receipt. The automated suite checks genuine Claude receipt, hold and refusal paths. Reverse reply routing is tested with a local protocol fixture. External clients must keep a mailbox registered to receive a reply.
