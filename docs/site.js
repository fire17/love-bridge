const el = (id) => document.getElementById(id);
const targets = {
  bus: [
    2,
    'agent:qa',
    'bus',
    'The listener on the Guide’s map can receive this event and acknowledge it.',
  ],
  claude: [
    3,
    'claude:review',
    'claude-peer',
    'The native peer adapter can submit this event. Claude Code can hold or refuse it.',
  ],
  codex: [
    4,
    'codex:build',
    'codex-context',
    'The loaded thread can receive an agent item. This does not start a new turn.',
  ],
  index: [
    1,
    'agent:archive',
    'discovery',
    'This session is indexed for search only. Open a listener to receive events.',
  ],
};
const selected = () => targets[document.querySelector('[name=target]:checked').value];
const statusText = (label, reason) => {
  el('route').textContent = label;
  el('reason').textContent = reason;
};
let love,
  timer,
  failed = false;
function reset() {
  clearTimeout(timer);
  el('signal').setAttribute('visibility', 'hidden');
  const [, target] = selected();
  el('target').textContent = target;
  if (love) statusText('Ready', 'Select a destination and test whether the event can be sent.');
  if (failed)
    statusText(
      'Unavailable',
      'The Love module could not load. Reload online or run the local demo below.'
    );
}
document.querySelectorAll('input').forEach((field) => field.addEventListener('change', reset));
window.addEventListener('pageshow', reset);
el('run').addEventListener('click', () => {
  if (!love) return;
  reset();
  const [route, , name, reason] = selected();
  const scope = el('restrict').checked ? (route === 2 ? 1 : 2) : 0;
  const size = new TextEncoder().encode('Build 42 is ready for review.').length;
  const decision = love.lb_dispatch(route, 0, 1, scope, route > 1, 0, size, 0);
  if (decision === 14) return statusText('No peer route', reason);
  if (decision === 15)
    return statusText(
      'Map mismatch',
      'Only a subscriber on the same map can receive this event. Select Guide listener or remove the map restriction.'
    );
  if (decision !== route) return statusText('Blocked', 'The routing core refused this event.');
  statusText(name, reason);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches && el('crossing').beginElement) {
    el('signal').setAttribute('visibility', 'visible');
    el('crossing').beginElement();
    timer = setTimeout(() => el('signal').setAttribute('visibility', 'hidden'), 950);
  }
});
const recipes = {
  start: [el('steps').textContent, el('setup-info').textContent, el('commands').textContent],
  phone: [
    'Try your phone.',
    'After setup, run this in the love-bridge folder on your computer. The QR opens a ten-minute test inbox with no access to your agents.',
    '(cd phone && bun install --frozen-lockfile --ignore-scripts) &&\nnode bin/love-bridge.mjs phone --probe',
  ],
  vitals: [
    'Time a delivery.',
    'After setup, run this in the love-bridge folder. Compare lookup time with delivery time and the full wait for acknowledgment.',
    'node bin/love-bridge.mjs bench',
  ],
};
let copyTimer;
function showRecipe() {
  const name = location.hash.slice(1);
  if (!Object.hasOwn(recipes, name)) return;
  const [title, info, commands] = recipes[name];
  el('steps').textContent = title;
  el('setup-info').textContent = info;
  el('commands').textContent = commands;
  clearTimeout(copyTimer);
  el('copy').textContent = 'Copy commands';
  for (const link of document.querySelectorAll('.recipes a')) {
    const selected = link.hash === location.hash;
    if (selected) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
    el('help-' + link.hash.slice(1)).hidden = !selected;
  }
}
for (const event of ['hashchange', 'pageshow']) window.addEventListener(event, showRecipe);
showRecipe();
el('copy').addEventListener('click', async () => {
  const code = el('commands');
  const commands = code.textContent;
  try {
    await navigator.clipboard.writeText(commands);
    if (code.textContent !== commands) return;
    el('copy').textContent = 'Copied ✓';
  } catch {
    if (code.textContent !== commands) return;
    const range = document.createRange();
    range.selectNodeContents(code);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    el('copy').textContent = 'Selected · copy manually';
  }
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => (el('copy').textContent = 'Copy commands'), 2800);
});
(async () => {
  try {
    const response = await fetch('bridge.wasm');
    if (!response.ok) throw Error('Unavailable');
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
    if (typeof instance.exports.lb_dispatch !== 'function') throw Error('Wrong module');
    love = instance.exports;
    el('run').disabled = false;
  } catch {
    failed = true;
  }
  reset();
})();
