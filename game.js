'use strict';
// Castor game engine. Server-authoritative: card faces never leave the server
// unless the viewing player is allowed to see them at that moment.

const crypto = require('crypto');

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const COLORS = ['#ff5a5f', '#3ddc84', '#4f8cff', '#ffb020', '#b46bff', '#22d3ee', '#ff6ad5', '#c7f464'];
const MAX_PLAYERS = 8;
const MIN_PLAYERS = 2;
const HAND_SIZE = 4;
const SNAPPED_PENALTY = 2; // cards drawn by a player whose card someone else snaps
const INITIAL_PEEK_SLOTS = [2, 3]; // the two cards nearest the player

// Timings (ms)
const T = {
  peekView: 5000,      // how long a 7/8/9/10 peek stays visible
  publicFlash: 2500,   // wrong snap: card shown to everyone
  finalSnaps: 5000,    // after the last turn of a Castor round: snaps still allowed before scoring
  snapCooldown: 1000,  // after a wrong snap
  absentTurn: 15000,   // a disconnected player's turn is skipped after this
  mathTime: 30000,     // Hard mode: time to answer the arithmetic set
};

// Hard mode: within a round, every MATH.everyLaps laps of the table (each
// player has had that many turns), play pauses and everyone answers MATH.count
// arithmetic problems. Each wrong or unanswered problem adds MATH.penalty
// points (lower score is better). Play then carries on with the same round.
const MATH = { everyLaps: 3, count: 5, penalty: 2 };
const MODES = ['normal', 'hard'];

// End-of-round adjustments when someone called Castor (lower score is better).
const SCORING = {
  callerLowest: -40,  // caller is the only player with the lowest hand
  callerNotLowest: 20, // caller isn't lowest, or is tied for lowest
  actualLowest: 10,    // ...and each other player with the lowest hand gets this. Intentional: they're punished for not calling.
};

function cardValue(c) {
  switch (c.rank) {
    case 'A': return 1;
    case 'J': case 'Q': return 10;
    case 'K': return c.red ? -5 : 10;
    default: return Number(c.rank);
  }
}

function cardPower(c) {
  switch (c.rank) {
    case '8': return 'peekSelf';   // look at one of your own cards
    case '9': return 'peekAny';    // look at your own or anyone else's card
    case '10': return 'swapAny';   // swap two cards belonging to two different players
    default: return null;
  }
}

