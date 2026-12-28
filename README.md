# Castor (web, 2–8 players)

Link: https://castor-hdh4.onrender.com/

A multiplayer browser version of the card game Castor, with live cursors so you can watch what everyone is hovering, peeking at and swapping.

## Run it

```bash
npm install
npm start            # http://localhost:3000  (PORT=xxxx to change)
npm test             # engine tests
```

Open the page, enter a name, and click **New room**. Then share the invite link. Other people on your network can join at `http://<your-ip>:3000/?room=CODE`. To play over the internet you need to deploy it somewhere, or use a tunnel such as `cloudflared` or `ngrok`.

## Files

| File | Purpose |
|---|---|
| `game.js` | Rules engine. The server holds all state and filters each player's view, so card faces are only sent to players allowed to see them. |
| `server.js` | Static file server, WebSocket rooms, reconnect tokens, cursor relay |
| `public/` | Client (plain HTML/CSS/JS, no build step) |
| `test/game.test.js` | Engine tests, including 200 randomised full games that check every card is accounted for |

## Rules implemented (change in `game.js`)

- 52 cards, no Jokers. Each player gets 4 face-down cards in a 2×2 grid and sees their **two nearest** once at the start.
- Values: A 1, 2–10 face value, J/Q/black King 10, **red King −5**. Lowest total wins.
- On your turn, draw from the deck or take the top discard. Then swap it with one of your cards, or discard it (only if it came from the deck).
- Powers apply only when you discard a card you just drew from the deck:
  - 8: look at one of your own cards
  - 9: look at any card (yours or someone else's)
  - 10: swap two cards belonging to two different players, without looking (you can include yourself)
- **Out of turn.** Picking up from the deck when it isn't your turn: you keep that card as a penalty (face down, unseen).
- **Empty deck.** The top discard stays; the rest of the discard pile is shuffled to form the new deck.
- **Snap.** Anyone can do this at any time. If you click a card that matches the rank on top of the discard pile, it's discarded. If the card was another player's, that player draws 2 penalty cards from the deck. If you snap your own last card, you draw 1, so nobody is left with no cards. A wrong snap shows the card to everyone and gives you a penalty card (1s cooldown).
- **One snap per discard.** Once a card has been snapped on the current discard, no more snaps are allowed until a new card is discarded by normal play. A late snap with the right rank isn't penalised, but the card is shown to everyone. A late snap with the wrong rank is a normal wrong snap.
- **Castor.** Call it at the start of your turn, before picking anything up. You still play that turn, then everyone else gets one more. The caller's cards aren't protected: they can still be snapped or swapped by a 10. When play returns to the caller there's a 5-second window of snaps only, then the cards are revealed and scored.
- Running out of cards with nothing left to draw counts as an automatic Castor (fallback only).
- **Scoring:** each round you add your hand total to your score (lower is better), plus:
  - caller is the only lowest: caller −40
  - caller isn't lowest, or is tied for lowest: caller +20, and each other player on the lowest total +10 (deliberate: they're punished for not calling Castor themselves)
  - no adjustments if the round ended without a call: when the deck is empty and the discard pile is down to its top card, there's nothing left to draw, so the round ends on plain hand totals

## Room controls

- **Leave** (everyone, top right): back to the main menu. Mid-game this gives up your seat, and your cards are shuffled back into the deck.
- **Remove** (host only, next to an offline player): removes a disconnected player the same way. If it was their turn, play moves to the next player. If they had called Castor, the call is cancelled.
- **End game** (host only): logs the final scores and sends everyone back to the lobby with scores reset. Offline players are dropped.
- If fewer than 2 players are left mid-round, the room goes back to the lobby. If the host leaves, the next connected player becomes host.

## Live cursors / observation

- Cursor positions are sent in a shared table frame and rotated for each viewer, so they line up even though everyone sees their own seat at the bottom.
- The card someone hovers glows in their colour. Peeks show an 👁 badge in the peeker's colour. Power selections are outlined. A player holding a drawn card has a mini card next to their cursor.
