# Peer directory demo

From packages/rusa with the workspace dependencies installed, run

```sh
pnpm exec tsup scripts/peers/server.ts --no-config --format esm -d dist/peers
node dist/peers/server.js 4173
```

Open http://127.0.0.1:4173/ and switch between North and South. Change to Guest,
disconnect the peer, filter by swift, and reconnect. With Playwright Chromium
installed, run `node scripts/peers/check.mjs` in a second terminal.

This standalone prototype runs two loopback HTTP listeners with separate migrated
in-memory Rusa databases in one process. Each checks its own random grants and
returns only actor ID and handle. Both stores deliberately reuse IDs and handles.
The gateway lets anyone switch between two synthetic viewers. It provides no
user authentication. Keep it isolated and use only the supplied fixtures.

Disconnect aborts this tab's requests to the other home. The browser test also
blocks peer traffic independently. Neither action stops another viewer's server.
This exercises directory reads, not production peering or the Flutter client.
