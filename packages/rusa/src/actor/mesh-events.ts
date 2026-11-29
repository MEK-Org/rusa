/**
 * The mesh's observability seam. The mesh and its actors call a {@link MeshEventSink}
 * at each interesting moment; the wiring binds it to durable storage (the
 * `mesh_events` table) so a run can be replayed as a timeline after the fact.
 *
 * Kept as a bare function type with no storage dependency — mirroring the
 * failure-sink — so the actor layer never imports the db. The kinds and field
 * shapes intentionally match the {@link MeshEventRepository} so the wiring is a
 * one-line adapter.
 */

import type { AbortReason } from "../providers/termination-attribution.js";

// Across every kind the convention is kind-specific. Say which field is which on
// every new kind; the notes here were backfilled after the names misled two
// readers into opposite conclusions about who sent what .
export type MeshEventKind =
  // A parent created a new actor. `actorId` = the SPAWNED thread, `payload` = { parentId }.
  // `detail` = the charter, `body` = a provider/model summary.
  | "actor_spawned"
  // A trusted external principal or the root LLM invoked the shared root
  // control surface. `actorId` remains root; payload records the initiator.
  | "root_control_action"
  // The actor sent a message. `actorId` = the sender, `payload` = { messageId, to }.
  | "message_sent"
  // The actor received a message (claimed or durably enqueued). `actorId` = the recipient, `payload` = { messageId, from }.
  | "message_received"
  // An actor's address book gained an entry (see `ActorMesh.grantHandle`).
  // `actorId` = the GRANTEE that now holds the handle, `payload` = { handleId }.
  // `detail` = the handle's role.
  | "handle_granted"
  // `actorId` = the retired thread, `payload` = { parentId }.
  | "actor_retired"
  // `actorId` = the revived thread, `payload` = { parentId }.
  | "actor_revived"
  // An actor's parent edge changed (re-org or detachment). `actorId` = the
  // moved actor, `payload` = { fromParentId, toParentId }, null meaning top level.
  | "actor_reparented"
  // An authenticated human operator asked to move an actor through the
  // operator boundary (#1003), allowed or denied. `actorId` = the actor asked
  // to move, `payload` = OperatorReparentAudit: { principal, actorId,
  // fromParentId, toParentId, outcome, reason? }, null meaning top level.
  | "operator_actor_reparent"
  // An authenticated human operator changed the explicit obligations-admin
  // binding. `actorId` is the target actor; `payload` is
  // OperatorObligationsAdminAudit: { principal, actorId, enabled, outcome,
  // reason? }. This records allowed, denied, and revoked requests without
  // treating the configured actor or topology as an authority source (#1003).
  | "operator_obligations_admin"
  // An authenticated human operator asked to retire an actor through the
  // operator boundary (#1085), allowed or denied. `actorId` is the requested
  // target and `payload` is OperatorRetireAudit: { principal, actorId,
  // outcome, reason? }. The underlying actor retirement event remains the
  // record of the completed lifecycle change.
  | "operator_actor_retire"
  // An ancestor durably re-scoped an actor by replacing its charter via
  // set_thread_charter (e.g. promoting an elder to a steward). `actorId` = the
  // re-chartered actor, `detail` = a charter excerpt.
  | "actor_charter_set"
  // The parent or root updated an actor's model in-place via set_thread_model .
  // `actorId` = the updated actor, `peerId` = the requester (parent or root),
  // `detail` = oldModel -> newModel summary.
  | "actor_model_set"
  // An actor's context mode was updated in-place via set_actor_context.
  // `actorId` = the updated actor, `payload` = { requester, oldMode, newMode, outcome },
  // `detail` = oldMode -> newMode (applied|staged) summary.
  | "actor_context_set"
  // A class-bound actor's model class could not be resolved, so its run was
  // refused rather than launched on a stale pool. `actorId` = the blocked
  // actor, `detail` = the resolution failure. Emitted once per distinct reason
  // so a permanently broken binding does not fill the log, and again if the
  // reason changes or returns after a repair.
  | "actor_model_class_unresolved"
  // Run lifecycle brackets an execution opportunity. `run_queued` fires once
  // when the pre-run gate first accepts the actor into scheduling; deliveries
  // coalesced into that queued opportunity do not emit duplicates. It remains
  // content-free so observability does not become a second worklist.
  | "run_queued"
  // A queued run reserved a declared candidate from its modelConfig pool —
  // the earliest-eligible canonical provider lane for either priority. Fires
  // once at initial reservation and again on any later reselection (e.g. a
  // responsive promote after availability changes). `actorId` =
  // the queued actor, `payload` = {@link RunSelectedPayload}. Distinct from
  // `run_start`: this records what the run RESERVED, before it necessarily
  // starts (it may still be cancelled by a HALT while queued); `run_start`
  // records what actually launched.
  | "run_selected"
  // For a provider-agnostic (mesh-owned) context actor (design ISSUE_NUM), `run_start`
  // also carries the injection facet: the mesh
  // assembled the actor's own recent run outputs into a fresh, stateless prompt,
  // and the inject record rides on this event — `detail` appends a byte/run/hash
  // summary, `body` is the JSON inject record (byte count = the A/B primary
  // metric, content hash, source actor_run ids). It's a facet of the run, not
  // its own kind, so the A/B metric extraction reads injected-bytes-per-run off
  // `run_start`. `body` is absent on runs with no injection (native actors, an
  // owned actor's first run).
  // `run_start` fires on the inside of the gate, at the moment the
  // provider invoke actually begins, and is what the watchdog timers key off
  // . The pair separates a run that never started from one that started
  // and went quiet: never started = it was still queued behind the concurrency
  // cap; started = the provider invoke was live, so any silence after this
  // point is the provider's, not the mesh's.
  //
  // Starting alone does NOT say why a run went quiet, and the record shows why
  // that matters: every observed watchdog kill is a started run that
  // emitted zero bytes before it died, which is a provider that hadn't answered
  // yet — not a stall. Naming it one would file a distinct outcome under the
  // nearest label that already exists. Discriminating "never answered" from a
  // genuine mid-run stall needs a first-chunk timestamp, which `run_first_chunk`
  // carries.
  | "run_start"
  // The provider emitted its first byte — the moment it started ANSWERING, as
  // opposed to the moment it was queued (`run_queued`) or the moment the provider
  // invocation began (`run_start`). Fires once per run, on first chunk only.
  //
  // This is the timestamp that turns a classification into a reading. Start
  // event absent = queued waiting to start; started with no first chunk =
  // the provider never answered; first chunk then silence = a genuine mid-run
  // stall. Only the third is a stall. Every watchdog kill on record so far is the
  // second, which had no name until this event existed.
  //
  // A run killed before the provider answers never emits this, and that ABSENCE is
  // the datum — nothing may synthesize one on the kill path, or the distinction
  // collapses back into inference.
  | "run_first_chunk"
  // A run produced a result. `payload` = {@link RunEndPayload}.
  | "run_end"
  // The other way a queued run opportunity ends: it was abandoned before it
  // produced a result, so there is nothing to report. `actorId` = the actor,
  // `detail` = why (a coalesce-abort, a cancelled queued start, or an
  // unclassified terminal path), `payload` = {@link RunAbandonedPayload}. No
  // `success`, no `body` — an abandoned run has no outcome and no transcript,
  // and synthesizing either would file it under `run_end` semantics it does not
  // have.
  //
  // This exists because `run_end`'s absence used to be the ONLY record of these
  // paths, which made them invisible in the timeline and — worse — left the
  // mesh's in-flight accounting permanently short one decrement .
  | "run_abandoned"
  // A durable responsive inbox delivery displaced the actor's current queued or
  // running opportunity. `actorId` = the recipient; `detail` = the displaced
  // phase; payload = { reason: "responsive_notification" }. The displaced
  // opportunity still closes normally through run_end or run_abandoned.
  | "run_preempted"
  // Shadow-only JEV interruption observation. `actorId` is the recipient;
  // payload holds the baseline disposition and a redacted decision snapshot
  // containing durable inbox ids, closed choices, confidence and threshold —
  // never message bodies or other operational content.
  | "responsive_interruption_shadow"
  // A portable-context v2 ledger folded one or more inbound messages. `actorId`
  // is the remembered actor; detail/body carry generation/count metadata only.
  | "portable_context_compacted"
  // A portable-context ledger actor enrolled in `compacted_memory_delta` (#1062)
  // ended a run interrupted and skipped the post-run fold so its responsive
  // successor starts without waiting on the compactor. `actorId` is the
  // remembered actor; detail/payload carry the interrupt source, the run id and
  // the unchanged fold cursor — never message bodies. The next ordinary run end
  // folds everything after the cursor once.
  | "portable_context_compaction_deferred"
  | "run_coalesced"
  // Historical yield lifecycle, read but no longer written since explicit yield
  // was removed (#828): the actor received the one corrective yield-elicitation
  // run (`run_continued`), declared it was done/blocked (`run_yielded`), or
  // exhausted that corrective budget (`continuation_capped`).
  | "run_continued"
  | "run_yielded"
  // Historical: a strict-obligation participant attempted a clean yield without
  // closing the selected head obligation; payload identifies the obligation and
  // actionable reason.
  | "run_yield_rejected"
  // A strict-obligation participant returned successfully without closing a
  // selected head obligation (#828); payload identifies the obligation and the
  // shortfall. Its attention stays unhandled for the ordinary bounded retry.
  | "run_return_rejected"
  // A run returned successfully without selecting ready-head attention it
  // started with, whether it selected nothing or only other work, while that
  // attention was still unhandled and its head still ready (#1359); payload
  // names the run, heads and entries. The first such return in a row earns one
  // follow-up run, the second a parent notice.
  | "run_returned_without_selection"
  | "continuation_capped"
  // Capability lifecycle (design ISSUE_NUM, phase 1a): the root granted/revoked an
  // extra MCP capability to an actor. `actorId` = the grantee actor, `payload` = { grantedBy },
  // `detail` = the capability name.
  | "capability_granted"
  | "capability_revoked"
  // Experiment enrollment (#394): the root enrolled an actor in a hard-coded
  // experiment, or removed that enrollment. `actorId` = the ENROLLED actor (not
  // the root), so an actor's timeline shows the rollouts it was moved into and
  // out of; `detail` = the experiment name as stored, so the (kind, detail)
  // index answers "who is in this experiment, and since when?" — an unenroll
  // may name an experiment since deleted from the registry (stale-row cleanup),
  // and no consumer validates `detail` against it; `payload` =
  // { enrolledBy } / { unenrolledBy }. Emitted only on a real change: a repeat
  // of an enrollment already in force records nothing.
  | "experiment_enrolled"
  | "experiment_unenrolled"
  // Mechanical nightly trigger (ISSUE_NUM, phase 1c): a cron job hit the wake endpoint
  // and the mesh delivered a scheduled wake to an actor. `actorId` = the woken
  // actor, `payload` = { from, messageId }. A wake whose
  // target wasn't live carries the dropped-message marker in `detail`.
  | "scheduled_wake"
  // An authorized actor cancelled a pending scheduled message before it was
  // delivered — the disposition step retirement now requires (#191). `actorId` =
  // the DECIDER, not either endpoint, because the event records a judgment
  // rather than a delivery; `detail` = the cancelled message id (so the
  // (kind, detail) index answers "what happened to this message?"); `payload` =
  // { messageId, fromId, toId, deliverAt, cancelledBy, reason? }.
  | "scheduled_message_cancelled"
  // Event source ownership: exactly one actor holds a source at a time, and the
  // claim governs delegation and bubbling. The verbs read
  // "subscribed"/"unsubscribed" because that is what ownership was called when
  // they were minted; they are the durable audit history a live mesh has
  // already written, so they keep their spelling.
  | "event_source_subscribed"
  | "event_source_unsubscribed"
  // Direct event source subscriptions: an actor added to a source's delivery
  // list without owning it. `actorId` = the subscriber, `detail` = the resource
  // key, `payload` = { subscribedBy } on the add.
  | "event_source_subscriber_added"
  | "event_source_subscriber_removed"
  // The effective owner of an event source replaced or cleared its generic
  // configuration. `actorId` = the owner, `detail` = the source, and payload
  // only says whether a config exists — arbitrary config is never logged.
  | "event_source_config_set"
  | "stamp_invalid"
  // Host-plane `host-jobs` capability : a grantable systemd-run --user
  // runner for long host-side experiments. `actorId` = the submitting/owning
  // actor, `detail` = a short summary. The submit event carries only the unit
  // name plus audit artifact pointer + sha256; never the script label/body,
  // args, manifest contents, or job stdout/stderr.
  | "host_job_submitted"
  | "host_job_stopped"
  | "host_job_exited"
  // An obligation's owner (or an ancestor owner) rewrote its checkpoint — the
  // owner-maintained record of where that work stands (#302). `actorId` = the
  // AUTHOR, not the obligation's owner, because the event records a judgment
  // about standing rather than something that happened to the obligation;
  // `detail` = the obligation id, so the (kind, detail) index answers "when did
  // this arc's standing last change?"; `payload` = { cleared }. The id is not
  // repeated in payload because it is already detail.
  //
  // Carries no `body` and no checkpoint text, on purpose. The checkpoint is
  // replace-only, and an event log that quoted each value would be the very
  // append-only history the field exists to stop anyone replaying. The current
  // standing is read from the obligation; this says only that it moved, by
  // whom, and whether the current-standing field was cleared.
  | "obligation_checkpoint_set"
  // One committed obligation mutation changed statuses (#773) — a close, the
  // parent it re-readied, a prerequisite release, a scheduled activation. It
  // tells open dashboard views which rows to refetch. `actorId` = the acting
  // principal (an actor, a dashboard principal, or system:mesh); `detail` = the
  // first changed id, normally the mutation's target; `payload` =
  // { changes: [{ id, status }] } in write order. Like the checkpoint event it
  // carries no body, note, resolution ref, title, or owner: the obligation is
  // the record of why, and this only says what moved.
  | "obligation_status_changed"
  // A granted email-send tool successfully sent via Gmail. `actorId` is the
  // sender; `detail` is the To recipient; payload contains To and Cc only.
  | "email_sent"
  | "calendar_read"
  | "drive_read"
  // A granted calendar-write tool successfully wrote to Google Calendar.
  // `actorId` is the writer; detail is the operation; payload identifies only
  // the calendar ID and issue number.
  | "calendar_write"
  // Startup moved a provider-scoped HALT sentinel into durable availability
  // holds (#539) and archived the file as HALT.imported-<digest>. `actorId`
  // is absent (the mesh did it); `detail` summarizes the scope and expiry;
  // `payload` = { reason, until, holds: [{ provider, model, expiry }] }. The id
  // is derived from the file, so a restart after a crash before the file was
  // archived records it once.
  | "availability_hold_imported";

