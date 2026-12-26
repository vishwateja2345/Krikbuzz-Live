# Krikbuzz Live architecture

The [detailed design](docs/ARCHITECTURE.md) covers the schema, sequence diagrams, failure handling and scaling. The [API contract](docs/API.md) lists the wire formats.

## Diagram

```mermaid
flowchart LR
  B[Browser: React PWA] -- REST /api --> A[Fastify server]
  B <-- WebSocket /ws --> H[Hub: ring buffer and replay]
  S[Simulator] --> M[Match service]
  A --> M
  A --> X[Chat, predictions, Ask]
  M --> D[(PostgreSQL)]
  X --> D
  M --> P{{Redis pub/sub, or in-process bus}}
  X --> P
  P --> H
  M -. after commit .-> W[Commentary worker]
  W --> L[LLM provider]
  X --> L
  W --> P
```

## Data model

| Table | Holds | Key rule |
|---|---|---|
| `users` | Email, password hash, role | Unique on lower-case email |
| `matches`, `games` | Live state, last `seq`; one row per innings pair played | The match row is locked while a ball is written |
| `balls` | Every delivery and its commentary line | `(match, seq)` is unique and gap-free |
| `predictions` | A fan's pick for an over, status and points | One per fan per over |
| `leaderboard` | Points, exact and near counts per fan | Updated in the same transaction that settles an over |
| `chat_messages`, `moderation_events` | Accepted messages; blocked attempts | Blocked text is never broadcast |
| `innings_summaries` | Summary and 3 highlights | One per innings |
| `push_subscriptions`, `app_settings` | Browser push endpoints; generated secrets | |

## Trade-offs

- **Replay from `seq` over a message broker:** simple and testable, but one hot row per match limits write rate.
- **Redis is optional:** the database repairs lost messages; without Redis, other instances lag by a few seconds.
- **Facts come from code, wording from the LLM:** answers cannot invent numbers, at the cost of plainer text.
- **Every instance runs the simulator:** no leader election, but each one makes a small transaction per ball.
- **Simulated match:** reproducible and always live, but not real cricket data.

## Follow a delivery

1. Each server runs a simulator. A database transaction serializes updates to the match, claims the next slot, stores the numbered ball and settles any completed over.
2. The hub broadcasts committed events to local sockets. Redis relays events across instances. The database remains authoritative when Redis drops a message.
3. The browser applies ordered balls through the same TypeScript scoreboard logic as the server. Wides and no-balls add runs without advancing the legal ball count. IndexedDB holds a local snapshot for offline viewing.
4. A background worker asks Groq for commentary in batches. Each delivery already has a factual line. A validated rewrite can arrive later without delaying the next delivery.

## Reconnect and replay

The browser sends the last applied sequence in `/ws?matchId=demo&since=42`. The hub catches up from its ring buffer or PostgreSQL before switching to live events. If retention has removed the missing range, the server requests a fresh snapshot. Private prediction results use an authenticated WebSocket subprotocol.

## AI and fan input

Ask maps a question to a supported query, computes the answer from stored balls and checks any optional wording changes. Unsupported questions get a refusal. Chat runs local rules before AI moderation. The router reserves quota for higher-risk messages. When providers fail, local rules still apply.

## Walkthrough

Open two windows. Disconnect one, wait three balls, then reconnect and compare their feeds. Predict the next over, try a second pick and watch settlement. Ask for the top scorer, then ask for tomorrow's winner. See [test instructions](docs/TESTING.md) and [scaling limits](docs/SCALING.md).
