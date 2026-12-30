# An authorized Guide turn in Codex

A [Guide](WAYZ.md) is a structured signal to recheck a map. A receipt confirms delivery. Starting a new model turn can use credits and run tools with the permissions of the existing thread. Keep that decision in the local owner application. The router, the phone gateway and the browser have no wake method. Ordinary peer messages never start a Codex turn.

## Two host situations

**The same app-server owns the thread.** A locally authorized controller may invoke one native wake for an acknowledged, actionable Guide. It needs the original owner environment, the exact live subscription and an idle thread on that server. The controller remains responsible for checking the user's latest instruction, stops, scope, consent and an exclusive claim on that event.

**Desktop owns the thread elsewhere.** A control socket can report `notLoaded` while the UI is active. Stop there. Leave the work pending for the owner. If the owner separately enables a supported heartbeat in that exact conversation, its next scheduled turn can check for an acknowledged pending Guide, claim it once and verify the result. This is periodic and may incur model costs. Bridge never creates, configures or invokes a heartbeat. It never resumes the transcript on a second host.

## Local controller

Use a long-lived listener such as the owner's Wayz guardian with the exact Codex ID and map. The canonical Guide sender is `wayz:MAP`. The sender and listener use their own credentials. The caller must inherit `CODEX_THREAD_ID` from the owner and use the control socket of that same host. Never set it to a search result.

```sh
love-bridge wake --map "$MAP" --to "codex:$CODEX_THREAD_ID" --fingerprint "$FINGERPRINT" --check
```

The fingerprint is the current 64-character lowercase hex Guide fingerprint. A check reads the current projection and live subscription, verifies thread ownership, state, membership of the loaded list and an empty submission queue. It does not require a receipt yet or start a turn. The normal router can audit connection and discovery.

Only after the exact event is acknowledged, authorized and claimed by the owner controller, run once.

```sh
love-bridge wake --map "$MAP" --to "codex:$CODEX_THREAD_ID" --fingerprint "$FINGERPRINT" --run
```

The command reads the Guide again, requires the canonical matching `acked` bus receipt, checks the subscription, policy and host again and records a durable attempt before the RPC. The default trust boundary is the OS account. Environment variables identify cooperating callers and do not authenticate hostile processes with the same privileges. With [allowlist mode](PROTOCOL.md#policy), grant the exact sender `find`, `send`, `receipt` and `wake` for the exact target. Restrict the listener to its own subscription. The `wake` permission is checked by the local command and does not add a bus operation.

| JSON status | Meaning |
| --- | --- |
| `ready` | Readiness at check time, no turn started |
| `started` | Host returned `turnId`. Compare `receiptId` and verify execution separately |
| `notLoaded`, `active`, `queued` | Wrong host, busy thread or pending input. Leave it alone |
| `unsupportedThread`, `systemError`, `unknownState`, `wrongThread`, `wrongOwner` | Unsupported target or state |
| `quiet`, `stale`, `not-subscribed`, `not-acked` | No matching live actionable delivery |
| `denied`, `unavailable`, `invalid` | Policy, dependency or request failure |
| `duplicate`, `duplicateOrBusy` | Prior attempt or competing caller |
| `unknown` | An attempt may have reached the host. Inspect with the owner before any further action |

The first two statuses exit 0. Other statuses exit 2. The `wake` field is true on acceptance, null on uncertainty and false otherwise. Never retry an ambiguous attempt automatically. The private `wake.sqlite` ledger stores target, map, fingerprint, state, timestamp and accepted turn ID. It keeps no body and has no automatic expiry. A crash during dispatch can leave a blocking reservation. Resolve it with the owner after determining what the host did.

There is no atomic idle-only start in the tested API. A concurrent host action can race the final check. Serialize launches in the owner controller. Do not mark a task done on a receipt, a start or a turn under a different ID.

## Verification

The [Codex app-server](https://developers.openai.com/codex/app-server/) request uses the installed experimental schema. The tested builds were CLI 0.178.0 and the 0.180.0-alpha.5.1 binary shipped with Desktop. A separate connection makes `turn/start` with `input: []`, `turnTrigger: "love-bridge-guide"` and the adapter's actual `toolOutput`. The retained output contains only the projected Guide, exact sender and target, and `trust: "untrusted"`. It includes no free-form Guide reason or message. Recheck the map before acting. Version support may vary.

For an authorized owner monitoring a turn, match the returned ID, a `functionCallOutput` item and a subsequent assistant response and completion. Verify the requested work independently. The isolated regression test also checks the following local rollout details, which can change between releases.

1. `event_msg.task_started` has matching `payload.turn_id` and nested `payload.turn_attribution.turn_trigger` equal to `love-bridge-guide`. A `turn_context` with the same ID follows.
2. Within that turn, `response_item` has `payload.type=function_call_output`, `name=wayz_guide`, `namespace=love_bridge` and a JSON string in `output`. Compare the full projection including map, recipient, sender, action and fingerprint. The output's own ID is not the turn ID.
3. Require a subsequent assistant message and `event_msg.task_complete` for the same turn. Reject interruptions or a different turn boundary. The production Bridge command does not read transcripts.

Run the offline test with Python, websockets, zstandard and an installed Codex binary. It creates a temporary home, a real local app-server, a synthetic Guide source, a separate live mailbox and a loopback Responses provider with no credentials. It verifies denial before acknowledgment, successful execution, absence of a user message for the event and duplicate suppression.

```sh
python3 test/codex-wake.py codex
```

The default provider emits deterministic responses. For real CPU inference, set `LOVE_BRIDGE_TEST_GGUF` to a local Qwen3 0.6B GGUF and put `llama-completion` on PATH. The provider projects only the latest tool output and asks the model to extract its action. The first result must be `plan`, followed after idle by `verify`. This tests the local transport and inference on a synthetic task. It does not validate a hosted model or automatic scheduling in the Desktop UI.
