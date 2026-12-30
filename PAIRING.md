# One browser message to a local agent

Use this when someone on another device wants to send **one piece of text** to an agent already listening on your computer. You pick the agent first. You inspect the message and approve or decline it locally. The other person never sees the list of sessions or the local bridge token.

## On the computer running the agent

Start the bridge if needed and find a live subscriber.

    love-bridge start
    love-bridge find --route bus --live

For a private trial, open another terminal and leave this test subscriber running.

    love-bridge listen --id inbox:demo --name "Demo inbox" --once

Use the exact ID shown in the directory.

    love-bridge pair --to inbox:demo

1. Open the printed **private** loopback URL on this computer. Anyone on this computer who claims that URL first can control the approval page. Keep terminal output, clipboard history and screen shares private.
2. Check the local recipient ID and select **Create invitation**. Share the public sender page and the invitation code with the intended person through a private channel. Keep the local page open.
3. Paste their reply code into the local page and select **Connect**.
4. Compare all four groups of the displayed verification code over a trusted, independent call or conversation. The code incorporates both WebRTC certificates. The display name is self-reported. A mismatch means you should cancel immediately.
5. Read the complete text. Confirm the code match and press **Approve this message** only if you want this exact text queued. **Decline**, closing the tab before approval or pressing Control-C cancels the attempt. Start a new pair if you reload or lose the page.

The default window lasts 180 seconds. Set a different limit with the optional flag shown below. The maximum is 300 seconds.

    love-bridge pair --to inbox:demo --ttl 240

## On the sender's device

Open the [sender page](https://lovebridge.akeyo.io/connect.html) or open [docs/connect.html](docs/connect.html) from a trusted local copy with pair.js and pair.css alongside it. Paste the invitation and select **Create reply**. Return the reply code through the same private channel. Leave the tab open.

After comparing codes, enter a display name and a plain-text message of up to 4,096 UTF-8 bytes. Confirm that the codes match and select **Send for review**. Once sent for review, closing the sender's tab does not guarantee withdrawal. Keep the page open for the outcome.

## What the result means

- **Queued** means the live listener's local inbox accepted the text. There is no proof the agent read or acted on it. The CLI prints a receipt ID when a send was attempted.
- **Declined**, **cancelled** or **expired** ends this pairing without local approval.
- **Unavailable** means the listener or authorization is no longer available.
- **Unknown** means the result could not be confirmed. Check with the recipient before creating a fresh invitation. There are no automatic retries.

The agent receives only the approved text from the local identity named **web-pair**, marked untrusted. A message grants no tool permissions. Display name, verification code and browser fingerprint stay outside the agent message. The remote browser receives a status only. This is a one-way delivery flow.

## Scope and protection

The bridge listens on an ephemeral IPv4 loopback port. Its first URL has a one-use fragment. The local page removes the fragment and exchanges it for a memory-only capability. The server checks the exact Host, Origin, same-origin fetch metadata and bearer capability. It stages a single immutable preview. Approval identifies that preview and its browser fingerprint. The Love core checks approval, lifetime, prior consumption, liveness and target match before any send. The daemon also checks the pinned bus route and active listener at dispatch. A native harness route cannot substitute for a subscriber.

A trusted local browser and OS account are required. Local software able to read the private URL, terminal, browser state or bridge credentials is inside that trust boundary. In allowlist mode, provision **web-pair** with find and send access only to the intended ID and supply its token to the local command via LOVE_BRIDGE_TOKEN. Do not send that token to anyone. In open local mode callers choose their own IDs. For separate organizations or mutually untrusted users, use an authenticated deployment with independent identity and policy review.

The app exchanges offer and answer codes manually without a public signaling service. The WebRTC data channel uses the browsers' encrypted transport. Only data is exchanged. No camera or microphone is requested. Network candidates can disclose addresses to the other peer and the invitation and reply codes may contain those addresses. Use private channels and trusted peers. The public page host can see normal page requests. The page does not send it message content or pairing codes.

Direct connections usually work best on the same network. Both pages have **Network settings** for an optional, explicitly chosen STUN server. A STUN server can observe your IP address. There is no default STUN service or TURN fallback. Firewalls, network address translation, mDNS restrictions, unsupported browsers or clocks out of sync can prevent a connection. Use a current browser. If pairing stalls, cancel, check both network settings and start again. Never expose the loopback port, IPC socket or browser capability to the network.

## Repeatable checks

Run the ordinary tests from the project root.

    node --test test/pair.test.mjs

The optional browser test uses two clean Chromium contexts, an offline sender page and a synthetic subscriber. Set LOVE_BRIDGE_PLAYWRIGHT to the absolute path of an installed playwright-core/index.mjs. If needed, set LOVE_BRIDGE_CHROME to the local Chrome executable. Run the same test command. It verifies matching codes, literal mixed-language text, the absence of delivery before confirmation, a decline and a single successful queue. No live agent or external signaling service is needed.
