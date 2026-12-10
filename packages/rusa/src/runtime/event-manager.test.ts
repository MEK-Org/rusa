import { describe, expect, it } from "vitest";
import {
  InMemoryEventSourceOwnerStore,
  InMemoryEventSourceSubscriptionStore,
  parentOf,
} from "../actor/event-subscriptions.js";
import type {
  InboxActorWork,
  InboxAppendInput,
  InboxEntry,
  InboxItemsAppendedListener,
  InboxItemsHandledListener,
  InboxListOptions,
  InboxPage,
  InboxRepository,
  MarkHandledResult,
} from "../repositories/inbox-repository.js";
import { validateInboxPayload } from "../repositories/inbox-repository.js";
import {
  deduplicatedInboxEntryId,
  EventManager,
  type EventRoutingKernel,
  HierarchicalEventSourceResolver,
  type RawIntegrationEvent,
} from "./event-manager.js";

class FakeInboxStore implements InboxRepository {
  readonly entries: InboxEntry[] = [];
  appendCalls: InboxAppendInput[][] = [];
  private readonly listeners = new Set<InboxItemsAppendedListener>();

  onItemsAppended(listener: InboxItemsAppendedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // markHandled below never handles anything, so there is nothing to announce.
  onItemsHandled(_listener: InboxItemsHandledListener): () => void {
    return () => {};
  }

  append(inputs: InboxAppendInput[]): InboxEntry[] {
    this.appendCalls.push(inputs);
    const inserted: InboxEntry[] = [];
    for (const input of inputs) {
      validateInboxPayload(input.payload);
      const id = input.id ?? `auto:${Math.random().toString(36).slice(2)}`;
      if (this.entries.some((entry) => entry.id === id)) continue;
      const entry: InboxEntry = {
        id,
        actorId: input.actorId,
        source: input.source,
        deliveredAt: input.deliveredAt ?? new Date(),
        seenAt: null,
        handledAt: null,
        handledNote: null,
        payload: input.payload,
      };
      this.entries.push(entry);
      inserted.push(entry);
    }
    // Mirror SqliteInboxRepository: snapshot so an unsubscribe from inside a
    // callback cannot skip a sibling, and contain a throwing listener.
    if (inserted.length > 0) {
      for (const listener of [...this.listeners]) {
        try {
          listener(inserted);
        } catch {
          // advisory: the fake, like production, never fails the append
        }
      }
    }
    return inserted;
  }

  list(actorId: string, _options?: InboxListOptions): InboxPage {
    const mine = this.entries.filter((entry) => entry.actorId === actorId);
    return {
      entries: mine,
      unhandledCount: mine.filter((entry) => entry.handledAt === null).length,
      nextCursor: null,
    };
  }

  read(actorId: string, entryId: string): InboxEntry | null {
    return this.entries.find((entry) => entry.actorId === actorId && entry.id === entryId) ?? null;
  }

  countUnhandled(actorId: string): number {
    return this.entries.filter((entry) => entry.actorId === actorId && entry.handledAt === null)
      .length;
  }

  actorsWithUnhandled(): InboxActorWork[] {
    return [];
  }

  actorsWithUnseen(): InboxActorWork[] {
    return [];
  }

  markVoiceSessionAnswered(): number {
    return 0;
  }

  listRecentHandledEntries(limit = 50): InboxEntry[] {
    return this.entries
      .filter((entry) => entry.handledAt !== null)
      .sort(
        (left, right) =>
          (right.handledAt?.getTime() ?? 0) - (left.handledAt?.getTime() ?? 0) ||
          right.id.localeCompare(left.id)
      )
      .slice(0, limit);
  }

  unseenEntryIds(): string[] {
    return [];
  }

  markSeen(): InboxEntry[] {
    return [];
  }

  markHandled(): MarkHandledResult[] {
    return [];
  }

  replaceEntries(): { handled: MarkHandledResult[]; replacements: InboxEntry[] } {
    return { handled: [], replacements: [] };
  }
}

function createRoutingKernel(opts: {
  owners: InMemoryEventSourceOwnerStore;
  subscriptions: InMemoryEventSourceSubscriptionStore;
  obligations?: { findLiveByExternalRef(ref: string): { ownerId: string } | null | undefined };
  isLive?: (actorId: string) => boolean;
  resolveActor?: (handleOrId: string) => { id: string } | undefined;
}) {
  return new HierarchicalEventSourceResolver({
    ports: {
      parentOf,
      isLive: opts.isLive ?? (() => true),
      activeDelegationsFor: (resource) => opts.owners.activeForResource(resource),
      directSubscribersFor: (resource) => opts.subscriptions.subscribersOf(resource),
      eventSourceConfigFor: (resource) => opts.owners.getConfig(resource),
      findLiveObligationByExternalRef: (ref) => opts.obligations?.findLiveByExternalRef(ref),
      resolveActor: opts.resolveActor,
    },
  });
}

/**
 * EventManager routes through the host's one ladder and never asks it for
 * ownership itself — ActorMesh does, off {@link EventManager.routing}. These
 * tests therefore stub recipients and leave the ownership arm loud rather than
 * silently answering a question this component does not ask.
 */
function unusedLadder(): never {
  throw new Error("EventManager routing must not call resolveOwner");
}

describe("EventManager", () => {
  it("routes Slack messages by channel and preserves the message reference", async () => {
    const inbox = new FakeInboxStore();
    const resolver: EventRoutingKernel = {
      resolveOwner: unusedLadder,
      allOutcomesCheckSuiteOwners: () => [],
      resolveRecipients: () => ({ directed: false, ownerIds: ["root"], subscriberIds: [] }),
    };
    const manager = new EventManager({ inboxStore: inbox, resolver });
    const raw: RawIntegrationEvent = {
      sourceType: "slack",
      rawPayload: { channel: "C123", ts: "1720000000.000001", user: "U123" },
      idempotencyKey: "Ev123",
    };
    const first = await manager.handleExternalEvent(raw);
    const redelivered = await manager.handleExternalEvent(raw);
    // The Slack receipt (#609) reads a redelivery as accepted: no new row, same owners.
    expect(redelivered).toEqual({ entries: [], ownerIds: ["root"] });
    expect(first.entries[0].source).toBe("slack:channels/C123");
    expect(first.entries[0].payload.messageRef).toBe(
      "slack:channels/C123/messages/1720000000.000001"
    );
    expect(inbox.entries).toHaveLength(1);
  });
  describe("Normalization without changing public payloads", () => {
    it("normalizes GitHub webhook payloads preserving exact issue/comment payload contracts", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: ["actor-gh"], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      // The ingress states its event name; the manager never guesses it from
      // which keys a payload happens to carry.
      const rawWebhook: RawIntegrationEvent = {
        sourceType: "github",
        rawPayload: {
          event: "issue_comment",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "created",
            issue: { number: 383 },
            comment: { id: 987654 },
          },
        },
        idempotencyKey: "webhook-deliv-1",
      };

      const normalized = em.normalizeEvent(rawWebhook);
      expect(normalized).not.toBeNull();
      if (!normalized) throw new Error("GitHub webhook was unexpectedly dropped");
      expect(normalized.resource).toBe("github:MEK-Org/rusa/issues/383");
      expect(normalized.payload).toEqual({
        type: "issue_comment.created",
        commentId: 987654,
      });

      const { entries } = await em.handleExternalEvent(rawWebhook);
      expect(entries.length).toBe(1);
      expect(entries[0].source).toBe("github:MEK-Org/rusa/issues/383");
      expect(entries[0].payload.type).toBe("issue_comment.created");
      expect(entries[0].payload.commentId).toBe(987654);
      expect(entries[0].id).toBe(deduplicatedInboxEntryId("webhook-deliv-1", "actor-gh"));
    });

    it("normalizes GitHub PR events including merged flag for pull_request.closed", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: ["actor-pr"], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const rawPrClosed: RawIntegrationEvent = {
        sourceType: "github",
        rawPayload: {
          event: "pull_request",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "closed",
            pull_request: { number: 380, merged: true },
          },
        },
      };

      const { entries } = await em.handleExternalEvent(rawPrClosed);
      expect(entries.length).toBe(1);
      expect(entries[0].source).toBe("github:MEK-Org/rusa/pulls/380");
      expect(entries[0].payload.type).toBe("pull_request.closed");
      expect(entries[0].payload.merged).toBe(true);
    });

