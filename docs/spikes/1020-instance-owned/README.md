# Instance-owned execution draft

This draft changes the real follower startup and remote-actor path, following
[the prototype request](https://github.com/MEK-Org/rusa/issues/1020#issuecomment-6472108373)
and [the clarification to modify real code](https://github.com/MEK-Org/rusa/issues/1020#issuecomment-6472650796).
The earlier isolated sketch has been removed. No mesh review or merge is
requested. This is for assessing the responsibility boundary. Actor persistence
follows [the later direction](https://github.com/MEK-Org/rusa/issues/1020#issuecomment-7255564212):
each instance stores the full record of the actors it hosts, and an actor hosted
elsewhere is a pointer row naming its instance.

The main change is **where the existing coordinator lives**. `rusa start` on a
follower now composes an ordinary `ActorMesh`, its existing `RunManager` and
`Actor`, over its own SQLite inbox, sessions, focus and run records. The leader
supplies cached pacing information initially. Each executor owns admission,
prompt assembly, subprocess lifecycle and selected-work recovery. A leader
acknowledgement does not admit or finish a run.

```mermaid
flowchart LR
  Leader[Global control owner] -->|installed actor snapshot + pacing observations| Follower
  Leader -->|small inbox events| Inbox
  subgraph Follower[Execution instance]
    Inbox[Local SQLite inbox] --> Runs[Existing RunManager + Actor]
    Runs --> Records[Local prompts · output · sessions · recovery counts]
    Runs --> Tools[Local inbox and message MCPs]
  end
  Tools -->|explicit authorized read, then cache| Origin[Message owner]
  Runs -. ordinary failure message event .-> Parent[Parent execution owner]
  Viewer[Interested consumer] -. explicit executionRead .-> Follower
```

## Read the diff in this order

1. [`commands/start-follower.ts`](../../../packages/rusa/src/commands/start-follower.ts)
   composes `ExecutionInstance` over this host's execution repositories and a
   loopback MCP server, then connects it to the existing `FollowerInstance`
   poll loop. Installed work is resumed locally before registration. Opening
   the local database reconciles interrupted open runs.
2. [`execution-instance.ts`](../../../packages/rusa/src/remote-instances/execution-instance.ts)
   supplies the existing local runtime with local provider admission, prompt
   construction, sessions, inbox MCP selection/handling, run accounting and
   `completedFocusEntryCounts`. The lifecycle stores results here. Failure
   uses the existing `routeRunFailure`; its diagnostic stays in a local
   message body, and its small ordinary event is addressed to the parent.
   Success sends no mandatory run-end event. It also records a message body
   and its local/remote inbox delivery intent in one SQLite transaction.
3. [`actor-projection.ts`](../../../packages/rusa/src/remote-instances/actor-projection.ts)
   replaces the leader's `ActorHandle` for a peer that negotiates this path.
   It installs control snapshots and hands off event references. It holds no
   admission ticket, run id, provider reservation or completion acknowledgement.
   `executionRead` obtains a timestamped state snapshot; it is a read, not a
   settlement operation.
4. [`e2e-adapter.ts`](../../../packages/rusa/src/remote-instances/e2e-adapter.ts)
   is also the production worker factory. The existing leader `start.ts`
   wires its inbox and pacing observations into the projection. The legacy
   handle/runtime remain for peers that do not negotiate instance execution.
5. [`follower-hub.ts`](../../../packages/rusa/src/remote-instances/follower-hub.ts)
   negotiates the additive draft capability, samples leader pacing at most
   once per 20 seconds, and routes ordinary instance events. The authenticated
   peer must own the sender; the sender must have the recipient handle or
   parent relationship. Incoming message envelopes are reconstructed without
   bodies. Explicit message reads check the requester is hosted on the peer
   and the origin checks participation in the message. A remote recipient
   acknowledges only after its durable inbox insert; duplicate events and
   acknowledgements are idempotent.
6. [`instance-actor-repository.ts`](../../../packages/rusa/src/db/repositories/instance-actor-repository.ts)
   and [`sqlite-actor-repository.ts`](../../../packages/rusa/src/db/repositories/sqlite-actor-repository.ts)
   keep actor records per instance (next section). Migration
   `0070_instance_actor_pointers` adds the `actors.instance` column; migration
   `0069_instance_inbox_delivery` records the direction and delivery state on
   existing inbox rows. Both concrete shapes are provisional and need explicit
   schema approval before any staging consideration.

## Actor records and pointers

A full `actors` row (`instance` NULL) is an actor hosted here. A pointer row
names an actor hosted on another instance: its id and that instance, with the
placeholders the existing NOT NULL columns require (`charter` empty,
`created_at` when the pointer was written). `get`, `list`, `children` and
`parentOf` read full rows only. Parent and handle foreign keys may name a
pointer, so a hosted record keeps its real links without copying the remote
tree. A pointer's title is a display copy in the reference cache, keyed
`mesh:instances/<instance>/actors/<id>` like a remote message body.

- **Follower.** `install` carries one pointer for each parent/handle target.
  The follower writes those pointer rows, then the full record with its real
  `parentId` and handles. An actor hosted here is never demoted by a pointer.
  A pointer naming the follower itself stands in for a co-hosted actor whose
  own install has not arrived yet; that install promotes the row. The former
  parent/handle side cache is gone. Message locality follows the rows: a full
  recipient is delivered locally, a pointer recipient is published.
- **Leader.** When a negotiated install is sent, the leader hands the actor
  over: its row becomes a pointer to the follower and the handed-over record
  is kept as the cached copy. The follower hub authorizes instance events and
  entity reads by that pointer, not by `executionConfig.executionTarget`. A
  change to a handed-over actor updates the copy and re-sends `install`, which
  is the request that carries it to the host; it writes no local record. A
  change that moves `executionTarget` off that follower writes a full leader
  record again. Other leader reads (dashboard, hierarchy, mesh) are served
  from the copy and are not converted to requests.

Capability version 3 marks this record handover; an older peer stays on the
legacy path and the leader keeps its full row.

## Event and entity boundary

The ordinary message notification carries its event identity, recipient,
source, timestamp, message id, origin instance, priority and delivery role.
It carries no message body, prompt or output. SQLite commits and deduplicates
it before the advisory local scheduling notification.

The message owner stores the body. `mesh-chat-read.get_message`, with the
origin instance from the inbox reference, reads it explicitly. On a follower,
the fetched result is cached under an origin-qualified key and checked against
its id and participants. A received event remains durable when its origin is
offline; uncached content is unavailable until that origin can answer. This is
[the accepted tradeoff](https://github.com/MEK-Org/rusa/issues/1020#issuecomment-6471920617).

The follower's existing authenticated poll/event channel transports these
operations. No direct peer database access is introduced. The capability is
advertised by `rusa start`; the standalone legacy follower entry point stays on
the legacy path. Capability version 2 is required for this durable-delivery
extension, so a version-1 execution peer stays on the legacy path rather than
receiving an acknowledgement command it cannot understand. A leader needs an
explicit `instance.id` to advertise the new execution capability, so message
origins have a stable configured name.

For a local recipient, the row is incoming and immediately delivered. For a
remote recipient, the sender records an outgoing pending row with the message
body, re-emits it after local restart, and marks it delivered only after the
recipient's durable acknowledgement. Sender delivery is deliberately separate
from the recipient's `handled_at`; outgoing rows are excluded from the sender's
actionable inbox.

## Observed validation

A disposable synthetic harness exercised the actual `composeFollowerStart`,
`FollowerHub`, `ActorProjection` and `FollowerInstance`, separate leader/follower
SQLite databases, and the production loopback inbox/message MCP servers. Its
provider was synthetic: it invoked MCPs and returned outcomes without starting
an external provider CLI. The harness was not added to the test suite.

[The sanitized observations](observations.json) record:

- Two received notifications completed in two local runs after the leader
  gateway was closed during the first run. Local pending work became zero;
  the leader recorded zero runs. The handoff used only `quota`, `install`,
  `inbox`, `wake` and `executionRead` commands.
- A body fetched before disconnect remained readable from the local cache.
  The other, uncached body could not be fetched while the origin was offline.
- A later failed local run stored its diagnostic locally and queued one
  ordinary `mesh.message` event for the parent, containing a message reference
  and no diagnostic text.
- A deliberately unhandled selected entry reached two successful local
  returns and remained unhandled. Restarting actual follower composition over
  the same database, without connecting to the leader, preserved that count
  and launched no extra retry.

TypeScript checking and bundling the changed startup/worker paths were also
run. The existing SQLite inbox repository suite was run without editing tests.
A second isolated, disposable SQLite/`ExecutionInstance`/`FollowerHub` harness
observed restart replay with the same entry id, a duplicate receiver delivery
after a lost acknowledgement settling one pending row in both directions, and
offline same-instance delivery without publication. Synthetic startup does not
establish real-provider, desktop or sandbox behavior.

For actor pointers, a further disposable harness (not added to the suite) ran
the real `ExecutionInstance` over a migrated in-memory follower database and the
real `ActorProjection` over a leader one. It observed: install writing pointer
rows then the full record with its real links; refusal of a record whose link
has no row, and of a pointer that is not a link; a co-hosted child installed
before its parent, promoted by the parent's install; a pointer recipient
published and a co-hosted recipient delivered locally; a reinstall keeping the
follower's session; and on the leader, install carrying pointers, the row
becoming a pointer with its copy, and a later title change re-sent as an
install. The pointer repository contract has in-suite tests.

## Deliberate gaps

- **Delivery:** this draft adds a sender-side durable pending/delivered state,
  not a general queue migration. Re-emission occurs when the source execution
  instance resumes; continuous retry/backoff, an acknowledgement timeout,
  transport-incarnation reconciliation and durable central routing remain
  unfinished. Recipient `handled_at` is intentionally not projected back, so
  the leader's inbox view remains stale. None of that should turn into a
  run-completion acknowledgement.
- **Control and tools:** installed actor metadata is a control snapshot, not
  global authority. This draft mounts local inbox and message tools only.
  Global obligations, attribution of external writes, brief/ledger tools and
  state, full spawn/retire/admin tools, grants, reply-handle introductions,
  placement transitions and remote recovery-clearance tools are not integrated.
  It does not decide a fresh-grant or disconnected-revocation policy implicitly.
- **Quota:** the leader supplies derived per-candidate pacing intervals, not
  account reservations. `observedAt` is the sampling time of that cached view.
  Full provider/model lane sharing, exhaustion/halt responses, quota freshness,
  persistence of observations and local scraping remain incomplete. A restarted
  executor currently starts without its old pacing observation. This draft
  makes no shared-account allocation guarantee.
- **Context and accounting:** native sessions and recent local output are
  wired. Portable brief/ledger parity, pending configuration transitions,
  token-accounting parity, crash timing and local accounting-write failures
  still need validation.
- **Actor records:** a follower does not answer actor reads or writes itself
  yet; the leader's copy serves its reads, and changes re-flow as installs.
  The leader's copy does not re-resolve a model class after handover. Moving a
  handed-over actor to another follower, or back, leaves the old host's full
  record in place. Stale pointers are not swept. A pre-0070 binary reading a
  pointer row fails on its missing `execution_config`, so downgrade after a
  handover is unsupported.
- **Reads and dashboard:** message fetch/cache is the implemented example.
  Run-detail reads, leader-side remote-message caching, overview refresh and
  freshness/offline presentation, event subscriptions and the separate live
  output stream remain unimplemented. The current projection can be stale;
  this draft does not claim dashboard correctness or appearance acceptance.
- **Compatibility:** capability negotiation retains the legacy path. Mixed
  releases, downgrade after local installation, reconnect/incarnation replay,
  protocol hardening and update/drain parity have not been established. Do not
  infer those guarantees from the successful synthetic run.

Moving to a managed database would change persistence without deciding execution
ownership. Keeping the old per-run handshake would retain the responsibility
boundary being reconsidered. This draft instead changes the real composition
while reusing the existing local runtime and exposing the unfinished seams.