/**
 * The kinds that close a queued run opportunity. `run_queued` opens one; exactly
 * one of these ends it.
 *
 * Named once, here, so the producer (the actor's terminal hook) and every reader
 * that tracks in-flight runs cannot drift apart. They did drift: the mesh's
 * in-flight counter decremented on `run_end` alone, while two terminal paths
 * emitted none, so an actor that hit either read "has a run in flight" forever
 * and its deferred retire cleanup was deferred forever . Adding a
 * terminal path without adding it to this list reintroduces exactly that.
 */
export const RUN_TERMINAL_EVENT_KINDS = [
  "run_end",
  "run_abandoned",
] as const satisfies readonly MeshEventKind[];

/**
 * JSON `payload` of a `run_end` event.
 *
 * `model` is the run-scoped answer to "what did this actor actually run on?" —
 * the provider's own report (`RunResult.model`), recorded against the ONE run it
 * describes. It lives here rather than on the thread record because the thread is
 * the wrong scope for it: a per-actor copy is written on every run and cleared on
 * none, so an actor moved from a reporting provider to a non-reporting one keeps
 * answering with the model it LEFT, indefinitely and with no way to tell. That
 * stale copy is what this arc removed; recording the value against its run is what
 * replaces it.
 *
 * Absent means the provider did not report one. It is never the configured model,
 * and a reader must not substitute one — see `harness/model-identity.ts`.
 */
