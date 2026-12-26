# Round 2 submission

## Three lines for the form

Krikbuzz Live is a mobile cricket centre with live scores, over predictions, fan chat, voice questions and an offline scorecard.
React and Fastify share scoring logic. PostgreSQL stores every delivery, WebSockets replay missed balls, Redis connects servers and Groq adds commentary and moderation.
Next I would test from multiple regions and reduce leaderboard reads during busy over changes.

## Before locking the links

- Host: [DEPLOY.md](DEPLOY.md) lists the options. A Hugging Face Docker Space plus the keepalive workflow is the quickest free path (no card, no 15-minute sleep); Render's free Postgres expires after 30 days and Neon's free compute runs out in about 17 days under a simulator that writes every 2.5 seconds.
- Confirm the public repository meets the creation-date rule. Include the new files, README, ARCHITECTURE and .env.example. Check the full history for credentials.
- Rotate the provider key and set the replacement only in the server environment. Configure production admin credentials on a fresh database. Keep passwords out of the README.
- Confirm the host and persistent database stay available through January 31. A 30-day database provisioned on December 26 would expire too soon.
- Open the HTTPS URL in a private window, verify a new delivery within three seconds, sign up and place a prediction. Confirm that chat, Ask and the leaderboard work with a second fan.
- Run the following against the deployment. Set BASE_URL to the HTTPS origin and supply admin credentials privately for the final smoke check.

```sh
node scripts/smoke.mjs "$BASE_URL"
npm run loadtest -- --url "$BASE_URL" --clients 50 --duration 60
```

- Check browser notification permission and actual delivery on a supported phone. Load the scorecard online, switch to airplane mode, reopen it and confirm a stale score is labelled. Reconnect and verify catch-up.

## Walkthrough evidence

The local 32-second run covered 14 deliveries and 50 clients. All clients finished with the complete sequence. There were 20 reconnects with 51 replayed deliveries. Maximum live spread was 1.74 ms and maximum raw live latency was 5.59 ms on loopback. Repeat these measurements on the submitted URL.

Use [the walkthrough](WALKTHROUGH.md) to explain replay, AI limits and the bottlenecks at 100,000 fans. Be ready to trace one ball from commit through fan-out and explain what happens if the model times out.
