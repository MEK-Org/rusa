import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { clipFailureDiagnostic, sanitizeFailureText } from "../actor/failure-sink.js";
import type { ProviderConfig } from "../config/types.js";
import {
  formatExecutingNotice,
  formatLiveError,
  formatToolError,
  truncateForLive,
} from "./live-output.js";
import {
  buildActorBwrapArgs,
  buildActorBwrapCommand,
  kimiSessionStoreDir,
  teardownFlutterOverlay,
} from "./sandbox.js";
import { sanitizeArgvText } from "./spawn-arguments.js";
import { runSubprocess } from "./subprocess-execution.js";
import {
  attributedTokenUsage,
  extractKimiTokenUsageFromStore,
  unattributedTokenUsage,
} from "./token-accounting.js";
import type { CodingProvider, McpServerSpec, RunOptions, RunResult } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const KIMI_TERMINAL_REASON_BUDGET = 300;
const KIMI_LOG_TAIL_BYTES = 64 * 1024;
const KIMI_LOG_MTIME_SLACK_MS = 1000;
const KIMI_SESSION_INDEX_TAIL_BYTES = 256 * 1024;
/** Most index bytes a fresh run may have appended and still be read in full. */
const KIMI_FRESH_INDEX_MAX_BYTES = 64 * 1024;
/** Most distinct sessions appended during one fresh run that are examined. */
const KIMI_FRESH_SESSION_LIMIT = 8;
/**
 * Most bytes of a session's `agents/main/wire.jsonl` scanned for its first
 * `turn.prompt`. The prompt rides in argv (at most 128 KiB per argument on
 * Linux), preceded by the session metadata and the profile's system prompt.
 */
