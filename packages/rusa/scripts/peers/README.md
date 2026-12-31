# Peer directory demo

From packages/rusa with the workspace dependencies installed, run

```sh
pnpm exec tsc --noEmit --strict --skipLibCheck --target es2022 --module esnext --moduleResolution bundler scripts/peers/server.ts
pnpm exec tsup scripts/peers/server.ts --no-config --format esm -d dist/peers
node dist/peers/server.js 4173
```

Open http://127.0.0.1:4173/ and switch between North and South. Change to Guest,
disconnect the peer, filter by swift, and reconnect. With Playwright Chromium
installed, run `node scripts/peers/check.mjs 0` in a second terminal.

This standalone prototype runs two loopback HTTP listeners with separate migrated
in-memory Rusa databases in one process. Each checks its own random grants and
returns only actor ID and handle. Both stores deliberately reuse IDs and handles.
The gateway lets anyone switch between two synthetic viewers. It provides no
user authentication. Keep it isolated and use only the supplied fixtures.

North and South are two views of one page behind one gateway. Switching home
changes which card appears first and which listener the tab treats as remote.
The stores filter independently. Both views depend on the same gateway.

Disconnect aborts this tab's requests to the other home. The browser test
starts a separate copy on an ephemeral port, stops each peer listener in
turn, checks the gateway's 503 response and local search, then restarts the
listener and checks recovery. It leaves the interactive demo running.

This is a review prototype for #1415. Run the manual type and browser checks
above when changing it. The package's regular CI suite excludes this demo.
The page opens as Member for the walkthrough. An unrecognized viewer selects
Guest. The test covers North at desktop width and South at phone width.
