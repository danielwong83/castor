'use strict';
// Minimal engine tests: node test/game.test.js
const assert = require('assert');
const { Game, cardValue } = require('../game');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('✓', name); }
  catch (e) { console.error('✗', name, '\n ', e.message); process.exitCode = 1; }
}

function setup(n = 3) {
  const g = new Game('TEST');
  for (let i = 0; i < n; i++) g.addPlayer('p' + i, 'P' + i);
  g.act('p0', 'start');
  for (let i = 0; i < n; i++) g.act('p' + i, 'ready');
  // Fixed hands (each rank at most twice across hands, no 8/9/10) so tests can
  // always find any rank they need in the deck.
  const FIXED = [['A', '2', '3', '4'], ['5', '6', '7', 'J'], ['Q', 'K', 'A', '2'], ['3', '4', '5', '6']];
  setHands(g, Object.fromEntries(g.players.map((p, i) => [p.id, FIXED[i]])));
  return g;
}
const rankOf = (g, cid) => g.card(cid).rank;
// Remove and return a matching card from the deck, or from under the top discard.
function takeCard(g, pred) {
  let i = g.deck.findIndex((id) => pred(g.card(id)));
  if (i >= 0) return g.deck.splice(i, 1)[0];
  i = g.discard.slice(0, -1).findIndex((id) => pred(g.card(id)));
  if (i >= 0) return g.discard.splice(i, 1)[0];
  throw new Error('no matching card left in the deck or discard pile');
}
// Force a specific card to the top of the deck
function stackDeck(g, pred) {
  const id = takeCard(g, pred);
  g.deck.push(id);
  return id;
}

test('values', () => {
  assert.strictEqual(cardValue({ rank: 'K', red: true }), -5);
  assert.strictEqual(cardValue({ rank: 'K', red: false }), 10);
  assert.strictEqual(cardValue({ rank: 'J' }), 10);
  assert.strictEqual(cardValue({ rank: 'Q' }), 10);
  assert.strictEqual(cardValue({ rank: 'A' }), 1);
  assert.strictEqual(cardValue({ rank: '7' }), 7);
});

test('deck has 52 cards and no jokers; powers are 8/9/10 only', () => {
  const { cardPower } = require('../game');
  const g = new Game('T'); g.addPlayer('a', 'A'); g.addPlayer('b', 'B'); g.act('a', 'start');
  assert.strictEqual(g.cards.size, 52);
  assert.ok([...g.cards.values()].every((c) => c.rank !== 'JK'));
  const powered = [...g.cards.values()].filter((c) => cardPower(c)).map((c) => c.rank);
  assert.deepStrictEqual([...new Set(powered)].sort(), ['10', '8', '9']);
});

test('deal and initial peek visibility', () => {
  const g = new Game('T');
  g.addPlayer('a', 'A'); g.addPlayer('b', 'B');
  g.act('a', 'start');
  const v = g.view('a');
  assert.strictEqual(g.deck.length, 52 - 8);
  const me = v.players.find((p) => p.id === 'a');
  assert.deepStrictEqual(me.hand.map((c) => !!c.face), [false, false, true, true]);
  const them = v.players.find((p) => p.id === 'b');
  assert.ok(them.hand.every((c) => !c.face));
  g.act('a', 'ready');
  assert.ok(g.view('a').players[0].hand.every((c) => !c.face));
  assert.strictEqual(g.phase, 'peek');
  g.act('b', 'ready');
  assert.strictEqual(g.phase, 'play');
});

test('draw + swap puts old card on discard and passes turn', () => {
  const g = setup();
  const cur = g.current().id;
  const old = g.player(cur).hand[0];
  g.act(cur, 'drawDeck');
  assert.ok(g.view(cur).held.card, 'drawer sees held card');
  assert.strictEqual(g.view('p1').held.card, null, 'others do not');
  g.act(cur, 'swap', { slot: 0 });
  assert.strictEqual(g.discard[g.discard.length - 1], old);
  assert.notStrictEqual(g.current().id, cur);
});

test('take from discard cannot be discarded', () => {
  const g = setup();
  let cur = g.current().id;
  g.act(cur, 'drawDeck'); g.act(cur, 'swap', { slot: 0 });
  cur = g.current().id;
  g.act(cur, 'drawDiscard');
  assert.throws(() => g.act(cur, 'discardHeld'), /swapped/);
});