const KIMI_WIRE_PROMPT_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * Kimi coding CLI provider — targets kimi-code 0.22.1 interface.
 *
 * Target invocation:
 *   Fresh run: kimi -p "<prompt>" --output-format stream-json --add-dir <worktree>
 *   Resume:    kimi -p "<prompt>" --output-format stream-json --add-dir <worktree> -r <id>
 *
 * Key interface facts (verified against live kimi-code 0.22.1 by root):
 *   - Prompt is an ARG to `-p/--prompt`, NOT piped via stdin.
 *   - `-y/--yolo` is INCOMPATIBLE with `-p` (errors: "Cannot combine --prompt with --yolo").
 *     Do NOT use it. Plain `-p` runs headless without hanging on approvals.
 *   - `--add-dir <dir>` replaces the legacy `-w`.
 *   - `--output-format stream-json` is the default (avoids noisy reasoning bullets + resume
 *     trailers that `text` mode emits).
 *
 * Session mapping (verified against live CLI by root):
 *   - Kimi generates the session id itself; we MUST NOT self-generate one.
 *   - Fresh run: just `-p` with NO session flag. The session id comes from parsing the output.
 *   - Resume: `-r <id>` (verified real continuity; flag is real though hidden from --help).
 *   - Session id is captured from the `{"role":"meta","type":"session.resume_hint","session_id":"..."}
 *     line in stream-json output — structured field access, not regex.
 *
 * Stream-json output format (newline-delimited JSON objects):
 *   {"role":"assistant","content":"<response text>"}
 *   {"role":"meta","type":"session.resume_hint","session_id":"session_6c2ad3ad-…","command":"kimi -r …","content":"…"}
 *
 * Parsing:
 *   - response text = final `assistant` role object's `content`
 *   - sessionId = the `session.resume_hint` meta line's `session_id` field
 *   - If no meta line present → sessionId is undefined (graceful)
 */

/** Parsed result from a stream-json output. */
interface ParsedStreamJson {
  responseText: string;
  sessionId: string | undefined;
  errorLine: string | undefined;
}

/**
 * Parse kimi stream-json output (newline-delimited JSON objects).
 * Returns the last assistant content, session id from the meta line, and the
 * last request/protocol error line (if any) as plain text.
 */
function parseStreamJson(raw: string): ParsedStreamJson {
  let responseText = "";
  let sessionId: string | undefined;
  let errorLine: string | undefined;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      // Non-JSON line (e.g. stderr noise mixed in) — skip
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    const record = obj as Record<string, unknown>;
    if (record.role === "assistant") {
      if (typeof record.content === "string") {
        responseText = record.content as string;
      }
      // Subsequent assistant progress means any prior retry recovered.
      errorLine = undefined;
    } else if (record.role === "tool") {
      errorLine = undefined;
    } else if (
      record.role === "meta" &&
      record.type === "session.resume_hint" &&
      typeof record.session_id === "string"
    ) {
      sessionId = record.session_id as string;
    } else if (record.role === "meta" && record.type === "turn.step.retrying") {
      const parts: string[] = [];
      if (typeof record.error_name === "string" && record.error_name) parts.push(record.error_name);
      if (typeof record.status_code === "number") parts.push(`status=${record.status_code}`);
      if (typeof record.error_message === "string" && record.error_message) {
        parts.push(record.error_message);
      }
      if (parts.length > 0) errorLine = parts.join(" ");
    } else if (record.type === "error") {
      const parts: string[] = [];
      if (typeof record.code === "string" && record.code) parts.push(record.code);
      if (typeof record.message === "string" && record.message) parts.push(record.message);
      if (parts.length > 0) errorLine = parts.join(": ");
    }
  }

  return { responseText, sessionId, errorLine };
}

type ContainedOpen =
  | { kind: "open"; fd: number; stat: Stats }
  | { kind: "missing" }
  | { kind: "rejected" };

/**
 * Open `filePath` for a host read only if it is a regular file whose canonical
 * path lies strictly inside the canonical `root`. Kimi's store is actor-writable
 * sandbox state, so a lexical path check alone cannot establish where the host read
 * lands: the path is canonicalized, opened with `O_NOFOLLOW | O_NONBLOCK` (so a
 * FIFO cannot block the read), and the opened fd must be a regular file. On
 * `"open"` the caller owns `fd` and must close it.
 */
function openContainedRegularFile(filePath: string, root: string): ContainedOpen {
  let fd: number;
  try {
    const canonicalRoot = realpathSync(root);
    const canonicalPath = realpathSync(filePath);
    if (!canonicalPath.startsWith(canonicalRoot + sep)) return { kind: "rejected" };
    fd = openSync(
      canonicalPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK
    );
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "rejected" };
  }
  try {
    const stat = fstatSync(fd);
    if (stat.isFile()) return { kind: "open", fd, stat };
  } catch {
    /* fall through to close */
  }
  closeSync(fd);
  return { kind: "rejected" };
}

interface ContainedTail {
  lines: string[];
  mtimeMs: number;
}

/**
 * Read the bounded tail of `filePath` through `openContainedRegularFile`; mtime and
 * tail both come from the opened fd. Returns undefined when the boundary cannot be
 * established. A leading partial line is dropped when the tail was cut.
 */
function readContainedTail(
  filePath: string,
  root: string,
  maxBytes: number
): ContainedTail | undefined {
  const opened = openContainedRegularFile(filePath, root);
  if (opened.kind !== "open") return undefined;
  const { fd, stat } = opened;
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    if (length <= 0) return { lines: [], mtimeMs: stat.mtimeMs };
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) lines.shift();
    return { lines, mtimeMs: stat.mtimeMs };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Identity and length of Kimi's session index when a fresh run starts. */
interface KimiIndexSnapshot {
  size: number;
  dev: number | undefined;
  ino: number | undefined;
}

/**
 * Snapshot the session index before a fresh run spawns. A missing index is an
 * empty snapshot (Kimi creates it on first use); an index that exists but fails
 * the store boundary yields undefined, so the fresh-session lookup is skipped.
 */
function snapshotKimiSessionIndex(storeRoot: string): KimiIndexSnapshot | undefined {
  const opened = openContainedRegularFile(join(storeRoot, "session_index.jsonl"), storeRoot);
  if (opened.kind === "missing") return { size: 0, dev: undefined, ino: undefined };
  if (opened.kind !== "open") return undefined;
  closeSync(opened.fd);
  return { size: opened.stat.size, dev: opened.stat.dev, ino: opened.stat.ino };
}

/** Read exactly `buf.length` bytes at `position`; false on EOF or a short file. */
function readFullyAt(fd: number, buf: Buffer, position: number): boolean {
  let filled = 0;
  while (filled < buf.length) {
    const n = readSync(fd, buf, filled, buf.length - filled, position + filled);
    if (n <= 0) return false;
    filled += n;
  }
  return true;
}

interface KimiIndexEntry {
  sessionId: string;
  sessionDir: string;
}

/**
 * Read every index entry appended since `snapshot`, or undefined when that set
 * cannot be observed completely: the index was replaced or did not grow, the
 * snapshot offset is not on a line boundary, the appended range exceeds
 * `KIMI_FRESH_INDEX_MAX_BYTES`, the read comes up short, the range ends inside a
 * record, any appended line is not a `{sessionId, sessionDir}` record, or more
 * than `KIMI_FRESH_SESSION_LIMIT` sessions appeared. A partial observation could
 * make one session look like the only candidate, so it yields nothing.
 */
function readAppendedKimiIndexEntries(
  storeRoot: string,
  snapshot: KimiIndexSnapshot
): KimiIndexEntry[] | undefined {
  const opened = openContainedRegularFile(join(storeRoot, "session_index.jsonl"), storeRoot);
  if (opened.kind !== "open") return undefined;
  const { fd, stat } = opened;
  let appended: string;
  try {
    if (stat.size <= snapshot.size) return undefined;
    if (snapshot.ino !== undefined && (stat.ino !== snapshot.ino || stat.dev !== snapshot.dev)) {
      return undefined;
    }
    if (snapshot.size > 0) {
      const prev = Buffer.alloc(1);
      if (!readFullyAt(fd, prev, snapshot.size - 1) || prev[0] !== 0x0a) return undefined;
    }
    const length = stat.size - snapshot.size;
    if (length > KIMI_FRESH_INDEX_MAX_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(length);
    if (!readFullyAt(fd, buf, snapshot.size) || buf[length - 1] !== 0x0a) return undefined;
    appended = buf.toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  const entries = new Map<string, KimiIndexEntry>();
  for (const raw of appended.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
    if (typeof record !== "object" || record === null) return undefined;
    const { sessionId, sessionDir } = record as Record<string, unknown>;
    if (typeof sessionId !== "string" || !sessionId || typeof sessionDir !== "string") {
      return undefined;
    }
    entries.set(sessionId, { sessionId, sessionDir });
    if (entries.size > KIMI_FRESH_SESSION_LIMIT) return undefined;
  }
  return [...entries.values()];
}

/**
 * The text of the first `turn.prompt` record in a session's main-agent wire
 * (`<session>/agents/main/wire.jsonl`). Kimi 2.9.1 writes it durably when the
 * turn begins, before the first provider request, with the prompt verbatim as
 * text input parts. Returns undefined when the wire cannot be read inside the
 * store, a record before it is not JSON, the input has a non-text part, or no
 * prompt appears within `KIMI_WIRE_PROMPT_SCAN_BYTES`.
 */
function readFirstKimiTurnPrompt(sessionPath: string, storeRoot: string): string | undefined {
  const opened = openContainedRegularFile(
    join(sessionPath, "agents", "main", "wire.jsonl"),
    join(storeRoot, "sessions")
  );
  if (opened.kind !== "open") return undefined;
  const { fd, stat } = opened;
  let text: string;
  try {
    const length = Math.min(stat.size, KIMI_WIRE_PROMPT_SCAN_BYTES);
    const buf = Buffer.allocUnsafe(length);
    if (!readFullyAt(fd, buf, 0)) return undefined;
    text = buf.toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  const lines = text.split("\n");
  lines.pop(); // incomplete (or empty) final segment
  for (const raw of lines) {
    if (!raw.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (typeof record !== "object" || record === null) return undefined;
    const entry = record as Record<string, unknown>;
    if (entry.type !== "turn.prompt") continue;
    if (!Array.isArray(entry.input)) return undefined;
    let prompt = "";
    for (const part of entry.input as unknown[]) {
      if (typeof part !== "object" || part === null) return undefined;
      const { type, text: partText } = part as Record<string, unknown>;
      if (type !== "text" || typeof partText !== "string") return undefined;
      prompt += partText;
    }
    return prompt;
  }
  return undefined;
}

/**
 * Identify the session a failed fresh run created, by positive correlation only.
 * Kimi (2.9.1) has no launch flag that names or binds a new session (`-S <id>`
 * resumes an existing one), so the run's session is found among those appended
 * to the index since `snapshot` (Kimi appends at creation, before the first
 * turn) and is attributed only if its first `turn.prompt` is exactly the prompt
 * this run passed. Being the sole appended session is not enough: a run that
 * fails before indexing itself would otherwise inherit a concurrent session's
 * refusal. No match, two matches, or an incompletely observed append returns
 * undefined and the bare diagnostic stands.
 */
function findFreshKimiSessionPath(
  storeRoot: string,
  snapshot: KimiIndexSnapshot,
  prompt: string
): string | undefined {
  const entries = readAppendedKimiIndexEntries(storeRoot, snapshot);
  if (!entries) return undefined;
  let matched: string | undefined;
  for (const entry of entries) {
    const sessionPath = mapKimiSessionDir(storeRoot, entry.sessionId, entry.sessionDir);
    if (!sessionPath || readFirstKimiTurnPrompt(sessionPath, storeRoot) !== prompt) continue;
    if (matched !== undefined) return undefined;
    matched = sessionPath;
  }
  return matched;
}

const SAFE_PATH_COMPONENT_RE = /^[\w.-]+$/;

/**
 * Map an index entry's recorded `sessionDir` into `storeRoot`. A sandboxed run
 * records its in-sandbox path, so only the components below the last `sessions`
 * directory are used; the final component must be the session id and every
 * component a plain name. The host read itself is later held to a regular file
 * inside the canonical `storeRoot/sessions` by `openContainedRegularFile`.
 */
function mapKimiSessionDir(
  storeRoot: string,
  sessionId: string,
  sessionDir: string
): string | undefined {
  const components = sessionDir.split(/[\\/]/).filter((c) => c.length > 0);
  const sessionsIdx = components.lastIndexOf("sessions");
  if (sessionsIdx < 0) return undefined;
  const relative = components.slice(sessionsIdx + 1);
  if (relative.length === 0 || relative[relative.length - 1] !== sessionId) return undefined;
  if (relative.some((c) => c === "." || c === ".." || !SAFE_PATH_COMPONENT_RE.test(c))) {
    return undefined;
  }
  return join(storeRoot, "sessions", ...relative);
}

/**
 * Resolve a resumed run's own session directory through Kimi's session index.
 *
 * Kimi (2.9.1) appends `{sessionId, sessionDir, workDir}` to
 * `$KIMI_CODE_HOME/session_index.jsonl` and writes each session's log to
 * `<sessionDir>/logs/kimi-code.log`. Only an exact `sessionId` match is accepted,
 * mapped into the store by `mapKimiSessionDir`. Any miss returns undefined: the
 * shared global log and other sessions' logs are never consulted, because a time
 * window alone cannot attribute a line to this run.
 */
function resolveKimiSessionPath(storeRoot: string, sessionId: string): string | undefined {
  const index = readContainedTail(
    join(storeRoot, "session_index.jsonl"),
    storeRoot,
    KIMI_SESSION_INDEX_TAIL_BYTES
  );
  if (!index) return undefined;
  let sessionDir: string | undefined;
  for (const raw of index.lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (typeof record !== "object" || record === null) continue;
    const entry = record as Record<string, unknown>;
    if (entry.sessionId !== sessionId) continue;
    // The latest record for the id wins; one without a sessionDir retires it.
    sessionDir = typeof entry.sessionDir === "string" ? entry.sessionDir : undefined;
  }
  if (!sessionDir) return undefined;
  return mapKimiSessionDir(storeRoot, sessionId, sessionDir);
}

/**
 * Parse the `key=value` pairs Kimi's file-log formatter renders (2.9.1
 * `formatPair`): a key is `[\w.-]+` or a quoted string, and a value is either a
 * bare token without whitespace, `=`, `"` or `\`, or a double-quoted string with
 * `\\`, `\"` and `\n` escapes. Stops at the first token it cannot parse and
 * returns the pairs parsed before it: Kimi clips an entry over 4096 bytes and
 * appends `\ntruncated`, so an oversized line ends inside an unclosed quoted value
 * (usually the trailing `diagnostics`) while the leading fields are intact. The
 * caller's allowlist still decides what is forwarded.
 */
