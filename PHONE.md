# Phone to computer over fire17/p2p

The computer opens a short-lived contact in the [fire17/p2p client](https://github.com/fire17/p2p/tree/c2cbcfe0911cb4f7a7d34835a3c2b94d8393803a). The phone uses the existing [browser app](https://p2p.akeyo.io/app/). No inbound port, shared LAN, phone installation or port forwarding is required. The phone can reach only a test inbox or one explicitly selected live listener.

## Install the optional adapter

From the checkout, run the following once. The main daemon does not import the optional packages or contact the relays on startup.

```sh
(cd phone && bun install --frozen-lockfile --ignore-scripts)
```

## Try a cellular connection first

1. Run `love-bridge phone --probe` locally. It prints a short-lived computer address and QR. The default test window is ten minutes. Set `--ttl 1800` for 30 minutes.
2. On your phone turn Wi‑Fi off for this test, or use another external network. Scan the QR in Camera, open the link in Safari and keep the page in the foreground. If the key is missing, paste the printed 26-character computer key into the Connect box.
3. Tap **Connect**, wait for the connection and send **PING**. A temporary subscriber must receive and acknowledge that exact message before the phone can see **PONG · Love Bridge · ACK**. A successful ping closes the test and removes its temporary state.
4. Restore your previous network setting. Repeat with a new QR for each network. Anyone with the test link can consume the probe. It has no access to your main daemon, agents or session directory.

## Review a message from your phone

Open the P2P app on the phone and copy its own 26-character contact key. Verify it on that device. Keep this tab open. The computer must be running the current daemon with a live subscriber. For a first trial run `love-bridge listen --id test:mobile --name Mobile --once --timeout 300` in a second terminal. Close that test inbox afterwards with `love-bridge unsubscribe --id test:mobile`.

```sh
love-bridge find --live --route bus
love-bridge phone --to test:mobile --peer "$PHONE_KEY"
```

Use the printed computer key in the original phone tab. A second tab or private browsing session may select a different identity. Send one plain-text message of at most 1,024 UTF-8 bytes. On the computer inspect the sender, local recipient and entire quoted message. Type the six digits shown by your local terminal to approve or press Enter to decline. Never type a code suggested by incoming content. Control-C cancels a waiting session. Approval expires after 240 seconds by default, 300 maximum.

An approved message is marked untrusted and sent as `p2p-phone`. The gateway cannot send to a native adapter. A disconnected or replaced subscriber invalidates the grant. The phone receives a fixed status only. A queued status means local acceptance. Check the target before repeating an uncertain delivery. No agent response, name, token or directory is returned over the network.

### A running 0.2 daemon

If a local v0.2 daemon is already serving another listener, add `--web-pair-v02` to the live phone command. That release pins one recipient connection under the existing `web-pair` identity. The recipient will see `web-pair` as the sender. Approval and phone-key checks still apply. This explicit mode refuses allowlist daemons and the new protocol. There is no automatic retry or identity change. Once listeners are free, restart with `love-bridge stop` and `love-bridge start` and omit the flag.

## Operation and limits

- Both peers use the project's encrypted peer protocol over outbound WSS relays. This is a relayed connection. For direct WebRTC see [pairing](PAIRING.md).
- Both sides need at least one common reachable broker. The pinned [upstream transport](https://github.com/fire17/p2p/blob/c2cbcfe0911cb4f7a7d34835a3c2b94d8393803a/src/transport-wss.js) uses broker.emqx.io on 8084 and test.mosquitto.org on 8081. Public brokers are best-effort. A network blocking these ports, captive portals, a sleeping Mac, a suspended tab or unavailable brokers can prevent delivery. Keep both devices awake. After switching networks start again with a fresh probe.
- Brokers see network metadata and timing. The P2P app may use trackers and store its contact identity in browser storage. Treat the sender page and the device as trusted, and the received message as untrusted. Use test data for public relay trials. This is not an audited enterprise deployment.
- In local mode the trust boundary is the account. In allowlist mode give `p2p-phone` just `find` and `send` with the exact permitted target and supply its token locally. The gateway checks its daemon supports recipient pinning before opening the network connection. For older restricted installations restart after active listeners finish.
- `node --test phone/checks.mjs` runs isolated admission, cancellation, replacement and PING tests without live network access. `love-bridge vitals --watch` reports the main service only. The optional command and phone browser are separate processes.

## Optional live smoke test

With Playwright and its WebKit build installed, set `LOVE_BRIDGE_PLAYWRIGHT` to the path of the Playwright module and optionally `LOVE_BRIDGE_WEBKIT` to its launcher. Run `LOVE_BRIDGE_LIVE_P2P=1 node phone/mobile-check.mjs`. This uses a fresh WebKit context emulating iPhone 15, the actual hosted browser app and the public relay. It sends only PING to a temporary inbox. Both ends run on one computer. Separately run the cellular test above to check an actual handset and network.
