# Love Bridge

[Website](https://lovebridge.akeyo.io) · [Protocol](PROTOCOL.md) · [Wayz guides](WAYZ.md) · [עברית](README.he.md)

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