test('peekSelf power reveals only to the user', () => {
  const g = setup();
  const cur = g.current().id;
  stackDeck(g, (c) => c.rank === '8');
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  assert.strictEqual(g.turnPhase, 'power');
  const opp = g.players.find((p) => p.id !== cur).id;
  assert.throws(() => g.act(cur, 'select', { owner: opp, slot: 0 }), /own/);
  g.act(cur, 'select', { owner: cur, slot: 0 });
  const mine = g.view(cur).players.find((p) => p.id === cur).hand[0];
  assert.ok(mine.face);
  const other = g.players.find((p) => p.id !== cur).id;
  assert.strictEqual(g.view(other).players.find((p) => p.id === cur).hand[0].face, null);
  assert.ok(g.view(other).peeks.some((k) => k.by === cur), 'others can see that a peek is happening');
  g.act(cur, 'done');
  assert.notStrictEqual(g.current().id, cur);
  g.clearTimers();
});

test('9 lets you peek at your own or another card', () => {
  for (const mine of [true, false]) {
    const g = setup();
    const cur = g.current().id;
    const target = mine ? cur : g.players.find((p) => p.id !== cur).id;
    stackDeck(g, (c) => c.rank === '9');
    g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
    g.act(cur, 'select', { owner: target, slot: 1 });
    assert.ok(g.view(cur).players.find((p) => p.id === target).hand[1].face);
    g.clearTimers();
  }
});

test('10 swaps cards between two other players', () => {
  const g = setup(3);
  const cur = g.current().id;
  const [x, y] = g.players.filter((p) => p.id !== cur).map((p) => p.id);
  stackDeck(g, (c) => c.rank === '10');
  const a = g.player(x).hand[0], b = g.player(y).hand[3];
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  g.act(cur, 'select', { owner: x, slot: 0 });
  g.act(cur, 'select', { owner: x, slot: 1 }); // same player: replaces the first pick
  g.act(cur, 'select', { owner: x, slot: 0 });
  g.act(cur, 'select', { owner: y, slot: 3 });
  assert.strictEqual(g.player(x).hand[0], b);
  assert.strictEqual(g.player(y).hand[3], a);
  assert.notStrictEqual(g.current().id, cur);
});

test('10 can include your own card', () => {
  const g = setup();
  const cur = g.current().id;
  const other = g.players.find((p) => p.id !== cur).id;
  stackDeck(g, (c) => c.rank === '10');
  const a = g.player(cur).hand[1], b = g.player(other).hand[2];
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  g.act(cur, 'select', { owner: cur, slot: 1 });
  g.act(cur, 'select', { owner: other, slot: 2 });
  assert.strictEqual(g.player(cur).hand[1], b);
  assert.strictEqual(g.player(other).hand[2], a);
});

test('correct snap of own card removes it', () => {
  const g = setup();
  const cur = g.current().id;
  const snapper = 'p2';
  const target = g.player(snapper).hand[0];
  stackDeck(g, (c) => c.rank === rankOf(g, target));
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  if (g.power) g.act(cur, 'skip');
  g.act(snapper, 'snap', { owner: snapper, slot: 0 });
  assert.strictEqual(g.player(snapper).hand[0], null);
});

test('wrong snap gives penalty card and flashes publicly', () => {
  const g = setup();
  const cur = g.current().id;
  const target = g.player('p2').hand[0];
  stackDeck(g, (c) => c.rank !== rankOf(g, target) && !['8', '9', '10'].includes(c.rank));
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  const before = g.slotCount(g.player('p2'));
  g.act('p2', 'snap', { owner: 'p2', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p2')), before + 1);
  assert.ok(g.view('p1').players.find((p) => p.id === 'p2').hand[0].face, 'everyone sees the wrong card');
  g.clearTimers();
});

// Discard a card of the given rank via a normal turn, so it's the snap target.
function discardRank(g, rank) {
  const cur = g.current().id;
  stackDeck(g, (c) => c.rank === rank);
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  if (g.power) g.act(cur, 'skip');
}
// Give a player a hand of exactly these ranks (taken from the deck; their old cards go back).
function setHand(g, pid, ranks) {
  const p = g.player(pid);
  g.deck.unshift(...p.hand.filter((c) => c != null));
  p.hand = ranks.map((r) => takeCard(g, (c) => c.rank === r));
}
// Fixed hands for everyone, so the deck's contents are predictable.
function setHands(g, spec) {
  for (const pid of Object.keys(spec)) { const p = g.player(pid); g.deck.unshift(...p.hand.filter((c) => c != null)); p.hand = []; }
  for (const [pid, ranks] of Object.entries(spec)) setHand(g, pid, ranks);
}

test("snapping an opponent's card: victim draws 2, snapper gives nothing", () => {
  const g = setup();
  const victim = 'p1', snapper = 'p2';
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['3', '3', '3', '5'], p2: ['A', 'A', 'A', 'A'] });
  const target = g.player(victim).hand[3];
  discardRank(g, '5');
  const snapperHand = [...g.player(snapper).hand];
  g.act(snapper, 'snap', { owner: victim, slot: 3 });
  assert.ok(g.discard.at(-1) === target);
  assert.strictEqual(g.slotCount(g.player(victim)), 5, '4 - 1 + 2');
  assert.notStrictEqual(g.player(victim).hand[3], null, 'snapped slot refilled');
  assert.deepStrictEqual(g.player(snapper).hand, snapperHand, "snapper's hand untouched");
  g.clearTimers();
});

