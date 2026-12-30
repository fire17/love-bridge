import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { randomInt } from 'node:crypto';
import { check } from '../src/protocol.mjs';

const help = `love-bridge phone --probe [--ttl 600] [--no-qr]
  Scan with the phone, tap Connect and send PING. Wait for PONG.
  A private temporary inbox handles only PING. No access to registered agents.
love-bridge phone --to ID --peer KEY [--ttl 240] [--no-qr]
  Copy the 26-character key from https://p2p.akeyo.io/app/ on the phone.
  Keep that tab open. Use the printed computer key in its Connect box.
  Inspect the full message here. Approval requires a local terminal.
  One UTF-8 message, maximum 1024 bytes. No native fallback or remote directory.
  --web-pair-v02 uses the pinned web-pair identity of a local v0.2 daemon.
  Both modes use the public WSS relays of fire17/p2p. See PHONE.md.`;

async function review({ key, to, text }, signal) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const code = String(randomInt(100000, 1000000));
  try {
    // JSON escaping keeps line breaks separate from the operator's prompt.
    console.error('Untrusted phone message from', key, 'to', to);
    console.error(JSON.stringify(text));
    const stop = new AbortController();
    rl.once('SIGINT', () => stop.abort());
    rl.once('close', () => stop.abort());
    return (
      (await rl.question('Type ' + code + ' to queue this exact text, or Enter to decline. ', {
        signal: AbortSignal.any([signal, stop.signal]),
      })) === code
    );
  } catch {
    return false;
  } finally {
    rl.close();
  }
}
export async function runPhone(args) {
  const { values: v } = parseArgs({
    args,
    options: {
      probe: { type: 'boolean' },
      'web-pair-v02': { type: 'boolean' },
      peer: { type: 'string' },
      to: { type: 'string' },
      ttl: { type: 'string' },
      'no-qr': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (v.help || !args.length) return console.log(help);
  check(
    v.probe || (v.to && v.peer && process.stdin.isTTY && process.stderr.isTTY),
    'PHONE_NEEDS_LOCAL_TERMINAL_AND_PEER_KEY'
  );
  const { openPhone } = await import('./channel.mjs').catch((error) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND')
      throw Error(
        'Install the phone adapter from the checkout with cd phone && bun install --frozen-lockfile --ignore-scripts'
      );
    throw error;
  });
  const qr = !v['no-qr'] ? (await import('qrcode-terminal')).default : null;
  const gate = await openPhone({
    probe: !!v.probe,
    webPairV02: !!v['web-pair-v02'],
    peerKey: v.peer,
    to: v.to,
    ttl: Number(v.ttl ?? (v.probe ? 600 : 240)),
    approve: v.probe ? undefined : review,
    notify: () => console.error('Phone connected over P2P.'),
  });
  const stop = () => gate.cancel();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (v['web-pair-v02']) console.error('Local v0.2. The recipient will see web-pair as the sender.');
    console.log(gate.url);
    if (qr) qr.generate(gate.url, { small: true });
    console.error('Computer key', gate.url.split('#')[1]);
    console.error(
      v.probe
        ? 'Tap Connect and send PING. An isolated subscriber will acknowledge it.'
        : 'Use the computer key in the phone tab whose key you selected. Awaiting one message for local review.'
    );
    console.error('Expires', new Date(gate.expiresAt).toLocaleTimeString(), '· Ctrl-C to cancel');
    const result = await gate.closed;
    console.log(JSON.stringify(result));
    if (!['acked', 'queued'].includes(result.status)) process.exitCode = 2;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await gate.cancel();
  }
}