    it("drops a green GitHub check suite inside the normalizer before routing", async () => {
      const inbox = new FakeInboxStore();
      let resolved = false;
      const em = new EventManager({
        inboxStore: inbox,
        resolver: {
          resolveOwner: unusedLadder,
          allOutcomesCheckSuiteOwners: () => [],
          resolveRecipients: () => {
            resolved = true;
            return { directed: false, ownerIds: ["actor-ci"], subscriberIds: [] };
          },
        },
      });

      const { entries } = await em.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: { id: 1, conclusion: "success" },
          },
        },
      });

      expect(entries).toEqual([]);
      expect(resolved).toBe(false);
      expect(inbox.entries).toEqual([]);
    });

    it("quietly drops a completed quiet check suite even when repository cannot be resolved", async () => {
      const inbox = new FakeInboxStore();
      const logs: string[] = [];
      const em = new EventManager({
        inboxStore: inbox,
        resolver: {
          resolveOwner: unusedLadder,
          allOutcomesCheckSuiteOwners: () => [],
          resolveRecipients: unusedLadder,
        },
        log: (msg) => logs.push(msg),
      });

      const { entries } = await em.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            check_suite: { id: 1, conclusion: "success" },
          },
        },
      });

      expect(entries).toEqual([]);
      expect(inbox.entries).toEqual([]);
      expect(logs.some((msg) => msg.includes("non-actionable check suite dropped"))).toBe(true);
    });

    it("delivers a green suite only to an opted-in covering source owner", async () => {
      const inbox = new FakeInboxStore();
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      const pullRequest = `${repository}/pulls/746`;
      owners.subscribe({
        resource: pullRequest,
        actorId: "coder",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      owners.setConfig(
        pullRequest,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "failures-only" })
      );
      const manager = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners, subscriptions }),
      });

      const delivery = manager.handleExternalEvent({
        sourceType: "github",
        idempotencyKey: "green-suite-on-coder-pr",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: { id: 746, conclusion: "success", pull_requests: [{ number: 746 }] },
          },
        },
      });

      expect(delivery.ownerIds).toEqual([]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["steward"]);
      expect(inbox.entries[0]?.payload.deliveryRole).toBe("subscriber");
      expect(inbox.list("coder").entries).toEqual([]);
    });

    it("uses the opt-in for branch fallback once, then restores the quiet default when cleared", async () => {
      const inbox = new FakeInboxStore();
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      const manager = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners, subscriptions }),
      });
      const greenBranchSuite: RawIntegrationEvent = {
        sourceType: "github",
        idempotencyKey: "green-branch-suite",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: { id: 747, conclusion: "success", head_branch: "staging" },
          },
        },
      };

      expect(
        manager.handleExternalEvent(greenBranchSuite).entries.map((entry) => entry.actorId)
      ).toEqual(["steward"]);
      expect(manager.handleExternalEvent(greenBranchSuite).entries).toEqual([]);

      owners.setConfig(repository, null);
      const afterClear = manager.handleExternalEvent({
        ...greenBranchSuite,
        idempotencyKey: "green-branch-suite-after-clear",
      });
      expect(afterClear.entries).toEqual([]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["steward"]);
    });

    it("preserves normal red routing and adds one advisory copy for an opted-in repo owner", async () => {
      const inbox = new FakeInboxStore();
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      const pullRequest = `${repository}/pulls/746`;
      owners.subscribe({
        resource: pullRequest,
        actorId: "coder",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      const manager = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners, subscriptions }),
      });

      const delivery = manager.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: { id: 746, conclusion: "failure", pull_requests: [{ number: 746 }] },
          },
        },
      });

      expect(delivery.ownerIds).toEqual(["coder"]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["coder", "steward"]);
      expect(inbox.entries[0]?.payload.deliveryRole).toBe("owner");
      expect(inbox.entries[1]?.payload.deliveryRole).toBe("subscriber");
      expect(inbox.list("coder").entries).toHaveLength(1);
      expect(inbox.list("steward").entries).toHaveLength(1);
    });

    it("preserves normal unknown routing and adds one advisory copy for an opted-in repo owner", async () => {
      const inbox = new FakeInboxStore();
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      const pullRequest = `${repository}/pulls/746`;
      owners.subscribe({
        resource: pullRequest,
        actorId: "coder",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      const manager = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners, subscriptions }),
      });

      const delivery = manager.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: {
              id: 747,
              conclusion: "future_provider_conclusion",
              pull_requests: [{ number: 746 }],
            },
          },
        },
      });

      expect(delivery.ownerIds).toEqual(["coder"]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["coder", "steward"]);
      expect(inbox.entries.map((entry) => entry.payload.deliveryRole)).toEqual([
        "owner",
        "subscriber",
      ]);
    });

    it("delivers a red suite once to an opted-in owner that is already accountable", async () => {
      const inbox = new FakeInboxStore();
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      const manager = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners, subscriptions }),
      });

      const delivery = manager.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "MEK-Org/rusa" },
            check_suite: { id: 748, conclusion: "failure", head_branch: "staging" },
          },
        },
      });

      expect(delivery.ownerIds).toEqual(["steward"]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["steward"]);
      expect(inbox.entries[0]?.payload.deliveryRole).toBe("owner");
    });

    it("normalizes Chat events into canonical gchat.message with responsive priority", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: ["actor-chat"], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const rawChat: RawIntegrationEvent = {
        sourceType: "chat",
        rawPayload: {
          name: "spaces/AAA/messages/BBB",
          spaceName: "spaces/AAA",
          threadName: "spaces/AAA/threads/TTT",
          senderName: "users/123",
          createTime: "2026-09-10T12:00:00Z",
        },
      };

      const { entries } = await em.handleExternalEvent(rawChat);
      expect(entries.length).toBe(1);
      // In-thread messages route at their thread so a thread delegation (#1311) can win.
      expect(entries[0].source).toBe("gchat:spaces/AAA/threads/TTT");
      expect(entries[0].payload).toEqual({
        type: "gchat.message",
        messageName: "spaces/AAA/messages/BBB",
        spaceName: "spaces/AAA",
        threadName: "spaces/AAA/threads/TTT",
        senderName: "users/123",
        priority: "responsive",
        deliveryRole: "owner",
      });
      expect(entries[0].id).toBe(deduplicatedInboxEntryId("spaces/AAA/messages/BBB", "actor-chat"));
    });

    it("routes a Chat message at its space when its thread is absent or names another space", async () => {
      const inbox = new FakeInboxStore();
      const keys: string[] = [];
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: (resource) => {
          keys.push(String(resource));
          return { directed: false, ownerIds: ["actor-chat"], subscriberIds: [] };
        },
      };
      const em = new EventManager({ inboxStore: inbox, resolver });
      const chat = (name: string, threadName?: string): RawIntegrationEvent => ({
        sourceType: "chat",
        rawPayload: {
          name,
          spaceName: "spaces/AAA",
          ...(threadName === undefined ? {} : { threadName }),
          senderName: "users/123",
          createTime: "2026-09-10T12:00:00Z",
        },
      });

      const plain = await em.handleExternalEvent(chat("spaces/AAA/messages/M1"));
      const foreign = await em.handleExternalEvent(
        chat("spaces/AAA/messages/M2", "spaces/ZZZ/threads/TTT")
      );
      const malformed = await em.handleExternalEvent(chat("spaces/AAA/messages/M3", "threads/TTT"));

      expect(plain.entries[0]?.source).toBe("gchat:spaces/AAA");
      expect(foreign.entries[0]?.source).toBe("gchat:spaces/AAA");
      expect(malformed.entries[0]?.source).toBe("gchat:spaces/AAA");
      expect(keys).toEqual(["gchat:spaces/AAA", "gchat:spaces/AAA", "gchat:spaces/AAA"]);
    });

    it("persists an unstated timer priority as normal work", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-timer"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const rawTimer: RawIntegrationEvent = {
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "timer.wake", reminder: "check build" },
        idempotencyKey: "timer-1",
      };

      const { entries } = await em.handleExternalEvent(rawTimer);
      expect(entries.length).toBe(1);
      expect(entries[0].source).toBe("system:events");
      expect(entries[0].payload.type).toBe("timer.wake");
      // The row must agree with the wake, which reads only an explicit
      // "responsive" from the raw event (#477).
      expect(entries[0].payload.priority).toBeUndefined();
      expect(entries[0].payload.reminder).toBe("check build");
    });

    it("stamps an explicit responsive timer priority into the persisted row", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-timer"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "timer.wake", reminder: "check build" },
        priority: "responsive",
        idempotencyKey: "timer-2",
      });
      expect(entries.length).toBe(1);
      expect(entries[0].payload.priority).toBe("responsive");
    });

    it("reads the row's priority from the raw event, never from the payload", async () => {
      // `rawPayload.priority` is the other door the row/wake split could walk
      // through: the wake reads only `raw.priority`, so a payload-carried
      // "responsive" with an unstated raw priority must not stamp the row
      // (#477). The disk alert states both, and keeps its responsive row.
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-timer"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });
      const carried = { type: "system.disk", priority: "responsive" as const, message: "low" };

      const unstated = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: carried,
        idempotencyKey: "timer-3",
      });
      expect(unstated.entries.length).toBe(1);
      expect(unstated.entries[0].payload.priority).toBeUndefined();
      expect(unstated.entries[0].payload.message).toBe("low");

      const stated = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: carried,
        priority: "responsive",
        idempotencyKey: "timer-4",
      });
      expect(stated.entries.length).toBe(1);
      expect(stated.entries[0].payload.priority).toBe("responsive");
    });

    it("normalizes timer ingress shapes preserving payload contents", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-custom"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const rawTimer: RawIntegrationEvent = {
        sourceType: "timer",
        rawResource: "system:events/deploys/b-999",
        rawPayload: { type: "service.deploy", buildId: "b-999" },
      };

      const { entries } = await em.handleExternalEvent(rawTimer);
      expect(entries.length).toBe(1);
      expect(entries[0].source).toBe("system:events/deploys/b-999");
      expect(entries[0].payload.type).toBe("service.deploy");
      expect(entries[0].payload.buildId).toBe("b-999");
    });

    it("distinguishes PR review events that share a pull_request key", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: ["actor-ci"], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      // `pull_request_review` and `pull_request_review_comment` both carry a
      // `pull_request`; only the carried event name tells them apart.
      const review = em.normalizeEvent({
        sourceType: "github",
        rawPayload: {
          event: "pull_request_review",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "submitted",
            pull_request: { number: 392 },
            review: { id: 1 },
          },
        },
      });
      const reviewComment = em.normalizeEvent({
        sourceType: "github",
        rawPayload: {
          event: "pull_request_review_comment",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "created",
            pull_request: { number: 392 },
            comment: { id: 2 },
          },
        },
      });

      expect(review).not.toBeNull();
      expect(reviewComment).not.toBeNull();
      if (!review || !reviewComment)
        throw new Error("GitHub review event was unexpectedly dropped");
      expect(review.payload.type).toBe("pull_request_review.submitted");
      expect(reviewComment.payload.type).toBe("pull_request_review_comment.created");
    });
  });

  describe("Owner-plus-subscriber routing and deduplication", () => {
    it("delivers to both owner and direct subscribers", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["owner-actor"],
          subscriberIds: ["sub-1", "sub-2"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
      });

      expect(entries.length).toBe(3);
      const recipientIds = entries.map((e) => e.actorId).sort();
      expect(recipientIds).toEqual(["owner-actor", "sub-1", "sub-2"]);
    });

    it("names the resolved owners beside the entries so the wake can preempt only them", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["owner-actor"],
          subscriberIds: ["sub-1"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const delivery = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
      });

      expect(delivery.entries.map((e) => e.actorId)).toEqual(["owner-actor", "sub-1"]);
      expect(delivery.ownerIds).toEqual(["owner-actor"]);
    });

    it("reports no owner when routing found only subscribers", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: [], subscriberIds: ["sub-1"] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const delivery = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
      });

      expect(delivery.entries.map((e) => e.actorId)).toEqual(["sub-1"]);
      expect(delivery.ownerIds).toEqual([]);
    });

    it("deduplicates recipients when an actor is both owner and subscriber", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-both"],
          subscriberIds: ["actor-both", "other-sub"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
      });

      expect(entries.length).toBe(2);
      const recipientIds = entries.map((e) => e.actorId).sort();
      expect(recipientIds).toEqual(["actor-both", "other-sub"]);
      expect(inbox.list("actor-both").entries.length).toBe(1);
    });

    it("returns empty array and writes nothing when no recipients exist", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: [], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events/uncovered/1",
        rawPayload: { type: "test.event" },
      });

      expect(entries).toEqual([]);
      expect(inbox.entries.length).toBe(0);
    });
  });

  describe("Uncovered-drop ownership diagnostics (#428)", () => {
    // The production path end to end: raw GitHub ingress, the real ladder,
    // and the durable-boundary drop. Each case seeds the ownership rows the
    // #428 incident had (an exact PR owner and a repository owner) and varies
    // only the condition the drop line cannot distinguish on its own.
    const repository = "github:MEK-Org/glass_goals_devkit";
    const pullRequest = `${repository}/pulls/5`;

    function seedOwners(): InMemoryEventSourceOwnerStore {
      const owners = new InMemoryEventSourceOwnerStore();
      owners.subscribe({
        resource: pullRequest,
        actorId: "pr-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-12T12:00:00Z",
      });
      owners.subscribe({
        resource: repository,
        actorId: "repo-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-12T12:00:00Z",
      });
      return owners;
    }

    function mergedClosure(): RawIntegrationEvent {
      return {
        sourceType: "github",
        rawPayload: {
          event: "pull_request",
          payload: {
            action: "closed",
            repository: { full_name: "MEK-Org/glass_goals_devkit" },
            pull_request: { number: 5, merged: true },
          },
        },
        eventSummary: "GitHub pull_request/closed",
      };
    }

    function manager(opts: {
      owners: InMemoryEventSourceOwnerStore;
      obligations?: { findLiveByExternalRef(ref: string): { ownerId: string } | null | undefined };
      isLive: (actorId: string) => boolean;
    }) {
      const inbox = new FakeInboxStore();
      const logs: string[] = [];
      const em = new EventManager({
        inboxStore: inbox,
        log: (message) => logs.push(message),
        resolver: createRoutingKernel({
          owners: opts.owners,
          subscriptions: new InMemoryEventSourceSubscriptionStore(),
          obligations: opts.obligations,
          isLive: opts.isLive,
        }),
      });
      return { em, inbox, logs };
    }

    it("routes a merged closure to its live exact owner without a drop line", () => {
      const { em, inbox, logs } = manager({ owners: seedOwners(), isLive: () => true });

      const delivery = em.handleExternalEvent(mergedClosure());

      expect(delivery.ownerIds).toEqual(["pr-owner"]);
      expect(inbox.entries.map((entry) => entry.actorId)).toEqual(["pr-owner"]);
      expect(logs).toEqual([]);
    });

    it("reports no governing rung when every delegated owner is not live", () => {
      const { em, inbox, logs } = manager({ owners: seedOwners(), isLive: () => false });

      const delivery = em.handleExternalEvent(mergedClosure());

      expect(delivery.entries).toEqual([]);
      expect(inbox.entries).toEqual([]);
      // The incident's line stays byte-identical; the discriminator is its own
      // adjacent line so existing journal greps keep matching.
      expect(logs).toEqual([
        "event not covered by any subscription — dropped (GitHub pull_request/closed)",
        "uncovered drop ownership: governingSource=none resourceLevel=none isLive=false",
      ]);
    });

    it("reports the authoritative obligation rung when its holder cannot run", () => {
      const { em, inbox, logs } = manager({
        owners: seedOwners(),
        obligations: {
          findLiveByExternalRef: (ref) =>
            ref === pullRequest ? { ownerId: "00000000-0000-4000-8000-000000000001" } : null,
        },
        isLive: (id) => id !== "00000000-0000-4000-8000-000000000001",
      });

      const delivery = em.handleExternalEvent(mergedClosure());

      // Both delegated owners are live, yet the claim stops the walk: this is
      // the path the drop line alone could not tell apart from dead owners.
      expect(delivery.entries).toEqual([]);
      expect(inbox.entries).toEqual([]);
      expect(logs).toEqual([
        "event not covered by any subscription — dropped (GitHub pull_request/closed)",
        `uncovered drop ownership: governingSource=obligation resourceLevel=${pullRequest} isLive=false`,
      ]);
      for (const line of logs) expect(line).not.toContain("00000000-0000-4000-8000-000000000001");
    });

    it("keeps a branch push exact-only and says no rung answered", () => {
      const { em, inbox, logs } = manager({ owners: seedOwners(), isLive: () => true });

      const delivery = em.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "push",
          payload: {
            ref: "refs/heads/worker",
            repository: { full_name: "MEK-Org/glass_goals_devkit" },
          },
        },
        eventSummary: "GitHub push",
      });

      // The live repository owner is one rung up and must not receive it.
      expect(delivery.entries).toEqual([]);
      expect(inbox.entries).toEqual([]);
      expect(logs).toEqual([
        "event not covered by any subscription — dropped (GitHub push)",
        "uncovered drop ownership: governingSource=none resourceLevel=none isLive=false",
      ]);
    });
  });

  describe("Stable dedupe IDs and durable idempotency", () => {
    it("#1005 keeps a migrated root's existing dedupe entry and uses the UUID for new events", async () => {
      const inbox = new FakeInboxStore();
      const currentId = "imported-uuid";
      const oldId = deduplicatedInboxEntryId("replayed-key", "root");
      inbox.append([
        {
          id: oldId,
          actorId: currentId,
          source: "github:org/repo",
          payload: { type: "issues.opened" },
        },
      ]);
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({ directed: false, ownerIds: [currentId], subscriberIds: [] }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver, importedActorId: currentId });
      const event: RawIntegrationEvent = {
        sourceType: "timer",
        rawResource: "github:org/repo",
        rawPayload: { type: "issues.opened" },
        idempotencyKey: "replayed-key",
      };
      expect((await em.handleExternalEvent(event)).entries).toEqual([]);
      const added = (await em.handleExternalEvent({ ...event, idempotencyKey: "new-key" })).entries;
      expect(added).toHaveLength(1);
      expect(added[0].id).toBe(deduplicatedInboxEntryId("new-key", currentId));
      expect(inbox.entries.map((entry) => entry.id)).toEqual([oldId, added[0].id]);
    });

    it("generates deterministic 32-hex dedupe IDs via deduplicatedInboxEntryId", () => {
      const id1 = deduplicatedInboxEntryId("key-123", "actor-a");
      const id2 = deduplicatedInboxEntryId("key-123", "actor-a");
      const idOtherActor = deduplicatedInboxEntryId("key-123", "actor-b");

      expect(id1).toBe(id2);
      expect(id1).toMatch(/^dedupe:[0-9a-f]{32}$/);
      expect(id1).not.toBe(idOtherActor);
    });

    it("prevents duplicate inbox entries on repeated deliveries with same idempotency key", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-idemp"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const event: RawIntegrationEvent = {
        sourceType: "timer",
        rawResource: "github:org/repo/issues/100",
        rawPayload: { type: "issues.opened" },
        idempotencyKey: "unique-guid-456",
      };

      const { entries: firstPass } = await em.handleExternalEvent(event);
      expect(firstPass.length).toBe(1);

      const { entries: secondPass } = await em.handleExternalEvent(event);
      expect(secondPass.length).toBe(0);

      expect(inbox.countUnhandled("actor-idemp")).toBe(1);
    });
  });

  describe("Strict invariant: EventManager never invokes actors", () => {
    it("only performs durable inbox append and never triggers execution", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-quiet"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      // Verify no runtime, runner, or execution dispatcher is invoked
      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events/jobs/1",
        rawPayload: { type: "job.created" },
      });

      expect(entries.length).toBe(1);
      // Entry is in the inbox store
      expect(inbox.read("actor-quiet", entries[0].id)).not.toBeNull();
      // Unhandled count is 1, seenAt is null (actor has not run)
      expect(inbox.read("actor-quiet", entries[0].id)?.seenAt).toBeNull();
      expect(inbox.countUnhandled("actor-quiet")).toBe(1);
    });
  });

  describe("HierarchicalEventSourceResolver", () => {
    it("walks ancestors and returns live unique owners of all-outcomes sources", () => {
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      const pullRequest = `${repository}/pulls/746`;
      owners.subscribe({
        resource: repository,
        actorId: "steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.subscribe({
        resource: pullRequest,
        actorId: "coder",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      owners.setConfig(
        pullRequest,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "failures-only" })
      );
      const resolver = createRoutingKernel({ owners, subscriptions });

      expect(resolver.allOutcomesCheckSuiteOwners(pullRequest)).toEqual(["steward"]);
      expect(resolver.allOutcomesCheckSuiteOwners(repository)).toEqual(["steward"]);
      expect(resolver.allOutcomesCheckSuiteOwners("github:MEK-Org/other-repo")).toEqual([]);
    });

    it("filters out non-live source owners from allOutcomesCheckSuiteOwners", () => {
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const repository = "github:MEK-Org/rusa";
      owners.subscribe({
        resource: repository,
        actorId: "dead-steward",
        subscribedBy: "root",
        subscribedAt: "2026-09-28T00:00:00Z",
      });
      owners.setConfig(
        repository,
        JSON.stringify({ version: 1, checkSuiteCompletionMode: "all-outcomes" })
      );
      const resolver = createRoutingKernel({
        owners,
        subscriptions,
        isLive: (id) => id !== "dead-steward",
      });

      expect(resolver.allOutcomesCheckSuiteOwners(repository)).toEqual([]);
    });

    it("keeps issue-only obligation governance inside the shared kernel", () => {
      const owners = new InMemoryEventSourceOwnerStore();
      const subscriptions = new InMemoryEventSourceSubscriptionStore();
      const lookups: string[] = [];
      const resolver = createRoutingKernel({
        owners,
        subscriptions,
        obligations: {
          findLiveByExternalRef(ref) {
            lookups.push(ref);
            return ref === "github:MEK-Org/rusa/issues/383" ? { ownerId: "issue-owner" } : null;
          },
        },
      });

      // toMatchObject: the ladder also reports its `ownership` diagnostic,
      // which these delivery-shape assertions do not care about.
      expect(resolver.resolveRecipients("system:events")).toMatchObject({
        directed: false,
        ownerIds: [],
        subscriberIds: [],
      });
      expect(lookups).toEqual([]);

      expect(resolver.resolveRecipients("github_issue:MEK-Org/rusa#383")).toMatchObject({
        directed: false,
        ownerIds: ["issue-owner"],
        subscriberIds: [],
      });
      expect(lookups).toEqual(["github:MEK-Org/rusa/issues/383"]);
    });

    it("resolves exact owner and direct subscribers", () => {
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();

      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa/issues/383",
        actorId: "actor-issue-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });
      subStore.subscribe({
        resource: "github:MEK-Org/rusa/issues/383",
        actorId: "actor-issue-sub",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });

      const resolver = createRoutingKernel({
        owners: ownerStore,
        subscriptions: subStore,
      });

      const { directed, ownerIds, subscriberIds } = resolver.resolveRecipients(
        "github:MEK-Org/rusa/issues/383"
      );
      expect(directed).toBe(false);
      expect(ownerIds).toEqual(["actor-issue-owner"]);
      expect(subscriberIds).toEqual(["actor-issue-sub"]);
    });

    it("bubbles allowlisted events up to parent resource owner when exact owner is absent", () => {
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();

      // Repo has an owner, but issue 500 has no exact owner
      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa",
        actorId: "repo-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });

      const resolver = createRoutingKernel({
        owners: ownerStore,
        subscriptions: subStore,
      });

      // issues.opened is allowlisted for bubbling
      const bubbleResult = resolver.resolveRecipients("github:MEK-Org/rusa/issues/500", {
        eventPayload: { type: "issues.opened" },
      });
      expect(bubbleResult.ownerIds).toEqual(["repo-owner"]);

      // pull_request.closed without merged is NOT allowlisted
      const noBubbleResult = resolver.resolveRecipients("github:MEK-Org/rusa/pulls/500", {
        eventPayload: { type: "pull_request.closed", merged: false },
      });
      expect(noBubbleResult.ownerIds).toEqual([]);
    });

    it("holds a draft PR opening at its exact resource and bubbles once it is ready for review", () => {
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();

      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa",
        actorId: "repo-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });
      // The creator holds the PR's own event source mechanically on creation.
      subStore.subscribe({
        resource: "github:MEK-Org/rusa/pulls/600",
        actorId: "pr-creator",
        subscribedBy: "pr-creator",
        subscribedAt: "2026-09-10T12:00:00Z",
      });

      const resolver = createRoutingKernel({ owners: ownerStore, subscriptions: subStore });

      // Draft opening: the repo owner is not asked to look yet.
      const draftOpened = resolver.resolveRecipients("github:MEK-Org/rusa/pulls/600", {
        eventPayload: { type: "pull_request.opened", draft: true },
      });
      expect(draftOpened.ownerIds).toEqual([]);
      expect(draftOpened.subscriberIds).toEqual(["pr-creator"]);

      // Becoming ready is the moment the ordinary opened path resumes.
      const ready = resolver.resolveRecipients("github:MEK-Org/rusa/pulls/600", {
        eventPayload: { type: "pull_request.ready_for_review" },
      });
      expect(ready.ownerIds).toEqual(["repo-owner"]);

      // Converting back to draft is not a repo-owner event either.
      const backToDraft = resolver.resolveRecipients("github:MEK-Org/rusa/pulls/600", {
        eventPayload: { type: "pull_request.converted_to_draft" },
      });
      expect(backToDraft.ownerIds).toEqual([]);

      // A ready opening (draft flag absent or false) still climbs as before.
      for (const eventPayload of [
        { type: "pull_request.opened" },
        { type: "pull_request.opened", draft: false },
      ]) {
        const opened = resolver.resolveRecipients("github:MEK-Org/rusa/pulls/600", {
          eventPayload,
        });
        expect(opened.ownerIds).toEqual(["repo-owner"]);
      }
    });

    it("delivers a draft PR webhook to nobody but the PR's own subscribers", async () => {
      const inbox = new FakeInboxStore();
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();
      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa",
        actorId: "repo-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });
      const em = new EventManager({
        inboxStore: inbox,
        resolver: createRoutingKernel({ owners: ownerStore, subscriptions: subStore }),
      });

      const opened = (draft: boolean, number: number): RawIntegrationEvent => ({
        sourceType: "github",
        rawPayload: {
          event: "pull_request",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "opened",
            pull_request: { number, draft },
          },
        },
      });

      expect((await em.handleExternalEvent(opened(true, 601))).entries).toEqual([]);
      expect(inbox.entries).toEqual([]);

      const ready = await em.handleExternalEvent({
        sourceType: "github",
        rawPayload: {
          event: "pull_request",
          payload: {
            repository: { full_name: "MEK-Org/rusa" },
            action: "ready_for_review",
            pull_request: { number: 601, draft: false },
          },
        },
      });
      expect(ready.entries.map((entry) => entry.actorId)).toEqual(["repo-owner"]);
      expect(ready.entries[0].payload).toEqual({
        type: "pull_request.ready_for_review",
        deliveryRole: "owner",
      });

      const readyOpened = await em.handleExternalEvent(opened(false, 602));
      expect(readyOpened.entries.map((entry) => entry.actorId)).toEqual(["repo-owner"]);
    });

    it("gives live obligation claims precedence over explicit subscriptions", () => {
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();

      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa/issues/383",
        actorId: "subscribed-actor",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });

      const mockObligations = {
        findLiveByExternalRef: (ref: string) => {
          if (ref === "github:MEK-Org/rusa/issues/383") {
            return { ownerId: "obligation-actor" };
          }
          return null;
        },
      };

      const resolver = createRoutingKernel({
        owners: ownerStore,
        subscriptions: subStore,
        obligations: mockObligations,
      });

      const { ownerIds } = resolver.resolveRecipients("github:MEK-Org/rusa/issues/383");
      expect(ownerIds).toEqual(["obligation-actor"]);
    });

    it("terminates bubbling climb when obligation is held by dead or human owner", () => {
      const ownerStore = new InMemoryEventSourceOwnerStore();
      const subStore = new InMemoryEventSourceSubscriptionStore();

      ownerStore.subscribe({
        resource: "github:MEK-Org/rusa",
        actorId: "repo-owner",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });

      const mockObligations = {
        findLiveByExternalRef: () => ({ ownerId: "00000000-0000-4000-8000-000000000001" }),
      };

      const resolver = createRoutingKernel({
        owners: ownerStore,
        subscriptions: subStore,
        obligations: mockObligations,
        isLive: (id) => id !== "00000000-0000-4000-8000-000000000001",
      });

      const { ownerIds } = resolver.resolveRecipients("github:MEK-Org/rusa/issues/383", {
        eventPayload: { type: "issues.opened" },
      });
      // Obligation terminates the climb; does not fall back to repo-owner
      expect(ownerIds).toEqual([]);
    });

    it("#1005 recognizes pre-import author stamps only on the same instance", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["imported-uuid"],
          subscriberIds: ["child"],
        }),
      };
      const em = new EventManager({
        inboxStore: inbox,
        resolver,
        importedActorId: "imported-uuid",
      });
      const event: RawIntegrationEvent = {
        sourceType: "timer",
        rawResource: "github:org/repo",
        rawPayload: { type: "issue_comment.created" },
        stampedAuthor: { actorId: "root", instanceId: "same-instance" },
        instanceId: "same-instance",
      };
      expect((await em.handleExternalEvent(event)).entries.map((entry) => entry.actorId)).toEqual([
        "child",
      ]);
      expect(
        (await em.handleExternalEvent({ ...event, instanceId: "other-instance" })).entries.map(
          (entry) => entry.actorId
        )
      ).toEqual(["imported-uuid", "child"]);
    });

    it("suppresses delivery to author matching stampedAuthor", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-self"],
          subscriberIds: ["actor-other"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "github:org/repo/issues/1",
        rawPayload: { type: "issue_comment.created" },
        stampedAuthor: { actorId: "actor-self", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      // actor-self is suppressed, actor-other receives the event
      expect(entries.length).toBe(1);
      expect(entries[0].actorId).toBe("actor-other");
    });

    it("suppresses all destinations when stampedAuthor is a system actor on the same instance", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["actor-1"],
          subscriberIds: ["actor-2"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "system.event" },
        stampedAuthor: { actorId: "system:mesh", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      expect(entries).toEqual([]);
      expect(inbox.entries.length).toBe(0);
    });
  });
  describe("Directed delivery is the resolver's answer, not a re-derivation", () => {
    const directedResolver = (opts: {
      obligationOwner?: string;
      handle?: string;
      handleId?: string;
    }) =>
      createRoutingKernel({
        owners: new InMemoryEventSourceOwnerStore(),
        subscriptions: new InMemoryEventSourceSubscriptionStore(),
        obligations: opts.obligationOwner
          ? { findLiveByExternalRef: () => ({ ownerId: opts.obligationOwner as string }) }
          : undefined,
        resolveActor: (handleOrId) =>
          handleOrId === opts.handle ? { id: opts.handleId as string } : undefined,
      });

    it("delivers a handle-form directive carrying a same-instance system stamp", async () => {
      // `parseDirectedDeliveryDirective` yields a *handle*; the resolver maps it
      // to an actor id. Reconstructing `directed` from `ownerIds.includes(target)`
      // misses this — the landed directive loses its suppression exemption and
      // the system-stamped event is dropped outright.
      const inbox = new FakeInboxStore();
      const em = new EventManager({
        inboxStore: inbox,
        resolver: directedResolver({ handle: "cloudy-porpoise", handleId: "uuid-cloudy" }),
      });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "github:MEK-Org/rusa/issues/383",
        rawPayload: { type: "issue_comment.created" },
        directedTarget: "cloudy-porpoise",
        stampedAuthor: { actorId: "system:mesh", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      expect(entries.map((entry) => entry.actorId)).toEqual(["uuid-cloudy"]);
    });

    it("delivers a handle-form directive carrying a same-instance self stamp", async () => {
      const inbox = new FakeInboxStore();
      const em = new EventManager({
        inboxStore: inbox,
        resolver: directedResolver({ handle: "cloudy-porpoise", handleId: "uuid-cloudy" }),
      });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "github:MEK-Org/rusa/issues/383",
        rawPayload: { type: "issue_comment.created" },
        directedTarget: "cloudy-porpoise",
        stampedAuthor: { actorId: "uuid-cloudy", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      expect(entries.map((entry) => entry.actorId)).toEqual(["uuid-cloudy"]);
    });

    it("does not exempt an obligation owner that merely equals an id-form target", async () => {
      // The inverse error: a live obligation overrides the directive, so the
      // resolver deliberately leaves `directed` false. String equality against
      // `ownerIds` would call this directed and skip suppression staging applies.
      const inbox = new FakeInboxStore();
      const em = new EventManager({
        inboxStore: inbox,
        resolver: directedResolver({ obligationOwner: "actor-governing" }),
      });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "github:MEK-Org/rusa/issues/383",
        rawPayload: { type: "issue_comment.created" },
        directedTarget: "actor-governing",
        stampedAuthor: { actorId: "actor-governing", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      expect(entries).toEqual([]);
      expect(inbox.entries.length).toBe(0);
    });

    it("reports directed on the resolver result for a landed directive only", () => {
      expect(
        directedResolver({ handle: "cloudy-porpoise", handleId: "uuid-cloudy" }).resolveRecipients(
          "github:MEK-Org/rusa/issues/383",
          { directedTarget: "cloudy-porpoise" }
        )
      ).toEqual({ directed: true, ownerIds: ["uuid-cloudy"], subscriberIds: [] });

      // Overridden by a live obligation: ownership resolves normally instead.
      expect(
        directedResolver({ obligationOwner: "actor-governing" }).resolveRecipients(
          "github:MEK-Org/rusa/issues/383",
          { directedTarget: "actor-governing" }
        )
      ).toMatchObject({ directed: false, ownerIds: ["actor-governing"], subscriberIds: [] });
    });

    it("does not fan a landed directive out to subscribers", () => {
      const subs = new InMemoryEventSourceSubscriptionStore();
      subs.subscribe({
        resource: "github:MEK-Org/rusa/issues/383",
        actorId: "actor-watcher",
        subscribedBy: "root",
        subscribedAt: "2026-09-10T12:00:00Z",
      });
      const resolver = createRoutingKernel({
        owners: new InMemoryEventSourceOwnerStore(),
        subscriptions: subs,
        resolveActor: (h) => (h === "cloudy-porpoise" ? { id: "uuid-cloudy" } : undefined),
      });

      const landed = resolver.resolveRecipients("github:MEK-Org/rusa/issues/383", {
        directedTarget: "cloudy-porpoise",
      });
      expect(landed).toEqual({ directed: true, ownerIds: ["uuid-cloudy"], subscriberIds: [] });

      // A directive that failed to land does not defeat a standing interest.
      const missed = resolver.resolveRecipients("github:MEK-Org/rusa/issues/383", {
        directedTarget: "nobody-here",
      });
      expect(missed).toMatchObject({
        directed: false,
        ownerIds: [],
        subscriberIds: ["actor-watcher"],
      });
    });
  });

  describe("Delivery order and append-result agreement", () => {
    it("appends owners before subscribers in resolver order", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["owner-1", "owner-2"],
          subscriberIds: ["sub-1", "sub-2"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
      });

      // Order is asserted rather than inferred: owners first, then subscribers.
      expect(entries.map((entry) => entry.actorId)).toEqual([
        "owner-1",
        "owner-2",
        "sub-1",
        "sub-2",
      ]);
      expect(inbox.appendCalls[0].map((input) => input.actorId)).toEqual([
        "owner-1",
        "owner-2",
        "sub-1",
        "sub-2",
      ]);
    });

    it("keeps a suppressed author out of the append and preserves the rest in order", async () => {
      const inbox = new FakeInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["owner-1"],
          subscriberIds: ["actor-self", "sub-2"],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      const { entries } = await em.handleExternalEvent({
        sourceType: "timer",
        rawResource: "system:events",
        rawPayload: { type: "test.event" },
        stampedAuthor: { actorId: "actor-self", instanceId: "inst-1" },
        instanceId: "inst-1",
      });

      expect(entries.map((entry) => entry.actorId)).toEqual(["owner-1", "sub-2"]);
    });

    it("throws when the store returns an actor the manager did not compute", () => {
      class StrayingInboxStore extends FakeInboxStore {
        override append(inputs: InboxAppendInput[]): InboxEntry[] {
          return super.append([...inputs, { ...inputs[0], id: undefined, actorId: "intruder" }]);
        }
      }
      const inbox = new StrayingInboxStore();
      const resolver: EventRoutingKernel = {
        resolveOwner: unusedLadder,
        allOutcomesCheckSuiteOwners: () => [],
        resolveRecipients: () => ({
          directed: false,
          ownerIds: ["owner-1"],
          subscriberIds: [],
        }),
      };
      const em = new EventManager({ inboxStore: inbox, resolver });

      expect(() =>
        em.handleExternalEvent({
          sourceType: "timer",
          rawResource: "system:events",
          rawPayload: { type: "test.event" },
        })
      ).toThrow("Inbox append returned an unexpected actor: intruder");
    });
  });
});