test('snapping your own last card draws you a replacement', () => {
  const g = setup();
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['3', '3', '3', '3'], p2: ['5'] });
  discardRank(g, '5');
  g.act('p2', 'snap', { owner: 'p2', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p2')), 1);
  assert.strictEqual(g.castorCaller, null, 'no automatic Castor');
});

test("someone else snapping your last card gives you 2", () => {
  const g = setup();
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['5'], p2: ['3', '3', '3', '3'] });
  discardRank(g, '5');
  g.act('p2', 'snap', { owner: 'p1', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p1')), 2);
  assert.strictEqual(g.castorCaller, null);
});

test('only one snap per discard; a late right-rank snap is shown to all, no penalty', () => {
  const g = setup();
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['5', 'A', 'A', 'A'], p2: ['5', '3', '3', '3'] });
  discardRank(g, '5');
  g.act('p1', 'snap', { owner: 'p1', slot: 0 });
  const before = g.slotCount(g.player('p2'));
  g.act('p2', 'snap', { owner: 'p2', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p2')), before, 'no penalty');
  assert.notStrictEqual(g.player('p2').hand[0], null, 'card stays in hand');
  assert.ok(g.view('p0').players.find((p) => p.id === 'p2').hand[0].face, 'everyone sees it');
  g.clearTimers();
});

test('late snap with the wrong rank is penalised as usual', () => {
  const g = setup();
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['5', 'A', 'A', 'A'], p2: ['6', '3', '3', '3'] });
  discardRank(g, '5');
  g.act('p1', 'snap', { owner: 'p1', slot: 0 });
  g.act('p2', 'snap', { owner: 'p2', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p2')), 5);
  g.clearTimers();
});

test('a new discard reopens snapping', () => {
  const g = setup();
  setHands(g, { p0: ['2', '2', '2', '2'], p1: ['5', '7', 'A', 'A'], p2: ['5', '7', '3', '3'] });
  discardRank(g, '5');
  g.act('p1', 'snap', { owner: 'p1', slot: 0 });
  discardRank(g, '7');
  g.act('p2', 'snap', { owner: 'p2', slot: 1 });
  assert.strictEqual(g.player('p2').hand[1], null);
  g.clearTimers();
});

test('castor: caller still plays their turn, others get one turn, then final snaps, then reveal', () => {
  const g = setup(3);
  const caller = g.current().id;
  g.act(caller, 'callCastor');
  assert.strictEqual(g.current().id, caller, 'still the caller\'s turn');
  assert.throws(() => g.act(caller, 'callCastor'), /already/);
  g.act(caller, 'drawDeck'); g.act(caller, 'swap', { slot: 0 });
  for (let i = 0; i < 2; i++) {
    const p = g.current().id;
    assert.notStrictEqual(p, caller);
    g.act(p, 'drawDeck');
    g.act(p, 'swap', { slot: 0 });
  }
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.turnPhase, 'ending');
  assert.strictEqual(g.view('p1').turn, null, 'nobody has a turn during final snaps');
  assert.ok(g.view('p1').finalMs > 0);
  assert.throws(() => g.act(caller, 'drawDeck'), /ending/);
  assert.throws(() => g.act('p1', 'drawDeck'), /ending/);
  assert.ok(g.view('p1').players.every((p) => p.hand.every((c) => !c || !c.face)), 'not revealed yet');
  g.clearTimers();
  g.endRound();
  assert.strictEqual(g.phase, 'reveal');
  const v = g.view('p1');
  assert.ok(v.players.every((p) => p.hand.every((c) => !c || c.face)), 'all revealed');
  assert.strictEqual(v.results.totals.length, 3);
});

