import { ROOM_HUMAN_ENTRY_PAYLOAD_TYPE } from "../repositories/inbox-interruption.js";
import { type InboxEntry, VOICE_INBOX_PAYLOAD_TYPE } from "../repositories/inbox-repository.js";
import type { ChatContextWindow } from "./inbox-chat-context.js";
import type { InboxOpenQuestions } from "./inbox-open-questions.js";

/**
 * An inbox entry enriched with an optional run-scoped handling hint and, for
 * chat entries, the recent conversation around it and the open questions this
 * actor filed for a human sender.
 * Returned to actors at selection time by the inbox MCP server.
 */
export interface SelectedInboxEntry extends InboxEntry {
  hint?: string;
  chatContext?: ChatContextWindow | { sameAsEntryId: string };
  chatContextError?: string;
  openQuestions?: InboxOpenQuestions;
  openQuestionsError?: string;
}

function extractThreadId(threadName: string): string | undefined {
  const trimmed = threadName.trim();
  const match = /\/threads\/([^/]+)$/.exec(trimmed);
  return match ? match[1] : trimmed.includes("/") ? undefined : trimmed;
}

function extractMessageId(messageName: string): string | undefined {
  const trimmed = messageName.trim();
  const match = /\/messages\/([^/]+)$/.exec(trimmed);
  return match ? match[1] : trimmed.includes("/") ? undefined : trimmed;
}

/**
 * Checks whether a Google Chat message is the HEAD of its thread (i.e. top-level).
 * Google Chat creates an implicit thread for every message, giving head messages
 * a message resource name of the form `spaces/S/messages/M.M` or `spaces/S/messages/M`
 * matching the thread resource name `spaces/S/threads/M`.
 */
export function isGchatThreadHead(messageName?: string, threadName?: string): boolean {
  if (!messageName || !threadName) return false;
  const threadId = extractThreadId(threadName);
  const messageId = extractMessageId(messageName);
  if (!threadId || !messageId) return false;
  return messageId === threadId || messageId === `${threadId}.${threadId}`;
}

/**
 * Suffix appended to all Google Chat hints explaining link markup syntax
 * and formattedText inspection for URL preservation.
 */
export const GCHAT_LINK_GUIDANCE =
  "Format outgoing labeled links as `<URL|label>`. When reading link-bearing messages, consult `formattedText` to preserve link URLs that plain `text` may omit.";

/**
 * Resolve a concise handling hint for an inbox entry based on its source and payload.
 * Returns undefined when no special handling reminder is needed.
 */