function parseKimiLogPairs(text: string): Map<string, string> {
  const pairs = new Map<string, string>();
  let i = 0;
  const readQuoted = (): string | undefined => {
    // text[i] === '"'
    i++;
    let out = "";
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "n") out += "\n";
        else if (next === "\\" || next === '"') out += next;
        else return undefined;
        i += 2;
      } else if (ch === '"') {
        i++;
        return out;
      } else {
        out += ch;
        i++;
      }
    }
    return undefined;
  };
  const readBare = (stop: RegExp): string => {
    const startIdx = i;
    while (i < text.length && !stop.test(text[i] as string)) i++;
    return text.slice(startIdx, i);
  };
  while (i < text.length) {
    while (text[i] === " ") i++;
    if (i >= text.length) break;
    const key = text[i] === '"' ? readQuoted() : readBare(/[=\s]/);
    if (key === undefined || key.length === 0 || text[i] !== "=") break;
    i++;
    const value = text[i] === '"' ? readQuoted() : readBare(/\s/);
    if (value === undefined) break;
    if (i < text.length && text[i] !== " ") break;
    pairs.set(key, value);
  }
  return pairs;
}

/**
 * Kimi's terminal request-failure line (2.9.1 `logRequestFailure` through the
 * file formatter): `<ISO time> WARN  llm request failed  <pairs>`. The message must
 * match exactly, so the `llm request failed; retrying indefinitely` backoff warning
 * never matches.
 */
