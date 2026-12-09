import { describe, expect, it } from "vitest";
import type { InboxEntry } from "../repositories/inbox-repository.js";
import {
  attachInboxHints,
  GCHAT_LINK_GUIDANCE,
  isGchatThreadHead,
  resolveInboxHint,
} from "./inbox-hints.js";

function makeEntry(partial: Partial<InboxEntry> = {}): InboxEntry {
  return {
    id: "test-entry-1",
    actorId: "root",
    source: "mesh:root",
    deliveredAt: new Date("2026-08-18T10:00:00Z"),
    seenAt: null,
    handledAt: null,
    handledNote: null,
    payload: { type: "generic.event" },
    ...partial,
  };
}

describe("inbox hints", () => {
  describe("Slack messages", () => {
    it("keeps top-level replies at the top level", () => {
      for (const threadTs of [undefined, "1720000000.000001"]) {
        const hint = resolveInboxHint(
          makeEntry({
            source: "slack:channels/D1",
            payload: {
              type: "slack.message",
              channel: "D1",
              ts: "1720000000.000001",
              threadTs,
              messageRef: "slack:channels/D1/messages/1720000000.000001",
            },
          })
        );
        expect(hint).toContain("omitting threadTs.");
        expect(hint).toContain(
          "If the message explicitly requests a new thread, pass threadTs '1720000000.000001'"
        );
      }
    });

    it("replies within an existing thread", () => {
      const hint = resolveInboxHint(
        makeEntry({
          source: "slack:channels/C1",
          payload: {
            type: "slack.message",
            channel: "C1",
            ts: "1720000001.000001",
            threadTs: "1720000000.000001",
          },
        })
      );
      expect(hint).toContain("existing thread");
      expect(hint).toContain("threadTs '1720000000.000001'");
    });
  });

  describe("human operator messages ", () => {
    it("provides an explicit recipient reminder for mesh.message payload", () => {
      const entry = makeEntry({
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: {
          type: "mesh.message",
          messageId: "msg-123",
          fromId: "00000000-0000-4000-8000-000000000001",
          sessionId: "sess-abc",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toContain("send_message");
      expect(hint).toContain("fromId");
      expect(hint).toContain("sessionId");
    });

    it("provides a reminder for human.voice payload", () => {
      const entry = makeEntry({
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: {
          type: "human.voice",
          messageId: "msg-456",
          fromId: "00000000-0000-4000-8000-000000000001",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toContain("Acknowledge immediately");
      expect(hint).toContain("lossy");
      expect(hint).toContain("reconfirm");
      expect(hint).toContain("send_message");
    });

    it("points an already-answered human.voice memo at chatContext instead of a fresh acknowledgement (#1400)", () => {
      const entry = makeEntry({
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: {
          type: "human.voice",
          messageId: "msg-456",
          fromId: "00000000-0000-4000-8000-000000000001",
          sessionId: "voice-1",
          answeredAt: "2026-07-13T13:00:00.000Z",
          answeredMessageId: "reply-1",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toContain("already received a reply");
      expect(hint).toContain("reply-1");
      expect(hint).toContain("chatContext");
      expect(hint).toContain("mark it handled");
      expect(hint).not.toContain("Acknowledge immediately");
    });

    it("carries the mechanically rendered bounded context for voice.transfer", () => {
      const hint = resolveInboxHint(
        makeEntry({
          source: "voice:transfer:worker-a",
          payload: {
            type: "voice.transfer",
            priority: "responsive",
            context: "Bounded durable session context (oldest to newest):\nworker-a: status",
          },
        })
      );
      expect(hint).toContain("transferred to you");
      expect(hint).toContain("not a model summary");
      expect(hint).toContain("worker-a: status");
    });

    it("does not infer message identity from the source spelling", () => {
      const entry = makeEntry({
        source: "mesh:human",
        payload: {
          type: "custom.message",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBeUndefined();
    });

    it("does not classify arbitrary payloads by sender prefix", () => {
      const entry = makeEntry({
        source: "mesh:some_source",
        payload: {
          type: "message",
          fromId: "human:admin",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBeUndefined();
    });
  });

  describe("isGchatThreadHead", () => {
    it("returns true when messageName has M.M matching thread M", () => {
      expect(
        isGchatThreadHead(
          "spaces/hPHAPyAAAAE/messages/07k_kyozWSk.07k_kyozWSk",
          "spaces/hPHAPyAAAAE/threads/07k_kyozWSk"
        )
      ).toBe(true);
      expect(isGchatThreadHead("spaces/AAA/messages/BBB.BBB", "spaces/AAA/threads/BBB")).toBe(true);
    });

    it("returns true when messageName has M matching thread M", () => {
      expect(isGchatThreadHead("spaces/AAA/messages/BBB", "spaces/AAA/threads/BBB")).toBe(true);
      expect(isGchatThreadHead("BBB", "BBB")).toBe(true);
    });

    it("returns false when messageName is a different message ID in the thread", () => {
      expect(isGchatThreadHead("spaces/AAA/messages/CCC", "spaces/AAA/threads/BBB")).toBe(false);
      expect(isGchatThreadHead("spaces/AAA/messages/CCC.CCC", "spaces/AAA/threads/BBB")).toBe(
        false
      );
      expect(isGchatThreadHead("spaces/AAA/messages/CCC.BBB", "spaces/AAA/threads/BBB")).toBe(
        false
      );
    });

    it("returns false when either messageName or threadName is missing", () => {
      expect(isGchatThreadHead(undefined, "spaces/AAA/threads/BBB")).toBe(false);
      expect(isGchatThreadHead("spaces/AAA/messages/BBB.BBB", undefined)).toBe(false);
      expect(isGchatThreadHead(undefined, undefined)).toBe(false);
    });
  });

  describe("Google Chat messages (ISSUE_NUM, ISSUE_NUM)", () => {
    it("provides top-level guidance for a thread-head message carrying implicit thread resource ", () => {
      const entry = makeEntry({
        source: "chat_space:spaces/hPHAPyAAAAE",
        payload: {
          type: "gchat.message",
          spaceName: "spaces/hPHAPyAAAAE",
          threadName: "spaces/hPHAPyAAAAE/threads/07k_kyozWSk",
          messageName: "spaces/hPHAPyAAAAE/messages/07k_kyozWSk.07k_kyozWSk",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level in 'spaces/hPHAPyAAAAE' (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is 'spaces/hPHAPyAAAAE/messages/07k_kyozWSk.07k_kyozWSk', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing spaceName 'spaces/hPHAPyAAAAE' and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("provides top-level guidance for thread-head message with single-id format", () => {
      const entry = makeEntry({
        source: "chat_space:spaces/AAA",
        payload: {
          type: "gchat.message",
          spaceName: "spaces/AAA",
          threadName: "spaces/AAA/threads/BBB",
          messageName: "spaces/AAA/messages/BBB",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level in 'spaces/AAA' (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is 'spaces/AAA/messages/BBB', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing spaceName 'spaces/AAA' and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("recovers spaceName from threadName for thread-head message when spaceName is omitted", () => {
      const entry = makeEntry({
        source: "unknown",
        payload: {
          type: "gchat.message",
          threadName: "spaces/AAA/threads/BBB",
          messageName: "spaces/AAA/messages/BBB.BBB",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level in 'spaces/AAA' (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is 'spaces/AAA/messages/BBB.BBB', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing spaceName 'spaces/AAA' and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("provides threading guidance with payload check when message is a genuine in-thread reply", () => {
      const entry = makeEntry({
        source: "chat_space:spaces/AAA",
        payload: {
          type: "gchat.message",
          spaceName: "spaces/AAA",
          threadName: "spaces/AAA/threads/BBB",
          messageName: "spaces/AAA/messages/CCC",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is in thread 'spaces/AAA/threads/BBB'. You can confirm this one from the payload alone — messageName is 'spaces/AAA/messages/CCC', whose message id differs from its thread id, making this a reply inside an existing thread. Reply inside this thread with the chat-write 'send_message' tool, passing spaceName 'spaces/AAA' and threadName 'spaces/AAA/threads/BBB' (threadName must belong to spaceName). ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("provides threading guidance without payload check when in-thread message omits messageName", () => {
      const entry = makeEntry({
        source: "chat_space:spaces/AAA",
        payload: {
          type: "gchat.message",
          spaceName: "spaces/AAA",
          threadName: "spaces/AAA/threads/BBB",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is in thread 'spaces/AAA/threads/BBB'. Reply inside this thread with the chat-write 'send_message' tool, passing spaceName 'spaces/AAA' and threadName 'spaces/AAA/threads/BBB' (threadName must belong to spaceName). ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("provides top-level space guidance when message is not in a thread", () => {
      const entry = makeEntry({
        source: "chat_space:spaces/AAA",
        payload: {
          type: "gchat.message",
          spaceName: "spaces/AAA",
          messageName: "spaces/AAA/messages/CCC",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level in 'spaces/AAA' (not in a thread). Reply with the chat-write 'send_message' tool, passing spaceName 'spaces/AAA' and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("handles missing spaceName gracefully for unthreaded messages", () => {
      const entry = makeEntry({
        source: "unknown",
        payload: {
          type: "gchat.message",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level (not in a thread). Reply with the chat-write 'send_message' tool, passing the message's spaceName and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
    });

    it("provides top-level guidance with link instructions when thread-head has no spaceName", () => {
      const entry = makeEntry({
        source: "unknown",
        payload: {
          type: "gchat.message",
          threadName: "BBB",
          messageName: "BBB",
        },
      });
      const hint = resolveInboxHint(entry);
      expect(hint).toBe(
        `This Google Chat message is at top-level (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is 'BBB', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing the message's spaceName and omitting threadName, unless the message explicitly requests creating a new thread. ${GCHAT_LINK_GUIDANCE}`
      );
      expect(hint).toContain("Format outgoing labeled links as `<URL|label>`.");
      expect(hint).toContain(
        "When reading link-bearing messages, consult `formattedText` to preserve link URLs that plain `text` may omit."
      );
    });

    it("does not leak Google Chat link guidance into Slack, Voice, or Mesh hints", () => {
      const slackEntry = makeEntry({
        source: "slack:channels/C1",
        payload: { type: "slack.message", channel: "C1", ts: "1.1" },
      });
      const voiceEntry = makeEntry({
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: { type: "human.voice", messageId: "1", fromId: "user-1" },
      });
      const meshEntry = makeEntry({
        source: "mesh:00000000-0000-4000-8000-000000000001",
        payload: { type: "mesh.message", messageId: "1", fromId: "user-1" },
      });

      for (const entry of [slackEntry, voiceEntry, meshEntry]) {
        const hint = resolveInboxHint(entry);
        expect(hint).toBeDefined();
        expect(hint).not.toContain("<URL|label>");
        expect(hint).not.toContain("formattedText");
      }
    });
  });

  describe("other message types", () => {
    it("uses the same addressing hint for peer mesh messages", () => {
      const entry = makeEntry({
        source: "mesh:worker-1",
        payload: {
          type: "mesh.message",
          fromId: "worker-1",
        },
      });
      expect(resolveInboxHint(entry)).toContain("fromId");
    });
  });

  describe("attachInboxHints", () => {
    it("enriches items with hints when available and keeps items without hints unchanged", () => {
      const entries = [
        makeEntry({
          id: "e1",
          source: "mesh:00000000-0000-4000-8000-000000000001",
          payload: { type: "mesh.message" },
        }),
        makeEntry({
          id: "e2",
          source: "mesh:worker-1",
          payload: { type: "mesh.message" },
        }),
      ];

      const hinted = attachInboxHints(entries);
      expect(hinted[0].id).toBe("e1");
      expect(hinted[0].hint).toBeDefined();
      expect(hinted[0].hint).toContain("send_message");

      expect(hinted[1].id).toBe("e2");
      expect(hinted[1].hint).toBe(hinted[0].hint);
    });
  });

  describe("Room entry notices", () => {
    it("adds a factual hint for a Room entry notice", () => {
      const hint = resolveInboxHint(
        makeEntry({
          source: "room:entry",
          payload: {
            type: "room.human_entry",
            version: 1,
            priority: "responsive",
            interruption: "join",
            episodeId: "ep-1",
            principalId: "human-matt",
            enteredAt: "2026-10-05T18:00:00.000Z",
          },
        })
      );
      expect(hint).toContain("2026-10-05T18:00:00.000Z");
      expect(hint).toContain("principalId is an explicit send_message target");
      expect(hint).toContain("no session");
    });
  });
});
