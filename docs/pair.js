(() => {
  'use strict';
  const receiver = document.documentElement.dataset.side === 'receiver';
  const el = id => document.getElementById(id);
  const show = (id, visible = true) => { el(id).hidden = !visible; };
  const put = (id, value) => { el(id).textContent = value; };
  const bytes = value => new TextEncoder().encode(value);
  const hex = data => Array.from(new Uint8Array(data), n => n.toString(16).padStart(2, '0')).join('').toUpperCase();
  const open = () => channel?.readyState === 'open';
  const expired = () => expiresAt && Date.now() >= expiresAt;
  const panels = ['begin', 'exchange', 'proof', 'compose', 'review', 'decision', 'outcome'];
  let session, room, expiresAt, timer, pc, channel, pin, ticket;
  let finished = false, submitting = false, received = false, ready = false;

  function screen(step, title, guide, state, ...ids) {
    for (const id of panels) show(id, ids.includes(id));
    put('label', step);
    put('title', title);
    put('guide', guide);
    put('state', state);
    put('notice', '');
    show('error', false);
    if (document.activeElement !== document.body) el('title').focus();
  }

  function problem(message, field) {
    put('error', message);
    show('error');
    el(field)?.focus();
  }

  async function local(path, input = {}, keepalive = false) {
    if (!receiver || !session) throw Error();
    const response = await fetch('/' + path, {
      method: 'POST', mode: 'same-origin', credentials: 'omit', redirect: 'error', keepalive,
      headers: { 'Authorization': 'Bearer ' + session, 'Content-Type': 'application/json' },
      body: JSON.stringify(input)
    });
    if (!response.ok) throw Error();
    return response.json();
  }

  function end(title, detail, state = 'Closed') {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    if (session && !submitting) local('cancel', {}, true).catch(() => {});
    session = ticket = null;
    if (channel) channel.close();
    pc?.close();
    show('cancel', false);
    show('timer', false);
    screen('03 / 03    ' + state, title, 'This one-time connection is closed.', state, 'outcome');
    put('result', state);
    put('next', detail);
    show('again', !receiver);
    for (const id of ['invite', 'answer', 'signal', 'sender', 'body']) el(id).value = '';
    for (const id of ['message', 'fingerprint', 'alias', 'code']) put(id, '');
  }

  function startTimer() {
    show('timer');
    show('cancel');
    const tick = () => {
      const left = Math.ceil((expiresAt - Date.now()) / 1000);
      if (left <= 0) return lost('Time is up.');
      put('timer', Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0'));
      el('timer').classList.toggle('urgent', left <= 30);
    };
    timer = setInterval(tick, 500);
    tick();
  }

  function lost(reason) {
    const action = submitting ? 'The result is unknown. Check with the recipient before trying again.' :
      receiver ? 'Run love-bridge pair again for a new invitation.' : 'Ask for a fresh invitation and try again.';
    end(reason, action, submitting ? 'Unknown' : 'Closed');
  }

  function cancel() {
    if (receiver && open()) channel.send('declined');
    end('Pairing cancelled.', 'No new message can enter this connection.', 'Cancelled');
  }

  async function copy(id, button) {
    const field = el(id);
    try {
      await navigator.clipboard.writeText(field.value);
      const original = el(button).dataset.label ||= el(button).textContent;
      put(button, 'Copied');
      setTimeout(() => put(button, original), 1300);
    } catch {
      field.select();
      put('notice', 'Use your device’s copy command for the selected text.');
    }
  }

  // Both certificates participate in the same short code, in offer/answer order.
  function fingerprint(sdp) {
    const all = sdp.match(/^a=fingerprint:.*$/gmi) || [];
    if (all.length !== 1 || !/^a=fingerprint:sha-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(all[0]))
      throw Error();
    return all[0].split(' ')[1].replaceAll(':', '').toUpperCase();
  }

  async function proof() {
    const local = fingerprint(pc.localDescription.sdp);
    pin = fingerprint(pc.remoteDescription.sdp);
    const pair = receiver ? local + pin : pin + local;
    const digest = await crypto.subtle.digest('SHA-256', bytes('Love Bridge 1 ' + room + ' ' + pair));
    put('code', hex(digest).slice(0, 16).match(/.{4}/g).join(' '));
    put('fingerprint', pin.match(/.{2}/g).join(':'));
    ready = true;
    if (open()) connected();
  }

  function encode() {
    const { type, sdp } = pc.localDescription;
    return 'LB1.' + btoa(JSON.stringify({ room, expiresAt, type, sdp }));
  }

  function decode(input, type) {
    const str = input.trim();
    if (!str.startsWith('LB1.') || str.length > 50000) throw Error();
    const x = JSON.parse(atob(str.slice(4)));
    if (typeof x.room !== 'string' || !/^[a-f0-9-]{36}$/.test(x.room) ||
        !Number.isSafeInteger(x.expiresAt) || x.expiresAt <= Date.now() ||
        x.expiresAt - Date.now() > 300000 || x.type !== type ||
        typeof x.sdp !== 'string' || x.sdp.length > 32000 ||
        (x.sdp.match(/^m=/gmi) || []).length !== 1 ||
        !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/m.test(x.sdp)) throw Error();
    fingerprint(x.sdp);
    return x;
  }

  async function gather(description) {
    await pc.setLocalDescription(description);
    if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
      const timeout = setTimeout(resolve, 6000);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(timeout); resolve(); }
      };
    });
    if (!pc.localDescription.sdp.includes('a=candidate:')) throw Error();
    el('signal').value = encode();
  }

  function bind(data) {
    if (channel || data.label !== 'love-bridge-v1' || !data.ordered || data.protocol !== '') return data.close();
    channel = data;
    data.onopen = connected;
    data.onmessage = receiver ? preview : receipt;
    data.onclose = () => { if (!(receiver && submitting)) lost('Connection closed.'); };
    if (open()) connected();
  }

  function connected() {
    if (!ready || finished || received || submitting) return;
    document.body.classList.add('paired');
    screen('02 / 03    Verify', receiver ? 'Waiting for a message.' : 'Write your message.',
      receiver ? 'Check the code with the sender. You’ll see the full message before deciding.' :
        'Verify the code with the recipient. They’ll review one message before it can reach the agent.',
      'Connected', 'proof', ...(receiver ? [] : ['compose', 'decision']));
  }

  async function generate() {
    const stun = el('stun').value.trim();
    if (stun && !/^stun:[a-z0-9.-]+(?::\d{1,5})?$/i.test(stun))
      return problem('Use a STUN address such as stun:host:3478 or leave it blank.', 'stun');
    let offer;
    if (!receiver) {
      try { offer = decode(el('invite').value, 'offer'); }
      catch { return problem('Paste a complete, unexpired LB1 invitation. A reply or private URL won’t work here.', 'invite'); }
      room = offer.room;
      expiresAt = offer.expiresAt;
      startTimer();
    } else room = crypto.randomUUID();
    el('generate').disabled = true;
    show('error', false);
    put('notice', 'Gathering connection details…');
    try {
      pc = new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && !submitting) lost('Couldn’t connect.');
      };
      if (receiver) {
        bind(pc.createDataChannel('love-bridge-v1'));
        await gather(await pc.createOffer());
      } else {
        pc.ondatachannel = e => bind(e.channel);
        await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
        await gather(await pc.createAnswer());
        await proof();
      }
      if (finished) return;
      screen('01 / 03    Pair browsers', receiver ? 'Invite the sender.' : 'Send back your reply.',
        receiver ? 'Share both items through a private channel. Keep this local tab open.' :
          'Copy the reply to the person who invited you. Keep this tab open until they connect.', 'Pairing', 'exchange');
      if (receiver) {
        show('shareUrl');
        show('answerInput');
        put('shareLabel', '2. Share the invitation privately');
        put('copy', 'Copy invitation');
      }
    } catch { lost('Couldn’t create a connection.'); }
  }

  async function answer() {
    let reply;
    try {
      reply = decode(el('answer').value, 'answer');
      if (reply.room !== room || reply.expiresAt !== expiresAt) throw Error();
    } catch { return problem('Paste the complete reply for this invitation before it expires.', 'answer'); }
    el('connect').disabled = true;
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: reply.sdp });
      if (finished) return;
      screen('02 / 03    Verify', 'Connecting…',
        'Keep both pages open. If this network blocks direct traffic, try a trusted STUN server with a new invitation.',
        'Pairing', 'proof');
      await proof();
    } catch { lost('Couldn’t connect.'); }
  }

  async function preview(e) {
    if (!ready || received || finished || expired()) return;
    received = true;
    try {
      if (typeof e.data !== 'string' || e.data.length > 16384) throw Error();
      const data = JSON.parse(e.data);
      if (data.v !== 1 || Object.keys(data).length !== 3) throw Error();
      const result = await local('preview', { sender: data.sender, text: data.text, fingerprint: pin });
      if (finished || !open()) return;
      if (result.fingerprint !== pin || result.text !== data.text || result.sender !== data.sender) throw Error();
      ticket = result.ticket;
      put('alias', result.sender);
      put('message', result.text);
      put('commit', 'Approve this message');
      show('decline');
      screen('03 / 03    Review', 'Approve this message?',
        'The sender chose this name. Check the code, the full text and the recipient. Approval queues this exact text once.',
        'Review', 'proof', 'review', 'decision');
    } catch { lost('Invalid message.'); }
  }

  function receipt(event) {
    if (submitting || event.data === 'declined') complete(event.data);
  }

  function complete(status) {
    if (status === 'queued') end('Message queued.', 'The local inbox accepted the message. Reading and action are unconfirmed.', 'Queued');
    else if (status === 'acked') end('Message received.', 'The listener acknowledged the message. Action is unconfirmed.', 'Received');
    else if (status === 'declined') end('Message declined.', 'The recipient closed the request without approval.', 'Declined');
    else if (status === 'unavailable') end('Recipient unavailable.', 'The local listener or permission changed. Start a new pairing when ready.', 'Unavailable');
    else lost('No confirmation.');
  }

  async function commit(e) {
    if (!e.isTrusted || !el('confirmed').checked || submitting || finished || !open() || expired()) return;
    const sender = el('sender').value.trim(), text = el('body').value;
    if (!receiver) {
      if (!/^[\p{L}\p{N}\p{M} ._@()-]{1,48}$/u.test(sender)) return problem('Enter your display name without special characters.', 'sender');
      if (!text.trim() || bytes(text).length > 4096 || /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text))
        return problem('Enter up to 4096 bytes of plain text. Remove invisible formatting or control characters.', 'body');
    } else if (!ticket) return;
    submitting = true;
    el('commit').disabled = true;
    if (receiver) {
      show('cancel', false);
      show('decline', false);
      put('notice', 'Checking the recipient…');
      try {
        const { status } = await local('approve', { ticket, approved: el('confirmed').checked, fingerprint: pin });
        if (open()) channel.send(status);
        complete(status);
      } catch { lost('No confirmation.'); }
    } else {
      try {
        channel.send(JSON.stringify({ v: 1, sender, text }));
        screen('03 / 03    Review', 'Waiting for review.',
          'The recipient can now approve or decline this message. Keep this page open for their decision.',
          'Review', 'proof');
        put('cancel', 'Close');
      } catch { lost('No confirmation.'); }
    }
  }

  async function init() {
    if (window.self !== window.top)
      return end('Open this page directly.', 'Use a separate browser tab for pairing.');
    if (location.protocol === 'file:') el('home').removeAttribute('href');
    if (receiver) {
      session = location.hash.slice(1);
      history.replaceState(null, '', '/');
      el('home').removeAttribute('href');
      put('role', 'Receiver');
      show('offerInput', false);
      show('localHelp', false);
      put('generate', 'Create invitation');
      put('title', 'Invite a peer.');
      put('guide', 'Only one message can reach this agent. You decide after reviewing its contents.');
    }
    if (!window.isSecureContext || !window.RTCPeerConnection || !crypto.subtle)
      return end('Browser unsupported.', 'Use a modern browser on HTTPS, localhost or a trusted local file.');
    if (receiver) {
      try {
        const info = await local('claim');
        session = info.session;
        expiresAt = info.expiresAt;
        put('recipient', info.to);
        show('target');
        startTimer();
      } catch { return lost('Link unavailable.'); }
    }
    el('generate').disabled = false;
  }

  el('generate').onclick = generate;
  el('connect').onclick = answer;
  el('copy').onclick = () => copy('signal', 'copy');
  el('copyUrl').onclick = () => copy('publicUrl', 'copyUrl');
  el('cancel').onclick = () => submitting ? lost('Review still pending.') : cancel();
  el('decline').onclick = cancel;
  el('again').onclick = () => location.reload();
  el('body').oninput = () => put('count', bytes(el('body').value).length + ' / 4096 bytes');
  el('confirmed').onchange = () => { el('commit').disabled = !el('confirmed').checked; };
  el('commit').onclick = commit;
  window.addEventListener('pagehide', () => { if (!finished && !submitting) cancel(); });
  init().catch(() => lost('Link unavailable.'));
})();