const KIMI_REQUEST_FAILURE_LINE_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z) (?:ERROR|WARN ) llm request failed {2}(.+)$/;

/**
 * Render only the allowlisted provider error fields of a terminal failure line:
 * `errorName`, `statusCode` and `errorMessage`. Request-source fields, the model
 * alias and `diagnostics` (which carries the provider trace id) are dropped.
 */
function renderKimiRequestFailure(pairs: Map<string, string>): string | undefined {
  const errorName = pairs.get("errorName");
  if (!errorName) return undefined;
  const statusCode = pairs.get("statusCode");
  const errorMessage = pairs.get("errorMessage");
  let rendered = /^\d{3}$/.test(statusCode ?? "") ? `${errorName} (${statusCode})` : errorName;
  if (errorMessage) rendered += `: ${errorMessage}`;
  return rendered;
}

/**
 * Fallback for failed Kimi runs whose stream-json stdout carried no error line
 * (e.g. a non-retryable request failure that Kimi logs via `logRequestFailure`
 * without dispatching `turn.step.retrying`). Reads only the bounded tail of the
 * failed run's own session log (`<sessionPath>/logs/kimi-code.log`), skips a log
 * untouched since the run started, keeps only terminal-failure lines timestamped
 * at or after `runStartedAt`, and returns the latest one's allowlisted fields.
 * Any miss — no attributed session, no log, or a line without an `errorName` —
 * returns undefined so the existing diagnostic stays unchanged.
 *
 * Session source: Kimi 2.9.1 writes `session.resume_hint` only after a turn
 * completes (a failed turn throws first), so on a failed run the stream-side
 * session id is undefined. A resumed run uses its requested `-r` id through an
 * exact session-index match (`resolveKimiSessionPath`); that index read is a
 * bounded tail and entries are appended only at session creation, so in a shared
 * unsandboxed home a long-lived resumed session's entry can fall outside it and
 * return undefined. A fresh run uses only a session positively correlated with
 * this run's prompt (`findFreshKimiSessionPath`).
 */
