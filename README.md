# Teen Patti – Private Table

A real-time Teen Patti game for you and your friends. It has **zero dependencies** (plain Node.js 18+), so there's nothing to `npm install`.
Play money (chips) only.

## Run locally (2 minutes)
```bash
HOST_PASSWORD="pick-a-long-secret" node server.js      # macOS/Linux
$env:HOST_PASSWORD="pick-a-long-secret"; node server.js # Windows PowerShell
```
Open http://localhost:3000 → "Host: create a new room".

## Deploy for free
Render's free web service is the easiest fit for this app: it runs the existing Node.js server, supports WebSockets, and provides HTTPS. The included [`render.yaml`](./render.yaml) configures the service.

1. Push this folder to a GitHub repository (private is recommended).
2. In the [Render Dashboard](https://dashboard.render.com/), create a **Blueprint** and connect that repository.
3. Before the first deploy, add `HOST_PASSWORD` in the service's **Environment** settings. Use a secret of at least 8 characters; do not put it in `render.yaml` or commit it.
4. Deploy, then open the `onrender.com` URL. Create a room and test joining it from another browser/device.

The app already reads Render's `PORT` environment variable and serves its health check at `/healthz`. No Cloudflare setup or code rewrite is needed.

**Free-tier limitations:** Render spins a free service down after 15 minutes without inbound traffic. It can take about a minute to wake up. Room/game state is only in memory, so rooms are lost when the service sleeps, restarts, or redeploys; start a new room afterward. Free services also have a monthly instance-hour allowance, so this is suitable for casual play, not guaranteed always-on hosting.

The game is turn-based and works for friends in different regions. For always-on play or persistent rooms, use a paid instance and add persistent/shared storage; the current in-memory room state cannot survive restarts.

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
