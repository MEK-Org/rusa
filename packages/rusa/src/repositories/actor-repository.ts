import type { ActorRecord } from "../actor/actor-record.js";

/**
 * The fields an explicit model-configuration change may set: the selection
 * itself plus the staged selection it consumes.
 */
export type ModelSelectionChange = Partial<
  Pick<ActorRecord, "modelConfig" | "modelClass" | "desiredModelConfig" | "desiredModelClass">
>;

/** The fields a context-configuration change may set when applying staged selections. */
export type ContextSelectionChange = Partial<
  Pick<ActorRecord, "context" | "desiredContextConfig" | "sessionId">
>;

/** Incidental updates cannot alter the durable model-selection document. */
export type ActorRecordPatch = Partial<
  Omit<ActorRecord, "id" | "modelConfig" | "modelClass" | "modelClassError">
>;

/** Persistence boundary for actor records. */
export interface ActorRepository {
  upsert(record: ActorRecord): void;
  get(id: string): ActorRecord | undefined;
  list(): ActorRecord[];
  children(parentId: string): ActorRecord[];
  patch(id: string, changes: ActorRecordPatch): void;
  /**
   * Persist an explicit model-configuration change — a class selection, a
   * `set_actor_model` replacement, or the rebind that applies one.
   *
   * Separate from {@link patch} because it is the only write permitted to
   * restate an existing row's stored model-config document in the current
   * shape. An incidental write (a session id, a title) must leave whatever
   * document the row already holds exactly as it found it (#626).
   */
  setModelSelection(id: string, changes: ModelSelectionChange): void;
  /**
   * Persist combined model and context changes in a single atomic transaction.
   * Restates the stored model-config document when model changes are included.
   * Used at run boundaries to atomically apply and clear staged model and
   * context selections.
   */
  applyPendingSelections(
    id: string,
    changes: {
      model?: ModelSelectionChange;
      context?: ContextSelectionChange;
    }
  ): void;
  /**
   * Return the parent thread ID for an actor, null if root, or undefined if unknown.
   * Efficient path for tree and ancestry traversal without loading full records or chat history.
   */
  parentOf(id: string): string | null | undefined;
}

/** An actor hosted on another instance, as this instance records it (#1020 draft). */
export interface ActorPointer {
  readonly id: string;
  /** The instance holding the actor's full record. */
  readonly instance: string;
}

/**
 * Pointer rows for actors hosted on other instances. A pointer exists so local
 * parent and handle links name a real row; it is never returned by
 * {@link ActorRepository.get}, `list` or `children`, which read full records.
 */
export interface ActorPointerStore {
  /**
   * Record that `id` lives on `instance`. Refuses to replace a full local
   * record: handing a hosted actor to another instance is {@link handOver}.
   */
  pointTo(pointer: ActorPointer): void;
  /** The instance holding `id`, or undefined when it is local or unknown. */
  pointer(id: string): ActorPointer | undefined;
  /** Every actor this instance knows to be hosted elsewhere. */
  pointers(): ActorPointer[];
  /**
   * Replace this instance's full record of `id` with a pointer to `instance`.
   * Links from other local actors keep naming the same row.
   */
  handOver(pointer: ActorPointer): void;
}
