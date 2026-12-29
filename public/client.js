'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  // ---------- rules text ----------
  const rulesHtml = $('#rulesTpl').innerHTML;
  $('#rules').innerHTML = rulesHtml;
  $('#rules2').innerHTML = rulesHtml;

  // ---------- lobby ----------
  const params = new URLSearchParams(location.search);
  $('#name').value = localStorage.getItem('castor:name') || '';
  $('#room').value = (params.get('room') || '').toUpperCase();
  const randomCode = () => Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[Math.floor(Math.random() * 24)]).join('');
  $('#newBtn').onclick = () => { $('#room').value = randomCode(); join(); };
  $('#joinBtn').onclick = join;
  $('#room').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  $('#name').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });

  let ws = null, roomCode = null, myId = null, state = null, joined = false;

  function join() {
    const name = $('#name').value.trim();
    const room = $('#room').value.trim().toUpperCase();
    if (!name) return ($('#lobbyErr').textContent = 'Enter a name');
    if (room.length < 3) return ($('#lobbyErr').textContent = 'Enter a room code (3–6 characters)');
    localStorage.setItem('castor:name', name);
    roomCode = room;
    connect(name);
  }

  function connect(name) {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'join', room: roomCode, name, token: sessionStorage.getItem('castor:token:' + roomCode) }));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.t === 'joined') {
        joined = true; myId = msg.id;
        sessionStorage.setItem('castor:token:' + msg.room, msg.token);
        history.replaceState(null, '', '?room=' + msg.room);
        $('#lobby').classList.add('hidden');
        $('#game').classList.remove('hidden');
        $('#roomCode').textContent = msg.room;
        layout();
      } else if (msg.t === 'state') {
        onState(msg.state);
      } else if (msg.t === 'cursor') {
        onCursor(msg);
      } else if (msg.t === 'left') {
        backToMenu();
      } else if (msg.t === 'error') {
        if (!joined) $('#lobbyErr').textContent = msg.msg; else toast(msg.msg, 'err');
      }
    };
    ws.onclose = (ev) => {
      if (ev.code === 4000) { toast('Opened in another tab', 'err'); return; }
      if (joined) { toast('Disconnected — reconnecting…', 'err'); setTimeout(() => connect(name), 1500); }
    };
  }

  // ---------- leave / end game ----------
  $('#leaveBtn').onclick = () => {
    const mid = state && state.phase !== 'lobby';
    if (mid && !confirm('Leave the game? Your seat and cards will be given up.')) return;
    joined = false; // stop auto-reconnect
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'leave' })); else backToMenu();
  };
  $('#endGameBtn').onclick = () => {
    if (confirm('End the game for everyone? Final scores are shown in the log and everyone returns to the lobby.')) act('endGame');
  };
  function backToMenu() {
    joined = false;
    if (ws) { ws.onclose = null; ws.close(); ws = null; }
    if (roomCode) sessionStorage.removeItem('castor:token:' + roomCode);
    state = null; myId = null;
    remote.clear();
    $('#cursors').innerHTML = '';
    $('#results').classList.add('hidden');
    $('#game').classList.add('hidden');
    $('#lobby').classList.remove('hidden');
    $('#lobbyErr').textContent = '';
    history.replaceState(null, '', location.pathname);
  }

  const act = (a, args) => ws && ws.readyState === 1 && ws.send(JSON.stringify({ t: 'act', a, args }));

  $('#copyLink').onclick = async () => {
    const url = `${location.origin}${location.pathname}?room=${roomCode}`;
    try { await navigator.clipboard.writeText(url); toast('Invite link copied'); } catch { prompt('Share this link', url); }
  };

  // ---------- geometry ----------
  // Each viewer sees the table rotated so their own seat is at the bottom.
  // "Canonical" frame = player 0's view. Cursor positions travel in canonical
  // coordinates (centered, in units of table size) so everyone sees them in
  // the right place regardless of their own rotation.
  let S = 600;
  function layout() {
    const wrap = $('#tableWrap').getBoundingClientRect();
    S = Math.max(320, Math.min(wrap.width, wrap.height) - 8);
    document.documentElement.style.setProperty('--s', S + 'px');
    const n = state ? state.players.length : 2;
    const cw = S * (n <= 3 ? 0.075 : n <= 5 ? 0.064 : 0.054);
    document.documentElement.style.setProperty('--cw', cw + 'px');
    if (state) render();
  }
  window.addEventListener('resize', layout);

  const myIndex = () => Math.max(0, state.players.findIndex((p) => p.id === myId));
  const beta = () => (2 * Math.PI * myIndex()) / state.players.length;
  const rot = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];

  // ---------- state ----------
  let lastLogId = 0, lastDiscard = 0, resultsHidden = false, lastPhase = null;
  // Final-snaps countdown: the server sends the time left; tick it locally.
  let finalDeadline = null, countdownTimer = null;
  function updateCountdown() {
    if (!finalDeadline) return;
    const secs = Math.max(0, Math.ceil((finalDeadline - Date.now()) / 1000));
    for (const n of document.querySelectorAll('.final-count')) n.textContent = secs;
  }
  function onState(s) {
    const firstState = !state;
    finalDeadline = s.finalMs != null ? Date.now() + s.finalMs : null;
    if (finalDeadline && !countdownTimer) countdownTimer = setInterval(updateCountdown, 250);
    if (!finalDeadline && countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    const nChanged = state && state.players.length !== s.players.length;
    state = s;
    if (firstState) lastLogId = s.log.length ? s.log[s.log.length - 1].id : 0;
    for (const l of s.log) if (l.id > lastLogId) { if (l.kind !== 'info') toast(l.text, l.kind); lastLogId = l.id; }
    if (s.phase !== lastPhase) { resultsHidden = false; lastPhase = s.phase; }
    if (firstState || nChanged) layout(); else render();
  }

  function render() {
    renderSeats();
    renderCenter();
    renderSide();
    renderFooter();
    renderResults();
    renderMath();
    applyRemoteHovers();
    renderCursorsHeld();
  }

  const playerById = (id) => state.players.find((p) => p.id === id);
  const isMyTurn = () => state.phase === 'play' && state.turn === myId;

  function cardEl(face, flip) {
    const c = el('div', 'card ' + (face ? 'face' + (face.red ? ' red' : '') : 'back'));
    if (face) {
      c.innerHTML = `<div class="inner"><span class="rank">${face.rank}<span class="suit">${face.suit}</span></span></div><span class="val">${face.value}</span>`;
    }
    if (flip) c.classList.add('flip');
    return c;
  }

  // What a plain click on this card would do for me right now (null = snap).
  function clickAction(owner) {
    if (!state || state.phase !== 'play') return null;
    if (!isMyTurn()) return null;
    if (state.turnPhase === 'holding') return owner === myId ? 'swap' : null;
    if (state.turnPhase === 'power' && state.power.step === 'select') {
      const t = state.power.type;
      if (t === 'peekSelf') return owner === myId ? 'select' : null;
      return 'select';
    }
    return null;
  }

  function renderSeats() {
    const seats = $('#seats');
    seats.innerHTML = '';
    const n = state.players.length;
    const m = myIndex();
    const R = n <= 2 ? 0.34 : 0.36;
    state.players.forEach((p, i) => {
      const phi = Math.PI / 2 + (2 * Math.PI * (i - m)) / n;
      const deg = (360 * (i - m)) / n;
      const norm = ((deg % 360) + 360) % 360;
      const flip = norm > 90 && norm < 270;
      const seat = el('div', 'seat');
      if (state.turn === p.id) seat.classList.add('turn');
      if (!p.connected) seat.classList.add('offline');
      seat.style.left = (0.5 + R * Math.cos(phi)) * S + 'px';
      seat.style.top = (0.5 + R * Math.sin(phi)) * S + 'px';
      seat.style.transform = `translate(-50%, -50%) rotate(${deg}deg)`;

      const hand = el('div', 'hand');
      p.hand.forEach((c, slot) => {
        const g = Math.floor(slot / 4), w = slot % 4;
        let node;
        if (!c) { node = el('div', 'card empty'); }
        else {
          node = cardEl(c.face, flip);
          node.dataset.owner = p.id;
          node.dataset.slot = slot;
          if (c.face && state.phase !== 'reveal') node.classList.add('mine-visible');
          const peek = state.peeks.find((k) => k.owner === p.id && k.slot === slot);
          if (peek) {
            const by = playerById(peek.by);
            node.classList.add('peeked');
            const eye = el('span', 'eye', '👁');
            eye.style.background = by ? by.color : '#fff';
            eye.title = `${by ? by.name : '?'} is looking`;
            node.appendChild(eye);
          }
          if (state.power && state.power.sel.some((s) => s.owner === p.id && s.slot === slot)) {
            const cur = playerById(state.turn);
            node.classList.add('selected');
            node.style.outline = `3px solid ${cur ? cur.color : '#fff'}`;
          }
          if (c.face && state.phase === 'play' && p.id !== myId && !state.peeks.some((k) => k.by === myId && k.owner === p.id && k.slot === slot)) node.classList.add('public');
          if (clickAction(p.id)) node.classList.add('clickable');
        }
        node.style.gridRow = w < 2 ? 1 : 2;
        node.style.gridColumn = g * 2 + (w % 2) + 1;
        hand.appendChild(node);
      });
      seat.appendChild(hand);

      const tag = el('div', 'nametag');
      tag.style.borderColor = p.color;
      tag.textContent = p.name + (p.id === myId ? ' (you)' : '');
      if (p.id === state.castorCaller) tag.appendChild(el('span', 'badge', 'CASTOR'));
      if (state.phase === 'peek' && p.ready) tag.appendChild(el('span', 'badge', '✓'));
      if (flip) tag.style.transform = 'rotate(180deg)';
      seat.appendChild(tag);
      seats.appendChild(seat);
    });
  }

  function renderCenter() {
    const c = $('#center');
    c.innerHTML = '';
    if (state.phase === 'lobby') return;
    const deck = el('div', 'pile deck');
    const dc = el('div', 'card back');
    dc.dataset.zone = 'deck';
    if (isMyTurn() && state.turnPhase === 'draw') dc.classList.add('clickable');
    deck.append(dc, el('div', '', `Deck · ${state.deckCount}`));
    const disc = el('div', 'pile discard');
    const top = state.discardTop ? cardEl(state.discardTop) : el('div', 'card empty');
    top.dataset.zone = 'discard';
    if (state.discardCount > lastDiscard) top.classList.add('pop');
    lastDiscard = state.discardCount;
    if (isMyTurn() && ((state.turnPhase === 'draw' && state.discardTop) || (state.turnPhase === 'holding' && state.held.from === 'deck'))) top.classList.add('clickable');
    disc.append(top, el('div', '', `Discard · ${state.discardCount}`));
    c.append(deck, disc);

    if (state.held) {
      const by = playerById(state.held.by);
      const h = el('div', 'held');
      h.append(cardEl(state.held.card), el('div', '', `${by.id === myId ? 'You are' : by.name + ' is'} holding`));
      h.firstChild.style.boxShadow = `0 0 0 3px ${by.color}`;
      c.appendChild(h);
    }
    if (state.castorCaller && state.phase === 'play') {
      const ending = state.turnPhase === 'ending';
      c.appendChild(el('div', 'castor-banner', ending
        ? 'Last chance to snap! Scores in <span class="final-count"></span>s'
        : `CASTOR called by ${escapeHtml(playerById(state.castorCaller)?.name || '')}`));
    }
    updateCountdown();
  }

  function renderSide() {
    const list = $('#playerList');
    list.innerHTML = '';
    for (const p of state.players) {
      const li = el('li', p.connected ? '' : 'off');
      const dot = el('span', 'dot'); dot.style.background = p.color;
      li.append(dot, el('span', '', `${escapeHtml(p.name)}${p.id === state.hostId ? ' 👑' : ''}${p.id === myId ? ' (you)' : ''}${p.connected ? '' : ' (offline)'}`), el('span', 'score', String(p.score)));
      if (!p.connected && state.hostId === myId && state.phase !== 'lobby') {
        const k = el('button', 'kick', 'Remove');
        k.title = 'Remove this disconnected player (their cards go back into the deck)';
        k.onclick = () => { if (confirm(`Remove ${p.name} from the game?`)) act('kick', { target: p.id }); };
        li.appendChild(k);
      }
      list.appendChild(li);
    }
    const log = $('#log');
    log.innerHTML = '';
    for (const l of [...state.log].reverse()) { const li = el('li', l.kind); li.textContent = l.text; log.appendChild(li); }
    $('#roundInfo').textContent = (state.round ? `Round ${state.round}` : 'Lobby') + (state.mode === 'hard' ? ' · HARD' : '');
    $('#endGameBtn').classList.toggle('hidden', !(state.hostId === myId && state.phase !== 'lobby'));
  }

  function renderFooter() {
    const st = $('#status'), ac = $('#actions');
    ac.innerHTML = '';
    const btn = (label, fn, cls) => { const b = el('button', cls || ''); b.textContent = label; b.onclick = fn; ac.appendChild(b); return b; };
    const s = state;
    const cur = playerById(s.turn);
    const snapHint = '<div class="hint">Snap: click any card matching the top discard. Shift-click or right-click always snaps. Touching the deck out of turn = penalty card.</div>';

    if (s.phase === 'lobby') {
      const isHost = s.hostId === myId;
      const hard = s.mode === 'hard';
      const modeHint = hard ? 'Hard mode: every 3 rounds, everyone answers 5 arithmetic problems (+2 for each wrong).' : 'Normal mode.';
      st.innerHTML = `${s.players.length}/8 players in the room. ${isHost ? 'Choose a mode, then start when everyone is here.' : 'Waiting for the host to start…'}<div class="hint">${modeHint} Share the invite link so others can join.</div>`;
      if (isHost) {
        btn('Normal', () => act('setMode', { mode: 'normal' }), 'mode' + (hard ? '' : ' on'));
        btn('Hard', () => act('setMode', { mode: 'hard' }), 'mode hard' + (hard ? ' on' : ''));
        btn('Start game', () => act('start'), 'primary').disabled = s.players.length < 2;
      }
      return;
    }
    if (s.phase === 'math') {
      const left = s.math.progress.filter((x) => x.answered < s.math.count).map((x) => playerById(x.id)?.name).filter(Boolean);
      st.innerHTML = `<b>Arithmetic round!</b> Time left: <span class="final-count"></span>s<div class="hint">${left.length ? 'Still answering: ' + escapeHtml(left.join(', ')) : 'Everyone is done.'}</div>`;
      updateCountdown();
      return;
    }
    if (s.phase === 'peek') {
      const me = playerById(myId);
      st.innerHTML = me.ready ? 'Waiting for others to memorise…' : 'Memorise your two nearest cards, then click Ready. You won\'t see them again!';
      if (!me.ready) btn("Ready — I've memorised them", () => act('ready'), 'primary');
      return;
    }
    if (s.phase === 'reveal') {
      st.innerHTML = 'Round over. All cards revealed.';
      if (resultsHidden) btn('Show results', () => { resultsHidden = false; renderResults(); });
      if (s.hostId === myId) btn('Next round', () => act('start'), 'primary');
      return;
    }
    // play
    if (s.turnPhase === 'ending') {
      st.innerHTML = `<b>Last chance to snap!</b> Scores are revealed in <span class="final-count"></span>s.${snapHint}`;
      updateCountdown();
      return;
    }
    if (!isMyTurn()) {
      let what = 'is thinking';
      if (s.turnPhase === 'holding') what = 'is holding a card';
      if (s.turnPhase === 'power') what = { peekSelf: 'is peeking at their own card', peekAny: 'is peeking at a card', swapAny: 'is choosing two cards to swap' }[s.power.type];
      st.innerHTML = `<b style="color:${cur?.color}">${escapeHtml(cur?.name || '')}</b> ${what}…${snapHint}`;
      return;
    }
    if (s.turnPhase === 'draw') {
      st.innerHTML = `<b>Your turn.</b> Click the deck to draw, or the discard pile to take its top card.${snapHint}`;
      btn('Draw', () => act('drawDeck'));
      btn('Take discard', () => act('drawDiscard')).disabled = !s.discardTop;
      btn('Call CASTOR', () => { if (confirm('Call Castor? You still play this turn, then everyone else gets one more.')) act('callCastor'); }, 'danger').disabled = !!s.castorCaller;
    } else if (s.turnPhase === 'holding') {
      st.innerHTML = s.held.from === 'deck'
        ? '<b>Click one of your cards to swap it</b>, or discard the drawn card (powers trigger on discard).'
        : '<b>Click one of your cards to swap</b> with the card you took.';
      if (s.held.from === 'deck') btn('Discard it', () => act('discardHeld'), 'primary');
    } else if (s.turnPhase === 'power') {
      const p = s.power;
      const text = {
        peekSelf: { select: 'Click one of <b>your</b> cards to peek at it.', view: 'Memorise it!' },
        peekAny: { select: 'Click <b>any</b> card (yours or someone else\'s) to peek at it.', view: 'Memorise it!' },
        swapAny: { select: 'Swap: click two cards belonging to <b>two different players</b> (you can include yourself).' },
      }[p.type][p.step];
      st.innerHTML = text;
      if (p.step === 'select') btn('Skip power', () => act('skip'));
      if (p.step === 'view') btn('Done', () => act('done'), 'primary');
    }
  }

  function renderResults() {
    const box = $('#results');
    if (state.phase !== 'reveal' || !state.results || resultsHidden) return box.classList.add('hidden');
    box.classList.remove('hidden');
    const r = state.results;
    const rows = [...r.totals].sort((a, b) => a.total - b.total).map((t) => {
      const p = playerById(t.id);
      return `<tr class="${r.winners.includes(t.id) ? 'win' : ''}"><td><span style="color:${p.color}">●</span> ${escapeHtml(p.name)}${t.id === r.caller ? ' (called)' : ''}</td><td>${t.total}</td><td>${t.points}${t.adjust ? ` (${t.adjust > 0 ? '+' : ''}${t.adjust})` : ''}</td><td>${p.score}</td></tr>`;
    }).join('');
    box.innerHTML = `<h2>Round ${state.round} results</h2><table><tr><th>Player</th><th>Hand</th><th>Points</th><th>Total</th></tr>${rows}</table><div class="actions"></div>`;
    const a = box.querySelector('.actions');
    const view = el('button', '', 'View table'); view.onclick = () => { resultsHidden = true; render(); }; a.appendChild(view);
    if (state.hostId === myId) { const nb = el('button', 'primary', mathNext() ? 'Arithmetic round' : 'Next round'); nb.onclick = () => act('start'); a.appendChild(nb); }
    if (mathNext()) a.insertBefore(el('div', 'math-note', 'Hard mode: 5 arithmetic problems before the next round'), a.firstChild);
  }
  const mathNext = () => state.mode === 'hard' && state.phase === 'reveal' && state.round > 0 && state.round % 3 === 0;

  // ---------- Hard mode arithmetic ----------
  // The panel is rebuilt only when the problem changes, so other players'
  // progress updates don't wipe what you're typing.
  let mathKey = null, mathSeen = 0;
  function renderMath() {
    const box = $('#math');
    const m = state.phase === 'math' && state.math && state.math.mine;
    if (!m) { box.classList.add('hidden'); mathKey = null; mathSeen = 0; return; }
    box.classList.remove('hidden');
    // feedback for the answer just given
    if (mathKey !== null && m.done.length > mathSeen) {
      const d = m.done[m.done.length - 1];
      toast(d.correct ? `✓ ${d.text} = ${d.answer}` : `✗ ${d.text} = ${d.answer} (you said ${d.given})`, d.correct ? 'snap' : 'bad');
    }
    mathSeen = m.done.length;
    const k = `${state.round}:${m.done.length}`;
    if (k === mathKey) return updateCountdown();
    mathKey = k;
    const n = state.math.count;
    const dots = Array.from({ length: n }, (_, i) => {
      const d = m.done[i];
      return `<span class="mdot ${d ? (d.correct ? 'ok' : 'no') : i === m.done.length ? 'cur' : ''}"></span>`;
    }).join('');
    if (m.current) {
      box.innerHTML = `<h2>Arithmetic round</h2><div class="mdots">${dots}</div>
        <div class="mq">${escapeHtml(m.current)} = </div>
        <form class="mform"><input class="mans" inputmode="numeric" autocomplete="off" maxlength="6" autofocus><button class="primary">Answer</button></form>
        <div class="hint">Problem ${m.done.length + 1} of ${n} · <span class="final-count"></span>s left · +${state.math.penalty} for each wrong or unanswered</div>`;
      const input = box.querySelector('.mans');
      box.querySelector('.mform').onsubmit = (e) => {
        e.preventDefault();
        const v = input.value.trim();
        if (!/^-?\d+$/.test(v)) { toast('Enter a whole number', 'err'); return input.focus(); }
        act('answer', { answer: v });
      };
      setTimeout(() => input.focus(), 0);
    } else {
      const right = m.done.filter((d) => d.correct).length;
      const rows = m.done.map((d) => `<tr class="${d.correct ? 'win' : 'lose'}"><td>${escapeHtml(d.text)} = ${d.answer}</td><td>${d.correct ? '✓' : '✗ ' + d.given}</td></tr>`).join('');
      box.innerHTML = `<h2>${right}/${n} correct</h2><div class="mdots">${dots}</div><table>${rows}</table>
        <div class="hint">Waiting for the others… <span class="final-count"></span>s left</div>`;
    }
    updateCountdown();
  }

  // ---------- input ----------
  const table = $('#table');
  function handleCardClick(e) {
    const t = e.target.closest('.card');
    if (!t || !state) return;
    if (t.dataset.zone === 'deck') {
      if (isMyTurn() ? state.turnPhase === 'draw' : state.phase === 'play') act('drawDeck'); // out of turn = penalty card
      return;
    }
    if (t.dataset.zone === 'discard') {
      if (!isMyTurn()) return;
      if (state.turnPhase === 'draw') act('drawDiscard');
      else if (state.turnPhase === 'holding') act('discardHeld');
      return;
    }
    if (t.dataset.owner == null) return;
    const owner = t.dataset.owner, slot = Number(t.dataset.slot);
    const forceSnap = e.shiftKey || e.type === 'contextmenu';
    const a = forceSnap ? null : clickAction(owner);
    if (a === 'swap') return act('swap', { slot });
    if (a === 'select') return act('select', { owner, slot });
    if (state.phase === 'play') act('snap', { owner, slot });
  }
  table.addEventListener('click', handleCardClick);
  table.addEventListener('contextmenu', (e) => { if (e.target.closest('.card')) { e.preventDefault(); handleCardClick(e); } });

  // ---------- cursors ----------
  let pending = null, lastSent = 0, sendTimer = null;
  function queueCursor(msg) {
    pending = msg;
    const now = performance.now();
    if (now - lastSent >= 40) flushCursor();
    else if (!sendTimer) sendTimer = setTimeout(flushCursor, 40 - (now - lastSent));
  }
  function flushCursor() {
    clearTimeout(sendTimer); sendTimer = null;
    if (!pending || !ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify(pending));
    pending = null; lastSent = performance.now();
  }
  table.addEventListener('mousemove', (e) => {
    if (!state) return;
    const r = table.getBoundingClientRect();
    const vx = (e.clientX - r.left) / S - 0.5, vy = (e.clientY - r.top) / S - 0.5;
    const [x, y] = rot(vx, vy, beta());
    const c = e.target.closest('.card');
    let hover = null;
    if (c && c.dataset.owner) hover = { owner: c.dataset.owner, slot: Number(c.dataset.slot) };
    else if (c && c.dataset.zone) hover = c.dataset.zone;
    queueCursor({ t: 'cursor', x, y, hover });
  });
  table.addEventListener('mouseleave', () => queueCursor({ t: 'cursor', x: null, y: null, hover: null }));

  const remote = new Map(); // id -> { x, y, hover, node }
  const ARROW = (color) => `<svg viewBox="0 0 20 20"><path d="M2 1 L2 16 L6 12 L9 19 L12 18 L9 11 L15 11 Z" fill="${color}" stroke="#111" stroke-width="1.2"/></svg>`;

  function onCursor(m) {
    if (!state) return;
    let r = remote.get(m.id);
    if (!r) { r = { node: null }; remote.set(m.id, r); }
    Object.assign(r, { x: m.x, y: m.y, hover: m.hover });
    drawCursor(m.id, r);
    applyRemoteHovers();
  }

  function drawCursor(id, r) {
    const p = playerById(id);
    if (!p || r.x == null) { if (r.node) { r.node.remove(); r.node = null; } return; }
    if (!r.node) {
      r.node = el('div', 'cursor', ARROW(p.color) + `<span class="label" style="background:${p.color}">${escapeHtml(p.name)}</span>`);
      $('#cursors').appendChild(r.node);
    }
    const [vx, vy] = rot(r.x, r.y, -beta());
    r.node.style.transform = `translate(${(vx + 0.5) * S}px, ${(vy + 0.5) * S}px)`;
    const holding = state.held && state.held.by === id;
    let mini = r.node.querySelector('.mini');
    if (holding && !mini) r.node.appendChild(el('span', 'mini'));
    if (!holding && mini) mini.remove();
  }

  function renderCursorsHeld() { for (const [id, r] of remote) drawCursor(id, r); }

  function applyRemoteHovers() {
    for (const n of table.querySelectorAll('.card[data-rh]')) { n.style.boxShadow = ''; delete n.dataset.rh; }
    for (const [id, r] of remote) {
      if (!r.hover || r.x == null) continue;
      const p = playerById(id);
      if (!p) continue;
      const sel = typeof r.hover === 'string' ? `.card[data-zone="${r.hover}"]` : `.card[data-owner="${CSS.escape(r.hover.owner)}"][data-slot="${r.hover.slot}"]`;
      const n = table.querySelector(sel);
      if (n) { n.style.boxShadow = `0 0 0 3px ${p.color}, 0 0 14px ${p.color}`; n.dataset.rh = '1'; }
    }
  }

  // ---------- misc ----------
  function toast(text, kind = '') {
    const t = el('div', 'toast ' + kind); t.textContent = text;
    $('#toasts').appendChild(t);
    setTimeout(() => t.remove(), 3000);
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
})();
