import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ActorMesh } from "../actor/actor-mesh.js";
import {
  ACTOR_ADMIN_CAPABILITY,
  CAPABILITY_ADMIN_CAPABILITY,
  EXPERIMENT_ADMIN_CAPABILITY,
  MODEL_ADMIN_CAPABILITY,
  ROOM_ADMIN_CAPABILITY,
} from "../actor/administrative-capabilities.js";
import type { AvailabilityHolds } from "../actor/availability-holds.js";
import { resolveContextSelection } from "../actor/context-selection.js";
import {
  type EventResource,
  normalizeEventResource,
  resourceKey,
} from "../actor/event-subscriptions.js";
import type { MessageStamp } from "../actor/message-stamp.js";
import type { ActorWakeScheduler } from "../actor/os-scheduler.js";
import type { PortableBrief } from "../actor/portable-context-state.js";
import type { RootControlService } from "../actor/root-control.js";
import type { ActiveRunContext } from "../actor/run-context.js";
import { describeActor, summarizeCharter } from "../actor/worker-prompt.js";
import type { AvailabilityHold } from "../db/repositories/availability-hold-repository.js";
import type { ModelClassRepository } from "../db/repositories/model-class-repository.js";
import type { ConcreteModelConfigInput, ProviderModelConfig } from "../providers/model-config.js";
import { githubBranchReference } from "../references/reference.js";
import type { FollowerInfo } from "../remote-instances/follower-hub.js";
import type { ChatRoomService } from "../voice/chat-room.js";
import {
  resolveVoiceChoice,
  type SupportedVoice,
  voiceChoiceText,
} from "../voice/voice-catalog.js";
import type { VoiceConfigDocument } from "../voice/voice-config.js";
import { MAX_VOICE_TRANSFER_NOTE_CHARS } from "../voice/voice-transfer-context.js";
import { toolError, toolOk } from "./result.js";
import { createMcpServer } from "./strict-server.js";

class ModelClassInUseError extends Error {
  constructor(className: string, referencingActors: readonly string[]) {
    super(
      `Cannot delete model class '${className}': referenced by live actor(s): ${referencingActors.join(", ")}. Rebind these actors first.`
    );
    this.name = "ModelClassInUseError";
  }
}

export const AGENT_EXEC_MCP_NAME = "mesh";

const providerModelConfigSchema = z.object({
  provider: z.string().describe("Coding harness, e.g. 'claude', 'antigravity', 'codex', 'kimi'."),
  model: z
    .string()
    .optional()
    .describe("Model/tier id for the harness. Omit to use the provider's default model."),
  effort: z
    .string()
    .optional()
    .describe(
      "Optional provider-native reasoning level (for example 'high' or 'xhigh'). Omit to preserve the provider/model default."
    ),
  // `class` is banned here, not merely unexpected. z.object is non-strict and
  // strips unknown keys, and a union takes the first arm that parses, so
  // without this a mixed `{ class, provider }` would parse as this arm with
  // `class` silently dropped — accepted as a plain tuple, the class ignored.
  // Making the key impossible forces such input onto the strict class arm,
  // which rejects it for the sibling field.
  class: z
    .never()
    .optional()
    .describe("Not allowed here: a model class reference must be the whole model_config value."),
});

/**
 * A reference to a runtime-managed named model class. Strict on purpose: a
 * class reference is the whole model_config value, so a stray sibling field
 * (`{ class, provider }`) is a mistake worth surfacing rather than dropping.
 */
const modelClassReferenceSchema = z.strictObject({
  class: z
    .string()
    .min(1)
    .describe(
      "Name of a runtime-managed model class, e.g. 'fast'. Resolves to that class's currently committed provider/model/effort pool at selection time; an unknown class is an error, never a fallback."
    ),
});

/**
 * A single provider/model/effort choice, an ordered pool of acceptable choices
 * tried earliest-available first, or a reference to a named model class that
 * expands to such a pool. A pool longer than one entry requires a portable
 * (ledger/tail/brief) actor — a native provider session can't move between
 * candidates.
 */
const modelConfigSchema = z.union([
  modelClassReferenceSchema,
  providerModelConfigSchema,
  z.array(providerModelConfigSchema).min(1),
]);

/** A class definition is always concrete; classes cannot refer to classes. */
const concreteModelConfigSchema = z.union([
  providerModelConfigSchema,
  z.array(providerModelConfigSchema).min(1),
]);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The agent-execution MCP server — the actor mesh's primitive (design B.4)
 * exposed as tools: spawn children, message any thread you hold a handle to,
 * introduce peers, read the actor directory, see your reports, and retire a child.
 *
 * **One server instance per actor**, with that actor's id (`selfId`) baked in, so
 * "who is acting" is the unspoofable endpoint identity, not a tool argument the
 * model fills in. The mesh routes by id (the id *is* the capability); this server
 * just attributes every call to its owner and enforces the ownership tree for the
 * one authority that matters — retirement.
 */