test("caller's cards can be swapped by a 10 and snapped (including during final snaps)", () => {
  const g = setup(3);
  const caller = g.current().id;
  g.act(caller, 'callCastor');
  g.act(caller, 'drawDeck'); g.act(caller, 'swap', { slot: 0 });
  const cur = g.current().id;
  stackDeck(g, (c) => c.rank === '10');
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  const a = g.player(caller).hand[0], b = g.player(cur).hand[1];
  g.act(cur, 'select', { owner: caller, slot: 0 });
  g.act(cur, 'select', { owner: cur, slot: 1 });
  assert.strictEqual(g.player(caller).hand[0], b);
  assert.strictEqual(g.player(cur).hand[1], a);
  // play round to the final-snaps window
  const last = g.current().id;
  const others = g.players.map((p) => p.id).filter((id) => id !== caller);
  setHands(g, { [caller]: ['5', 'A', 'A', 'A'], [others[0]]: ['2', '2', '3', '3'], [others[1]]: ['2', '2', '3', '3'] });
  discardRank(g, '5');
  assert.strictEqual(g.turnPhase, 'ending');
  g.act(last, 'snap', { owner: caller, slot: 0 });
  assert.strictEqual(g.slotCount(g.player(caller)), 5, 'caller snapped and drew 2');
  g.clearTimers();
});

test('8 players can join, 9th rejected', () => {
  const g = new Game('T');
  for (let i = 0; i < 8; i++) g.addPlayer('x' + i, 'X' + i);
  assert.throws(() => g.addPlayer('x9', 'X9'), /full/);
  g.act('x0', 'start');
  assert.strictEqual(g.deck.length, 52 - 32);
});


// ---- Castor house rules ----
const findCard = (g, rank, red) => [...g.cards.values()].find((c) => c.rank === rank && (red == null || c.red === red)).id;
function handsWith(g, spec) {
  // spec: { playerId: [rank, ...] } — assigns real cards (removing them from wherever they are)
  for (const pid of Object.keys(spec)) g.player(pid).hand = [];
  for (const [pid, ranks] of Object.entries(spec)) {
    g.player(pid).hand = ranks.map((r) => {
      const [rank, red] = Array.isArray(r) ? r : [r, undefined];
      const used = new Set(g.players.flatMap((x) => x.hand));
      const id = [...g.cards.values()].find((c) => c.rank === rank && (red == null || c.red === red) && !used.has(c.id)).id;
      return id;
    });
  }
}
function score(g, caller, spec) {
  handsWith(g, spec);
  g.castorCaller = caller;
  g.endRound();
  return Object.fromEntries(g.results.totals.map((t) => [t.id, { total: t.total, adjust: t.adjust, points: t.points }]));
}

test('picking up from the deck out of turn = penalty card, turn unchanged', () => {
  const g = setup(3);
  const cur = g.current().id;
  const other = g.players.find((p) => p.id !== cur);
  const before = g.slotCount(other), deck = g.deck.length;
  g.act(other.id, 'drawDeck');
  assert.strictEqual(g.slotCount(other), before + 1);
  assert.strictEqual(g.deck.length, deck - 1);
  assert.strictEqual(g.current().id, cur);
  assert.strictEqual(g.held, null);
  assert.strictEqual(g.view(other.id).players.find((p) => p.id === other.id).hand.at(-1).face, null, 'penalty card is face down');
  // still works while the current player is holding a card
  g.act(cur, 'drawDeck');
  g.act(other.id, 'drawDeck');
  assert.strictEqual(g.slotCount(other), before + 2);
  assert.strictEqual(g.turnPhase, 'holding');
});

test('empty deck: top discard stays, the rest is reshuffled into the deck', () => {
  const g = setup(2);
  const pile = g.deck.splice(0, 10);
  g.discard = pile.slice();
  const keep = g.discard.at(-1);
  g.deck = [];
  const cur = g.current().id;
  g.act(cur, 'drawDeck');
  assert.deepStrictEqual(g.discard, [keep]);
  assert.strictEqual(g.deck.length, 8);
  assert.ok(!g.deck.includes(keep));
});