function readKimiFailureLogLine(
  storeRoot: string,
  sessionPath: string | undefined,
  runStartedAt: string
): string | undefined {
  if (!sessionPath) return undefined;
  const startMs = Date.parse(runStartedAt);
  if (!Number.isFinite(startMs)) return undefined;
  const logPath = join(sessionPath, "logs", "kimi-code.log");

  const log = readContainedTail(logPath, join(storeRoot, "sessions"), KIMI_LOG_TAIL_BYTES);
  if (!log || log.mtimeMs < startMs - KIMI_LOG_MTIME_SLACK_MS) return undefined;

  let latest: string | undefined;
  let latestMs = -1;
  for (const raw of log.lines) {
    const match = KIMI_REQUEST_FAILURE_LINE_RE.exec(raw.trimEnd());
    if (!match) continue;
    const lineMs = Date.parse(match[1] as string);
    if (!Number.isFinite(lineMs) || lineMs < startMs || lineMs < latestMs) continue;
    const pairs = parseKimiLogPairs(match[2] as string);
    const rendered = renderKimiRequestFailure(pairs);
    if (!rendered) continue;
    latestMs = lineMs;
    latest = rendered;
  }
  return latest;
}

/** Build the Kimi mcp.json shape for HTTP MCP servers. */
export function buildKimiMcpConfig(servers: McpServerSpec[]): string {
  const mcpServers: Record<string, { url: string }> = {};
  for (const s of servers) {
    mcpServers[s.name] = { url: s.url };
  }
  return JSON.stringify({ mcpServers });
}

