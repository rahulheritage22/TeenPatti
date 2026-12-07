# Teen Patti – Private Table

A real-time Teen Patti game for you and your friends. It has **zero dependencies** (plain Node.js 18+), so there's nothing to `npm install`.
Play money (chips) only.

## Run locally (2 minutes)
```bash
HOST_PASSWORD="pick-a-long-secret" node server.js      # macOS/Linux
$env:HOST_PASSWORD="pick-a-long-secret"; node server.js # Windows PowerShell
```
Open http://localhost:3000 → "Host: create a new room".

## Put it online so UK / US / India friends can join
Use any Node host that supports WebSockets and gives you HTTPS (e.g. Render, Railway, Fly.io):
1. Push this folder to a **private** GitHub/GitLab repo.
2. Create a new *Web Service* from the repo.
3. Build command: *(none)* · Start command: `node server.js`
4. Add environment variable `HOST_PASSWORD` = a long secret (only you need it).
5. Deploy and open the https URL you're given.

The game is turn-based, so it plays fine for everyone wherever the server is.
Rooms are kept in memory. If the server restarts or sleeps, start a new room.

## How privacy works
| Layer | What it does |
|---|---|
| Host password | Only you can create rooms (set via `HOST_PASSWORD`). |
| Room key | A random 12-character key (`XXXX-XXXX-XXXX`, ~59 bits) is the only way in. |
| Invite link | `https://your-app/#key=...`. The key sits after `#`, so it never appears in server logs. |
| Lock room | When everyone's seated, lock the room. Even a valid key can't add new players. |
| New key | Rotates the key instantly. Seated players stay. |
| Kick | Removes a player and invalidates their session. |
| Lockout | 5 wrong keys/passwords from one IP gives a 15-minute block. |
| Server-side cards | Shuffling uses a cryptographic random generator. Nobody's cards are sent to other browsers until a show, so "inspect element" can't cheat. |
| No indexing | `noindex` meta tag; no public lobby or room list. |

## Rules implemented
- Boot from everyone, 3 cards each, dealer rotates each hand.
- **Blind** bets 1× stake (raise 2×). **Seen** chaal 2× stake (raise 4×). A raise doubles the stake, up to the *max stake* you set.
- **Show** when 2 players remain (costs your current bet). On a tie, the player who asked for the show loses.
- **Side show** with the previous seen player (3+ players left). They can accept or deny. The loser packs, and on a tie the requester packs.
- Optional **pot limit** forces a showdown, and tied hands split the pot.
- Ranking: Trail > Pure sequence > Sequence > Colour > Pair > High card. A-K-Q is the top sequence, A-2-3 the second.
- Turn timer (auto-pack). The host can also pack an AFK player.
- Ledger shows each player's net (+/-). The host can top up chips, and top-ups count toward buy-in so net stays honest.
- Reconnects keep your seat (same browser), or re-join with the same name + key from another device.