test('Castor can only be called before picking up', () => {
  const g = setup(3);
  const cur = g.current().id;
  g.act(cur, 'drawDeck');
  assert.throws(() => g.act(cur, 'callCastor'), /Not now/);
  const other = g.players.find((p) => p.id !== cur).id;
  assert.throws(() => g.act(other, 'callCastor'), /Not your turn/);
});

test('wrong snap of someone else\'s card gives the snapper a penalty card', () => {
  const g = setup(3);
  const cur = g.current().id;
  const target = g.player('p1').hand[0];
  stackDeck(g, (c) => c.rank !== rankOf(g, target) && !['8', '9', '10'].includes(c.rank));
  g.act(cur, 'drawDeck'); g.act(cur, 'discardHeld');
  const before = g.slotCount(g.player('p2')), victim = g.slotCount(g.player('p1'));
  g.act('p2', 'snap', { owner: 'p1', slot: 0 });
  assert.strictEqual(g.slotCount(g.player('p2')), before + 1);
  assert.strictEqual(g.slotCount(g.player('p1')), victim);
  g.clearTimers();
});

test('scoring: caller alone on lowest gets -40', () => {
  const r = score(setup(3), 'p0', { p0: ['A', '2'], p1: ['5', '6'], p2: ['9', '10'] });
  assert.deepStrictEqual(r.p0, { total: 3, adjust: -40, points: -37 });
  assert.strictEqual(r.p1.adjust, 0);
  assert.strictEqual(r.p2.adjust, 0);
});

test('scoring: caller not lowest gets +20, actual lowest gets +10', () => {
  const r = score(setup(3), 'p0', { p0: ['5', '6'], p1: ['A', '2'], p2: ['9', '10'] });
  assert.strictEqual(r.p0.adjust, 20);
  assert.strictEqual(r.p1.adjust, 10);
  assert.strictEqual(r.p2.adjust, 0);
  assert.strictEqual(r.p0.points, 31);
});

test('scoring: tie for lowest counts as caller not lowest (+20 / +10)', () => {
  const r = score(setup(3), 'p0', { p0: ['A', '4'], p1: ['2', '3'], p2: ['9', '10'] });
  assert.strictEqual(r.p0.adjust, 20);
  assert.strictEqual(r.p1.adjust, 10);
  assert.strictEqual(r.p2.adjust, 0);
});

test('scoring: red king -5 and face cards 10 feed into totals', () => {
  const r = score(setup(2), 'p1', { p0: [['K', true], 'Q'], p1: [['K', false], 'J'] });
  assert.strictEqual(r.p0.total, 5);
  assert.strictEqual(r.p1.total, 20);
  assert.strictEqual(r.p1.adjust, 20);
  assert.strictEqual(r.p0.adjust, 10);
});

test('scoring: no adjustments without a Castor call', () => {
  const r = score(setup(2), null, { p0: ['A'], p1: ['5'] });
  assert.strictEqual(r.p0.adjust, 0);
  assert.strictEqual(r.p1.adjust, 0);
});

test('no cards left to draw: round ends with plain hand totals', () => {
  const g = setup(2);
  g.discard = [g.deck.pop()];
  g.deck = []; // only the top discard remains, which can't be reshuffled
  g.act(g.current().id, 'drawDeck');
  assert.strictEqual(g.phase, 'reveal');
  assert.ok(g.results.totals.every((t) => t.adjust === 0 && t.points === t.total));
});

// ---- kick / leave / end game ----
const conserved = (g) => {
  const all = [...g.deck, ...g.discard, ...(g.held ? [g.held.cardId] : []), ...g.players.flatMap((x) => x.hand.filter((c) => c != null))];
  assert.strictEqual(all.length, 52); assert.strictEqual(new Set(all).size, 52);
};

test('host can only kick disconnected players; others cannot kick', () => {
  const g = setup(3);
  assert.throws(() => g.act('p0', 'kick', { target: 'p1' }), /disconnected/);
  g.setConnected('p1', false);
  assert.throws(() => g.act('p2', 'kick', { target: 'p1' }), /host/);
  g.act('p0', 'kick', { target: 'p1' });
  assert.strictEqual(g.player('p1'), undefined);
  conserved(g);
  g.clearTimers();
});

test('kicking the current player (mid-turn) passes the turn to the next player', () => {
  const g = setup(3);
  const cur = g.current().id;
  const idx = g.turn;
  const next = g.players[(idx + 1) % 3].id;
  g.act(cur, 'drawDeck');
  g.setConnected(cur, false);
  const host = g.hostId;
  g.act(host, 'kick', { target: cur });
  assert.strictEqual(g.current().id, next);
  assert.strictEqual(g.turnPhase, 'draw');
  assert.strictEqual(g.held, null);
  conserved(g);
  g.clearTimers();
});

