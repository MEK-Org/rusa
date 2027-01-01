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

The temporary databases reject ordinary full-row upserts while a destination
is waiting for install and on both sides after their respective handoff writes.
Only the install transaction opens the destination for its initial write.
Confirmation proves receipt and leaves these holds in place. Repository patches
also use upsert, so the check seeds a destination title with a targeted SQL
update. It verifies the stale reinstall is refused, reopens both stores and
retries the original handoff. Unrelated actors remain writable. This fixture
guard covers full-row replacement only. It does not block direct updates,
startup, registration, resume or dispatch in a running system.
