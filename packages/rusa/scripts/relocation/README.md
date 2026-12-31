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
copy after reopening. A duplicate install is refused, preserving subsequent
edits. It cannot yet distinguish a lost acknowledgement from a conflicting row.

The check prints both placement tables. Native and portable end up local on
East (null instance), while the actor with inbox work remains on the leader.
Only empty tail context and explicit fresh native sessions are exercised.
There is no transport, live admission barrier, generation check, provider launch,
history or file transfer. The fixture assumes trusted records, fixed home names
and prearranged links. This is a storage experiment pending #1021 and #1199.
