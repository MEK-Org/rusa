# Offline actor handoff experiment (#1022)

Run in packages/rusa on the instance-owned draft with workspace dependencies installed.

```sh
pnpm exec tsup scripts/relocation/check.ts --no-config --format esm -d dist/relocation
node dist/relocation/check.js
```

The experiment creates and removes two temporary SQLite databases. Both runtimes
stay stopped. Only the fixture calls these helpers. Never run against a live home.
The leader commits a pointer and the retry copy together using the existing
handover path. East accepts the record only over a pointer to the leader, with
its parent and handle targets already known. A committed release followed by a
crash leaves neither database with a full local row. The leader can replay its
copy after reopening. East checks links before release and again on install.
A table in the temporary East fixture records the generation and the digest of
the exact serialized record in the same transaction as installation. A receipt
write failure rolls both back. Replay after restart acknowledges the same bytes
without overwriting later edits. A different payload is refused. These receipts
assume trusted inputs and stable serialization. They are not authorization.

The check prints both placement tables. Native and portable end up local on
East (null instance), while the actor with inbox work remains on the leader.
A saved snapshot blocks release in both brief and tail mode. After each refusal,
the check reopens both homes and verifies the original actor, snapshot and
placement. Empty tail context and explicit fresh native sessions can move.
Destination grants require explicit authorization before any live activation.
This offline fixture neither authorizes grants nor activates actors.
The fixture seeds both homes with the previous generation. Native moves from
zero to one and portable from seven to eight. Release advances the leader's
generation and blocks eligibility until it verifies the matching East receipt
and local row. Lost acknowledgement leaves both homes ineligible across restart.
A missing receipt blocks confirmation. Only the confirmed home and generation
pass the fixture predicate. This predicate has no connection to a live scheduler.
There is no transport, live admission barrier, repeated move, provider launch,
history or file transfer. The fixture assumes trusted records, fixed home names
and prearranged links. This is a storage experiment pending #1021 and #1199.

The fixture holds full-row writes on the released source and the pending
destination. Confirmation commits on the source before clearing the destination
hold. A failure between commits leaves East eligible in the fixture with edits
still held until confirmation is retried. Both runtimes must stay stopped.

The offline install operation checks for a source pointer and promotes it in
one immediate transaction. An identical receipt retry acknowledges without
writing. After confirmation East can patch a title, including restoring its
original value. The check rolls that reset back and attempts a stale install
from the same edited state, then verifies the edit after reopen and retry.
Raw upserts after confirmation and direct SQL updates bypass the install check.
No running system uses this fixture for startup, registration, resume or install.