test('kicking a player before the current one keeps the same current player', () => {
  const g = setup(4);
  // make it p2's turn
  while (g.current().id !== 'p2') { const c = g.current().id; g.act(c, 'drawDeck'); g.act(c, 'swap', { slot: 0 }); }
  g.setConnected('p1', false);
  g.act('p0', 'kick', { target: 'p1' });
  assert.strictEqual(g.current().id, 'p2');
  conserved(g);
  g.clearTimers();
});

test('kicking the Castor caller cancels the call', () => {
  const g = setup(3);
  const caller = g.current().id;
  g.act(caller, 'callCastor');
  g.setConnected(caller, false);
  const host = g.hostId;
  g.act(host, 'kick', { target: caller });
  assert.strictEqual(g.castorCaller, null);
  assert.strictEqual(g.phase, 'play');
  g.clearTimers();
});

test('dropping below 2 players returns to the lobby', () => {
  const g = setup(2);
  g.setConnected('p1', false);
  g.act('p0', 'kick', { target: 'p1' });
  assert.strictEqual(g.phase, 'lobby');
  assert.strictEqual(g.players.length, 1);
});

test('leaving mid-game removes you; host leaving hands host to someone else', () => {
  const g = setup(3);
  g.act('p0', 'leave');
  assert.strictEqual(g.player('p0'), undefined);
  assert.ok(['p1', 'p2'].includes(g.hostId));
  assert.strictEqual(g.phase, 'play');
  conserved(g);
  g.clearTimers();
});

test('leaving during the peek phase lets the round start', () => {
  const g = new Game('T');
  ['a', 'b', 'c'].forEach((id) => g.addPlayer(id, id));
  g.act('a', 'start'); g.act('a', 'ready'); g.act('b', 'ready');
  g.act('c', 'leave');
  assert.strictEqual(g.phase, 'play');
});

test('host can end the game: back to lobby, scores reset, final scores logged', () => {
  const g = setup(3);
  assert.throws(() => g.act('p1', 'endGame'), /host/);
  g.player('p1').score = 42;
  g.setConnected('p2', false);
  g.act('p0', 'endGame');
  assert.strictEqual(g.phase, 'lobby');
  assert.strictEqual(g.round, 0);
  assert.ok(g.players.every((p) => p.score === 0 && p.hand.length === 0));
  assert.strictEqual(g.player('p2'), undefined, 'disconnected players dropped');
  assert.ok(g.log.some((l) => l.text.startsWith('Final scores') && l.text.includes('42')));
  g.act('p0', 'start'); // can start a fresh game
  assert.strictEqual(g.phase, 'peek');
});

// ---------- Hard mode ----------
function answerAll(g, pid, rightCount) {
  const set = g.math.sets.get(pid);
  for (let i = 0; i < set.problems.length; i++) {
    const ans = set.problems[i].answer;
    g.act(pid, 'answer', { answer: String(i < rightCount ? ans : ans + 1) });
  }
}
// One simple turn: draw from the deck and discard it (skipping any power).
function takeTurn(g) {
  const p = g.current();
  g.act(p.id, 'drawDeck');
  g.act(p.id, 'discardHeld');
  if (g.turnPhase === 'power' && g.current().id === p.id) g.act(p.id, 'skip');
}
function hardGame(n) {
  const g = new Game('T');
  for (let i = 0; i < n; i++) g.addPlayer('h' + i, 'H' + i);
  g.act('h0', 'setMode', { mode: 'hard' });
  g.act('h0', 'start');
  for (let i = 0; i < n; i++) g.act('h' + i, 'ready');
  return g;
}

test('problems: whole numbers, ranges respected, answers correct', () => {
  const { makeProblem } = require('../game');
  const seen = new Set();
  for (let i = 0; i < 5000; i++) {
    const p = makeProblem();
    const m = p.text.match(/^(\d+) ([+−×÷]) (\d+)$/);
    assert.ok(m, p.text);
    const a = Number(m[1]), op = m[2], b = Number(m[3]);
    seen.add(op);
    assert.ok(Number.isInteger(p.answer) && p.answer >= 0, p.text);
    if (op === '+') { assert.ok(a >= 1 && a <= 99 && b >= 1 && b <= 99); assert.strictEqual(p.answer, a + b); }
    if (op === '−') { assert.ok(a >= 1 && a <= 99 && b >= 1 && b <= 99 && a >= b); assert.strictEqual(p.answer, a - b); }
    if (op === '×') { assert.ok(a <= 15 && b <= 15); assert.strictEqual(p.answer, a * b); }
    if (op === '÷') { assert.ok(a <= 225 && b <= 15 && p.answer <= 15 && a % b === 0); assert.strictEqual(p.answer, a / b); }
  }
  assert.strictEqual(seen.size, 4);
});

