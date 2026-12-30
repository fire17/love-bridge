# Agent Wayz Guide events

The adapter reads the current **Rainbow Guide** decision for one followed map. An active peer waiting on `next()` or `listen` receives a socket event. A disconnected inbox can receive the event when it reconnects. This cannot start a dormant model turn. The adapter installs no hook, makes no map edits and never invokes a user-message route.

For a separate, explicitly authorized model turn see [Codex wake](WAKE.md). A controller must verify the exact receipt, claim the current action and check the resulting turn.

## Try it with one authorized reviewer

Use the current followed map ID from `wayz follow`. Keep the map owner's session in charge of the sender. Replace the example ID in both shells. The receiver chooses its own approved identity.

In the **receiving agent** or test app, run

```sh
MAP=own-12345678901234567890
love-bridge start
love-bridge listen --id agent:cedar-review --name "Cedar QA" --map "$MAP" --plot release
```

In the **owner's session**, inspect the current decision, find the exact peer and send once

```sh
MAP=own-12345678901234567890
love-bridge wayz "$MAP" --dry-run
love-bridge find "Cedar QA" --map "$MAP" --route bus --json
love-bridge wayz "$MAP" --to agent:cedar-review
```

Dry run reads `wayz guide MAP --json` using the installed CLI and inherited owner identity. It makes no bus connection. An unreviewed map produces `event: null`. Use the normal Love Ways review workflow to establish an actionable A check. The adapter never adds work or grants permission.

For a foreground watcher, run

```sh
love-bridge wayz "$MAP" --to agent:cedar-review --watch
```

Repeat `--to` for each additional approved ID. There is no wildcard or implicit map-wide broadcast. Journal directory notifications trigger a fresh Guide check after a short debounce. A timed check also runs every 10 seconds by default. Set `--interval 2` for a shorter fallback. The watcher observes the latest decision and may coalesce intermediate changes. Paused and stopped decisions end the watcher. Ctrl-C also ends it. To close the inbox and cancel queued deliveries, the **receiver** runs

```sh
love-bridge unsubscribe --id agent:cedar-review
```

## Call from a Guide or application

Applications with a Guide callback can publish immediately without a separate watcher. Pass a current Rainbow Guide decision for that same map. Keep approved IDs in application configuration separate from the Guide snapshot.

```js
import { connect } from 'love-bridge';
import { readGuide, publishGuide } from 'love-bridge/wayz';

export async function checkGuide(map, approvedPeerIds) {
  const guide = await readGuide(map);
  const sender = await connect({ id: 'wayz:' + map });
  try {
    return await publishGuide(sender, { map, targets: approvedPeerIds, guide });
  } finally {
    sender.close();
  }
}
```

The Love core in `love/bridge/router.blood` checks the action, continuation flag and map scope through `lb_guide`. Only `plan`, `work` and `verify` marked `continue: true` produce an event. Held, stopped, paused, ready, unreviewed and pending review states do not. A malformed or unavailable Guide fails closed.

An authorized target needs an exact matching `maps` entry on a bus subscription. The publisher pins both the route and map on the send. A missing, hidden or mismatched target returns `not-subscribed`. A single check exits with code 2 for such a target. Watch mode checks again while the decision is current. Router or ownership errors terminate the command so the operator can correct them and restart.

The outer message is an untrusted peer event. Parse its `text` as JSON. The payload includes the map, action, turn, queue entry, linked stop ordinal or null, axis, outstanding check count and structural fingerprint. Free text, the Guide reason, transcript, titles, user words and authority are excluded.

```json
{
  "type": "wayz.guide",
  "v": 1,
  "map": "own-12345678901234567890",
  "action": "verify",
  "turn": 9,
  "entry": 1,
  "stop": null,
  "axis": "UI/UX",
  "count": 1,
  "fingerprint": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
```

A receipt marked `queued` means the router persisted the event. Check `love-bridge receipt UUID --id "wayz:$MAP"` for a client acknowledgment. Use the same sender ID when retrying. Each sender, target, map and Guide fingerprint gets a stable UUID, so restarts reuse the existing receipt within the router's retention window. An unacknowledged event can be delivered again. Make application handling idempotent by message ID.

Treat every notification as a hint. An old queued event may predate a stop or an updated plan. Confirm the current state and permissions with the map owner before doing work. Only the owning worker can read its followed map through Wayz. Never copy its session identity to another process to obtain access. Local mode trusts processes running as the same OS user. For restricted use, configure the bridge allowlist with the exact `wayz:MAP` identity (or override with `--id`), `find`, `send`, optional `receipt`, and explicit target IDs. Give the receiver `subscribe` permission. Subscribing to a map does not authenticate a peer.

## Reproduce the checks

`node --test test/wayz.test.mjs` uses isolated test sockets and synthetic recipients. With Agent Wayz installed, the integration test prepares a disposable manual map, imports an example review, starts the watcher, and checks the transition from quiet to work and verification. It never reads a real conversation.
