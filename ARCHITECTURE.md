# Krikbuzz Live architecture

The [detailed design](docs/ARCHITECTURE.md) covers the schema, sequence diagrams, failure handling and scaling. The [API contract](docs/API.md) lists the wire formats.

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