test('only the host can set the mode, and only in the lobby', () => {
  const g = new Game('T'); g.addPlayer('a', 'A'); g.addPlayer('b', 'B');
  assert.throws(() => g.act('b', 'setMode', { mode: 'hard' }), /host/);
  assert.throws(() => g.act('a', 'setMode', { mode: 'insane' }), /Unknown/);
  g.act('a', 'setMode', { mode: 'hard' });
  assert.strictEqual(g.view('b').mode, 'hard');
  g.act('a', 'start');
  assert.throws(() => g.act('a', 'setMode', { mode: 'normal' }), /before the game starts/);
});

test('normal mode never has an arithmetic break', () => {
  const g = setup(3);
  for (let i = 0; i < 30; i++) takeTurn(g);
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.view('p0').mathInTurns, null);
  g.clearTimers();
});

test('hard mode: arithmetic after 3 laps, mid-round; penalties; then the same round carries on', () => {
  const g = hardGame(3);
  for (const p of g.players) p.score = 0;
  for (let i = 0; i < 8; i++) takeTurn(g);
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.view('h0').mathInTurns, 1);
  const nextUp = g.players[(g.turn + 1) % 3].id;
  takeTurn(g); // 9th turn = 3 laps of 3 players
  assert.strictEqual(g.phase, 'math');
  assert.strictEqual(g.round, 1);
  // play is paused: no turns, no snaps, no out-of-turn pickups
  assert.throws(() => g.act(nextUp, 'drawDeck'));
  assert.throws(() => g.act('h1', 'snap', { owner: 'h1', slot: 0 }), /Not now/);
  // each player sees only their own current problem
  const v = g.view('h0');
  assert.strictEqual(v.math.mine.current, g.math.sets.get('h0').problems[0].text);
  assert.ok(!JSON.stringify(v).includes('"problems"'));
  assert.throws(() => g.act('h0', 'answer', { answer: '1.5' }), /whole number/);
  answerAll(g, 'h0', 5);
  answerAll(g, 'h1', 3);
  assert.strictEqual(g.phase, 'math', 'waits for everyone');
  assert.throws(() => g.act('h0', 'answer', { answer: '1' }), /finished/);
  answerAll(g, 'h2', 0);
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.round, 1, 'same round');
  assert.strictEqual(g.turnPhase, 'draw');
  assert.strictEqual(g.current().id, nextUp, 'the turn that was due goes ahead');
  assert.deepStrictEqual(g.players.map((p) => p.score), [0, 4, 10]);
  assert.ok(g.log.some((l) => l.text.includes('H0 5/5') && l.text.includes('H1 3/5 (+4)')));
  // and again after another 3 laps
  for (let i = 0; i < 8; i++) takeTurn(g);
  assert.strictEqual(g.phase, 'play');
  takeTurn(g);
  assert.strictEqual(g.phase, 'math');
  g.clearTimers();
});

test('hard mode: the lap count restarts each round', () => {
  const g = hardGame(2);
  for (let i = 0; i < 4; i++) takeTurn(g);
  g.clearTimers(); g.endRound();
  g.act('h0', 'start'); g.act('h0', 'ready'); g.act('h1', 'ready');
  assert.strictEqual(g.view('h0').mathInTurns, 6);
  g.clearTimers();
});

test('hard mode: time running out counts unanswered problems as wrong', () => {
  const g = hardGame(2);
  for (const p of g.players) p.score = 0;
  for (let i = 0; i < 6; i++) takeTurn(g);
  assert.strictEqual(g.phase, 'math');
  answerAll(g, 'h0', 2);
  g.finishMath(); // what the timer does
  assert.strictEqual(g.player('h0').score, 6);
  assert.strictEqual(g.player('h1').score, 10);
  assert.strictEqual(g.phase, 'play');
  g.clearTimers();
});

