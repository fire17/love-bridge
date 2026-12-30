import { connect as dial } from 'node:net';
import { once } from 'node:events';
import { lstatSync } from 'node:fs';
import { home, socketPath, messageId, lines, check } from './protocol.mjs';

export { messageId };
export async function connect({
  id,
  dir = home(),
  webPairV02 = false,
  token = process.env.LOVE_BRIDGE_TOKEN || process.env.LOVE_BUS_TOKEN,
} = {}) {
  const path = socketPath(dir);
  const folder = lstatSync(dir),
    sock = lstatSync(path);
  check(
    folder.isDirectory() &&
      sock.isSocket() &&
      [folder, sock].every((s) => s.uid === process.getuid() && !(s.mode & 0o077)),
    'UNSAFE_SOCKET'
  );
  const socket = dial({ path });
  const pending = new Map(),
    inbox = [],
    waits = [];
  let seq = 0,
    mode,
    scoped = false;
  const slots = [];
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    for (const req of pending.values()) req.reject(Error('DISCONNECTED'));
    for (const notify of waits.splice(0)) notify(null);
    for (const resume of slots.splice(0)) resume();
  });
  lines(socket, 3 * 1024 * 1024, (msg) => {
    if (msg.event === 'peer') {
      if (waits.length) waits.shift()(msg);
      else inbox.push(msg);
      return;
    }
    const req = pending.get(msg.n);
    if (msg.error) req?.reject(Object.assign(Error(msg.error), { code: msg.error }));
    else req?.resolve(msg.result);
  });
  async function request(op, args = {}) {
    if (args.map !== undefined || (args.live && op === 'send') || args.profile?.maps !== undefined)
      check(scoped, 'BRIDGE_UPGRADE_REQUIRED');
    while (pending.size >= 48 && !socket.destroyed) await new Promise((resolve) => slots.push(resolve));
    const n = ++seq;
    return new Promise((resolve, reject) => {
      check(!socket.destroyed, 'DISCONNECTED');
      const frame = JSON.stringify({ ...args, n, op }) + '\n';
      check(Buffer.byteLength(frame) <= 131072, 'FRAME_TOO_LARGE');
      const timer = setTimeout(() => {
        socket.destroy();
      }, 10000);
      pending.set(n, {
        resolve: (value) => {
          clearTimeout(timer);
          pending.delete(n);
          resolve(value);
        },
        reject: (e) => {
          clearTimeout(timer);
          pending.delete(n);
          reject(e);
        },
      });
      socket.write(frame);
    }).finally(() => slots.shift()?.());
  }
  try {
    await once(socket, 'connect');
    const hello = await request('hello', { v: 1, id, token });
    mode = hello.mode;
    scoped = hello.scoped === true;
    if (webPairV02)
      check(
        id === 'web-pair' && hello.mode === 'local' && scoped && hello.phonePin === undefined,
        'REQUIRES_LOCAL_V02'
      );
    if (id === 'p2p-phone') check(hello.phonePin === true, 'BRIDGE_UPGRADE_REQUIRED');
  } catch (e) {
    socket.destroy();
    throw e;
  }
  return {
    id,
    mode,
    close: () => socket.destroy(),
    find: (q = '', options = {}) => request('find', { ...options, q }),
    subscribe: (profile) => request('subscribe', { profile }),
    unsubscribe: () => request('unsubscribe'),
    next(timeout = 0) {
      if (inbox.length) return Promise.resolve(inbox.shift());
      if (socket.destroyed) return Promise.resolve(null);
      return new Promise((resolve) => {
        let timer;
        const notify = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        waits.push(notify);
        if (timeout > 0)
          timer = setTimeout(() => {
            waits.splice(waits.indexOf(notify), 1);
            resolve(null);
          }, timeout);
      });
    },
    ack: (id) => request('ack', { id }),
    send: (to, text, id = messageId(), route, scope) =>
      request('send', { to, text, id, route, ...(scope === true ? { live: true } : { map: scope }) }),
    receipt: (id) => request('receipt', { id }),
    status: () => request('status'),
    audit: (limit = 20) => request('audit', { limit }),
    stop: () => request('stop'),
  };
}
