import { love } from './love.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { check, plain, identity, valid } from './protocol.mjs';

const actions = ['find', 'subscribe', 'send', 'receipt', 'audit', 'status', 'stop', 'wake'];
export function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function readPolicy(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { mode: 'local', authenticate: () => true, allow: () => true, visible: () => true };
  }
  check(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'POLICY_PERMISSIONS');
  let config;
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    check(false, 'INVALID_POLICY');
  }
  const rules = new Map();
  check(config?.mode === 'allowlist' && plain(config.peers), 'INVALID_POLICY');
  for (const [id, item] of Object.entries(config.peers)) {
    check(
      valid(identity, id) &&
        plain(item) &&
        valid(/^[a-f0-9]{64}$/, item.sha256) &&
        Array.isArray(item.allow) &&
        item.allow.every((a) => actions.includes(a)) &&
        Array.isArray(item.targets) &&
        item.targets.every((t) => t === '*' || valid(identity, t)),
      'INVALID_POLICY'
    );
    rules.set(id, item);
  }
  function allowed(id, op, target) {
    const rule = rules.get(id);
    return (
      love.lb_authorize(
        1,
        !!rule,
        rule?.allow.includes(op),
        !!target,
        rule?.targets.includes(target),
        rule?.targets.includes('*')
      ) === 1
    );
  }
  const visible = (id, target) => allowed(id, 'find', target);
  return {
    mode: 'allowlist',
    visible,
    authenticate: (id, token) =>
      typeof token === 'string' && token.length >= 32 && rules.get(id)?.sha256 === digest(token),
    allow: allowed,
  };
}