test('hard mode: no arithmetic break once play reaches the Castor caller', () => {
  const g = hardGame(2);
  for (let i = 0; i < 4; i++) takeTurn(g);
  g.act(g.current().id, 'callCastor');
  takeTurn(g); takeTurn(g); // 6th turn would be the break, but play is back to the caller
  assert.strictEqual(g.turnPhase, 'ending');
  g.clearTimers();
});

test('hard mode: a player leaving during arithmetic does not block it', () => {
  const g = hardGame(3);
  for (let i = 0; i < 9; i++) takeTurn(g);
  assert.strictEqual(g.phase, 'math');
  const up = g.current().id;
  const leaver = g.players.find((p) => p.id !== up).id;
  for (const p of g.players) if (p.id !== leaver) answerAll(g, p.id, 5);
  g.act(leaver, 'leave');
  assert.strictEqual(g.phase, 'play');
  assert.strictEqual(g.current().id, up);
  g.clearTimers();
  // and dropping below 2 players during arithmetic returns to the lobby
  const h = hardGame(2);
  for (let i = 0; i < 6; i++) takeTurn(h);
  h.act('h1', 'leave');
  assert.strictEqual(h.phase, 'lobby');
  assert.strictEqual(h.mode, 'hard', 'mode is kept');
});

test('random full games never crash', () => {
  for (let run = 0; run < 200; run++) {
    const n = 2 + (run % 7);
    const g = new Game('R');
    for (let i = 0; i < n; i++) g.addPlayer('r' + i, 'R' + i);
    if (run % 2) g.act('r0', 'setMode', { mode: 'hard' });
    g.act('r0', 'start');
    for (let i = 0; i < n; i++) g.act('r' + i, 'ready');
    let steps = 0, breaks = 0;
    while ((g.phase === 'play' || g.phase === 'math') && steps++ < 2000) {
      if (g.phase === 'math') {
        breaks++;
        for (const [pid, set] of g.math.sets) while (g.phase === 'math' && set.answers.length < set.problems.length) g.act(pid, 'answer', { answer: String(Math.floor(Math.random() * 30)) });
        assert.strictEqual(g.phase, 'play');
        continue;
      }
      const p = g.current();
      // random snap attempts by anyone
      const sn = g.players[Math.floor(Math.random() * n)];
      const ow = g.players[Math.floor(Math.random() * n)];
      try { g.lastWrongSnap.clear(); g.act(sn.id, 'snap', { owner: ow.id, slot: Math.floor(Math.random() * ow.hand.length) }); } catch {}
      if (Math.random() < 0.05) { const op = g.players[Math.floor(Math.random() * n)]; if (op.id !== g.current().id) try { g.act(op.id, 'drawDeck'); } catch {} }
      if (g.turnPhase === 'ending') { g.clearTimers(); g.endRound(); break; }
      try {
        if (g.turnPhase === 'draw') {
          if (Math.random() < 0.05 && g.castorCaller == null) g.act(p.id, 'callCastor');
          else if (Math.random() < 0.2 && g.discard.length) g.act(p.id, 'drawDiscard');
          else g.act(p.id, 'drawDeck');
        } else if (g.turnPhase === 'holding') {
          const own = p.hand.findIndex((c) => c != null);
          if (g.held.from === 'deck' && (Math.random() < 0.5 || own < 0)) g.act(p.id, 'discardHeld');
          else if (own >= 0) g.act(p.id, 'swap', { slot: own });
          else g.act(p.id, 'discardHeld');
        } else if (g.turnPhase === 'power') {
          if (g.power.step === 'select') {
            const t = g.players[Math.floor(Math.random() * n)];
            try { g.act(p.id, 'select', { owner: t.id, slot: Math.floor(Math.random() * t.hand.length) }); }
            catch { g.act(p.id, 'skip'); }
          } else if (g.power.step === 'view') g.act(p.id, 'done');
        }
      } catch (e) {
        if (e.constructor.name !== 'GameError') throw e;
      }
      // invariant: all 52 cards accounted for exactly once
      const all = [...g.deck, ...g.discard, ...(g.held ? [g.held.cardId] : []), ...g.players.flatMap((x) => x.hand.filter((c) => c != null))];
      assert.strictEqual(new Set(all).size, 52, `card conservation (run ${run}, step ${steps})`);
      assert.strictEqual(all.length, 52);
    }
    if (run % 2 === 0) assert.strictEqual(breaks, 0, 'no arithmetic in normal mode');
    g.clearTimers();
  }
});

console.log(`\n${passed} passed`);
