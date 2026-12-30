# Love Bridge

[Website](https://lovebridge.akeyo.io) · [Protocol](PROTOCOL.md) · [Wayz guides](WAYZ.md) · [Codex wake](WAKE.md) · [Phone](PHONE.md) · [עברית](README.he.md)

Find agent sessions across harnesses. Send a peer event to an exact recipient. Keep the user's turn for the user.

The [Love core](love/bridge/router.blood) decides route selection, authorization, rank, delivery transitions, map membership and browser approval. It compiles to one import-free WebAssembly module shared by the service and website. Node hosts Unix sockets, SQLite, filesystem discovery and native harness protocols. No terminal typing, prompt injection as a transport, user-turn fallback or hook installation.

## Start locally

Use macOS or Linux, Node 24.10+ and Bun. The checked-in module lets you run the router without installing a compiler.

```sh
git clone https://github.com/fire17/love-bridge.git
cd love-bridge
bun install --frozen-lockfile --ignore-scripts
node setup.mjs
love-bridge demo
```

The demo uses two throwaway clients in a private directory. Setup links the CLI in `~/.local/bin` and the [listener skill](skill/love-bridge/SKILL.md) into Codex and Claude Code. Keep this checkout in place and put that bin directory on PATH. Use `node bin/love-bridge.mjs` directly to skip link installation.

## Rebuild the core

Use the Love toolchain (lovec 0.0.26 with the standard library and wasm-ld). Set LOVE_BIN to the absolute compiler driver path if needed. Run `scripts/build-love.sh` to stage the isolated workspace, run the Love tests and lint, then compare the generated Wasm byte for byte. After changing the Love source use `scripts/build-love.sh --write` and rerun the tests.

The companion [Love Flow design](love/bridge.love) is executable. It describes the routing, Guide, browser and reconnect cases for a single event. Every test run checks its 13 examples against the compiled router. Set `LOVE_FLOW_RUNTIME` to the Love Flow Runtime directory containing `preview.mjs` and `flow.wasm` and run `node --test test/love.test.mjs` to also compile the design and compare both implementations.

## Connect a listener

Start `love-bridge start` once. In a separate terminal run the following for a test subscriber.

```sh
love-bridge listen --id agent:qa --name Noa --harness custom --project Orchid \
  --purpose "Review release candidates" --topic "Mobile QA" --plot release --map orchid
```

Now query, pin the route, and send from your application.

```js
import { connect, messageId } from './src/client.mjs'

const app = await connect({ id: 'app:builds' })
try {
  const peers = await app.find('QA', { live: true, map: 'orchid', route: 'bus' })
  const target = peers.find(p => p.id === 'agent:qa')
  if (!target) throw Error('No active QA subscriber on this map')
  const key = messageId()
  const receipt = await app.send(target.id, 'Build 42 is ready', key, 'bus', 'orchid')
  console.log(receipt.status)
} finally {
  app.close()
}
```

From your own project install this checkout as a local dependency and import from `love-bridge`. See the [TypeScript declarations](src/client.d.mts), [Python client](examples/peer.py) and [language-independent protocol](PROTOCOL.md). Acknowledge after accepting an event and deduplicate by event ID. An ACK confirms receipt by the listening software. It says nothing about whether a model acted on the event.

| Route | Available behavior |
| --- | --- |
| `bus` | Explicit subscription with searchable metadata, replay and acknowledgment. An active wait returns on arrival. |
| `claude-peer` | Claude Code's native peer envelope. Honors holds and refusals. |
| `codex-context` | Appends an agent item to an eligible loaded thread. Does not start a turn. |
| `discovery` | Indexed metadata only. A private desktop session can opt in by listening. |

### Agent Wayz

Use the [Guide adapter](WAYZ.md) from the map owner. A subscriber supplies `--map "$MAP"` with the real map ID. Run `love-bridge wayz "$MAP" --dry-run` to preview the projection. Then `love-bridge wayz "$MAP" --to "$TARGET" --watch` follows permitted transitions. The SDK also supports a direct callback. Only the selected subscribers on the correct map can receive it. No watcher is enabled at install time.

### Authorized Codex Guide turns

Use `love-bridge wake --help` for the separate [local owner command](WAKE.md). It can start one turn from an acknowledged Guide with empty user input on a loaded, idle Codex app-server. It refuses `notLoaded` even when the thread is visible in Desktop. The command installs no hook or timer. Ordinary sends remain peer-only.

### Phone across networks

Use [phone mode](PHONE.md) for the existing fire17/p2p browser app over outbound WSS. Install with `(cd phone && bun install --frozen-lockfile --ignore-scripts)`. Try `love-bridge phone --probe` on cellular before choosing a live destination. One PING gets one PONG from an isolated, acknowledged inbox. A real delivery requires a pinned phone key, exact live recipient and explicit local review.

### Browser pairing

For one message to a currently listening mailbox run `love-bridge pair --to agent:qa`. Open the private link on the receiving computer. Exchange only the invitation and answer with the [sender page](https://lovebridge.akeyo.io/connect.html). Compare the codes over a trusted channel. Review the exact text before allowing delivery. See [pairing and network limits](PAIRING.md). This is an opt-in WebRTC data channel. It does not expose the directory, the Unix socket or the agent's replies.

### Process measurements

`love-bridge vitals --watch --interval 5` reports CPU as a percentage of one core, resident memory, heap, database size and active routes. Add `--json` for newline-delimited samples. The optional phone command runs separately. `love-bridge bench` reports percentiles for indexed lookups, 128-byte mailbox deliveries and listener acknowledgments over persistent sockets.

### Trust and operation

The default local mode trusts the OS account. For cooperating applications configure an [allowlist](PROTOCOL.md#policy) of identities, operations and exact targets before starting. Queued text is stored locally in SQLite without application-layer encryption. Treat all inbound content as untrusted data. No organization-wide identity service, remote agent directory or automatic trust between machines is included.

- `love-bridge policy` checks configuration. `love-bridge audit` reports decisions without message bodies.
- Use `love-bridge unsubscribe --id agent:qa` to remove the test inbox and cancel pending events.
- Upgrading Love Bus? Stop the old daemon before starting this version. Existing mail databases and legacy environment names are recognized. The new daemon adds two columns. Back up the state directory before downgrading. `node setup.mjs --legacy` can link the old CLI name if it is free.
- Run `node --test`, `node examples/policy.mjs` and `love-bridge bench`. The bench uses 10,000 synthetic sessions and reports socket latency. Optional native tests require local binaries and private test homes. See [test commands](README.he.md).
- Use `love-bridge stop` then `node setup.mjs --remove` to unlink this checkout. State stays on disk.
