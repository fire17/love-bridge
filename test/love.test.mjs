import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { love } from '../src/love.mjs';

const design = await readFile(new URL('../love/bridge.love', import.meta.url), 'utf8');
const scenarios = {
  route: (route) => love.lb_dispatch(route, 0, 1, 0, 1, 0, 12, 0),
  guide: (member) => love.lb_dispatch(2, 2, 1, member, 1, 0, 12, 0),
  pair: (online) => love.lb_pair(1, 0, 0, online, 1),
  reconnect: (bound) => love.lb_resume(0, 1, 1, !bound),
};

test('the distributed Love core matches every example in the Flow plan', () => {
  const tests = design.split('\n').filter((line) => line.startsWith('test '));
  assert.ok(tests.length >= 13);
  for (const line of tests) {
    const [, name, input, expected] = /^test (\w+) (\d+) -> result (\d+)$/.exec(line);
    assert.equal(scenarios[name](Number(input)), Number(expected), line);
  }
});

if (process.env.LOVE_FLOW_RUNTIME) {
  test('Love Flow compiles the plan and verifies the same contract', async () => {
    const dir = resolve(process.env.LOVE_FLOW_RUNTIME);
    const { createPreview } = await import(pathToFileURL(join(dir, 'preview.mjs')));
    const preview = await createPreview(await readFile(join(dir, 'flow.wasm')));
    const result = preview(design, { action: 'check' });
    assert.ok(result.ok, result.message);
    assert.ok(result.plan.tests.length >= 13);
    for (const { input, expect } of result.plan.tests) {
      assert.equal(expect.name, 'result');
      assert.equal(scenarios[input.name](input.value), expect.value);
    }
  });
}