export interface RunEndPayload {
  /** Durable actor_runs identity for this execution. */
  runId?: string;
  /**
   * Historical: set on runs recorded before explicit yield was removed (#828),
   * when the supervisor grace-killed a run after its yield. Nothing writes it now.
   */
  graceKilled?: boolean;
  /** Historical: the yield status ('complete' | 'blocked') a pre-#828 run declared. */
  yieldStatus?: string;
  /** What the provider reported this run ran on. Absent = not reported. */
  model?: string;
  /** The typed reason for termination/abort (e.g. 'stall-watchdog', 'run-ceiling', 'interrupt:<by>', 'unknown'). */
  abortReason?: AbortReason;
}

/**
 * Build a `run_end` payload from a finished run.
 *
 * Lives beside {@link RunEndPayload} and {@link runEndModel} on purpose: writer, reader
 * and shape in one place, so a key added to one cannot go missing from the others. The
 * two call sites (root and worker) previously each carried their own hand-copied JSON
 * literal, which is two chances to forget.
 *
 * `undefined` when there is nothing to say, so an ordinary run still records no payload
 * rather than an object of nulls. The historical keys are read, never written.
 */
export function runEndPayload(
  result: Pick<RunEndPayload, "runId" | "model" | "abortReason">
): string | undefined {
  if (!result.runId && !result.model && !result.abortReason) return undefined;
  const payload: RunEndPayload = {};
  if (result.runId) payload.runId = result.runId;
  if (result.model) payload.model = result.model;
  if (result.abortReason) payload.abortReason = result.abortReason;
  return JSON.stringify(payload);
}