// Whole-number problems only. + and − use 1–2 digit numbers (− never goes
// negative); × goes up to 15 × 15; ÷ up to 225 ÷ 15 and always divides exactly.
function makeProblem(rnd = crypto.randomInt) {
  const between = (lo, hi) => lo + rnd(hi - lo + 1);
  switch (['+', '-', '×', '÷'][rnd(4)]) {
    case '+': { const a = between(1, 99), b = between(1, 99); return { text: `${a} + ${b}`, answer: a + b }; }
    case '-': { let a = between(1, 99), b = between(1, 99); if (b > a) [a, b] = [b, a]; return { text: `${a} − ${b}`, answer: a - b }; }
    case '×': { const a = between(2, 15), b = between(2, 15); return { text: `${a} × ${b}`, answer: a * b }; }
    default: { const b = between(2, 15), q = between(1, 15); return { text: `${b * q} ÷ ${b}`, answer: q }; }
  }
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

class GameError extends Error {}
const fail = (msg) => { throw new GameError(msg); };
const key = (owner, slot) => `${owner}:${slot}`;

class Game {
  constructor(code, onChange = () => {}) {
    this.code = code;
    this.onChange = onChange;
    this.players = [];
    this.hostId = null;
    this.phase = 'lobby'; // lobby | peek | play | reveal | math (Hard mode only)
    this.mode = 'normal'; // normal | hard, chosen by the host in the lobby
    this.round = 0;
    this.math = null;     // Hard mode arithmetic: { seq, sets: Map(playerId -> { problems, answers }) }
    this.mathSeq = 0;
    this.log = [];
    this.logSeq = 0;
    this.timers = new Set();
    this.resetRoundState();
  }

  resetRoundState() {
    this.cards = new Map();
    this.deck = [];
    this.discard = [];
    this.turn = 0;
    this.turnPhase = 'draw'; // draw | holding | power | ending (final snaps after a Castor round)
    this.held = null;        // { cardId, from: 'deck'|'discard' }
    this.power = null;       // { type, step: 'select'|'view', sel: [{owner,slot}] }
    this.castorCaller = null;
    this.privateReveals = new Map(); // playerId -> Map(key -> reason)
    this.publicReveals = new Set();  // keys visible to all
    this.snapClosed = new Set();     // discard card ids that have already been snapped on (one snap per discard)
    this.endsAt = null;              // when the final-snaps window (or Hard mode arithmetic) closes
    this.turnsSinceMath = 0;         // Hard mode: turns taken this round since the last arithmetic break
    this.mathTimer = null;
    this.lastWrongSnap = new Map();
    this.results = null;
    this.clearTimers();
  }

  // ---------- helpers ----------
  emit() { this.onChange(this); }
  addLog(text, kind = 'info') {
    this.log.push({ id: ++this.logSeq, text, kind });
    if (this.log.length > 60) this.log.shift();
  }
  later(ms, fn) {
    const h = setTimeout(() => { this.timers.delete(h); fn(); this.emit(); }, ms);
    this.timers.add(h);
    return h;
  }
  clearTimers() { if (this.timers) for (const h of this.timers) clearTimeout(h); this.timers = new Set(); }
  player(id) { return this.players.find((p) => p.id === id); }
  current() { return this.players[this.turn]; }
  name(id) { return this.player(id)?.name ?? '?'; }
  card(id) { return this.cards.get(id); }
  topDiscard() { return this.discard.length ? this.card(this.discard[this.discard.length - 1]) : null; }
  reveal(viewerId, owner, slot, reason) {
    if (!this.privateReveals.has(viewerId)) this.privateReveals.set(viewerId, new Map());
    this.privateReveals.get(viewerId).set(key(owner, slot), reason);
  }
  clearReveals(viewerId, reason) {
    const m = this.privateReveals.get(viewerId);
    if (!m) return;
    for (const [k, r] of m) if (!reason || r === reason) m.delete(k);
  }
  cardAt(owner, slot) {
    const p = this.player(owner);
    if (!p || !Number.isInteger(slot) || slot < 0 || slot >= p.hand.length) return null;
    return p.hand[slot];
  }
  slotCount(p) { return p.hand.filter((c) => c != null).length; }
  // A card discarded by normal play opens a fresh snap window.
  pushDiscard(cid) { this.snapClosed.delete(cid); this.discard.push(cid); }
  // Put a card face down into a hand: first empty slot, else a new slot.
  addToHand(p, cid) {
    const free = p.hand.indexOf(null);
    if (free >= 0) p.hand[free] = cid; else p.hand.push(cid);
  }
  // Draw up to n cards from the deck into p's hand; returns how many were drawn.
  drawInto(p, n) {
    let got = 0;
    for (let i = 0; i < n; i++) {
      const c = this.drawFromDeck();
      if (c == null) break;
      this.addToHand(p, c);
      got++;
    }
    return got;
  }

  // ---------- lobby ----------
  addPlayer(id, name) {
    if (this.phase !== 'lobby') fail('Game already in progress');
    if (this.players.length >= MAX_PLAYERS) fail('Room is full (max 8)');
    const used = new Set(this.players.map((p) => p.color));
    const color = COLORS.find((c) => !used.has(c)) || COLORS[0];
    this.players.push({ id, name, color, connected: true, hand: [], ready: false, score: 0 });
    if (!this.hostId) this.hostId = id;
    this.addLog(`${name} joined`);
  }

  setConnected(id, connected) {
    const p = this.player(id);
    if (!p) return;
    p.connected = connected;
    if (!connected && this.phase === 'lobby') {
      this.players = this.players.filter((x) => x.id !== id);
      this.addLog(`${p.name} left`);
    } else {
      this.addLog(`${p.name} ${connected ? 'reconnected' : 'disconnected'}`);
    }
    if (this.hostId === id && !connected) {
      this.hostId = this.players.find((x) => x.connected)?.id ?? null;
    }
    if (!connected && this.phase === 'peek') this.maybeFinishPeek();
    if (!connected && this.phase === 'math') this.maybeFinishMath();
    if (!connected && this.phase === 'play' && this.current()?.id === id) this.scheduleAbsentSkip(p);
  }

  scheduleAbsentSkip(p) {
    this.later(T.absentTurn, () => {
      if (this.phase === 'play' && this.turnPhase !== 'ending' && this.current()?.id === p.id && !p.connected) {
        if (this.held) { this.pushDiscard(this.held.cardId); this.held = null; }
        this.addLog(`${p.name}'s turn skipped (disconnected)`);
        this.endTurn();
      }
    });
  }

  // ---------- round lifecycle ----------
  startRound() {
    this.players = this.players.filter((p) => p.connected);
    if (this.players.length < MIN_PLAYERS) fail('Need at least 2 players');
    this.resetRoundState();
    this.math = null;
    this.round += 1;
    let n = 0;
    for (const s of SUITS) for (const r of RANKS) {
      const id = `c${n++}`;
      this.cards.set(id, { id, rank: r, suit: s, red: s === '♥' || s === '♦' });
    }
    this.deck = shuffle([...this.cards.keys()]);
    for (const p of this.players) {
      p.hand = [];
      p.ready = false;
      for (let i = 0; i < HAND_SIZE; i++) p.hand.push(this.deck.pop());
      for (const s of INITIAL_PEEK_SLOTS) this.reveal(p.id, p.id, s, 'initial');
    }
    this.turn = (this.round - 1) % this.players.length;
    this.phase = 'peek';
    this.addLog(`Round ${this.round}: memorise your two nearest cards`, 'big');
  }

  maybeFinishPeek() {
    if (this.phase !== 'peek') return;
    if (this.players.every((p) => p.ready || !p.connected)) {
      for (const p of this.players) this.clearReveals(p.id, 'initial');
      this.phase = 'play';
      this.turnPhase = 'draw';
      this.addLog(`${this.current().name} goes first`, 'big');
      if (!this.current().connected) this.endTurn();
    }
  }

  // ---------- Hard mode arithmetic ----------
  mathTurnsLeft() {
    return this.mode === 'hard' ? Math.max(0, MATH.everyLaps * this.players.length - this.turnsSinceMath) : null;
  }

  // Pauses the round: no turns or snaps until everyone has answered (or time is up).
  startMath() {
    this.phase = 'math';
    const sets = new Map();
    for (const p of this.players) {
      if (!p.connected) continue;
      sets.set(p.id, { problems: Array.from({ length: MATH.count }, () => makeProblem()), answers: [] });
    }
    this.math = { seq: ++this.mathSeq, sets };
    this.turnsSinceMath = 0;
    this.endsAt = Date.now() + T.mathTime;
    this.addLog(`Arithmetic break! Answer ${MATH.count} problems. +${MATH.penalty} for each one wrong or unanswered`, 'big');
    this.mathTimer = this.later(T.mathTime, () => { if (this.phase === 'math') this.finishMath(); });
  }

  maybeFinishMath() {
    if (this.phase !== 'math') return;
    const done = this.players.every((p) => !p.connected || !this.math.sets.has(p.id)
      || this.math.sets.get(p.id).answers.length >= MATH.count);
    if (done) this.finishMath();
  }

  finishMath() {
    if (this.mathTimer) { clearTimeout(this.mathTimer); this.timers.delete(this.mathTimer); this.mathTimer = null; }
    this.endsAt = null;
    const parts = [];
    for (const p of this.players) {
      const set = this.math.sets.get(p.id);
      if (!set) continue;
      const right = set.answers.filter((a) => a.correct).length;
      const pen = (MATH.count - right) * MATH.penalty;
      p.score += pen;
      parts.push(`${p.name} ${right}/${MATH.count}${pen ? ` (+${pen})` : ''}`);
    }
    this.addLog(`Arithmetic results: ${parts.join(', ')}`, 'big');
    this.math = null;
    // Back to the round, with the turn that was about to start.
    this.phase = 'play';
    this.turnPhase = 'draw';
    const cur = this.current();
    if (cur.id === this.castorCaller) return this.beginFinalSnaps();
    this.addLog(`Back to the cards: ${cur.name}'s turn`, 'big');
    if (!cur.connected) this.scheduleAbsentSkip(cur);
  }

  a_answer(p, { answer }) {
    if (this.phase !== 'math') fail('Not now');
    const set = this.math.sets.get(p.id);
    if (!set) fail('You have no problems to answer');
    if (set.answers.length >= MATH.count) fail('You have already finished');
    const raw = String(answer ?? '').trim();
    if (!/^-?\d{1,6}$/.test(raw)) fail('Enter a whole number');
    const prob = set.problems[set.answers.length];
    const given = Number(raw);
    set.answers.push({ given, correct: given === prob.answer });
    this.maybeFinishMath();
  }

  a_setMode(p, { mode }) {
    if (p.id !== this.hostId) fail('Only the host can choose the mode');
    if (this.phase !== 'lobby') fail('The mode is chosen before the game starts');
    if (!MODES.includes(mode)) fail('Unknown mode');
    if (this.mode === mode) return;
    this.mode = mode;
    this.addLog(`Mode set to ${mode === 'hard' ? 'HARD' : 'Normal'}`, 'big');
  }

  drawFromDeck() {
    if (!this.deck.length && this.discard.length > 1) {
      const top = this.discard.pop();
      this.deck = shuffle(this.discard);
      this.discard = [top];
      this.addLog('Deck reshuffled from discard pile');
    }
    return this.deck.pop() ?? null;
  }

  endTurn() {
    const cur = this.current();
    if (cur) this.clearReveals(cur.id, 'power');
    this.power = null;
    this.held = null;
    this.turnPhase = 'draw';
    this.turnsSinceMath += 1;
    const n = this.players.length;
    for (let i = 0; i < n; i++) {
      this.turn = (this.turn + 1) % n;
      const p = this.current();
      if (p.id === this.castorCaller) return this.beginFinalSnaps();
      if (p.connected) return this.mathTurnsLeft() === 0 ? this.startMath() : undefined;
      this.addLog(`${p.name} skipped (disconnected)`);
    }
    this.endRound();
  }

  // Play has come back round to the Castor caller. Nobody takes another turn, but
  // snaps are still allowed for a few seconds before the cards are revealed.
  beginFinalSnaps() {
    this.power = null;
    this.held = null;
    this.turnPhase = 'ending';
    this.endsAt = Date.now() + T.finalSnaps;
    this.addLog(`Last chance to snap! Scores in ${T.finalSnaps / 1000} seconds`, 'big');
    this.later(T.finalSnaps, () => { if (this.phase === 'play' && this.turnPhase === 'ending') this.endRound(); });
  }

  // Fallback only: hands are refilled after a snap, so this happens only if the
  // deck and discard pile had nothing left to draw.
  checkEmpty(p) {
    if (this.phase === 'play' && this.slotCount(p) === 0 && this.castorCaller == null) {
      this.castorCaller = p.id;
      this.addLog(`${p.name} has no cards left and none to draw — automatic CASTOR!`, 'big');
    }
  }

  endRound() {
    this.clearTimers();
    this.phase = 'reveal';
    this.power = null;
    this.endsAt = null;
    if (this.held) { this.pushDiscard(this.held.cardId); this.held = null; }
    const totals = this.players.map((p) => ({
      id: p.id,
      total: p.hand.filter((c) => c != null).reduce((s, c) => s + cardValue(this.card(c)), 0),
    }));
    const min = Math.min(...totals.map((t) => t.total));
    const lowest = totals.filter((t) => t.total === min).map((t) => t.id);
    const caller = this.castorCaller;
    const callerWon = caller != null && lowest.length === 1 && lowest[0] === caller;
    for (const t of totals) {
      t.adjust = 0;
      if (caller != null) {
        if (t.id === caller) t.adjust = callerWon ? SCORING.callerLowest : SCORING.callerNotLowest;
        else if (!callerWon && lowest.includes(t.id)) t.adjust = SCORING.actualLowest;
      }
      t.points = t.total + t.adjust;
      this.player(t.id).score += t.points;
    }
    this.results = { totals, winners: lowest, caller: this.castorCaller };
    this.addLog(`Round over — ${lowest.map((id) => this.name(id)).join(' & ')} lowest with ${min}`, 'big');
  }

  // ---------- actions ----------
  act(pid, action, args = {}) {
    const p = this.player(pid);
    if (!p) fail('Not in this game');
    const fn = this['a_' + action];
    if (!fn) fail('Unknown action');
    fn.call(this, p, args);
    this.emit();
  }

  requireTurn(p, phase) {
    if (this.phase !== 'play') fail('Not playing');
    if (this.turnPhase === 'ending') fail('The round is ending: snaps only');
    if (this.current().id !== p.id) fail('Not your turn');
    if (phase && this.turnPhase !== phase) fail('Not now');
  }

  // ---------- leaving / kicking / ending ----------
  // Remove a player from the game entirely; their cards are shuffled back into the deck.
  removePlayer(id, message) {
    const idx = this.players.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const t = this.players[idx];
    const wasCurrent = this.phase === 'play' && idx === this.turn;
    if (wasCurrent && this.held) { this.pushDiscard(this.held.cardId); this.held = null; }
    for (const cid of t.hand) if (cid != null) this.deck.splice(crypto.randomInt(this.deck.length + 1), 0, cid);
    t.hand = [];
    this.players.splice(idx, 1);
    this.addLog(message, 'big');

    // clean up anything that refers to them
    this.privateReveals.delete(id);
    for (const m of this.privateReveals.values()) for (const k of [...m.keys()]) if (k.startsWith(id + ':')) m.delete(k);
    for (const k of [...this.publicReveals]) if (k.startsWith(id + ':')) this.publicReveals.delete(k);
    this.lastWrongSnap.delete(id);
    if (this.power && !wasCurrent) this.power.sel = this.power.sel.filter((s) => s.owner !== id);
    if (this.hostId === id) this.hostId = this.players.find((x) => x.connected)?.id ?? this.players[0]?.id ?? null;
    if (this.castorCaller === id) { this.castorCaller = null; this.addLog('Castor call cancelled'); }

    if (this.phase === 'lobby') return;
    if (this.math) this.math.sets.delete(id);
    if (this.phase !== 'reveal' && this.players.length < 2) return this.toLobby('Not enough players left — back to the lobby');
    if (this.phase === 'peek') return this.maybeFinishPeek();
    if (this.phase === 'math') {
      if (idx < this.turn) this.turn -= 1;
      if (this.turn >= this.players.length) this.turn = 0;
      return this.maybeFinishMath();
    }
    if (this.phase === 'reveal' && this.results) {
      this.results.totals = this.results.totals.filter((x) => x.id !== id);
      this.results.winners = this.results.winners.filter((x) => x !== id);
      return;
    }
    if (this.phase === 'play' && this.turnPhase === 'ending') {
      // Final snaps: nobody takes a turn, the pending timer still ends the round.
      if (idx < this.turn) this.turn -= 1;
      if (this.turn >= this.players.length) this.turn = 0;
      return;
    }
    if (this.phase === 'play') {
      if (idx < this.turn) this.turn -= 1;
      else if (wasCurrent) {
        if (this.turn >= this.players.length) this.turn = 0;
        this.power = null;
        this.turnPhase = 'draw';
        if (this.current().id === this.castorCaller) return this.beginFinalSnaps();
        if (!this.current().connected) this.endTurn();
      }
    }
  }

  toLobby(message) {
    this.resetRoundState();
    this.math = null;
    this.phase = 'lobby';
    this.round = 0;
    this.players = this.players.filter((p) => p.connected);
    for (const p of this.players) { p.hand = []; p.ready = false; p.score = 0; }
    if (!this.player(this.hostId)) this.hostId = this.players[0]?.id ?? null;
    this.addLog(message, 'big');
  }

  a_kick(p, { target }) {
    if (p.id !== this.hostId) fail('Only the host can remove players');
    const t = this.player(target);
    if (!t) fail('No such player');
    if (t.id === p.id) fail("You can't remove yourself");
    if (t.connected) fail('You can only remove disconnected players');
    this.removePlayer(t.id, `${t.name} was removed by the host`);
  }

  a_leave(p) {
    this.removePlayer(p.id, `${p.name} left the game`);
  }

  a_endGame(p) {
    if (p.id !== this.hostId) fail('Only the host can end the game');
    if (this.phase === 'lobby') fail('No game in progress');
    const standings = [...this.players].sort((a, b) => a.score - b.score).map((x) => `${x.name} ${x.score}`).join(', ');
    if (this.round > 0) this.addLog(`Final scores: ${standings}`, 'big');
    this.toLobby(`${p.name} ended the game`);
  }

  a_start(p) {
    if (p.id !== this.hostId) fail('Only the host can start');
    if (this.phase !== 'lobby' && this.phase !== 'reveal') fail('Round in progress');
    this.startRound();
  }

  a_ready(p) {
    if (this.phase !== 'peek') fail('Not now');
    p.ready = true;
    this.clearReveals(p.id, 'initial');
    this.maybeFinishPeek();
  }

  a_drawDeck(p) {
    if (this.phase === 'play' && this.turnPhase === 'ending') fail('The round is ending: snaps only');
    if (this.phase === 'play' && this.current().id !== p.id) return this.outOfTurnPickup(p);
    this.requireTurn(p, 'draw');
    const c = this.drawFromDeck();
    if (!c) { this.addLog('Deck exhausted'); return this.endRound(); }
    this.held = { cardId: c, from: 'deck' };
    this.turnPhase = 'holding';
    this.addLog(`${p.name} drew from the deck`);
  }

  // Picking up from the deck when it isn't your turn: you keep the card as a penalty.
  outOfTurnPickup(p) {
    const c = this.drawFromDeck();
    if (c == null) fail('The deck is empty');
    this.addToHand(p, c);
    this.addLog(`✗ ${p.name} picked up a card out of turn — keeps it as a penalty`, 'bad');
  }

  a_drawDiscard(p) {
    this.requireTurn(p, 'draw');
    if (!this.discard.length) fail('Discard pile is empty');
    const c = this.discard.pop();
    this.held = { cardId: c, from: 'discard' };
    this.turnPhase = 'holding';
    this.addLog(`${p.name} took the ${label(this.card(c))} from the discard`);
  }

  // Called at the start of your turn, before picking up. You still play this
  // turn; everyone else then gets one more, and the round ends when play
  // comes back to you (after a short final-snaps window).
  a_callCastor(p) {
    this.requireTurn(p, 'draw');
    if (this.castorCaller != null) fail('Castor already called');
    this.castorCaller = p.id;
    this.addLog(`${p.name} called CASTOR! They finish this turn, then everyone else gets one more`, 'big');
  }

  a_swap(p, { slot }) {
    this.requireTurn(p, 'holding');
    const old = this.cardAt(p.id, slot);
    if (old == null) fail('Pick one of your cards');
    p.hand[slot] = this.held.cardId;
    this.pushDiscard(old);
    this.addLog(`${p.name} swapped a card into slot ${slot + 1}, discarding ${label(this.card(old))}`);
    this.endTurn();
  }

  a_discardHeld(p) {
    this.requireTurn(p, 'holding');
    if (this.held.from !== 'deck') fail('A card taken from the discard must be swapped in');
    const c = this.card(this.held.cardId);
    this.pushDiscard(c.id);
    this.held = null;
    const pw = cardPower(c);
    this.addLog(`${p.name} discarded ${label(c)}${pw ? ' — ' + POWER_TEXT[pw] : ''}`);
    if (!pw) return this.endTurn();
    this.power = { type: pw, step: 'select', sel: [] };
    this.turnPhase = 'power';
  }

  validTarget(p, owner, slot, needOwn) {
    if (this.cardAt(owner, slot) == null) fail('No card there');
    if (needOwn === true && owner !== p.id) fail('Pick one of your own cards');
    if (needOwn === false && owner === p.id) fail("Pick another player's card");
  }

  a_select(p, { owner, slot }) {
    this.requireTurn(p, 'power');
    const pw = this.power;
    if (pw.step !== 'select') fail('Not now');
    if (pw.type === 'peekSelf' || pw.type === 'peekAny') {
      this.validTarget(p, owner, slot, pw.type === 'peekSelf' ? true : undefined);
      pw.sel = [{ owner, slot }];
      pw.step = 'view';
      this.reveal(p.id, owner, slot, 'power');
      this.addLog(`${p.name} is peeking at ${owner === p.id ? 'their own' : this.name(owner) + "'s"} card`);
      const token = pw;
      this.later(T.peekView, () => { if (this.power === token) this.endTurn(); });
      return;
    }
    // swapAny: pick two cards from two different players (any players, including yourself)
    this.validTarget(p, owner, slot, undefined);
    const existing = pw.sel.findIndex((x) => x.owner === owner && x.slot === slot);
    if (existing >= 0) { pw.sel.splice(existing, 1); return; }
    pw.sel = pw.sel.filter((x) => x.owner !== owner); // one card per player
    pw.sel.push({ owner, slot });
    if (pw.sel.length < 2) return;
    const [a, b] = pw.sel;
    this.doSwap(a, b);
    const who = (id) => (id === p.id ? 'their own' : `${this.name(id)}'s`);
    this.addLog(`${p.name} swapped ${who(a.owner)} slot-${a.slot + 1} card with ${who(b.owner)} slot-${b.slot + 1} card`);
    this.endTurn();
  }

  doSwap(a, b) {
    const pa = this.player(a.owner), pb = this.player(b.owner);
    if (pa.hand[a.slot] == null || pb.hand[b.slot] == null) return false; // snapped away meanwhile
    [pa.hand[a.slot], pb.hand[b.slot]] = [pb.hand[b.slot], pa.hand[a.slot]];
    return true;
  }

  a_done(p) {
    this.requireTurn(p, 'power');
    if (this.power.step !== 'view') fail('Not now');
    this.endTurn();
  }

  a_skip(p) {
    this.requireTurn(p, 'power');
    if (this.power.step !== 'select') fail('Not now');
    this.addLog(`${p.name} skipped the power`);
    this.endTurn();
  }

  // Snap: anyone, any time during play (including the final-snaps window).
  // Only one snap is allowed per discarded card.
  a_snap(p, { owner, slot }) {
    if (this.phase !== 'play') fail('Not now');
    const top = this.topDiscard();
    if (!top) fail('Nothing to snap on yet');
    const cid = this.cardAt(owner, slot);
    if (cid == null) fail('No card there');
    if (Date.now() - (this.lastWrongSnap.get(p.id) || 0) < T.snapCooldown) fail('Too fast!');
    const o = this.player(owner);
    const c = this.card(cid);
    const whose = owner === p.id ? 'their own' : `${o.name}'s`;
    const k = key(owner, slot);
    const flash = () => {
      this.publicReveals.add(k);
      this.later(T.publicFlash, () => this.publicReveals.delete(k));
    };

    if (c.rank === top.rank && this.snapClosed.has(top.id)) {
      // Right rank, but someone already snapped on this discard: no penalty,
      // but the card is shown to everyone.
      flash();
      this.addLog(`${p.name} was too slow to snap ${whose} ${label(c)}. It's shown to everyone`, 'bad');
      return;
    }

    if (c.rank === top.rank) {
      o.hand[slot] = null;
      this.snapClosed.add(top.id);
      this.snapClosed.add(cid);
      this.discard.push(cid);
      for (const m of this.privateReveals.values()) m.delete(k);
      this.addLog(`⚡ ${p.name} snapped ${whose} ${label(c)}!`, 'snap');
      if (owner !== p.id) {
        const got = this.drawInto(o, SNAPPED_PENALTY);
        if (got) this.addLog(`${o.name} draws ${got} card${got > 1 ? 's' : ''} for being snapped`);
      } else if (this.slotCount(o) === 0) {
        if (this.drawInto(o, 1)) this.addLog(`${o.name} snapped their last card and draws a new one`);
      }
      this.checkEmpty(o);
    } else {
      flash();
      this.lastWrongSnap.set(p.id, Date.now());
      const pen = this.drawFromDeck();
      if (pen != null) this.addToHand(p, pen);
      this.addLog(`✗ ${p.name} wrongly snapped ${whose} ${label(c)}, penalty card`, 'bad');
    }
  }

  // ---------- per-viewer state ----------
  view(viewerId) {
    const priv = this.privateReveals.get(viewerId) || new Map();
    const face = (cid) => { const c = this.card(cid); return { rank: c.rank, suit: c.suit, red: c.red, value: cardValue(c) }; };
    const peeks = [];
    for (const [by, m] of this.privateReveals) for (const k of m.keys()) {
      const [owner, slot] = k.split(':');
      peeks.push({ by, owner, slot: Number(slot) });
    }
    const cur = this.current();
    let math = null;
    if (this.phase === 'math') {
      const mine = this.math.sets.get(viewerId);
      math = {
        seq: this.math.seq,
        count: MATH.count,
        penalty: MATH.penalty,
        progress: [...this.math.sets].map(([id, s]) => ({ id, answered: s.answers.length })),
        mine: mine && {
          // Your own problems only, and only the ones you have reached.
          current: mine.answers.length < MATH.count ? mine.problems[mine.answers.length].text : null,
          done: mine.answers.map((a, i) => ({ text: mine.problems[i].text, given: a.given, correct: a.correct, answer: mine.problems[i].answer })),
        },
      };
    }
    return {
      code: this.code,
      mode: this.mode,
      math,
      mathInTurns: this.phase === 'play' ? this.mathTurnsLeft() : null,
      you: viewerId,
      hostId: this.hostId,
      phase: this.phase,
      round: this.round,
      players: this.players.map((p) => ({
        id: p.id, name: p.name, color: p.color, connected: p.connected, ready: p.ready, score: p.score,
        hand: p.hand.map((cid, slot) => {
          if (cid == null) return null;
          const k = key(p.id, slot);
          const visible = this.phase === 'reveal' || priv.has(k) || this.publicReveals.has(k);
          return { face: visible ? face(cid) : null };
        }),
      })),
      turn: this.phase === 'play' && this.turnPhase !== 'ending' ? cur?.id : null,
      turnPhase: this.turnPhase,
      held: this.held ? { by: cur.id, from: this.held.from, card: (cur.id === viewerId || this.held.from === 'discard') ? face(this.held.cardId) : null } : null,
      power: this.power ? { type: this.power.type, step: this.power.step, sel: this.power.sel } : null,
      discardTop: this.discard.length ? face(this.discard[this.discard.length - 1]) : null,
      discardCount: this.discard.length,
      deckCount: this.deck.length,
      castorCaller: this.castorCaller,
      finalMs: this.endsAt ? Math.max(0, this.endsAt - Date.now()) : null,
      peeks,
      results: this.results,
      log: this.log.slice(-25),
    };
  }
}

const POWER_TEXT = {
  peekSelf: 'peek at one of your cards',
  peekAny: 'peek at any card',
  swapAny: "swap two players' cards",
};

function label(c) { return `${c.rank}${c.suit}`; }

module.exports = { Game, GameError, cardValue, cardPower, makeProblem, MAX_PLAYERS, MATH, T };