export function resolveInboxHint(entry: InboxEntry): string | undefined {
  const { source, payload } = entry;

  if (payload.type === ROOM_HUMAN_ENTRY_PAYLOAD_TYPE) {
    const enteredAt = typeof payload.enteredAt === "string" ? ` at ${payload.enteredAt}` : "";
    return `A human entered the Chat Room${enteredAt}. This is an entry notice, not a direct message from them. Its principalId is an explicit send_message target, but it carries no session and does not establish ongoing presence.`;
  }

  // Voice needs its own contract before the general mesh-message branch:
  // speech is lossy and silence reads as a dropped conversation.
  if (payload.type === VOICE_INBOX_PAYLOAD_TYPE) {
    // A reply already reached this session after a run was shown the memo,
    // e.g. before a newer memo preempted that run (#1400). Point at what was
    // said rather than forbid speaking: the reply may have been only the quick
    // acknowledgement, and the substantive answer may still be owed.
    if (typeof payload.answeredAt === "string" && payload.answeredAt.length > 0) {
      const replyRef =
        typeof payload.answeredMessageId === "string" && payload.answeredMessageId.length > 0
          ? ` (message ${payload.answeredMessageId} at ${payload.answeredAt})`
          : ` (at ${payload.answeredAt})`;
      return `This voice memo already received a reply in this session${replyRef}. Read chatContext for what was said and do not repeat it or acknowledge again; send only what is still owed, such as the result of work the reply promised, then mark it handled. Use send_message to this message's fromId with its sessionId.`;
    }
    return "This is a live voice memo. Acknowledge immediately with a short, ear-first message; keep progress updates short, assume speech is lossy, and reconfirm understanding more often than in text. Use send_message to this message's fromId with its sessionId.";
  }

  if (payload.type === "voice.transfer") {
    const context =
      typeof payload.context === "string" ? payload.context : "(session context unavailable)";
    return `A live voice session was transferred to you. Acknowledge immediately with a short, ear-first message using send_message to this handoff's principalId with its sessionId. Keep progress updates short, assume speech is lossy, and reconfirm understanding more often than in text. The following is mechanically rendered bounded context from existing durable mesh-chat rows, not a model summary:\n${context}`;
  }

  if (payload.type === "mesh.message") {
    return "Reply with send_message to this message's fromId; copy its sessionId when present.";
  }

  if (payload.type === "slack.message") {
    const channel = typeof payload.channel === "string" ? payload.channel : "<channel>";
    const ts = typeof payload.ts === "string" ? payload.ts : "<timestamp>";
    const threadTs =
      typeof payload.threadTs === "string" && payload.threadTs.trim().length > 0
        ? payload.threadTs
        : undefined;
    const intro = `This is a Slack message with reference ${payload.messageRef ?? `slack:channels/${channel}/messages/${ts}`}. Read it with slack-read get_message using channel '${channel}' and ts '${ts}' if context is needed.`;
    if (threadTs && threadTs !== ts) {
      return `${intro} This message is in an existing thread. Reply with slack-write send_message using channel '${channel}' and threadTs '${threadTs}'.`;
    }
    return `${intro} This message is at the top level. Reply with slack-write send_message using channel '${channel}' and omitting threadTs. If the message explicitly requests a new thread, pass threadTs '${ts}' to start one under it.`;
  }

  // an issue, ISSUE_NUM: Google Chat threading guidance
  if (payload.type === "gchat.message" || source.startsWith("chat_space:")) {
    const threadName =
      typeof payload.threadName === "string" && payload.threadName.trim().length > 0
        ? payload.threadName.trim()
        : undefined;
    const messageName =
      typeof payload.messageName === "string" && payload.messageName.trim().length > 0
        ? payload.messageName.trim()
        : undefined;
    const spaceName =
      typeof payload.spaceName === "string" && payload.spaceName.trim().length > 0
        ? payload.spaceName.trim()
        : undefined;

    // threadName has the form spaces/SPACE/threads/THREAD, so the space can be
    // recovered from it when the payload didn't carry spaceName separately.
    const effectiveSpace =
      spaceName ??
      (threadName?.includes("/threads/") ? threadName.split("/threads/")[0] : undefined);

    // Google Chat gives every message a threadName, including one that heads no
    // thread yet, so its presence alone does not mean "this message is in a
    // thread" -- reading it that way makes a reply open a thread underneath a
    // standalone message. The id comparison below is what separates the two, and
    // the hints say so explicitly because the two payloads look alike.
    const isThreadHead = isGchatThreadHead(messageName, threadName);

    let routingHint: string;
    if (threadName && !isThreadHead) {
      const confirmation = messageName
        ? ` You can confirm this one from the payload alone — messageName is '${messageName}', whose message id differs from its thread id, making this a reply inside an existing thread.`
        : "";
      routingHint = `This Google Chat message is in thread '${threadName}'.${confirmation} Reply inside this thread with the chat-write 'send_message' tool, passing spaceName '${effectiveSpace ?? "<the space from threadName>"}' and threadName '${threadName}' (threadName must belong to spaceName).`;
    } else if (isThreadHead) {
      if (effectiveSpace) {
        routingHint = `This Google Chat message is at top-level in '${effectiveSpace}' (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is '${messageName}', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing spaceName '${effectiveSpace}' and omitting threadName, unless the message explicitly requests creating a new thread.`;
      } else {
        routingHint = `This Google Chat message is at top-level (not in a thread) — in the UI it appears as a standalone message, and a thread only comes into being if someone replies to it. It still carries a threadName: in Google Chat every message has one, and on a top-level message that id is the handle you would use to start a thread here, not a sign that a thread already exists. You can confirm this one from the payload alone — messageName is '${messageName}', whose message id equals its thread id, the signature of a message heading its own as-yet-empty thread. Reply with the chat-write 'send_message' tool, passing the message's spaceName and omitting threadName, unless the message explicitly requests creating a new thread.`;
      }
    } else if (effectiveSpace) {
      routingHint = `This Google Chat message is at top-level in '${effectiveSpace}' (not in a thread). Reply with the chat-write 'send_message' tool, passing spaceName '${effectiveSpace}' and omitting threadName, unless the message explicitly requests creating a new thread.`;
    } else {
      routingHint =
        "This Google Chat message is at top-level (not in a thread). Reply with the chat-write 'send_message' tool, passing the message's spaceName and omitting threadName, unless the message explicitly requests creating a new thread.";
    }

    return `${routingHint} ${GCHAT_LINK_GUIDANCE}`;
  }

  return undefined;
}

/**
 * Enriches a list of inbox entries with handling hints.
 */
export function attachInboxHints(entries: InboxEntry[]): SelectedInboxEntry[] {
  return entries.map((entry) => {
    const hint = resolveInboxHint(entry);
    return hint !== undefined ? { ...entry, hint } : { ...entry };
  });
}