/**
 * What the provider reported this run ran on, or null if it reported nothing.
 *
 * Null is a THIRD state, not a default: absent payload, unparseable payload, and a
 * payload whose provider stayed silent are all "not reported", and a caller that
 * collapses them into the configured model reintroduces the bug
 * `harness/model-identity.ts` was written for.
 */
export function runEndModel(payload: string | null | undefined): string | null {
  if (!payload) return null;
  try {
    const model = (JSON.parse(payload) as Partial<RunEndPayload>).model;
    return typeof model === "string" && model.length > 0 ? model : null;
  } catch {
    return null;
  }
}

/** JSON `payload` of a `run_abandoned` event. */
export interface RunAbandonedPayload {
  /** Whether a `run_start` was emitted for this run before it was abandoned. */
  started: boolean;
}

/**
 * Did this abandoned run ever emit `run_start`?
 *
 * There are two nested brackets and they close differently. `run_queued` … one of
 * {@link RUN_TERMINAL_EVENT_KINDS} is TOTAL — every opportunity closes. But
 * `run_start` fires later, inside the concurrency gate, so a run cancelled while
 * still queued never emits one; only an abandonment that got as far as starting
 * closes a `run_start`. A reader tracking started-but-unfinished runs that counts
 * every abandonment will cancel out an unrelated live run and report an actor
 * idle mid-run.
 *
 * Reading it through this function rather than off `detail` is deliberate: the
 * reason cannot answer this. `unreported` is by construction a path nobody has
 * classified, so a reader matching on reasons has no safe branch for it.
 *
 * Unparseable or absent payload ⇒ `false`, i.e. "this did not close a start".
 * That direction is the cheap one to be wrong in: a spurious `false` leaves a
 * waiter believing a run is still in flight, which surfaces as a visible timeout,
 * while a spurious `true` retires a bracket that is still open and reports idle
 * over a running actor — silently wrong data instead of a loud stop.
 */
