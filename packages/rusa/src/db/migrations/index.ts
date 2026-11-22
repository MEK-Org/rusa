import { initialSchema } from "./0001_initial_schema.js";
import { meshEventsActorKindIndex } from "./0002_mesh_events_actor_kind_index.js";
import { actorInbox } from "./0003_actor_inbox.js";
import { meshEventsActorTsIndex } from "./0004_mesh_events_actor_ts_index.js";
import { meshChatAndEventsSplit } from "./0005_mesh_chat_and_events_split.js";
import { backfillMeshChatFromLegacyEvents } from "./0006_backfill_mesh_chat_from_legacy_events.js";
import { cleanupIntermediateMechanicalChatRows } from "./0007_cleanup_intermediate_mechanical_chat_rows.js";
import { runLifecycleTaxonomy } from "./0008_run_lifecycle_taxonomy.js";
import { quotaScrapeHistory } from "./0009_quota_scrape_history.js";
import { runTokenRecords } from "./0010_run_token_records.js";
import { actorInboxSeen } from "./0012_actor_inbox_seen.js";
import { removePrimaryExhaustion } from "./0013_remove_primary_exhaustion.js";
import { cleanupRegressedMechanicalChatRows } from "./0014_cleanup_regressed_mechanical_chat_rows.js";
import { actorInboxHandledNote } from "./0015_actor_inbox_handled_note.js";
import { obligations } from "./0016_obligations.js";
import { obligationPriority } from "./0017_obligation_priority.js";
import { dropMeshEventsCreatedAt } from "./0018_drop_mesh_events_created_at.js";
import { modelScrapes } from "./0019_model_scrapes.js";
import { obligationCaptureReceipts } from "./0020_obligation_capture_receipts.js";
import { inferredParsedState } from "./0022_inferred_parsed_state.js";
import { dropMeshEventsPeerId } from "./0023_drop_mesh_events_peer_id.js";
import { renameThreadEvents } from "./0024_rename_thread_events.js";
import { obligationTimestamps } from "./0025_obligation_timestamps.js";
import { obligationTerminalNote } from "./0026_obligation_terminal_note.js";
import { obligationTitle } from "./0027_obligation_title.js";
import { obligationArtifacts } from "./0028_obligation_artifacts.js";
import { referenceGrammar } from "./0029_reference_grammar.js";
import { actorRuns } from "./0030_actor_runs.js";
import { inboxRunFocus } from "./0031_inbox_run_focus.js";
import { actorRunsFocusFold } from "./0032_actor_runs_focus_fold.js";
import { referenceCache } from "./0033_reference_cache.js";
import { actorRuntimeState } from "./0034_actor_runtime_state.js";
import { recurringObligations } from "./0035_recurring_obligations.js";
import { capabilityGrants } from "./0036_capability_grants.js";
import { obligationDependencies } from "./0037_obligation_dependencies.js";
import { eventSources } from "./0038_event_sources.js";
import { principals } from "./0039_principals.js";
import { hostJobs } from "./0040_host_jobs.js";
import { modelClasses } from "./0041_model_classes.js";
import { actorRunLaunchConfig } from "./0042_actor_run_launch_config.js";
import { obligationCheckpoint } from "./0043_obligation_checkpoint.js";
import { actorVoiceConfig } from "./0044_actor_voice_config.js";
import { obligationHistory } from "./0045_obligation_history.js";
import { actorExperiments } from "./0047_actor_experiments.js";
import { portableContextSnapshots } from "./0048_portable_context_snapshots.js";
import { obligationResponsive } from "./0049_obligation_responsive.js";
import { dropObligationReadyHeads } from "./0050_drop_obligation_ready_heads.js";
import { eventSourceConfig } from "./0051_event_source_config.js";
import { obligationSnooze } from "./0052_obligation_snooze.js";
import { chatRoomParticipants } from "./0053_chat_room_participants.js";
import { runPrompts } from "./0055_run_prompts.js";
import { actorExecutionConfig } from "./0056_actor_execution_config.js";
import { availabilityHolds } from "./0057_availability_holds.js";
import { userGoogleAccountId } from "./0058_user_google_account_id.js";
import { obligationCompletionMatchers } from "./0059_obligation_completion_matchers.js";
import { configuredActorImport } from "./0060_configured_actor_import.js";
import { portableBriefRevisions } from "./0062_portable_brief_revisions.js";
import { meshChatResponsive } from "./0063_mesh_chat_responsive.js";
import { metricSamples } from "./0064_metric_samples.js";
import { recentActivityHistoryIndexes } from "./0066_recent_activity_history_indexes.js";
import { pushDeviceTokens } from "./0067_push_device_tokens.js";
import { actorInboxDeliveredIndex } from "./0068_actor_inbox_delivered_index.js";
import { meshChatPairTsIndex } from "./0069_mesh_chat_pair_ts_index.js";
import { capabilityGrantDelegation } from "./0070_capability_grant_delegation.js";
import type { Migration } from "./types.js";

/**
 * Registry of all database migrations in the order they should be applied.
 *
 * Squashed during the v1/v2 legacy cleanup : the old 0002–0019 chain was
 * collapsed into {@link initialSchema}. New schema changes append here as
 * 0002_…, 0003_…, etc.
 */
export const migrations: Migration[] = [
  initialSchema,
  meshEventsActorKindIndex,
  actorInbox,
  meshEventsActorTsIndex,
  meshChatAndEventsSplit,
  backfillMeshChatFromLegacyEvents,
  cleanupIntermediateMechanicalChatRows,
  runLifecycleTaxonomy,
  quotaScrapeHistory,
  runTokenRecords,
  actorInboxSeen,
  removePrimaryExhaustion,
  cleanupRegressedMechanicalChatRows,
  actorInboxHandledNote,
  obligations,
  obligationPriority,
  dropMeshEventsCreatedAt,
  modelScrapes,
  obligationCaptureReceipts,
  inferredParsedState,
  dropMeshEventsPeerId,
  renameThreadEvents,
  obligationTimestamps,
  obligationTerminalNote,
  obligationTitle,
  obligationArtifacts,
  referenceGrammar,
  actorRuns,
  inboxRunFocus,
  actorRunsFocusFold,
  referenceCache,
  actorRuntimeState,
  recurringObligations,
  capabilityGrants,
  obligationDependencies,
  eventSources,
  principals,
  hostJobs,
  modelClasses,
  actorRunLaunchConfig,
  obligationCheckpoint,
  actorVoiceConfig,
  obligationHistory,
  actorExperiments,
  portableContextSnapshots,
  obligationResponsive,
  dropObligationReadyHeads,
  eventSourceConfig,
  obligationSnooze,
  chatRoomParticipants,
  runPrompts,
  actorExecutionConfig,
  availabilityHolds,
  userGoogleAccountId,
  obligationCompletionMatchers,
  configuredActorImport,
  portableBriefRevisions,
  meshChatResponsive,
  metricSamples,
  recentActivityHistoryIndexes,
  pushDeviceTokens,
  actorInboxDeliveredIndex,
  meshChatPairTsIndex,
  capabilityGrantDelegation,
];