export function createAgentExecMcpServer(
  mesh: ActorMesh,
  selfId: string,
  /**
   * The configured actor's id. Used to route the configured actor's own
   * spawn/send through `rootControl` for attribution, and to confine the
   * availability hold tools to that actor (#539). It grants no authority on
   * its own (#549): every management tool below is gated by an active
   * capability.
   */
  rootId: string | undefined,
  wakeScheduler?: ActorWakeScheduler,
  options?: {
    onWrite?: () => void;
    /** Host-created immutable stamp for this endpoint's exact active run. */
    messageStamp?: () => MessageStamp;
    /** What this endpoint's exact active run launched on; `view_actor` shows it to its own actor. */
    currentRun?: () => Pick<ActiveRunContext, "provider" | "model" | "effort"> | undefined;
    /** Read an actor's stored brief without seeding one; a directory read never writes. */
    readBrief?: (actorId: string) => PortableBrief | null;
    rootControl?: RootControlService;
    /**
     * Runtime model-class store. The model-class tools mount only when this and
     * `validateModelClass` are wired AND the endpoint's actor holds
     * `model-admin` (#549).
     */
    modelClasses?: Pick<ModelClassRepository, "list" | "upsert" | "delete">;
    /** Config-aware concrete tuple validation at the management boundary. */
    validateModelClass?: (input: ConcreteModelConfigInput) => ProviderModelConfig[];
    /**
     * Durable provider/model availability holds (#539). The hold tools mount
     * only when this is wired AND the endpoint is the configured actor AND it
     * holds `model-admin`; no grant opens them to any other actor.
     */
    availabilityHolds?: Pick<AvailabilityHolds, "list" | "set" | "clear">;
    /**
     * Refuse a hold scope no run could meet: an unconfigured provider or a
     * model its catalog does not list. Throws with the operator-facing reason.
     */
    validateHoldScope?: (provider: string, models: readonly string[]) => void;
    /** List of connected followers available for remote placement. */
    getFollowers?: () => FollowerInfo[];
    /**
     * The mesh-wide Chat Room roster (#663). Its tools mount only when this is
     * wired AND the endpoint's actor holds `room-admin`.
     */
    chatRoom?: Pick<ChatRoomService, "participants" | "add" | "remove">;
    /**
     * The dashboard picker's voice catalog (#817). When wired, every actor gets
     * `get_voice`/`set_voice` for its own voice setting.
     */
    voices?: () => readonly SupportedVoice[];
  }
): McpServer {
  const server = createMcpServer({ name: AGENT_EXEC_MCP_NAME, version: "0.1.0" });

  const eventResourceInputSchema = {
    source: z
      .string()
      .optional()
      .describe(
        "Canonical URL-style reference string, e.g. github:owner/repo, github:owner/repo/issues/123, gchat:spaces/ABC, gchat:spaces/ABC/threads/DEF (one Chat thread), system:events."
      ),
    kind: z
      .enum([
        "github_org",
        "github_repo",
        "github_issue",
        "github_pr",
        "github_branch",
        "chat",
        "chat_space",
        "system",
      ])
      .optional()
      .describe("Legacy event source kind."),
    org: z.string().optional().describe("The organization name (required for github_org)."),
    repo: z
      .string()
      .optional()
      .describe(
        "The repository owner/name (required for github_repo, github_issue, github_pr, github_branch)."
      ),
    number: z
      .number()
      .optional()
      .describe("The issue/PR number (required for github_issue, github_pr)."),
    ref: z
      .string()
      .optional()
      .describe(
        "The fully qualified git ref, e.g. refs/heads/staging (required for github_branch)."
      ),
    space: z.string().optional().describe("The space name (required for chat_space)."),
  };

  const parseEventResource = (
    args: {
      source?: string;
      kind?:
        | "github_org"
        | "github_repo"
        | "github_issue"
        | "github_pr"
        | "github_branch"
        | "chat"
        | "chat_space"
        | "system";
      org?: string;
      repo?: string;
      number?: number;
      ref?: string;
      space?: string;
    },
    action = "subscription"
  ): EventResource => {
    if (args.source) {
      return normalizeEventResource(args.source);
    }
    const { kind, org, repo, number, ref, space } = args;
    if (!kind) {
      throw new Error(`source or kind is required for ${action}`);
    }
    if (kind === "chat") {
      return "gchat:spaces";
    }
    if (kind === "system") {
      return "system:events";
    }
    if (kind === "chat_space") {
      if (!space) throw new Error(`space is required for chat_space ${action}`);
      return `gchat:${space.startsWith("spaces/") ? space : `spaces/${space}`}`;
    }
    if (kind === "github_org") {
      if (!org) throw new Error(`org is required for github_org ${action}`);
      return `github:${org}`;
    }
    if (kind === "github_repo") {
      if (!repo) throw new Error(`repo is required for github_repo ${action}`);
      return `github:${repo}`;
    }
    if (kind === "github_branch") {
      if (!repo) throw new Error(`repo is required for github_branch ${action}`);
      if (!ref) throw new Error(`ref is required for github_branch ${action}`);
      return githubBranchReference(repo, ref);
    }
    if (!repo) throw new Error(`repo is required for ${kind} ${action}`);
    if (number === undefined) throw new Error(`number is required for ${kind} ${action}`);
    return `github:${repo}/${kind === "github_pr" ? "pulls" : "issues"}/${number}`;
  };

  server.registerTool(
    "spawn_actor",
    {
      title: "Spawn a worker actor",
      description:
        "Create a child actor that owns the given charter and runs in its own session and its own private working directory. Returns its thread_id. You become its parent and get a handle to it. Spawning does NOT start the actor — it is born idle and will not run until you `send_message` it; spawn and message are separate steps, so spawn now and message when there's work (e.g. spawn a reviewer up front, message it once a PR is ready). Use this to delegate focused or parallel work; the child reports back to you by message. Non-blocking — the child runs asynchronously. Put the FULL scope in the charter — which repo(s) to clone and work in, whether to cut one PR or several — the child clones whatever it needs into its working directory itself.",
      inputSchema: {
        charter: z
          .string()
          .describe(
            "What the new actor owns — its standing brief, authored by you. Include its full scope: the repo(s) to work in (it clones them itself), the deliverable, and whether it should open one PR or several."
          ),
        model_config: modelConfigSchema.describe(
          "Required. Provider/model/effort choice(s) for the child, in earliest-available order. A single object pins one choice; pick a different harness/tier than yourself when the work calls for it (e.g. a stronger model for review). An array declares a pool of acceptable choices, tried whichever is earliest-available first — requires a portable context_mode ('tail' or 'brief'), since a native provider session can't move between candidates. `{\"class\": \"<name>\"}` instead names a runtime-managed model class and expands to its currently committed pool (same portability rule). There is no default: choose the child's model deliberately, and a native spawn must declare exactly one entry."
        ),
        conversation_id: z
          .string()
          .optional()
          .describe(
            "Resume an existing provider conversation as the child's session instead of starting fresh. Must belong to the chosen provider's CLI (e.g. an agy conversation id for an 'antigravity' child). The child's charter rides on top of that conversation's accumulated context — use it to promote an existing conversation into an actor (e.g. a context-rich reviewer)."
          ),
        title: z
          .string()
          .optional()
          .describe(
            "A brief one-line description of what this actor is tasked with, shown under its name in the dashboard."
          ),
        context_mode: z
          .string()
          .optional()
          .describe(
            "Who owns the child's memory between runs. Omit (or 'native') for the default: the provider keeps the session and resumes it. 'tail' and 'brief' hand ownership to the mesh — the child is called FRESH every run with its own recent history injected into the prompt, so it survives provider quota exhaustion and can be re-mounted on a different harness. 'tail' is a raw window that never compacts. 'brief' instead injects a WHAT/HOW/DOMAIN brief that the child maintains itself, with every claim citing its source, plus its recent journal; nothing writes the brief for it, so it starts from the charter and grows only by the child's own cited edits. Incompatible with conversation_id."
          ),
        target: z
          .string()
          .optional()
          .describe(
            "Execution follower/instance to run this actor on (e.g. 'mac-mini'). Omit to execute locally on this machine."
          ),
      },
    },
    async ({ charter, model_config, conversation_id, title, context_mode, target }) => {
      try {
        const context = resolveContextSelection(context_mode);
        const { id, warnings } =
          selfId === rootId && options?.rootControl
            ? options.rootControl.spawnChildWithWarnings
              ? options.rootControl.spawnChildWithWarnings(
                  {
                    executionTarget: target,
                    charter,
                    modelConfig: model_config,
                    conversationId: conversation_id,
                    title,
                    context,
                  },
                  "root-llm"
                )
              : {
                  id: options.rootControl.spawnChild(
                    {
                      executionTarget: target,
                      charter,
                      modelConfig: model_config,
                      conversationId: conversation_id,
                      title,
                      context,
                    },
                    "root-llm"
                  ),
                  warnings: [],
                }
            : mesh.spawnWithWarnings({
                executionTarget: target,
                charter,
                parentId: selfId,
                modelConfig: model_config,
                conversationId: conversation_id,
                title,
                context,
              });
        return toolOk({
          thread_id: id,
          ...(warnings.length > 0 ? { model_config_warnings: warnings } : {}),
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "list_actors",
    {
      title: "List your actor directory",
      description:
        "List the actors you have been introduced to: your parent and the actors you hold handles to, including your children, each with its actor id, handle, status and a brief description from its own title or charter. Retired (archived) actors are left out unless you ask for them. Use `view_actor` for one actor's full metadata. Reading grants no authority.",
      inputSchema: {
        include_archived: z
          .boolean()
          .optional()
          .describe("Also list retired actors. Defaults to false."),
      },
    },
    async ({ include_archived }) => {
      try {
        return toolOk(
          mesh
            .listDirectory(selfId)
            .filter((record) => include_archived === true || record.status !== "retired")
            .map((record) => ({
              actor_id: record.id,
              handle: mesh.getActorHandle(record.id),
              description: describeActor(record),
              status: record.status,
            }))
        );
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "view_actor",
    {
      title: "View an actor's metadata",
      description:
        "Read one actor's id, handle, status, title, model and context configuration, charter and brief. Omit `actor_id` to view yourself, including the provider, model and effort your current run launched on (`current_run`). `model_config` and `context` are the actor's current configuration; a run already in flight keeps what it launched on, which only your own view reports. `pending` holds any staged replacement that applies at the actor's next run boundary. Any actor can be read by id. Reading grants no authority.",
      inputSchema: {
        actor_id: z
          .string()
          .optional()
          .describe("The actor's id, as `list_actors` reports it. Omit to view yourself."),
      },
    },
    async ({ actor_id }) => {
      try {
        const record = mesh.actors.get(actor_id ?? selfId);
        if (!record) return toolError(new Error(`unknown actor id: ${actor_id ?? selfId}`));
        const run = record.id === selfId ? options?.currentRun?.() : undefined;
        const brief = options?.readBrief?.(record.id) ?? null;
        const pending = {
          ...(record.desiredModelConfig !== undefined
            ? { model_config: record.desiredModelConfig }
            : {}),
          ...(record.desiredModelClass !== undefined
            ? { model_class: record.desiredModelClass }
            : {}),
          ...(record.desiredContextConfig !== undefined
            ? { context: record.desiredContextConfig }
            : {}),
        };
        return toolOk({
          actor_id: record.id,
          handle: mesh.getActorHandle(record.id),
          ...(record.title !== undefined ? { title: record.title } : {}),
          status: record.status,
          model_config: record.modelConfig ?? [],
          ...(record.modelClass !== undefined ? { model_class: record.modelClass } : {}),
          ...(record.modelClassError !== undefined
            ? { model_class_error: record.modelClassError }
            : {}),
          ...(run?.provider !== undefined
            ? { current_run: { provider: run.provider, model: run.model, effort: run.effort } }
            : {}),
          context: record.context ?? { type: "native" },
          ...(Object.keys(pending).length > 0 ? { pending } : {}),
          charter: record.charter,
          brief: brief
            ? { text: brief.text, generation: brief.generation, updated_at: brief.updatedAt }
            : null,
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "list_followers",
    {
      title: "List connected followers",
      description:
        "List all connected follower instances available for remote actor placement via spawn_actor target.",
      inputSchema: {},
    },
    async () => {
      const followers = (options?.getFollowers?.() ?? []).map((f) => ({
        id: f.id,
        platform: f.platform,
        pid: f.pid,
        actors: [...f.actors],
        lastSeen: f.lastSeen,
      }));
      return toolOk({ followers });
    }
  );

  server.registerTool(
    "send_message",
    {
      title: "Send a mesh message",
      description:
        "Send a message to a human or agent principal. Answer the explicit fromId in the message you are responding to; copy its sessionId when present. An agent receives the message in its inbox and wakes; a human receives it in dashboard chat, with voice rendered for a matching voice session. Delivery is asynchronous.",
      inputSchema: {
        thread_id: z.string().describe("The recipient principal id, or an agent handle you hold."),
        body: z.string().describe("The message."),
        session_id: z
          .string()
          .min(1)
          .optional()
          .describe("Conversation sessionId from the incoming message or voice handoff."),
        deliver_at: z
          .string()
          .optional()
          .describe(
            "Absolute ISO-8601 UTC timestamp to schedule future delivery. Self-sends must use this with >=60s delay. Omit for immediate delivery."
          ),
      },
    },
    async ({ thread_id, body, session_id, deliver_at }) => {
      try {
        if (mesh.principals?.getUser(selfId)) {
          return toolError(
            new Error("actor-facing send path structurally cannot claim human origin")
          );
        }
        if (selfId === rootId && options?.rootControl) {
          options.rootControl.sendMessage(
            thread_id,
            body,
            "root-llm",
            deliver_at,
            session_id,
            options.messageStamp?.()
          );
          options?.onWrite?.();
          return toolOk(deliver_at ? `scheduled for ${deliver_at}` : "sent");
        }
        const result = mesh.sendMessage(thread_id, body, selfId, session_id, deliver_at, {
          messageStamp: options?.messageStamp?.(),
        });
        if (!result.delivered) {
          if (!result.status) {
            return toolError(new Error(`unknown thread id: ${thread_id}`));
          }
          return toolError(
            new Error(`dropped — recipient ${thread_id} is not live (status: ${result.status})`)
          );
        }
        options?.onWrite?.();
        return toolOk(deliver_at ? `scheduled for ${deliver_at}` : "sent");
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "transfer_voice_session",
    {
      title: "Transfer the active voice session",
      description:
        "Transfer the caller's active leased voice session to an active actor whose handle the caller holds. The same session stays active; the recipient receives responsive handoff context and the dashboard reconnects to it. This tool is registered uniformly because the lease can begin after this server is constructed; it validates the live holder at invocation.",
      inputSchema: {
        target: z
          .string()
          .min(1)
          .describe(
            "Thread id or display handle from your held handles for the receiving actor; parent/root aliases are not transfer targets unless you hold that actor."
          ),
        handoff_note: z
          .string()
          .trim()
          .min(1)
          .max(MAX_VOICE_TRANSFER_NOTE_CHARS)
          .optional()
          .describe(
            "Optional bounded note for the receiving actor, alongside durable session context."
          ),
      },
    },
    async ({ target, handoff_note }) => {
      try {
        const result = mesh.transferVoiceSession(selfId, target, handoff_note);
        options?.onWrite?.();
        return toolOk({ target_thread_id: result.targetActorId });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "list_pending_messages",
    {
      title: "List pending scheduled messages",
      description:
        "List all pending messages scheduled for future delivery where you are the sender or the recipient. " +
        "Each carries the stable message_id you pass to cancel_scheduled_message.",
      inputSchema: {},
    },
    async () => {
      try {
        const pending = mesh.listPendingMessagesFor(selfId).map((message) => ({
          message_id: message.messageId,
          recipient: message.recipient,
          sender: message.sender,
          deliver_at: message.deliverAt,
          body: message.body.slice(0, 100) + (message.body.length > 100 ? "..." : ""),
        }));
        return toolOk(pending);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "cancel_scheduled_message",
    {
      title: "Cancel a pending scheduled message",
      description:
        "Cancel a message scheduled for future delivery, before it is delivered. You may cancel a " +
        "message you sent or are receiving, or one involving a descendant of yours. Retirement " +
        "refuses while any scheduled message touches the subtree you're retiring, so this is how " +
        "you clear those blockers — cancel each one, and send a replacement (send_message with " +
        "deliver_at) for whatever still needs to happen. Your decision is recorded against the " +
        "cancelled message.",
      inputSchema: {
        message_id: z
          .string()
          .describe("The stable message id from list_pending_messages or a retirement refusal."),
        reason: z
          .string()
          .optional()
          .describe("Why it no longer applies — kept with the cancellation record."),
      },
    },
    async ({ message_id, reason }) => {
      try {
        const cancelled = mesh.cancelScheduledMessage(message_id, selfId, reason);
        options?.onWrite?.();
        return toolOk({
          cancelled: cancelled.messageId,
          sender: cancelled.fromId,
          recipient: cancelled.toId,
          deliver_at: cancelled.deliverAt,
        });
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "introduce",
    {
      title: "Introduce one thread to another",
      description:
        "Give `holder_thread_id` a handle to `target_thread_id` so it can message it directly (e.g. let a coder reach a reviewer). You must already hold handles to both; your parent and root addresses are not handles. The holder is not notified: `list_actors` shows it the target, described by its own title or its charter's first line, so message the holder if it needs to act on the introduction.",
      inputSchema: {
        holder_thread_id: z.string().describe("The actor that should gain the new handle."),
        target_thread_id: z.string().describe("The actor the handle points at."),
      },
    },
    async ({ holder_thread_id, target_thread_id }) => {
      try {
        const holder = mesh.actors.get(holder_thread_id);
        if (!holder) {
          return toolError(new Error(`unknown thread id: ${holder_thread_id}`));
        }
        const target = mesh.actors.get(target_thread_id);
        if (!target) {
          return toolError(new Error(`unknown thread id: ${target_thread_id}`));
        }
        // Holding handles to both actors is sufficient authority to introduce
        // them, whatever each handle's origin (#814).
        const held = new Map((mesh.actors.get(selfId)?.handles ?? []).map((h) => [h.id, h]));
        for (const actor of [holder, target]) {
          if (!held.has(actor.id)) {
            return toolError(new Error(`you do not hold a handle to ${actor.id}`));
          }
        }
        // The holder gets no more than the caller has: a target the caller
        // knows only from a delivered message stays message-origin, so it
        // cannot carry voice transfer, and never downgrades a handle the
        // holder already has.
        const origin = held.get(target.id)?.origin;
        if (origin === "message" && holder.handles?.some((h) => h.id === target.id)) {
          return toolOk("introduced");
        }
        mesh.grantHandle(holder.id, { id: target.id, ...(origin ? { origin } : {}) });
        return toolOk("introduced");
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "list_threads",
    {
      title: "List your direct reports",
      description:
        "List the child threads you've spawned, with their charter summary, status, handle, declared model pool, context portability, and " +
        "whether each one has a run in flight right now — your org chart for deciding what " +
        "to follow up on, inspect, or retire. Supply `handle` to resolve a specific direct child. A child whose run_state is 'running' or 'queued' is " +
        "mid-work: retiring it would abandon that run, and the attempt will be refused.",
      inputSchema: {
        handle: z
          .string()
          .optional()
          .describe(
            "Optional direct-child handle to resolve. When provided, returns only the matching direct report, or fails if the handle is unknown or ambiguous."
          ),
      },
    },
    async ({ handle }) => {
      try {
        let childRecords = mesh.list().filter((r) => r.parentId === selfId);
        if (handle !== undefined) {
          childRecords = [mesh.resolveDirectChildHandle(selfId, handle)];
        }

        const runStates = mesh.listChildRunStates(selfId);
        const children = childRecords.map((r) => {
          const runState = runStates.get(r.id) ?? "idle";
          const selection = runState === "queued" ? mesh.getSelection(r.id) : undefined;
          return {
            thread_id: r.id,
            handle: mesh.getActorHandle(r.id),
            charter: summarizeCharter(r.charter),
            status: r.status,
            run_state: runState,
            model_config: r.modelConfig ?? [],
            ...(r.desiredModelConfig !== undefined
              ? { desired_model_config: r.desiredModelConfig }
              : {}),
            context: r.context ?? { type: "native" },
            ...(selection
              ? {
                  selected_provider: selection.provider,
                  selected_lane: selection.lane,
                  selected_model: selection.model,
                  selected_effort: selection.effort,
                  eligible_at: selection.eligibleAt,
                }
              : {}),
          };
        });
        return toolOk(children);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // The one ancestry seam for acting on another actor's record (#1284):
  // retire, re-charter and reparent all require a strict descendant. Ancestry
  // includes the caller itself and resolves the legacy root alias, so self is
  // excluded by resolved id. The one exception is set_thread_charter, where a
  // parentless actor — with no ancestor to steward it — may write its own
  // charter (#1287); nothing else lets an actor act on its own record.
  const isSelf = (targetId: string) =>
    mesh.resolveActorId(targetId) === mesh.resolveActorId(selfId);
  const isStrictDescendant = (targetId: string) =>
    !isSelf(targetId) && mesh.isAncestorOf(selfId, targetId);
  // Read at call time, so a detach or reattach takes effect on the next write.
  const isParentless = () => mesh.actors.get(mesh.resolveActorId(selfId))?.parentId === null;

  server.registerTool(
    "retire_thread",
    {
      title: "Retire a thread",
      description:
        "Mark a thread (and its whole subtree) done and stop it. You may only retire your " +
        "own descendants — completion is the parent's judgment. Refused while that subtree " +
        "has a run in flight: retiring mid-run abandons the provider call and destroys that " +
        "run's work. A queued run can be cancelled and retired by passing force: true. " +
        "Check run_state in list_threads, or wait for the thread's run to end. " +
        "Also refused while the subtree still owns a live obligation, has a scheduled " +
        "message pending in either direction, or holds a live event subscription; the " +
        "refusal names each one, and nothing is retired until you have reassigned or finished " +
        "those obligations, cancelled (cancel_scheduled_message) or re-sent those messages, " +
        "and disposed of those event subscriptions — an ownership is delegated onward by its " +
        "holder (delegate_event_source, its parent included) or reclaimed by the owner above it " +
        "(reclaim_event_source); a direct subscription is dropped by its holder " +
        "(unsubscribe_event_source) or by you as its ancestor (unsubscribe_event_source with " +
        "thread_id set to the holder).",
      inputSchema: {
        thread_id: z.string().describe("The descendant thread to retire."),
        force: z
          .boolean()
          .optional()
          .describe(
            "Retire even if the thread or a descendant has a queued run (cancelling the queued run). " +
              "Still refused if any thread in the subtree has an active run in flight, and it does " +
              "not bypass the obligation/message/subscription refusal above — that work is disposed of by name, " +
              "never overridden by a flag."
          ),
      },
    },
    async ({ thread_id, force }) => {
      try {
        if (!mesh.actors.get(thread_id)) {
          return toolError(new Error(`unknown thread id: ${thread_id}`));
        }
        if (!isStrictDescendant(thread_id)) {
          return toolError(new Error("you can only retire your own descendant threads"));
        }
        mesh.retire(thread_id, { forceQueued: force });
        return toolOk("retired");
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "release_selection_lock",
    {
      title: "Release inbox selection lock for a child thread",
      description:
        "Release the selection lock on exhausted inbox entries for a child thread after " +
        "investigating why recovery exhausted. This marks the exhausted entries handled " +
        "and appends fresh replacement entries so the work returns to ordinary unhandled " +
        "work for the child. Available only to the child's parent, and scoped exclusively " +
        "to unhandled entries that exhausted bounded recovery.",
      inputSchema: {
        thread_id: z
          .string()
          .min(1)
          .describe("The child thread whose exhausted inbox entries are being released."),
        entry_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .describe("The exhausted inbox entry IDs to release."),
        note: z
          .string()
          .trim()
          .min(1, {
            error:
              "note cannot be empty — explain why these inbox items are being released for re-handling.",
          })
          .max(2_000)
          .describe("An explanation of why this inbox item is being released for re-handling."),
      },
    },
    async ({ thread_id, entry_ids, note }) => {
      try {
        const result = await mesh.releaseChildInboxSelectionLock(
          selfId,
          thread_id,
          entry_ids,
          note
        );
        options?.onWrite?.();
        return toolOk(result);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "mark_exhausted_inbox_handled",
    {
      title: "Mark exhausted child inbox entries handled",
      description:
        "Mark exhausted inbox entries handled on behalf of a child thread with an audit note, " +
        "after investigating and confirming the work was in fact dealt with. Available only to " +
        "the child's parent, and scoped exclusively to entries that exhausted bounded recovery.",
      inputSchema: {
        thread_id: z
          .string()
          .min(1)
          .describe("The child thread whose exhausted inbox entries are being marked handled."),
        entry_ids: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .describe("The exhausted inbox entry IDs to mark handled."),
        note: z
          .string()
          .trim()
          .min(1, {
            error:
              "note cannot be empty — explain how this inbox item was handled or why no action was needed.",
          })
          .max(2_000)
          .describe(
            "An explanation of how this inbox item was handled or why no action was needed."
          ),
      },
    },
    async ({ thread_id, entry_ids, note }) => {
      try {
        const result = await mesh.markChildInboxHandled(selfId, thread_id, entry_ids, note);
        options?.onWrite?.();
        return toolOk(result);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "delegate_event_source",
    {
      title: "Delegate event source to an actor",
      description:
        "Delegate an event source you currently own to any actor you hold a handle to. Effective ownership is resolved with live obligation claims taking precedence over stored subscriptions, which fall back to most-specific-live-subscriber-wins with parent bubbling. A Google Chat space owner may delegate one thread (source 'gchat:spaces/S/threads/T'): that thread's messages then route to the holder, while the space's other threads and new top-level messages stay with the space owner, and the space's direct subscribers still receive all of them. Delegating routes events only; it grants no Chat write (see grant_capability).",
      inputSchema: {
        child_thread_id: z.string().describe("The actor thread id to receive events."),
        ...eventResourceInputSchema,
      },
    },
    async ({ child_thread_id, source, kind, org, repo, number, ref, space }) => {
      try {
        const resource = parseEventResource(
          { source, kind, org, repo, number, ref, space },
          "delegation"
        );
        mesh.delegateEventSource(resource, child_thread_id, selfId);
        return toolOk(`delegated ${resourceKey(resource)} to ${child_thread_id}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "reclaim_event_source",
    {
      title: "Reclaim delegated event source",
      description:
        "Reclaim an exact delegated event source back to yourself when you would be its effective owner after that exact delegation is removed, or when you delegated it and no owner of an underlying source remains (a delegated root source). Live obligation claims take precedence over stored subscriptions.",
      inputSchema: eventResourceInputSchema,
    },
    async ({ source, kind, org, repo, number, ref, space }) => {
      try {
        const resource = parseEventResource(
          { source, kind, org, repo, number, ref, space },
          "reclaim"
        );
        mesh.reclaimEventSource(resource, selfId);
        return toolOk(`reclaimed ${resourceKey(resource)}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // ── Event-source configuration (#692) ── Each consumer owns the versioned
  // keys it understands on its active exact ownership rows. A routing claim
  // never exposes or mutates another row's opaque configuration.
  server.registerTool(
    "list_event_sources",
    {
      title: "List your event sources",
      description:
        "List your active exact event-source ownership rows and their stored configuration objects. Every listed row accepts set_event_source_config. A null config means that row has no explicit configuration; live obligation routing claims and sources implied by the operator's configured event sources are not configuration rows.",
      inputSchema: {},
    },
    async () => {
      try {
        return toolOk(mesh.listEventSources(selfId));
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "set_event_source_config",
    {
      title: "Set an event source's configuration",
      description:
        "Replace the configuration object on an event source whose active exact ownership row is yours, or pass null to clear it. Configuration does not materialize a source or change routing: use exact-source delegation or reclaim to establish the row first. A live obligation claim does not grant access to another row's configuration. Consumer-specific keys apply from the next event; Google Chat and Slack wake modes use { version: 1, chatWakeMode: 'mentions' | 'all' } on an exact gchat:spaces/<id> or slack:channels/<id> source (it filters delivered events; it cannot add Slack scopes, membership, or subscriptions), check-suite completion delivery uses { version: 1, checkSuiteCompletionMode: 'failures-only' | 'all-outcomes' }, and null restores built-in defaults.",
      inputSchema: {
        ...eventResourceInputSchema,
        config: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("The complete versioned configuration object, or null to clear it."),
      },
    },
    async ({ source, kind, org, repo, number, ref, space, config }) => {
      try {
        const resource = parseEventResource(
          { source, kind, org, repo, number, ref, space },
          "configuration"
        );
        return toolOk(mesh.setEventSourceConfig(resource, config, selfId));
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // ── Direct subscriptions ── Distinct from delegation above: subscribing takes
  // no ownership, competes with nobody, and only ever adds the CALLER. An actor
  // may put itself on a source's direct-delivery list without displacing whoever
  // owns it, which is the whole point — several actors watching one repo was
  // previously only expressible by handing ownership around.
  //
  // Self-only by construction (`selfId`, not an argument): a subscription is a
  // claim on your own attention, and letting one actor subscribe another would
  // be a way to push work sideways without a handle or a grant.
  server.registerTool(
    "subscribe_event_source",
    {
      title: "Subscribe yourself to an event source",
      description:
        "Receive events from an event source directly, without owning it. Unlike delegation this takes no ownership away from anyone, many actors may subscribe to one source, and subscribed events never bubble to your parent — you get the source's own events and nothing else. The source must be within this instance's configured event sources.",
      inputSchema: eventResourceInputSchema,
    },
    async ({ source, kind, org, repo, number, ref, space }) => {
      try {
        const resource = parseEventResource(
          { source, kind, org, repo, number, ref, space },
          "subscription"
        );
        mesh.addEventSourceSubscriber(resource, selfId, selfId);
        return toolOk(`subscribed to ${resourceKey(resource)}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // Removal is wider than addition: you may drop your own subscription or a
  // descendant's (by naming it in `thread_id`), never a peer's or an
  // ancestor's. The asymmetry is deliberate. Subscribing another actor would
  // push work sideways; unsubscribing a descendant only ever removes work
  // from a subtree you already own — and it is the one explicit disposition
  // that clears a [subscription] retirement blocker (#540) when the holder is
  // wedged and cannot clear it itself.
  server.registerTool(
    "unsubscribe_event_source",
    {
      title: "Unsubscribe yourself or a descendant from an event source",
      description:
        "Stop receiving direct events from an event source you subscribed to. Does not affect ownership: a source you own keeps delivering to you. " +
        "Pass thread_id to drop a descendant's direct subscription instead of your own — the explicit parent-side disposition for a [subscription] retirement blocker whose holder will not clear it. " +
        "Refused for any thread that is not your descendant.",
      inputSchema: {
        ...eventResourceInputSchema,
        thread_id: z
          .string()
          .optional()
          .describe(
            "A descendant thread whose direct subscription to drop. Omit to unsubscribe yourself."
          ),
      },
    },
    async ({ source, kind, org, repo, number, ref, space, thread_id }) => {
      try {
        const resource = parseEventResource(
          { source, kind, org, repo, number, ref, space },
          "subscription"
        );
        const holder = thread_id ?? selfId;
        if (holder !== selfId) {
          if (!mesh.actors.get(holder)) {
            return toolError(new Error(`unknown thread id: ${holder}`));
          }
          if (!mesh.isAncestorOf(selfId, holder)) {
            return toolError(
              new Error("you can only unsubscribe yourself or your own descendant threads")
            );
          }
        }
        mesh.removeEventSourceSubscriber(resource, holder, selfId);
        return toolOk(
          holder === selfId
            ? `unsubscribed from ${resourceKey(resource)}`
            : `unsubscribed ${holder} from ${resourceKey(resource)}`
        );
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // ── Capability grants (ISSUE_NUM phase 1a, generalized for secret grants in
  // #542) ── Registered on EVERY endpoint: a capability-admin actor can grant
  // most grantable capabilities within its subtree, while an authenticated
  // operator alone provisions the separately guarded obligations-admin binding;
  // a non-root actor can grant/revoke
  // capabilities in the parent-grantable allow-list (exactly the
  // PARENT_GRANTABLE_CAPABILITIES secret names — 'secret:gemini-api-key' and
  // 'secret:mistral-api-key'; any other 'secret:<filename>' needs a
  // `capability-admin` holder) to/from its DIRECT children. Authorization is
  // enforced in the mesh (grantCapability/revokeCapability take the grantor into
  // account), with the caller's identity baked into this endpoint — so a grantee
  // still cannot re-grant sideways or upward, and non-secret capabilities need
  // a `capability-admin` holder (#549).
  server.registerTool(
    "grant_capability",
    {
      title: "Grant a capability to an actor",
      description:
        "Grant an allow-listed capability to a specific actor by its thread id. A 'capability-admin' holder may grant any grantable capability within its own subtree (e.g. 'understanding-write', or 'obligation-responsive', which lets the grantee start responsive obligation branches only on obligations it may already manage); without 'capability-admin' you may grant only the parent-grantable secrets ('secret:gemini-api-key' and 'secret:mistral-api-key'; any other 'secret:<filename>' needs a 'capability-admin' holder) and only to your DIRECT children. Exception: a holder of whole-space 'chat-write:spaces/S', or of 'chat-write:*', may grant one thread of that space, 'chat-write:spaces/S/threads/T', to any actor, with no 'capability-admin' or ancestry; its grantee may reply only within that thread (no top-level posts, sibling threads, or reactions outside it) and cannot re-grant it. Revoking that grant still needs the ordinary authority above. Granted secret files become readable inside the grantee's sandbox at their well-known $RUSA_HOME/secrets paths (e.g. $RUSA_HOME/secrets/mistral-api-key); secret grants do not export environment variables (for tools expecting an env var, pass it per-command: MISTRAL_API_KEY=\"$(cat \"$RUSA_HOME/secrets/mistral-api-key\")\" ...). Idempotent. Takes effect on a live grantee's next run, or when a retired grantee is next revived; 'obligation-responsive' is instead checked on every obligation tool call, so it takes effect immediately, even in an open session. Rejected if the capability isn't grantable, fails containment checks, or you lack authority over the grantee.",
      inputSchema: {
        actor_id: z.string().describe("The grantee actor's thread id."),
        capability: z
          .string()
          .describe("The grantable capability name, e.g. 'secret:mistral-api-key'."),
      },
    },
    async ({ actor_id, capability }) => {
      try {
        await mesh.grantCapability(actor_id, capability, selfId);
        return toolOk(`granted ${capability} to ${actor_id}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "revoke_capability",
    {
      title: "Revoke a capability from an actor",
      description:
        "Revoke a previously-granted capability from an actor by its thread id. A 'capability-admin' holder may revoke any grant within its own subtree; without 'capability-admin' you may revoke only the parent-grantable secrets ('secret:gemini-api-key' and 'secret:mistral-api-key') and only from your DIRECT children. A thread grant ('chat-write:spaces/S/threads/T') follows these same rules: holding its space does not authorize revoking it. No-op if the grant isn't active. Takes effect on the actor's next run/(re)construction; 'obligation-responsive' is instead checked on every obligation tool call, so its revocation takes effect immediately, even in an open session.",
      inputSchema: {
        actor_id: z.string().describe("The actor's thread id to revoke from."),
        capability: z.string().describe("The capability to revoke."),
      },
    },
    async ({ actor_id, capability }) => {
      try {
        await mesh.revokeCapability(actor_id, capability, selfId);
        return toolOk(`revoked ${capability} from ${actor_id}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "set_actor_model",
    {
      title: "Update an actor's declared model pool in-place",
      description:
        "Replace an existing actor's declared provider/model/effort pool in-place in the actor repository without service restart — " +
        "a full replacement of the pool, not a per-field patch. " +
        "Allowed for the actor's parent, or root for any actor including itself. If a run is in flight, it finishes on its current pool and the change applies and persists when that run ends; an idle or queued actor has the change applied and persisted immediately, and queued work is re-admitted against the new pool. " +
        "A pool of more than one entry, or a change of provider, is only permitted for portable (ledger/tail/brief) actors. " +
        "Preserves the actor's accumulated context and session history.",
      inputSchema: {
        actor_id: z.string().describe("The actor's thread id (or direct child handle) to update."),
        model_config: modelConfigSchema.describe(
          'The full replacement provider/model/effort choice(s), in earliest-available order — replaces the entire current pool. `{"class": "<name>"}` names a runtime-managed model class and expands to its currently committed pool. A class reference always replaces the whole pool, so it cannot be used for an effort-only or model-only partial update.'
        ),
      },
    },
    async ({ actor_id, model_config }) => {
      try {
        let targetId = actor_id;
        try {
          const outcome = mesh.setActorModel(targetId, model_config, selfId);
          return toolOk(
            outcome === "staged"
              ? `staged modelConfig update for ${targetId}; applies when its current run ends`
              : `applied modelConfig update for ${targetId}`
          );
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.startsWith("Cannot set model on unknown thread")
          ) {
            if (!UUID_REGEX.test(actor_id)) {
              const child = mesh.resolveDirectChildHandle(selfId, actor_id);
              targetId = child.id;
              const outcome = mesh.setActorModel(targetId, model_config, selfId);
              return toolOk(
                outcome === "staged"
                  ? `staged modelConfig update for ${targetId}; applies when its current run ends`
                  : `applied modelConfig update for ${targetId}`
              );
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "set_actor_context",
    {
      title: "Update an actor's context mode in-place",
      description:
        "Replace an existing actor's context mode in-place in the actor repository without service restart. " +
        "Allowed for an ancestor of the target, or subtree admin. The configured root may change its own mode; other actors cannot change their own mode or the root's mode. Retired actors are refused. " +
        "If a run is in flight, it finishes on its current mode and the change applies and persists when that run ends; an idle or queued actor has the change applied and persisted immediately. " +
        "Switching to native requires the actor to hold exactly one declared model entry and no class reference. " +
        "Portable modes (tail, brief) preserve accumulated portable state; native-to-portable resumes retained brief when present, starts empty only when no portable state exists, and never imports provider-session content; portable-to-native starts a fresh provider session while retaining portable state in the store.",
      inputSchema: {
        actor_id: z.string().describe("The actor's thread id (or direct child handle) to update."),
        context_mode: z
          .string()
          .describe("The context mode to assign: one of 'native', 'tail', 'brief'."),
        // Declared only so a stale caller's argument reaches the named refusal in
        // resolveContextSelection; undeclared, zod would strip it silently (#1266).
        compaction_model: z
          .string()
          .optional()
          .describe("No longer supported; portable ledger mode has been retired."),
      },
    },
    async ({ actor_id, context_mode, compaction_model }) => {
      try {
        let targetId = mesh.resolveActorId(actor_id);
        const executeUpdate = (tid: string) => {
          const targetRecord = mesh.actors.get(tid);
          const oldMode =
            targetRecord?.context?.type === "portable" ? targetRecord.context.mode : "native";
          const outcome = mesh.setActorContext(tid, context_mode, selfId, {
            compactionModel: compaction_model,
          });
          const resolved = resolveContextSelection(context_mode, {
            compactionModel: compaction_model,
          });
          const newMode = resolved?.type === "portable" ? resolved.mode : "native";

          let carryoverDetail = "";
          if (oldMode === "native" && newMode !== "native") {
            carryoverDetail =
              "resumes retained brief when present, starts empty only when no portable state exists, and never imports provider-session content";
          } else if (oldMode !== "native" && newMode === "native") {
            carryoverDetail =
              "starts a fresh native provider session; retained portable state is preserved in the store";
          } else {
            carryoverDetail = "preserves retained portable state (ledger items and brief)";
          }

          return toolOk(
            outcome === "staged"
              ? `staged context mode update for ${tid} (${oldMode} -> ${newMode}); applies when its current run ends; ${carryoverDetail}`
              : `applied context mode update for ${tid} (${oldMode} -> ${newMode}); ${carryoverDetail}`
          );
        };

        try {
          return executeUpdate(targetId);
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.startsWith("Cannot set context mode on unknown thread")
          ) {
            if (!UUID_REGEX.test(actor_id)) {
              const child = mesh.resolveDirectChildHandle(selfId, actor_id);
              targetId = child.id;
              return executeUpdate(targetId);
            }
            throw err;
          }
          throw err;
        }
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // ── Administrative management tools (#549) ── Gated two ways (defense in
  // depth, like the grant-gated `update` tool): each group is registered ONLY
  // when the endpoint's actor holds the named administrative capability as an
  // active grant at session start, AND each handler re-checks the grant live so
  // a revocation fails closed on an already-open session. Topology (a null
  // parent, the configured root id) plays no part: a capable opaque-id
  // actor gets exactly the same tools, and an ungranted parentless actor gets
  // none. Every tool below that touches actors is further confined to the
  // caller's own subtree (self included): a write naming a target actor is
  // refused outside it, and an inspection read returns only the rows whose
  // actor lies inside it — the same scoping the mesh applies to grants,
  // experiments and model changes, so delegating a capability down a tree
  // never widens what its holder can see. The model-class registry and the
  // Chat Room roster have no subtree to scope to; that is why `model-admin` and
  // `room-admin` are host-global and never granted through the mesh (see
  // HOST_GLOBAL_CAPABILITIES).
  const holds = (capability: string) => mesh.hasActiveCapability(selfId, capability);
  const assertCapability = (capability: string) =>
    holds(capability)
      ? null
      : toolError(new Error(`${selfId} no longer holds ${capability}; refusing this tool`));
  const inSubtree = (targetId: string) => mesh.isAncestorOf(selfId, targetId);
  const assertInSubtree = (capability: string, targetId: string, verb: string) => {
    if (!inSubtree(targetId)) {
      throw new Error(
        `${selfId} may only ${verb} actors in its own subtree (cannot ${verb} ${targetId}; ${capability} is subtree-scoped)`
      );
    }
  };
  // A wake target is a thread id or a suffixed slot (`<thread id>:<slot>`);
  // the thread id in front of the first colon is the actor being scoped.
  const wakeThreadId = (actorId: string) => actorId.split(":")[0] ?? actorId;

  if (holds(MODEL_ADMIN_CAPABILITY)) {
    // Definitions are operational policy held by `model-admin`. The store is
    // intentionally optional in test/minimal server construction; production
    // wires it on every endpoint and the grant decides who sees the tools.
    const assertModelAdmin = () => assertCapability(MODEL_ADMIN_CAPABILITY);
    if (options?.modelClasses && options.validateModelClass) {
      const modelClasses = options.modelClasses;
      const validateModelClass = options.validateModelClass;
      const assertClassName = (name: string): string => {
        const normalized = name.trim();
        if (!normalized) throw new Error("model class name is required");
        if (normalized !== name) {
          throw new Error("model class name must not have leading or trailing whitespace");
        }
        return normalized;
      };

      server.registerTool(
        "list_model_classes",
        {
          title: "List runtime model classes (model-admin)",
          description:
            "List every model class currently committed in mesh.db. This is the live authority used by spawn_actor and set_actor_model. Requires the model-admin capability.",
          inputSchema: {},
        },
        async () => {
          const denied = assertModelAdmin();
          if (denied) return denied;
          try {
            return toolOk(
              modelClasses.list().map((entry) => ({
                name: entry.name,
                model_config: entry.modelConfig,
                created_at: entry.createdAt,
                updated_at: entry.updatedAt,
              }))
            );
          } catch (err) {
            return toolError(err);
          }
        }
      );

      server.registerTool(
        "set_model_class",
        {
          title: "Create or replace a runtime model class (model-admin)",
          description:
            "Create a model class or replace its entire ordered concrete pool. The change is committed to mesh.db and affects the next spawn_actor or set_actor_model class reference immediately, without restart. Actors bound to this class by reference follow the new definition: dashboard and API reads show it at once, and each actor picks it up on its next run, while an already-launched run keeps the tuple it started on. Actors holding an explicit concrete pool are unaffected. A class definition cannot reference another class. Requires the model-admin capability.",
          inputSchema: {
            name: z.string().min(1).describe("Exact stable class name, e.g. 'review'."),
            model_config: concreteModelConfigSchema.describe(
              "One concrete provider/model/effort tuple or an ordered concrete pool. A class reference is not allowed here."
            ),
          },
        },
        async ({ name, model_config }) => {
          const denied = assertModelAdmin();
          if (denied) return denied;
          try {
            const className = assertClassName(name);
            const validated = validateModelClass(model_config as ConcreteModelConfigInput);
            modelClasses.upsert(className, validated, new Date().toISOString());
            mesh.recordEvent({
              kind: "root_control_action",
              actorId: selfId,
              detail: `${MODEL_ADMIN_CAPABILITY} set_model_class`,
              payload: JSON.stringify({ name: className, entries: validated.length }),
            });
            options.onWrite?.();
            return toolOk(`set runtime model class ${className}`);
          } catch (err) {
            return toolError(err);
          }
        }
      );

      server.registerTool(
        "delete_model_class",
        {
          title: "Delete a runtime model class (model-admin)",
          description:
            "Delete a model class from mesh.db. Refuses deletion while any live actor is still bound to this class by reference — including a set_actor_model rebind staged for that actor's next run boundary — and names those actors so the caller rebinds them first (set_actor_model with an explicit pool or another class). A rebind that is only staged still counts as a reference until it reaches that actor's run boundary, so an actor you just rebound may still be named. Retired actors do not prevent deletion, and actors holding an explicit concrete pool are unaffected. Deleting a class nothing references stays a plain delete. Requires the model-admin capability.",
          inputSchema: {
            name: z.string().min(1).describe("Exact class name to delete."),
          },
        },
        async ({ name }) => {
          const denied = assertModelAdmin();
          if (denied) return denied;
          try {
            const className = assertClassName(name);
            // The whole reference guard lives here rather than in
            // `ModelClassRepository.delete`, because only here is it complete:
            // a binding has a committed half in `model_config` and a staged
            // half — a `set_actor_model` that has not reached its run boundary
            // — that lives in process memory and is in no table.
            //
            // The two halves are read asymmetrically on purpose. A staged
            // arrival counts as a reference; a staged departure does not clear
            // one. An actor bound to this class with a rebind staged still
            // blocks the delete, because the staged overlay is discardable: if
            // the instance restarts before the run boundary the rebind
            // evaporates and the committed binding is still there. Refusing on
            // the committed state and only ever adding to it from the staged
            // state is therefore fail-safe in both directions. The operator
            // consequence is that a staged rebind must be applied, not just
            // staged, before its class can be deleted.
            //
            // Sorted by id so the message is stable: `mesh.list()` is ordered
            // by `created_at, id`, which is spawn order, and spawn order is
            // not something a caller reading an error can predict.
            const liveReferencing = mesh
              .list()
              .filter(
                (actor) =>
                  actor.status === "active" &&
                  (actor.modelClass === className || actor.desiredModelClass === className)
              )
              .map((actor) => actor.id)
              .sort();
            if (liveReferencing.length > 0) {
              return toolError(new ModelClassInUseError(className, liveReferencing));
            }
            const deleted = modelClasses.delete(className);
            if (deleted) {
              mesh.recordEvent({
                kind: "root_control_action",
                actorId: selfId,
                detail: `${MODEL_ADMIN_CAPABILITY} delete_model_class`,
                payload: JSON.stringify({ name: className }),
              });
              options.onWrite?.();
            }
            return toolOk({ name: className, deleted });
          } catch (err) {
            return toolError(err);
          }
        }
      );
    }
  }

  // ── Availability holds (#539) ── Readiness, not applicability: a hold takes
  // a provider lane, or some of its models, out of selection without editing
  // any pool, so it is host-global model policy like the class registry. The
  // operator ruled these tools root-only: they mount for the configured actor
  // alone, which must also hold `model-admin`, so no grant to any other actor
  // (model-admin included) can open them.
  if (selfId === rootId && holds(MODEL_ADMIN_CAPABILITY) && options?.availabilityHolds) {
    const availabilityHolds = options.availabilityHolds;
    const validateHoldScope = options.validateHoldScope;
    const assertModelAdmin = () => assertCapability(MODEL_ADMIN_CAPABILITY);
    const holdView = (hold: AvailabilityHold) => ({
      provider: hold.provider,
      model: hold.model ?? null,
      origin: hold.origin,
      expiry: hold.expiry ?? null,
      reason: hold.reason,
      created_by: hold.createdBy,
      created_at: hold.createdAt,
    });
    const scopeInput = {
      provider: z
        .string()
        .min(1)
        .describe("Provider lane, e.g. 'kimi' or 'codex' (case-insensitive; 'agy' = antigravity)."),
      models: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe(
          "Model slugs on that provider. Omit to cover the whole provider; each listed model is its own hold."
        ),
    };

    server.registerTool(
      "list_availability_holds",
      {
        title: "List active availability holds (root only)",
        description:
          "List the provider/model availability holds active right now. A row with model null holds the whole provider; expiry null means it lasts until cleared. `origin` is who instituted the hold: `mesh` rows were placed through these tools, `chat` rows through chat /halt; chat /resume releases only `chat` rows, so a listed `mesh` hold survives it. Expired holds are not listed. Only the configured actor, holding model-admin, has this tool.",
        inputSchema: {},
      },
      async () => {
        const denied = assertModelAdmin();
        if (denied) return denied;
        try {
          return toolOk(availabilityHolds.list().map(holdView));
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "set_availability_hold",
      {
        title: "Hold a provider or model out of selection (root only)",
        description:
          "Take a provider lane, or listed models on it, out of model selection without editing any model pool. Selection skips held entries before quota pacing and never falls back to one: an actor whose only unheld entry is paced waits for it. Setting the same scope again replaces its expiry and reason. A scope may also be held through chat /halt at the same time in an independent row; chat /resume releases only the chat row, never this one. Queued starts already reserved on a newly held entry are cancelled and replay when the hold is cleared or expires. Holds persist in mesh.db across restarts. Only the configured actor, holding model-admin, has this tool.",
        inputSchema: {
          ...scopeInput,
          expiry: z
            .string()
            .optional()
            .describe(
              "ISO-8601 timestamp, in the future, when the hold lapses. Omit to hold until cleared."
            ),
          reason: z.string().optional().describe("Why the entry is unavailable, for operators."),
        },
      },
      async ({ provider, models, expiry, reason }) => {
        const denied = assertModelAdmin();
        if (denied) return denied;
        try {
          validateHoldScope?.(provider, models ?? []);
          const stored = availabilityHolds.set({
            provider,
            origin: "mesh",
            models,
            expiry,
            reason,
            createdBy: selfId,
          });
          mesh.recordEvent({
            kind: "root_control_action",
            actorId: selfId,
            detail: `${MODEL_ADMIN_CAPABILITY} set_availability_hold`,
            payload: JSON.stringify(stored.map(holdView)),
          });
          return toolOk(stored.map(holdView));
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "clear_availability_hold",
      {
        title: "Clear availability holds (root only)",
        description:
          "Clear holds on a provider, whichever origin placed them — chat /halt rows and mesh-instituted rows alike. Without models, every hold on the provider is cleared, provider-wide and model-scoped alike; with models, only those model holds are cleared and a provider-wide hold stays. Cleared entries become eligible again from their unchanged pools, and queued starts a hold cancelled replay. Returns { released, expired_removed }: released lists the holds that were still in force (empty when none matched); expired_removed counts matching records that had already expired, which list_availability_holds does not show and whose removal releases nothing. Only the configured actor, holding model-admin, has this tool.",
        inputSchema: scopeInput,
      },
      async ({ provider, models }) => {
        const denied = assertModelAdmin();
        if (denied) return denied;
        try {
          const { released, expired } = availabilityHolds.clear({ provider, models });
          const result = {
            released: released.map(holdView),
            expired_removed: expired.length,
          };
          if (released.length + expired.length > 0) {
            mesh.recordEvent({
              kind: "root_control_action",
              actorId: selfId,
              detail: `${MODEL_ADMIN_CAPABILITY} clear_availability_hold`,
              payload: JSON.stringify(result),
            });
          }
          return toolOk(result);
        } catch (err) {
          return toolError(err);
        }
      }
    );
  }

  // ── Experiment enrollment (#394) ── Rollout state, not actor configuration:
  // an actor is enrolled in a hard-coded experiment or it is not. Registered
  // only for an `experiment-admin` holder, each handler re-checks the grant,
  // and the mesh enforces the same capability plus subtree scoping again.
  if (holds(EXPERIMENT_ADMIN_CAPABILITY)) {
    const assertExperimentAdmin = () => assertCapability(EXPERIMENT_ADMIN_CAPABILITY);
    server.registerTool(
      "enroll_actor_experiment",
      {
        title: "Enroll an actor in an experiment (experiment-admin)",
        description:
          "Enroll an existing actor in one of the hard-coded experiments (see list_actor_experiments for the registry). Requires the experiment-admin capability and is confined to the caller's own subtree. Enrollment is always post-spawn and applies to the named actor alone; an unknown experiment name is rejected rather than stored. Idempotent — re-enrolling an already-enrolled actor reports changed: false and leaves the original enrollment in force. Refused for a retired thread.",
        inputSchema: {
          actor_id: z.string().describe("The thread id of the actor to enroll."),
          experiment: z
            .string()
            .describe("A registered experiment name (see list_actor_experiments)."),
        },
      },
      async ({ actor_id, experiment }) => {
        const denied = assertExperimentAdmin();
        if (denied) return denied;
        try {
          // Echo the canonical id the row is keyed on, not the address typed,
          // so the response correlates with list_actor_experiments.
          const { actorId, changed } = await mesh.enrollActorInExperiment(
            actor_id,
            experiment,
            selfId
          );
          return toolOk({ actor_id: actorId, experiment, enrolled: true, changed });
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "unenroll_actor_experiment",
      {
        title: "Remove an actor's experiment enrollment (experiment-admin)",
        description:
          "Remove an actor's enrollment in an experiment. Requires the experiment-admin capability and is confined to the caller's own subtree. Idempotent — unenrolling an actor that is not enrolled reports changed: false. Also accepts unregistered experiment names to clean up stale rows after an experiment is retired from the registry. Permitted for a retired thread, so a rollout can be withdrawn without reviving it; an enrollment otherwise survives retirement and applies again if the thread is revived.",
        inputSchema: {
          actor_id: z.string().describe("The thread id of the actor to unenroll."),
          experiment: z
            .string()
            .describe(
              "The experiment name to remove. Accepts registered names or unregistered names from retired experiments awaiting cleanup."
            ),
        },
      },
      async ({ actor_id, experiment }) => {
        const denied = assertExperimentAdmin();
        if (denied) return denied;
        try {
          const { actorId, changed } = await mesh.unenrollActorFromExperiment(
            actor_id,
            experiment,
            selfId
          );
          return toolOk({ actor_id: actorId, experiment, enrolled: false, changed });
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "list_actor_experiments",
      {
        title: "List experiments and current enrollments (experiment-admin)",
        description:
          "List the hard-coded experiment registry and the enrollments currently in force. Requires the experiment-admin capability. Pass actor_id to scope the enrollments to one actor in your own subtree; omit it for every enrollment in your subtree. This is the deterministic readback for enroll_actor_experiment and unenroll_actor_experiment.",
        inputSchema: {
          actor_id: z
            .string()
            .optional()
            .describe("Scope the enrollments to this thread id. Omit for all actors."),
        },
      },
      async ({ actor_id }) => {
        const denied = assertExperimentAdmin();
        if (denied) return denied;
        try {
          if (actor_id !== undefined) {
            assertInSubtree(EXPERIMENT_ADMIN_CAPABILITY, actor_id, "inspect");
          }
          const enrollments = mesh
            .listExperimentEnrollments(actor_id)
            .filter((enrollment) => inSubtree(enrollment.actorId))
            .map((enrollment) => ({
              actor_id: enrollment.actorId,
              experiment: enrollment.experiment,
              enrolled_by: enrollment.enrolledBy,
              enrolled_at: enrollment.enrolledAt,
            }));
          return toolOk({
            experiments: mesh
              .listRegisteredExperiments()
              .map(({ name, intent }) => ({ name, intent })),
            enrollments,
          });
        } catch (err) {
          return toolError(err);
        }
      }
    );
  }

  // ── Descendant stewardship ── Every actor may re-charter and reorganize its
  // own strict descendants, authorized by ancestry exactly as retire_thread is
  // (#1284). Detaching to top level leaves the subtree, so it stays with
  // `actor-admin`. A parentless actor may also replace its own charter, since
  // no ancestor can; a parented actor never can, even holding `actor-admin`
  // (#1287).
  server.registerTool(
    "set_thread_charter",
    {
      title: "Replace a descendant's charter (or your own, if parentless)",
      description:
        "Replace a descendant actor's charter — its standing brief — on the durable thread record. The actor must be a strict descendant of yours (a child, grandchild, …), or yourself if you have no parent: a top-level actor has no ancestor to re-charter it, so it may replace its own. An actor with a parent can never replace its own charter, and no actor may replace the charter of an actor outside its subtree. The charter is read fresh and re-injected into the actor's prompt each run, so the new charter takes effect on its next wake. Use to durably re-scope an actor (e.g. promote an elder reviewer to a steward) rather than re-scoping by message alone, which a session reap can lose — the charter is the durable re-derivation anchor. Pass the complete intended charter; it replaces the prior one wholesale.",
      inputSchema: {
        thread_id: z
          .string()
          .describe("The descendant actor's thread id, or your own if you have no parent."),
        charter: z
          .string()
          .describe("The complete new charter; replaces the prior charter wholesale."),
      },
    },
    async ({ thread_id, charter }) => {
      try {
        const self = isSelf(thread_id);
        if (self ? !isParentless() : !isStrictDescendant(thread_id)) {
          throw new Error(
            self
              ? `${selfId} has a parent, so may not replace its own charter (only a strict descendant's)`
              : `${selfId} may only re-charter its own strict descendants (cannot re-charter ${thread_id})`
          );
        }
        mesh.setThreadCharter(thread_id, charter);
        return toolOk(`set charter for ${thread_id}`);
      } catch (err) {
        return toolError(err);
      }
    }
  );

  server.registerTool(
    "reparent_thread",
    {
      title: "Move a descendant to a new parent",
      description:
        "Re-parent one of your strict descendants under yourself or another actor in your own subtree (e.g. promote a steward and move workers under it so they report to it). Changes who receives the actor's reports and failure notices and who may retire it (ownership is the parent edge), and grants the new parent a handle so it can message the actor. The actor's own subtree moves with it. Passing a null new_parent_id detaches it to top level, which moves it out of your subtree and so requires the actor-admin capability. Rejected if it would create a cycle, move yourself, move an actor outside your subtree, or reference an unknown or retired thread.",
      inputSchema: {
        thread_id: z.string().describe("The descendant actor to move."),
        new_parent_id: z
          .string()
          .nullable()
          .describe(
            "Yourself or an actor in your subtree that becomes its new parent, or null to detach it to top level (actor-admin only)."
          ),
      },
    },
    async ({ thread_id, new_parent_id }) => {
      try {
        if (!isStrictDescendant(thread_id)) {
          throw new Error(
            isSelf(thread_id)
              ? `${selfId} may not reparent itself (only its strict descendants)`
              : `${selfId} may only reparent strict descendants in its own subtree (cannot reparent ${thread_id})`
          );
        }
        if (new_parent_id === null) {
          if (!holds(ACTOR_ADMIN_CAPABILITY)) {
            throw new Error(
              `detaching ${thread_id} to top level moves it out of your subtree and requires ${ACTOR_ADMIN_CAPABILITY}`
            );
          }
        } else if (!inSubtree(new_parent_id)) {
          throw new Error(
            `${selfId} may only reparent under itself or an actor in its own subtree (cannot reparent under ${new_parent_id})`
          );
        }
        mesh.reparentThread(thread_id, new_parent_id);
        return toolOk(
          new_parent_id === null
            ? `detached ${thread_id} to top level`
            : `reparented ${thread_id} under ${new_parent_id}`
        );
      } catch (err) {
        return toolError(err);
      }
    }
  );

  // ── Actor administration ── Lifecycle, record and routing edits on other
  // actors, held by `actor-admin` and confined to the caller's subtree.
  if (holds(ACTOR_ADMIN_CAPABILITY)) {
    const assertActorAdmin = () => assertCapability(ACTOR_ADMIN_CAPABILITY);
    server.registerTool(
      "revive_thread",
      {
        title: "Revive a retired thread (actor-admin)",
        description:
          "Revive a previously-retired thread by its thread id. Requires the actor-admin capability; the thread must lie in your own subtree. Re-instantiates the actor and marks it active, allowing it to be messaged again. The revived actor is born idle and won't run until sent a message.",
        inputSchema: {
          thread_id: z.string().describe("The retired thread id to revive."),
        },
      },
      async ({ thread_id }) => {
        const denied = assertActorAdmin();
        if (denied) return denied;
        try {
          assertInSubtree(ACTOR_ADMIN_CAPABILITY, thread_id, "revive");
          mesh.reviveThread(thread_id);
          return toolOk(`revived thread ${thread_id}`);
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "set_thread_title",
      {
        title: "Set an actor's display title (actor-admin)",
        description:
          "Set or replace the parent-authored display title shown under an actor's handle in the dashboard. Requires the actor-admin capability; the actor must lie in your own subtree. Patches the durable thread record and reflects immediately (the dashboard reads the record). Use to backfill titles on actors spawned before titles existed, or to re-title an actor.",
        inputSchema: {
          thread_id: z.string().describe("The actor's thread id."),
          title: z.string().describe("The display title — a brief one-liner."),
        },
      },
      async ({ thread_id, title }) => {
        const denied = assertActorAdmin();
        if (denied) return denied;
        try {
          assertInSubtree(ACTOR_ADMIN_CAPABILITY, thread_id, "retitle");
          mesh.setThreadTitle(thread_id, title);
          return toolOk(`set title for ${thread_id}`);
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "list_subscriptions",
      {
        title: "List event source ownership and subscriptions (actor-admin)",
        description:
          "List every event source owner (active claims and released tombstones) and every direct subscriber in your own subtree — the audit/inspection view. If a canonical source is specified, reconciles and returns its effective route projection (where live obligation claims take precedence over stored subscriptions). Requires the actor-admin capability.",
        inputSchema: eventResourceInputSchema,
      },
      async (args) => {
        const denied = assertActorAdmin();
        if (denied) return denied;
        try {
          // All row classes in one response, under the tool's existing name.
          // They answer one operator question ("who is getting this source's
          // events, and why") and splitting them across separate tools would make
          // the ownership half read as the whole answer. When a canonical source
          // is queried, effectiveRoute reconciles live obligation claims against
          // stored subscriptions under that same unified inspection lens.
          const owners = mesh.listSubscriptions().filter((row) => inSubtree(row.actorId));
          const subscribers = mesh
            .listEventSourceSubscriptions()
            .filter((row) => inSubtree(row.actorId));

          const hasResource = Boolean(
            args?.source ||
              args?.kind ||
              args?.org ||
              args?.repo ||
              args?.number !== undefined ||
              args?.ref ||
              args?.space
          );

          if (hasResource) {
            const resource = parseEventResource(args, "inspection");
            const effectiveRoute = mesh.resolveEffectiveRoute(resource);
            // The route names the governing principal. An actor outside the
            // caller's subtree is refused, not projected, so probing sources
            // one by one cannot recover what the row lists above withhold. A
            // non-actor principal (a human obligation owner) or an uncovered
            // source is not subtree state and stays answerable.
            const { principal } = effectiveRoute;
            if (principal && mesh.actors.get(principal) && !inSubtree(principal)) {
              throw new Error(
                `${selfId} may only inspect routes governed inside its own subtree (${resourceKey(resource)} is governed outside it; ${ACTOR_ADMIN_CAPABILITY} is subtree-scoped)`
              );
            }
            return toolOk({
              owners,
              subscribers,
              effectiveRoute,
            });
          }

          return toolOk({
            owners,
            subscribers,
          });
        } catch (err) {
          return toolError(err);
        }
      }
    );

    // ── Nightly wake schedule (ISSUE_NUM, phase 1c) ──
    // The mechanical nightly trigger backed by the familiar account's own crontab
    // (a cron job pings the loopback /wake endpoint). Held by `actor-admin`; the
    // crontab edits are surgical (one instance-scoped `# mc-wake-instance:` block) + validated.
    if (wakeScheduler) {
      server.registerTool(
        "schedule_wake",
        {
          title: "Schedule a recurring wake for an actor (actor-admin)",
          description:
            "Install (or replace) a cron schedule that mechanically wakes an actor — e.g. the nightly IU distill or standing ops (bless cut, digest). `cron_expr` is a standard 5-field cron expression (min hour dom mon dow); `reason` is delivered to the actor's inbox as its wake prompt; `priority` ('responsive' or true) marks the wake to ride the responsive lane and bypass provider pacing. Idempotent per actor. Requires the actor-admin capability; the actor must lie in your own subtree.",
          inputSchema: {
            actor_id: z
              .string()
              .describe(
                "The actor's thread id (or suffixed wake slot, e.g. 'root:daily-bless-cut') to wake."
              ),
            cron_expr: z
              .string()
              .describe("Standard 5-field cron expression, e.g. '0 3 * * *' for 03:00 daily."),
            reason: z
              .string()
              .describe("The wake prompt delivered to the actor's inbox each time it fires."),
            priority: z
              .union([z.enum(["normal", "responsive"]), z.boolean()])
              .optional()
              .describe(
                "Optional scheduling priority. Set to 'responsive' (or true) for standing ops (bless cut, digest) to ride the responsive lane and skip provider pacing."
              ),
          },
        },
        async ({ actor_id, cron_expr, reason, priority }) => {
          const denied = assertActorAdmin();
          if (denied) return denied;
          try {
            assertInSubtree(ACTOR_ADMIN_CAPABILITY, wakeThreadId(actor_id), "schedule a wake for");
            const normalizedPriority =
              priority === "responsive" || priority === true ? "responsive" : undefined;
            await wakeScheduler.schedule(actor_id, cron_expr, reason, normalizedPriority);
            return toolOk(`scheduled wake for ${actor_id} at '${cron_expr}'`);
          } catch (err) {
            return toolError(err);
          }
        }
      );

      server.registerTool(
        "cancel_wake",
        {
          title: "Cancel an actor's recurring wake (actor-admin)",
          description:
            "Remove an actor's cron wake schedule. No-op if none is set. Requires the actor-admin capability; the actor must lie in your own subtree.",
          inputSchema: {
            actor_id: z
              .string()
              .describe(
                "The actor's thread id (or suffixed wake slot, e.g. 'root:daily-bless-cut')."
              ),
          },
        },
        async ({ actor_id }) => {
          const denied = assertActorAdmin();
          if (denied) return denied;
          try {
            assertInSubtree(ACTOR_ADMIN_CAPABILITY, wakeThreadId(actor_id), "cancel a wake for");
            await wakeScheduler.cancel(actor_id);
            return toolOk(`cancelled wake for ${actor_id}`);
          } catch (err) {
            return toolError(err);
          }
        }
      );

      server.registerTool(
        "list_wakes",
        {
          title: "List scheduled wakes (actor-admin)",
          description:
            "List every scheduled wake in your own subtree (actor id, cron expression, reason) — the inspection view of the nightly triggers. Requires the actor-admin capability.",
          inputSchema: {},
        },
        async () => {
          const denied = assertActorAdmin();
          if (denied) return denied;
          try {
            const wakes = await wakeScheduler.list();
            return toolOk(wakes.filter((wake) => inSubtree(wakeThreadId(wake.actorId))));
          } catch (err) {
            return toolError(err);
          }
        }
      );
    }
  }

  // ── Chat Room membership (#663) ── One mesh-wide room. Every dashboard
  // renders this roster, so it changes only here, for the `room-admin` holder.
  if (options?.chatRoom && holds(ROOM_ADMIN_CAPABILITY)) {
    const chatRoom = options.chatRoom;
    const assertRoomAdmin = () => assertCapability(ROOM_ADMIN_CAPABILITY);
    const voiceName = (voice: VoiceConfigDocument) =>
      voice.provider === "google" ? voice.config.voiceName : voice.config.voiceId;

    server.registerTool(
      "list_room_participants",
      {
        title: "List Chat Room participants (room-admin)",
        description:
          "List the dashboard Chat Room's participants: each added actor in the order it was added. Requires the room-admin capability.",
        inputSchema: {},
      },
      async () => {
        const denied = assertRoomAdmin();
        if (denied) return denied;
        try {
          return toolOk(
            chatRoom.participants().map((p) => ({
              actor_id: p.actorId,
              added_by: p.addedBy,
              added_at: p.addedAt,
            }))
          );
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "add_room_participant",
      {
        title: "Add an actor to the Chat Room (room-admin)",
        description:
          "Add a live actor to the one mesh-wide Chat Room that every dashboard shows. The roster is exactly the actors added here; no actor is a participant implicitly. Human principals and aliases such as 'root' or 'parent' cannot be added. If the actor's voice is already used by another participant, it is assigned the next unused voice through its ordinary voice setting so listeners can tell participants apart. Adding a current participant changes nothing. Requires the room-admin capability.",
        inputSchema: {
          actor_id: z.string().min(1).describe("The actor's thread id."),
        },
      },
      async ({ actor_id }) => {
        const denied = assertRoomAdmin();
        if (denied) return denied;
        try {
          const result = chatRoom.add(actor_id, selfId);
          if (result.added) options?.onWrite?.();
          return toolOk({
            actor_id: result.actorId,
            added: result.added,
            voice: voiceName(result.voice),
            replaced_voice: result.replacedVoice ? voiceName(result.replacedVoice) : null,
          });
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "remove_room_participant",
      {
        title: "Remove an actor from the Chat Room (room-admin)",
        description:
          "Remove an actor from the mesh-wide Chat Room. The actor keeps its voice setting. Requires the room-admin capability.",
        inputSchema: {
          actor_id: z.string().min(1).describe("The participant's thread id."),
        },
      },
      async ({ actor_id }) => {
        const denied = assertRoomAdmin();
        if (denied) return denied;
        try {
          const removed = chatRoom.remove(actor_id);
          if (removed) options?.onWrite?.();
          return toolOk({ actor_id, removed });
        } catch (err) {
          return toolError(err);
        }
      }
    );
  }

  // ── Own voice (#817) ── An actor reads and changes only its own walkie
  // voice: the endpoint's bound identity is the target, so these tools take no
  // actor argument and need no capability. Choices resolve against the same
  // catalog the dashboard picker offers.
  if (options?.voices) {
    const voices = options.voices;
    const describeVoice = (catalog: readonly SupportedVoice[], voice: VoiceConfigDocument) => {
      const key = JSON.stringify(voice);
      const entry = catalog.find((v) => JSON.stringify(v.voiceConfig) === key);
      const name = voice.provider === "google" ? voice.config.voiceName : voice.config.voiceId;
      return {
        // A stored voice no longer in the catalog still reads back, unlabelled.
        choice: entry ? voiceChoiceText(catalog, entry) : null,
        provider: voice.provider,
        voice: name,
      };
    };

    server.registerTool(
      "get_voice",
      {
        title: "Read your walkie voice",
        description:
          "Read your own walkie-talkie voice and the voices you can choose. `voice` is null when you speak with the instance default. Each choice's `choice` text names exactly that voice when passed to set_voice.",
        inputSchema: {},
      },
      async () => {
        try {
          const stored = mesh.actors.get(selfId)?.voiceConfig;
          const catalog = voices();
          return toolOk({
            voice: stored ? describeVoice(catalog, stored) : null,
            choices: catalog.map((v) => describeVoice(catalog, v.voiceConfig)),
          });
        } catch (err) {
          return toolError(err);
        }
      }
    );

    server.registerTool(
      "set_voice",
      {
        title: "Choose your walkie voice",
        description:
          "Choose your own walkie-talkie voice, used from your next spoken reply. Name a choice from get_voice: its `choice` text, its label, a Gemini voice name, or an ElevenLabs voice id. An ambiguous or unavailable choice is rejected with choice text for each candidate and changes nothing. Pass null to restore the instance default.",
        inputSchema: {
          voice: z
            .string()
            .trim()
            .min(1)
            .nullable()
            .describe("The voice to use, or null for the instance default."),
        },
      },
      async ({ voice }) => {
        try {
          if (!mesh.actors.get(selfId)) throw new Error(`unknown actor ${selfId}`);
          const catalog = voices();
          let voiceConfig: VoiceConfigDocument | undefined;
          if (voice !== null) {
            const resolved = resolveVoiceChoice(catalog, voice);
            if (!resolved.ok) throw new Error(resolved.error);
            voiceConfig = resolved.voice.voiceConfig;
          }
          mesh.actors.patch(selfId, { voiceConfig });
          options?.onWrite?.();
          return toolOk({ voice: voiceConfig ? describeVoice(catalog, voiceConfig) : null });
        } catch (err) {
          return toolError(err);
        }
      }
    );
  }

  // ── Grant inspection ── The audit view of who holds what, for a
  // `capability-admin` holder (the actor that can change those rows).
  if (holds(CAPABILITY_ADMIN_CAPABILITY)) {
    server.registerTool(
      "list_grants",
      {
        title: "List capability grants (capability-admin)",
        description:
          "List every capability grant (active and revoked) held by an actor in your own subtree — the audit/inspection view of who holds what. Requires the capability-admin capability.",
        inputSchema: {},
      },
      async () => {
        const denied = assertCapability(CAPABILITY_ADMIN_CAPABILITY);
        if (denied) return denied;
        try {
          return toolOk(mesh.listGrants().filter((grant) => inSubtree(grant.actorId)));
        } catch (err) {
          return toolError(err);
        }
      }
    );
  }

  return server;
}
