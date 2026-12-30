import { readFileSync } from 'node:fs';

// Identical import-free module in the daemon and the interactive site.
// A missing or incompatible Love core must prevent startup.
const wasm = new WebAssembly.Module(readFileSync(new URL('../docs/bridge.wasm', import.meta.url)));
export const love = new WebAssembly.Instance(wasm).exports;
for (const name of [
  'dispatch',
  'authorize',
  'priority',
  'rank',
  'resume',
  'transition',
  'guide',
  'pair',
]) {
  if (typeof love['lb_' + name] !== 'function') throw new Error('LOVE_ABI_MISMATCH');
}

const routes = [undefined, 'discovery', 'bus', 'claude-peer', 'codex-context'];
export function routeId(name) {
  const id = routes.indexOf(name);
  return id < 0 ? 5 : id;
}
export const errors = [
  'DENIED',
  'INVALID_MESSAGE',
  'ROUTE_CHANGED',
  'NOT_FOUND',
  'NO_PEER_ROUTE',
  'MAP_MISMATCH',
  'NO_LIVE_LISTENER',
  'INBOX_FULL',
];
export const states = [
  'missing',
  'queued',
  'sending',
  'written',
  'held',
  'acked',
  'appended',
  'delivered',
  'denied',
  'expired',
  'refused',
  'dropped',
  'unavailable',
  'unknown',
  'cancelled',
];