export function abandonedRunHadStarted(payload: string | null | undefined): boolean {
  if (!payload) return false;
  try {
    return (JSON.parse(payload) as Partial<RunAbandonedPayload>).started === true;
  } catch {
    return false;
  }
}

/** One observed moment in the mesh. See `MeshEventRepository` for field meanings. */
export interface MeshEventInput {
  id?: string;
  kind: MeshEventKind;
  /** Subject actor: the runner, the message recipient, the spawned/retired thread. */
  actorId?: string;
  /** Short human-readable summary (a reason, a charter excerpt, a role). */
  detail?: string;
  /** Heavy payload: a run's output (message body moved to mesh_chat). */
  body?: string;
  /** Characters cut from the front of `body` before it got here (#1020). */
  bodyOmittedChars?: number;
  /** JSON payload (e.g. {messageId, to} for message_sent). */
  payload?: string;
  /** Run outcome for `run_end`. */
  success?: boolean;
}

export type MeshEventSink = (event: MeshEventInput) => void;

/** The statuses one committed obligation mutation changed; see `obligation_status_changed`. */
export interface ObligationStatusChangedInput {
  actingPrincipal: string;
  changes: { id: string; status: string }[];
}

export function obligationStatusChangedEvent(change: ObligationStatusChangedInput): MeshEventInput {
  return {
    kind: "obligation_status_changed",
    actorId: change.actingPrincipal,
    detail: change.changes[0]?.id,
    payload: JSON.stringify({
      changes: change.changes.map(({ id, status }) => ({ id, status })),
    }),
  };
}

/** Default no-op sink — observability is opt-in; the mesh works without it. */
export const NOOP_MESH_EVENT_SINK: MeshEventSink = () => {};

/**
 * `detail` set on a `message_sent` event whose recipient had no live actor, so
 * the message was recorded but never delivered. Such messages are never
 * acknowledged; readers (e.g. the dashboard inbox) use this marker to exclude
 * them from the "pending" list rather than implying a live actor is ignoring
 * them. The db repository imports this so producer and reader can't drift.
 */
export const DROPPED_MESSAGE_DETAIL = "dropped — no live actor";

/**
 * Body prefixes marking mechanical run-lifecycle notes that must never live in
 * `mesh_chat`. As of ISSUE_NUM these deliver as ISSUE_NUM inbox entries rather than chat
 * rows; the 0006 legacy backfill excludes them, and the 0007 cleanup removes
 * intermediate-vintage rows that leaked into `mesh_chat` before ISSUE_NUM shipped.
 * Producer, backfill, and cleanup import this single list so their notion of
 * "mechanical note" cannot drift apart.
 */
export const CHAT_EXCLUDED_BODY_PREFIXES = [
  "[yield/",
  "[run failed]",
  "[message redelivery capped]",
  "[capped]",
  "[scheduled message dropped]",
] as const;
