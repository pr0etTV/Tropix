# Tropix lobby server

The real-time backend for the game in `../index.html`. It handles:

- **Parties**: unique 6-character codes, the same party for everyone who enters a code, leader permissions (kick, promote, start matchmaking), leave, reconnect within 30 seconds, idle expiry after 30 minutes.
- **Invites**: a party member invites an online player by exact username; the invite expires after 60 seconds.
- **Matchmaking**: players queue as parties (never split). A 10-second countdown runs on the server. When it ends, the remaining seats are filled with bots. A full lobby starts immediately, and real players are never replaced by bots.
- **Friends online status**: which of your friends are online right now.
- **LAN and internet separation**: each server process is one network. A LAN server and an internet server never see each other's parties.

Server-authoritative: the browser sends intents (`queueJoin`, `partyKick`, ...). The server decides every outcome, including the match roster and bot count.

Transport is WebSocket (`ws`). Messages are JSON objects with a `t` field.

## Run it on your computer (internet mode, for testing)

Requires Node.js 18 or newer.

```sh
cd server
npm install
npm start
```

The server listens on port 8787 and prints `internet lobby server listening on port 8787`. Open `http://localhost:8787/health` to check it.

Then open `index.html` in Chrome, click **PARTY**, and press **Connect internet**. The default address is `ws://localhost:8787`.

## Run the tests

```sh
npm test
```

The suite covers party rules, matchmaking, reconnects, invites, expiry, and real WebSocket sessions with separate clients.

## Play on the same Wi-Fi (LAN mode)

1. On the host computer: `npm run start:lan`. The server binds to all interfaces, so other devices on the network can reach it.
2. Find the host computer's local IP address (macOS: `ipconfig getifaddr en0`; Windows: `ipconfig`, IPv4 address).
3. Each player opens `index.html`, clicks **PARTY**, enters `ws://<that-ip>:8787` under **LAN host**, and presses **Connect LAN**.
4. Create or join a party as usual. LAN parties exist only on that host's server.

Browsers cannot discover a local server on their own, so the address must be entered. Your firewall may ask to allow incoming connections for Node.js; allow it on the private network.

## Deploy for internet play (free tier)

Any host that runs a Node process with WebSocket support works. Two options that have free tiers:

- **Render** (Web Service): Build command `npm install`, start command `npm start`. Render provides `PORT`. Free services sleep after inactivity, so the first connection can take about a minute.
- **Railway**: deploy the `server` folder, start command `npm start`. Check the current free-tier limits on their pricing page.

After deploying, you get an address like `https://your-app.onrender.com`. Use the **wss** form, `wss://your-app.onrender.com`, in the game's **Connect internet** field. Browsers block insecure `ws://` connections from pages served over HTTPS, so the game must use `wss://` once it is hosted over HTTPS.

## Protocol summary

Client → server:

| `t` | Fields | Notes |
| --- | --- | --- |
| `hello` | `name`, `token?`, `cos` | First message. Returns `welcome` with a session `token` for reconnects. |
| `partyCreate` | | Returns `party`. |
| `partyJoin` | `code` | Errors: `party_not_found`, `party_expired`, `party_full`, `party_in_queue`, `already_in_party`. |
| `partyLeave` | | Leader leaving passes leadership to the next member. |
| `partyKick` / `partyPromote` | `name` | Leader only. |
| `partyInvite` | `name` | Any member may invite. |
| `inviteRespond` | `code`, `accept` | |
| `queueJoin` | `mode` (`duel`, `box`, `br`) | Leader only when in a party. |
| `queueLeave` | | |
| `leaveMatch` | | Call when a match ends. |
| `friendsStatus` | `names` | Returns the names that are online. |

Server → client: `welcome`, `party`, `partyLeft`, `kicked`, `invite`, `queue`, `match`, `presence`, `friendsStatus`, `notice`, `error`.

## Limits and what is not here yet

- State is in memory. A restart clears parties and matches.
- There are no accounts. A name is reserved only while its owner is online or within the reconnect window.
- Match gameplay (positions, shots, damage) is not synchronized between players yet. The server supplies the roster, teams, and bot count. The game client still simulates the match locally.
- Cosmetic choices are sent by the client and shown to other players as declared. The server does not yet verify ownership.
