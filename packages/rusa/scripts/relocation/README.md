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
A table in the temporary East fixture records generation one and the digest of
the exact serialized record in the same transaction as installation. A receipt
write failure rolls both back. Replay after restart acknowledges the same bytes
without overwriting later edits. A different payload is refused. These receipts
assume trusted inputs and stable serialization. They are not authorization.

The check prints both placement tables. Native and portable end up local on
East (null instance), while the actor with inbox work remains on the leader.
Only empty tail context and explicit fresh native sessions are exercised.
Only the first move is allowed. Generations zero and two are refused.
There is no transport, live admission barrier, repeated move, provider launch,
history or file transfer. The fixture assumes trusted records, fixed home names
and prearranged links. This is a storage experiment pending #1021 and #1199.
