import type { ActorRecord } from "../../actor/actor-record.js";
import type {
  ActorPointer,
  ActorPointerStore,
  ActorRecordPatch,
  ActorRepository,
  ContextSelectionChange,
  ModelSelectionChange,
} from "../../repositories/actor-repository.js";
import type { ReferenceCacheRepository } from "./reference-cache-repository.js";

/**
 * Cached copy of an actor hosted on another instance, keyed by its origin the
 * way remote message bodies are. A follower keeps the title only; a leader that
 * handed a record over keeps that whole record (#1020 draft).
 */
type RemoteActorDocument = { version: 1; title?: string; record?: ActorRecord };

export function remoteActorRef(pointer: ActorPointer): string {
  return `mesh:instances/${pointer.instance}/actors/${pointer.id}`;
}

type RemoteChangeListener = (record: ActorRecord, pointer: ActorPointer) => void;

/**
 * The actor repository as one instance sees the mesh (#1020 draft).
 *
 * Full rows are the actors hosted here. A pointer row names an actor hosted
 * elsewhere, and the actor is served from the cached copy this instance last
 * handed over, if it has one. A change to such an actor updates that copy and
 * is passed to {@link onRemoteChange} listeners, which carry it to the host;
 * it never writes a local record. A change that moves the actor's
 * `executionTarget` away from its pointed instance writes a full local record
 * again.
 */
export class InstanceActorRepository implements ActorRepository, ActorPointerStore {
  private readonly listeners: RemoteChangeListener[] = [];

  constructor(
    private readonly local: ActorRepository & ActorPointerStore,
    private readonly cache: ReferenceCacheRepository
  ) {}

  private document(pointer: ActorPointer): RemoteActorDocument | undefined {
    const row = this.cache.get(remoteActorRef(pointer));
    if (!row) return undefined;
    const document = JSON.parse(row.entity_json) as RemoteActorDocument;
    if (document.version !== 1) throw new Error("Unsupported remote actor document");
    return document;
  }

  private remember(pointer: ActorPointer, document: RemoteActorDocument): void {
    const now = new Date().toISOString();
    this.cache.set({
      ref: remoteActorRef(pointer),
      document_version: 1,
      entity_json: JSON.stringify(document),
      fetched_at: now,
      refresh_after: now,
    });
  }

  private copy(id: string): { pointer: ActorPointer; record: ActorRecord } | undefined {
    const pointer = this.local.pointer(id);
    const record = pointer && this.document(pointer)?.record;
    return pointer && record ? { pointer, record } : undefined;
  }

  private copies(): ActorRecord[] {
    return this.local
      .pointers()
      .map((pointer) => this.document(pointer)?.record)
      .filter((record): record is ActorRecord => record !== undefined);
  }

  private change(pointer: ActorPointer, record: ActorRecord): void {
    this.remember(pointer, { version: 1, ...titleOf(record), record });
    for (const listener of this.listeners) listener(record, pointer);
  }

  /** Called with each change to a handed-over actor; the listener carries it to the host. */
  onRemoteChange(listener: RemoteChangeListener): void {
    this.listeners.push(listener);
  }

  get(id: string): ActorRecord | undefined {
    return this.local.get(id) ?? this.copy(id)?.record;
  }

  list(): ActorRecord[] {
    return [...this.local.list(), ...this.copies()].sort(byCreation);
  }

  children(parentId: string): ActorRecord[] {
    return [
      ...this.local.children(parentId),
      ...this.copies().filter((record) => record.parentId === parentId),
    ].sort(byCreation);
  }

  parentOf(id: string): string | null | undefined {
    const parentId = this.local.parentOf(id);
    return parentId !== undefined ? parentId : this.copy(id)?.record.parentId;
  }

  upsert(record: ActorRecord): void {
    const copy = this.copy(record.id);
    if (copy && record.executionConfig?.executionTarget === copy.pointer.instance) {
      this.change(copy.pointer, record);
      return;
    }
    this.local.upsert(record);
    if (copy) this.cache.delete(remoteActorRef(copy.pointer));
  }

  patch(id: string, changes: ActorRecordPatch): void {
    const copy = this.copy(id);
    if (copy) this.upsert({ ...copy.record, ...changes, id });
    else this.local.patch(id, changes);
  }

  setModelSelection(id: string, changes: ModelSelectionChange): void {
    const copy = this.copy(id);
    if (copy) this.change(copy.pointer, { ...copy.record, ...changes, id });
    else this.local.setModelSelection(id, changes);
  }

  applyPendingSelections(
    id: string,
    changes: { model?: ModelSelectionChange; context?: ContextSelectionChange }
  ): void {
    const copy = this.copy(id);
    if (copy)
      this.change(copy.pointer, {
        ...copy.record,
        ...(changes.context ?? {}),
        ...(changes.model ?? {}),
        id,
      });
    else this.local.applyPendingSelections(id, changes);
  }

  /** Writes the pointer and caches the title it was introduced with, if any. */
  pointTo(pointer: ActorPointer & { title?: string }): void {
    this.local.pointTo({ id: pointer.id, instance: pointer.instance });
    this.remember(pointer, {
      ...this.document(pointer),
      version: 1,
      ...(pointer.title !== undefined ? { title: pointer.title } : {}),
    });
  }

  pointer(id: string): ActorPointer | undefined {
    return this.local.pointer(id);
  }

  pointers(): ActorPointer[] {
    return this.local.pointers();
  }

  /** The cached title of an actor hosted elsewhere. */
  remoteTitle(id: string): string | undefined {
    const pointer = this.local.pointer(id);
    return pointer && this.document(pointer)?.title;
  }

  /**
   * Hand a hosted actor to `pointer.instance`: keep the handed-over record as
   * the remote copy, then replace the full row with a pointer.
   */
  handOver(pointer: ActorPointer, record?: ActorRecord): void {
    const handed = record ?? this.local.get(pointer.id);
    if (!handed) throw new Error(`Actor '${pointer.id}' has no record to hand over`);
    this.remember(pointer, { version: 1, ...titleOf(handed), record: handed });
    this.local.handOver(pointer);
  }
}

function titleOf(record: ActorRecord): { title?: string } {
  return record.title !== undefined ? { title: record.title } : {};
}

function byCreation(a: ActorRecord, b: ActorRecord): number {
  return a.createdAt === b.createdAt
    ? a.id < b.id
      ? -1
      : a.id > b.id
        ? 1
        : 0
    : a.createdAt < b.createdAt
      ? -1
      : 1;
}