/** Kimi's normal unsandboxed MCP discovery path. */
export function kimiMcpConfigPath(): string {
  const kimiCodeHome = process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
  return join(kimiCodeHome, "mcp.json");
}

/**
 * Merge Rusa's MCP servers into Kimi's normal discovery config while
 * retaining any user-configured servers and unrelated top-level settings.
 */
export function mergeKimiMcpConfig(path: string, servers: McpServerSpec[]): void {
  let config: { mcpServers?: Record<string, unknown> } = {};
  try {
    const raw = readFileSync(path, "utf-8");
    if (raw.trim()) config = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
  } catch {
    /* missing / empty / invalid → start fresh */
  }
  const mcpServers: Record<string, unknown> = { ...(config.mcpServers ?? {}) };
  for (const server of servers) mcpServers[server.name] = { url: server.url };
  config.mcpServers = mcpServers;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export class KimiProvider implements CodingProvider {
  public readonly providerName = "kimi";

  constructor(
    public readonly name: string,
    private readonly config: ProviderConfig,
    public readonly model?: string
  ) {}

  async run(opts: RunOptions): Promise<RunResult> {
    const runStartedAt = new Date().toISOString();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const command = this.config.cliCommand ?? "kimi";
    const worktreeOrCwd = opts.sandbox ? opts.sandbox.worktreePath : opts.cwd;

    // Session flags:
    //   Fresh run (no session or no id) → no session flag; id captured from output.
    //   Resume (session.id present)     → -r <id>
    const sessionFlags: string[] = [];
    if (opts.session?.id) {
      sessionFlags.push("-r", opts.session.id);
    }
    // NOTE: We do NOT self-generate a session id. The id is captured from stream-json output.

    const launchPrompt = sanitizeArgvText(opts.prompt);
    const args: string[] = [
      "-p",
      // Assembled text, made spawnable before it enters argv (#206). The
      // `--add-dir` path below is a host path and stays verbatim.
      launchPrompt,
      "--output-format",
      "stream-json",
      "--add-dir",
      worktreeOrCwd,
      ...sessionFlags,
    ];

    if (this.model) {
      args.push("-m", this.model);
    }

    let spawnCommand = command;
    let spawnArgs = args;
    const spawnCwd = opts.sandbox ? "/" : opts.cwd;
    const kimiStoreRoot = opts.sandbox
      ? kimiSessionStoreDir(opts.sandbox.worktreePath)
      : process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
    // A fresh run's session can only be found among those Kimi appends to the
    // session index during the run (then matched on this run's prompt); snapshot
    // the index just before spawn.
    let freshIndexSnapshot: KimiIndexSnapshot | undefined;
    const tempPaths: string[] = [];

    let mcpConfigSource: string | undefined;

    const cleanupMcpConfig = () => {
      if (!mcpConfigSource) return;
      try {
        unlinkSync(mcpConfigSource);
      } catch {
        /* best effort */
      }
    };

    try {
      if (!opts.sandbox && opts.mcpServers && opts.mcpServers.length > 0) {
        mergeKimiMcpConfig(kimiMcpConfigPath(), opts.mcpServers);
      }

      if (opts.sandbox) {
        // Attach MCP servers through Kimi's per-user mcp.json discovery path. For
        // sandboxed workers, buildActorBwrapArgs ro-binds this host-/tmp source to
        // KIMI_CODE_HOME=/tmp/kimi-home as /tmp/kimi-home/mcp.json. The write is
        // scoped to the sandboxed path: an unsandboxed run has no consumer for this
        // file and skips creating it entirely.
        if (opts.mcpServers && opts.mcpServers.length > 0) {
          mcpConfigSource = join(tmpdir(), `rusa-mcp-kimi-${randomUUID()}.json`);
          writeFileSync(mcpConfigSource, buildKimiMcpConfig(opts.mcpServers), { mode: 0o600 });
        }

        const resolvedCommand = command.startsWith("/")
          ? command
          : execFileSync("which", [command], { encoding: "utf8" }).trim();
        const bwrapResult = buildActorBwrapArgs(
          opts.sandbox.worktreePath,
          "kimi",
          mcpConfigSource,
          opts.sandbox.isE2eRoot,
          opts.sandbox.understandingMount
        );
        tempPaths.push(...bwrapResult.tempPaths);
        if (opts.sandbox.understandingMount) {
          tempPaths.push(opts.sandbox.understandingMount);
        }
        spawnArgs = buildActorBwrapCommand(bwrapResult, resolvedCommand, args);
        spawnCommand = "bwrap";
      }

      const cleanupTempPaths = () => {
        for (const p of tempPaths) {
          try {
            // recursive: a kimi temp path may be a dir (the writable credentials copy, ISSUE_NUM)
            // as well as a file (the oauth token copy).
            rmSync(p, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }
        tempPaths.length = 0;
      };
      const withTokenUsage = (result: RunResult): RunResult => {
        const sessionId = result.sessionId ?? opts.session?.id;
        const totals =
          opts.sandbox && sessionId
            ? extractKimiTokenUsageFromStore(
                kimiSessionStoreDir(opts.sandbox.worktreePath),
                sessionId,
                runStartedAt
              )
            : null;
        return {
          ...result,
          tokenUsage: totals
            ? attributedTokenUsage("kimi", this.model ?? null, totals)
            : unattributedTokenUsage("kimi", this.model ?? null),
        };
      };

      // Live-output normalization (issue #210). Stream shapes verified against
      // kimi-code's PromptJsonWriter: assistant text/tool_calls flush together
      // at step boundaries, tool results arrive as role:"tool" lines, retries
      // as role:"meta" turn.step.retrying lines, and a goal.summary object
      // closes the stream.
      let buffer = "";
      const processLine = (line: string) => {
        if (!line.trim()) return;
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(line) as Record<string, unknown>;
        } catch {
          // Not JSON (e.g. stderr noise mixed into stdout) — keep the
          // pre-normalization behavior of forwarding it raw.
          opts.onChunk?.(line);
          return;
        }
        if (json.role === "assistant") {
          if (typeof json.content === "string" && json.content) {
            opts.onChunk?.(json.content);
          }
          if (Array.isArray(json.tool_calls)) {
            for (const call of json.tool_calls) {
              const name =
                call && typeof call === "object"
                  ? String((call as { function?: { name?: unknown } }).function?.name ?? "tool")
                  : "tool";
              opts.onChunk?.(formatExecutingNotice(name));
            }
          }
          return;
        }
        if (json.role === "tool") {
          // Result arrival is liveness even though the body is suppressed.
          opts.onChunk?.("");
          const content = typeof json.content === "string" ? json.content : "";
          if (content.startsWith("Error:") || content.startsWith("Failed:")) {
            opts.onChunk?.(formatToolError(content));
          }
          return;
        }
        if (json.role === "meta") {
          if (json.type === "turn.step.retrying") {
            const name = String(json.error_name ?? "error");
            const message = truncateForLive(String(json.error_message ?? ""), 160);
            const attempt = json.next_attempt;
            const max = json.max_attempts;
            const attemptSuffix =
              typeof attempt === "number" && typeof max === "number"
                ? ` (attempt ${attempt}/${max})`
                : "";
            opts.onChunk?.(`\n[Retrying${attemptSuffix}: ${name}: ${message}]\n`);
            return;
          }
          // session.resume_hint and other meta lines need no live rendering;
          // the final parse captures the session id from the raw record.
          opts.onChunk?.("");
          return;
        }
        if (json.type === "error") {
          opts.onChunk?.(formatLiveError(String(json.message ?? "unknown error")));
          return;
        }
        // goal.summary and any future envelope types: tick liveness only.
        opts.onChunk?.("");
      };

      if (!opts.session?.id) {
        freshIndexSnapshot = snapshotKimiSessionIndex(kimiStoreRoot);
      }

      return runSubprocess({
        onSpawn: () => opts.onPromptLaunched?.(launchPrompt),
        command: spawnCommand,
        args: spawnArgs,
        cwd: spawnCwd,
        timeoutMs,
        signal: opts.signal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
        // Issue #210: kimi's stream-json lines are normalized for live output.
        // The raw stdout/stderr still accumulates in `chunks` so the final
        // parse (assistant text + session id) is unchanged; only reasoning/
        // text, concise tool notices, and bounded errors reach onChunk, with
        // an empty-string liveness tick on every suppressed result.
        handleStdoutData: (data, chunks) => {
          const text = data.toString();
          opts.onStdout?.(text);
          chunks.push(text);
          buffer += text;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            processLine(line);
          }
        },
        handleStderrData: (data, chunks) => {
          const text = data.toString();
          opts.onStderr?.(text);
          // The rendered stderr stream stays in the durable record but never
          // reaches the live-output callback.
          chunks.push(text);
        },
        onStdoutEnd: () => {
          if (buffer) {
            processLine(buffer);
            buffer = "";
          }
        },
        cleanup: () => {
          cleanupMcpConfig();
          cleanupTempPaths();
          if (opts.sandbox) {
            teardownFlutterOverlay(opts.sandbox.worktreePath);
          }
        },
        buildKilledResult: (sigtermResult) =>
          withTokenUsage({
            ...sigtermResult,
            success: false,
          }),
        buildSignalResult: (sigtermResult) =>
          withTokenUsage({
            ...sigtermResult,
            success: false,
            sessionId: parseStreamJson(sigtermResult.output).sessionId,
          }),
        buildExitResult: (rawOutput, exitCode) => {
          const { responseText, sessionId, errorLine } = parseStreamJson(rawOutput);
          const baseOutput = responseText || rawOutput;
          let output = baseOutput;
          if (exitCode !== 0) {
            const resumedId = sessionId ?? opts.session?.id;
            const terminalError =
              errorLine ??
              readKimiFailureLogLine(
                kimiStoreRoot,
                resumedId !== undefined
                  ? resolveKimiSessionPath(kimiStoreRoot, resumedId)
                  : freshIndexSnapshot
                    ? findFreshKimiSessionPath(kimiStoreRoot, freshIndexSnapshot, launchPrompt)
                    : undefined,
                runStartedAt
              );
            if (terminalError) {
              const boundedError = clipFailureDiagnostic(
                sanitizeFailureText(terminalError),
                KIMI_TERMINAL_REASON_BUDGET
              );
              if (boundedError) {
                output = baseOutput
                  ? `${baseOutput}\n\n[terminal error: ${boundedError}]`
                  : `[terminal error: ${boundedError}]`;
              }
            }
          }
          return withTokenUsage({
            success: exitCode === 0,
            output,
            exitCode,
            sessionId,
          });
        },
        buildSpawnErrorResult: (err) =>
          withTokenUsage({
            success: false,
            output: `Failed to spawn kimi: ${err.message}`,
            exitCode: 1,
          }),
      });
    } catch (err) {
      cleanupMcpConfig();
      throw err;
    }
  }
}
