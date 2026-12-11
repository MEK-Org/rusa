import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import EventEmitter from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderConfig } from "../config/types.js";
import { buildKimiMcpConfig, KimiProvider, kimiMcpConfigPath, mergeKimiMcpConfig } from "./kimi.js";
import { kimiSessionStoreDir, SANDBOX_KIMI_MCP_CONFIG_PATH } from "./sandbox.js";

const { spawnFn, execSyncFn, execFileSyncFn } = vi.hoisted(() => {
  const spawnFn = vi.fn();
  const execSyncFn = vi.fn((command: string) => {
    if (command === "which git") return "/usr/bin/git";
    if (command === "pnpm store path") return "/tmp/pnpm-store/path";
    if (command === "which node") return "/usr/local/fnm/node";
    if (command === "which corepack") return "/usr/local/fnm/corepack";
    if (command === "which pnpm") return "/usr/local/fnm/pnpm";
    throw new Error(`Unexpected command: ${command}`);
  });
  const execFileSyncFn = vi.fn((command: string, args: string[]) => {
    if (command === "bwrap" && args[0] === "--version") return "bwrap version";
    if (command === "which" && args[0] === "kimi") return "/usr/local/bin/kimi";
    throw new Error(`Unexpected execFileSync: ${command} ${args.join(" ")}`);
  });
  return { spawnFn, execSyncFn, execFileSyncFn };
});

vi.mock("node:child_process", () => ({
  spawn: spawnFn,
  execSync: execSyncFn,
  execFileSync: execFileSyncFn,
  default: {
    spawn: spawnFn,
    execSync: execSyncFn,
    execFileSync: execFileSyncFn,
  },
}));

/** Helper: build a mock child process that optionally emits data then closes. */
function makeMockChild(opts?: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
}): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: (sig?: string) => void;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();

  const delayMs = opts?.delayMs ?? 10;
  const exitCode = opts?.exitCode ?? 0;
  setTimeout(() => {
    if (opts?.stdout) child.stdout.emit("data", Buffer.from(opts.stdout));
    if (opts?.stderr) child.stderr.emit("data", Buffer.from(opts.stderr));
    child.emit("close", exitCode, null);
  }, delayMs);

  return child;
}

/** Sample stream-json output with both an assistant and a meta line. */
const STREAM_JSON_WITH_META = [
  '{"role":"assistant","content":"KIMI_SJ_OK"}\n',
  '{"role":"meta","type":"session.resume_hint","session_id":"session_6c2ad3ad-abcd-1234-ef56-000000000001","command":"kimi -r session_6c2ad3ad-abcd-1234-ef56-000000000001","content":"To resume this session: kimi -r session_6c2ad3ad-abcd-1234-ef56-000000000001"}\n',
].join("");

/** Sample stream-json output with only an assistant line (no meta / no session hint). */
const STREAM_JSON_NO_META = '{"role":"assistant","content":"Hello from kimi"}\n';

describe("KimiProvider", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // ─── 1. Exact arg construction ──────────────────────────────────────────────

  describe("MCP config", () => {
    it("emits Kimi's HTTP mcpServers map keyed by name", () => {
      const json = buildKimiMcpConfig([
        { name: "tracker", url: "http://127.0.0.1:9099/mcp/tracker" },
        { name: "mesh", url: "http://127.0.0.1:9099/mcp/mesh" },
      ]);

      expect(JSON.parse(json)).toEqual({
        mcpServers: {
          tracker: { url: "http://127.0.0.1:9099/mcp/tracker" },
          mesh: { url: "http://127.0.0.1:9099/mcp/mesh" },
        },
      });
    });

    it("merges unsandboxed root servers into Kimi's discovery config", async () => {
      const kimiCodeHome = mkdtempSync(join(tmpdir(), "kimi-root-mcp-"));
      const configPath = join(kimiCodeHome, "mcp.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          mcpServers: { user: { url: "http://keep" } },
          other: true,
        })
      );
      const previousKimiCodeHome = process.env.KIMI_CODE_HOME;
      process.env.KIMI_CODE_HOME = kimiCodeHome;

      let configDuringSpawn: Record<string, unknown> | undefined;
      vi.mocked(spawn).mockImplementation(() => {
        configDuringSpawn = JSON.parse(readFileSync(kimiMcpConfigPath(), "utf-8")) as Record<
          string,
          unknown
        >;
        return makeMockChild({
          stdout: STREAM_JSON_NO_META,
        }) as unknown as ChildProcessWithoutNullStreams;
      });

      try {
        const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
        await provider.run({
          prompt: "test",
          cwd: "/tmp",
          mcpServers: [{ name: "inbox", url: "http://127.0.0.1:5555/mcp/root-token" }],
        });

        expect(configDuringSpawn).toEqual({
          mcpServers: {
            user: { url: "http://keep" },
            inbox: { url: "http://127.0.0.1:5555/mcp/root-token" },
          },
          other: true,
        });
        expect(statSync(configPath).mode & 0o777).toBe(0o600);
      } finally {
        if (previousKimiCodeHome === undefined) {
          delete process.env.KIMI_CODE_HOME;
        } else {
          process.env.KIMI_CODE_HOME = previousKimiCodeHome;
        }
        rmSync(kimiCodeHome, { recursive: true, force: true });
      }
    });

    it("creates a missing unsandboxed discovery config", () => {
      const root = mkdtempSync(join(tmpdir(), "kimi-mcp-merge-"));
      const configPath = join(root, "nested", "mcp.json");
      try {
        mergeKimiMcpConfig(configPath, [
          { name: "tracker", url: "http://127.0.0.1:5555/mcp/tracker" },
        ]);
        expect(JSON.parse(readFileSync(configPath, "utf-8"))).toEqual({
          mcpServers: {
            tracker: { url: "http://127.0.0.1:5555/mcp/tracker" },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("writes sandboxed mcp.json under host tmpdir, binds it into KIMI_CODE_HOME, and cleans it up", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      let bindSource: string | undefined;
      let sourceContent: string | undefined;
      vi.mocked(spawn).mockImplementation((_cmd, argv) => {
        const args = argv as string[];
        for (let j = 0; j < args.length - 2; j++) {
          if (args[j] === "--ro-bind" && args[j + 2] === SANDBOX_KIMI_MCP_CONFIG_PATH) {
            bindSource = args[j + 1];
            sourceContent = readFileSync(bindSource, "utf-8");
          }
        }
        return makeMockChild({
          stdout: STREAM_JSON_NO_META,
        }) as unknown as ChildProcessWithoutNullStreams;
      });

      await provider.run({
        prompt: "test",
        cwd: "/tmp",
        sandbox: { worktreePath: "/tmp/test-worktree" },
        mcpServers: [{ name: "tracker", url: "http://127.0.0.1:5555/mcp/secret-token" }],
      });

      expect(bindSource).toBeDefined();
      expect(dirname(bindSource as string)).toBe(tmpdir());
      expect((bindSource as string).startsWith("/tmp/test-worktree")).toBe(false);
      expect(JSON.parse(sourceContent as string)).toEqual({
        mcpServers: {
          tracker: { url: "http://127.0.0.1:5555/mcp/secret-token" },
        },
      });
      expect(existsSync(bindSource as string)).toBe(false);
    });

    it("cleans up the MCP temp config if synchronous sandbox setup throws", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      // Steer Kimi's temp-file write into a directory we control so we can assert
      // absence by path without touching the file contents.
      const tempDir = mkdtempSync(join(tmpdir(), "kimi-throw-"));
      const prevTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = tempDir;

      const originalImpl = execFileSyncFn.getMockImplementation();
      execFileSyncFn.mockImplementation((command: string, args: string[]) => {
        if (command === "bwrap" && args[0] === "--version") return "bwrap version";
        if (command === "which" && args[0] === "kimi") {
          throw new Error("kimi not found");
        }
        throw new Error(`Unexpected execFileSync: ${command} ${args.join(" ")}`);
      });

      try {
        await expect(
          provider.run({
            prompt: "test",
            cwd: "/tmp",
            sandbox: { worktreePath: "/tmp/test-worktree" },
            mcpServers: [{ name: "tracker", url: "http://127.0.0.1:5555/mcp/secret-token" }],
          })
        ).rejects.toThrow("kimi not found");

        const remaining = readdirSync(tempDir).filter((name) => name.startsWith("rusa-mcp-kimi-"));
        expect(remaining).toHaveLength(0);
      } finally {
        if (prevTmpdir === undefined) {
          delete process.env.TMPDIR;
        } else {
          process.env.TMPDIR = prevTmpdir;
        }
        rmSync(tempDir, { recursive: true, force: true });
        if (originalImpl) {
          execFileSyncFn.mockImplementation(originalImpl);
        } else {
          execFileSyncFn.mockRestore();
        }
      }
    });
  });

  describe("arg construction", () => {
    it("emits exact target invocation: -p <prompt> --output-format stream-json --add-dir <cwd>", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      await provider.run({ prompt: "do the thing", cwd: "/my/worktree" });

      expect(spawn).toHaveBeenCalledWith(
        "kimi",
        ["-p", "do the thing", "--output-format", "stream-json", "--add-dir", "/my/worktree"],
        expect.objectContaining({ cwd: "/my/worktree" })
      );
    });

    it("does NOT emit -y, -S, -c, --yolo, --session, --continue, --quiet, -w flags", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      await provider.run({ prompt: "test", cwd: "/tmp" });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      // Legacy flags must be absent
      expect(callArgs).not.toContain("-y");
      expect(callArgs).not.toContain("--yolo");
      expect(callArgs).not.toContain("-S");
      expect(callArgs).not.toContain("--session");
      expect(callArgs).not.toContain("-c");
      expect(callArgs).not.toContain("--continue");
      expect(callArgs).not.toContain("--quiet");
      expect(callArgs).not.toContain("-w");
    });

    it("includes --output-format stream-json in the args", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      await provider.run({ prompt: "test", cwd: "/tmp" });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      expect(callArgs).toContain("--output-format");
      expect(callArgs).toContain("stream-json");
    });

    it("includes -m <model> when model is set", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config, "kimi-k2-5p");

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      await provider.run({ prompt: "test", cwd: "/tmp" });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      expect(callArgs).toContain("-m");
      expect(callArgs).toContain("kimi-k2-5p");
    });
  });

  describe("token accounting", () => {
    it("attaches current Kimi Code usage.record fields to a completed sandbox result", async () => {
      const worktreePath = mkdtempSync(join(tmpdir(), "kimi-token-usage-"));
      const sessionId = "session_6c2ad3ad-abcd-1234-ef56-000000000001";
      const storeDir = kimiSessionStoreDir(worktreePath);
      const wirePath = join(
        storeDir,
        "sessions",
        "fixture",
        sessionId,
        "agents",
        "main",
        "wire.jsonl"
      );
      mkdirSync(dirname(wirePath), { recursive: true });
      // Path mirrors kimi-code 0.42.0's `sessions/<workspace>/<session>/agents/<agent>/wire.jsonl`
      // (agent-core-v2 sessionLifecycle/internal/addressing.ts), which the sandbox binds from
      // `kimiSessionStoreDir(...)/sessions` (see sandbox.ts).
      const futureTime = Date.now() + 60_000;
      writeFileSync(
        wirePath,
        readFileSync(
          join(import.meta.dirname, "fixtures", "token-kimi-code-success.jsonl"),
          "utf8"
        ).replace(/"time":\d+/g, `"time":${futureTime}`)
      );
      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_WITH_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      try {
        const result = await new KimiProvider(
          "kimi",
          { cliCommand: "kimi" },
          "kimi-for-coding"
        ).run({
          prompt: "test",
          cwd: worktreePath,
          sandbox: { worktreePath },
        });

        expect(result.success).toBe(true);
        expect(result.tokenUsage).toMatchObject({
          provider: "kimi",
          model: "kimi-for-coding",
          uncachedInput: 22810,
          cacheRead: 10993,
          output: 966,
        });
      } finally {
        rmSync(worktreePath, { recursive: true, force: true });
        rmSync(storeDir, { recursive: true, force: true });
      }
    });
  });

  // ─── 2. Exit codes and basic I/O ────────────────────────────────────────────

  describe("exit codes and basic I/O", () => {
    it("returns success=true and exitCode=0 on clean exit", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_NO_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
    });

    it("extracts assistant content as output from stream-json", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_WITH_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.output).toBe("KIMI_SJ_OK");
    });

    it("collects stderr into the durable record without forwarding it to live output (issue #210)", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_NO_META,
          stderr: "some stderr noise",
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const stderrChunks: string[] = [];
      const allChunks: string[] = [];
      const result = await provider.run({
        prompt: "test",
        cwd: "/tmp",
        onStderr: (c) => stderrChunks.push(c),
        onChunk: (c) => allChunks.push(c),
      });

      expect(stderrChunks.join("")).toContain("some stderr noise");
      // The rendered stderr stream (TUI noise) must not reach the live dashboard path.
      expect(allChunks.join("")).not.toContain("some stderr noise");
      // output comes from parsed assistant content (not raw)
      expect(result.output).toBe("Hello from kimi");
    });

    it("returns success=false and non-zero exitCode on CLI failure", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ exitCode: 1 }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
    });

    it("forwards stdout chunks to onStdout callback", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const received: string[] = [];
      await provider.run({
        prompt: "test",
        cwd: "/tmp",
        onStdout: (c) => received.push(c),
      });

      expect(received.join("")).toBe(STREAM_JSON_NO_META);
    });
  });

  // ─── 3. Output parsing — stream-json ────────────────────────────────────────

  describe("output parsing — stream-json", () => {
    it("extracts session_id from the resume_hint meta line (structured field access)", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_WITH_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.sessionId).toBe("session_6c2ad3ad-abcd-1234-ef56-000000000001");
    });

    it("returns sessionId=undefined when no meta line is present", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.sessionId).toBeUndefined();
    });

    it("uses last assistant content when multiple assistant lines are present", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      const multiAssistant = [
        '{"role":"assistant","content":"First chunk"}\n',
        '{"role":"assistant","content":"Final answer"}\n',
      ].join("");

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: multiAssistant }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.output).toBe("Final answer");
    });

    it("gracefully handles non-JSON lines mixed in (e.g. stderr interleave)", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      const mixedOutput = [
        "some non-json line\n",
        '{"role":"assistant","content":"Clean output"}\n',
        "another non-json line\n",
      ].join("");

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: mixedOutput }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      expect(result.output).toBe("Clean output");
      expect(result.success).toBe(true);
    });
  });

  // ─── 4. Session / resume mapping ────────────────────────────────────────────

  describe("session/resume mapping", () => {
    it("passes no session flags when opts.session is absent (fresh run)", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({ prompt: "test", cwd: "/tmp" });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      // No session flags at all for a fresh run
      expect(callArgs).not.toContain("-r");
      expect(callArgs).not.toContain("-S");
      expect(callArgs).not.toContain("-c");
      expect(callArgs).not.toContain("--session");
      expect(callArgs).not.toContain("--continue");
      // sessionId comes from output; no meta line → undefined
      expect(result.sessionId).toBeUndefined();
    });

    it("passes no session flags when opts.session has no id (fresh run); sessionId captured from output", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_WITH_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({
        prompt: "test",
        cwd: "/tmp",
        session: {}, // no id → fresh run, let kimi assign
      });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      // No self-generated session flags
      expect(callArgs).not.toContain("-S");
      expect(callArgs).not.toContain("-c");
      expect(callArgs).not.toContain("-r");

      // sessionId comes from the meta line in the output
      expect(result.sessionId).toBe("session_6c2ad3ad-abcd-1234-ef56-000000000001");
    });

    it("resumes an existing session with -r <id> when session.id is provided", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({
          stdout: STREAM_JSON_WITH_META,
        }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: "session_existing-abc-123" },
      });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      expect(callArgs).toContain("-r");
      expect(callArgs).toContain("session_existing-abc-123");
      // Must NOT use legacy session flags
      expect(callArgs).not.toContain("-S");
      expect(callArgs).not.toContain("-c");

      // sessionId from the output (the meta line from resumed session)
      expect(result.sessionId).toBe("session_6c2ad3ad-abcd-1234-ef56-000000000001");
    });

    it("does NOT self-generate a session id — sessionId always captured from output", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      // Output with no meta line → sessionId must be undefined, not a self-generated value
      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const result = await provider.run({
        prompt: "test",
        cwd: "/tmp",
        session: {}, // fresh run — no self-gen
      });

      // No -S flag, no self-generated sessionId
      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      expect(callArgs).not.toContain("-S");
      expect(result.sessionId).toBeUndefined();
    });
  });

  // ─── 5. Bwrap sandbox ───────────────────────────────────────────────────────

  describe("bwrap sandbox wrapping", () => {
    it("wraps command in bwrap with the correct kimi-code args when sandbox is provided", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const sandboxOptions = {
        worktreePath: "/tmp/test-worktree",
      };

      await provider.run({
        prompt: "test prompt",
        cwd: "/tmp",
        sandbox: sandboxOptions,
      });

      // Expect bwrap to be the command wrapping kimi with kimi-code flags
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(
        "bwrap",
        expect.arrayContaining([
          "--",
          "/usr/local/bin/kimi",
          "-p",
          "test prompt",
          "--output-format",
          "stream-json",
          "--add-dir",
          "/tmp/test-worktree",
        ]),
        expect.objectContaining({
          cwd: "/", // cwd for bwrap itself is root; chdir handles in-sandbox path
        })
      );

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      // Legacy flags must not be present
      expect(callArgs).not.toContain("-y");
      expect(callArgs).not.toContain("--yolo");
      expect(callArgs).not.toContain("-S");
      expect(callArgs).not.toContain("-c");
      expect(callArgs).not.toContain("--quiet");
      expect(callArgs).not.toContain("-w");
      // No model arg since none was set
      expect(callArgs).not.toContain("-m");
      expect(callArgs).not.toContain("--model");
    });

    it("uses worktreePath for --add-dir when running inside sandbox", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      vi.mocked(spawn).mockReturnValue(
        makeMockChild({ stdout: STREAM_JSON_NO_META }) as unknown as ChildProcessWithoutNullStreams
      );

      const sandboxOptions = {
        worktreePath: "/sandbox/worktree",
      };

      await provider.run({
        prompt: "test",
        cwd: "/host/cwd",
        sandbox: sandboxOptions,
      });

      const callArgs = vi.mocked(spawn).mock.calls[0][1];
      const addDirIdx = callArgs.indexOf("--add-dir");
      expect(addDirIdx).toBeGreaterThanOrEqual(0);
      // Must use worktreePath, not the host cwd
      expect(callArgs[addDirIdx + 1]).toBe("/sandbox/worktree");
    });
  });

  // ─── 6. Cancellation ────────────────────────────────────────────────────────

  describe("cancellation", () => {
    it("returns cancelled=true and exitCode 143 when aborted via AbortSignal", async () => {
      const config: ProviderConfig = { cliCommand: "kimi" };
      const provider = new KimiProvider("kimi", config);

      const abortController = new AbortController();

      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        kill: (sig?: string) => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn(() => {
        // Simulate signal-driven termination
        setTimeout(() => child.emit("close", null, "SIGTERM"), 5);
      });

      vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcessWithoutNullStreams);

      const runPromise = provider.run({
        prompt: "test",
        cwd: "/tmp",
        signal: abortController.signal,
      });

      setTimeout(() => abortController.abort(), 10);

      const result = await runPromise;
      expect(result.cancelled).toBe(true);
      expect(result.exitCode).toBe(143);
    });
  });
});

describe("KimiProvider live-output normalization (issue #210)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  async function runWithStream(stdout: string): Promise<{
    result: Awaited<ReturnType<KimiProvider["run"]>>;
    live: string[];
  }> {
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({ stdout }) as unknown as ChildProcessWithoutNullStreams
    );
    const live: string[] = [];
    const result = await provider.run({
      prompt: "test",
      cwd: "/tmp",
      onChunk: (c) => live.push(c),
    });
    return { result, live };
  }

  const line = (o: unknown) => `${JSON.stringify(o)}\n`;

  // Shape verified against kimi-code 0.40.1's PromptJsonWriter: assistant text
  // and tool_calls flush together at step boundaries; tool results arrive as
  // role:"tool" lines carrying the full output body.
  const TOOL_STREAM =
    line({
      role: "assistant",
      content: "Let me check the files.",
      tool_calls: [
        {
          type: "function",
          id: "call_1",
          function: { name: "Bash", arguments: '{"command":"ls"}' },
        },
      ],
    }) +
    line({ role: "tool", tool_call_id: "call_1", content: `file a\n${"o".repeat(600)}` }) +
    line({ role: "assistant", content: "Found it." }) +
    line({ type: "goal.summary", goalId: null, status: "complete" });

  it("streams assistant text and concise tool notices without raw JSON", async () => {
    const { result, live } = await runWithStream(TOOL_STREAM);
    const liveText = live.join("");

    expect(liveText).toContain("Let me check the files.");
    expect(liveText).toContain("[Executing Bash...]");
    expect(liveText).toContain("Found it.");
    expect(liveText).not.toContain('"tool_call_id"');
    expect(result.output).toBe("Found it.");
  });

  it("suppresses successful tool-result bodies from live output while ticking liveness", async () => {
    const { live } = await runWithStream(TOOL_STREAM);
    const liveText = live.join("");

    expect(liveText).not.toContain("file a");
    // Result arrival signals liveness even though the body is suppressed.
    expect(live).toContain("");
  });

  it("keeps bounded tool errors visible", async () => {
    const errorBody = `Error: command failed: ${"e".repeat(500)}`;
    const { live } = await runWithStream(
      line({ role: "assistant", content: "Trying." }) +
        line({ role: "tool", tool_call_id: "call_1", content: errorBody }) +
        line({ role: "assistant", content: "Recovered." })
    );
    const liveText = live.join("");

    expect(liveText).toContain("[Tool error:");
    expect(liveText).toContain("command failed:");
    expect(liveText).not.toContain("e".repeat(300));
  });

  it("surfaces retry notices from the meta stream, bounded", async () => {
    const { live } = await runWithStream(
      line({
        role: "meta",
        type: "turn.step.retrying",
        failed_attempt: 1,
        next_attempt: 2,
        max_attempts: 5,
        delay_ms: 1000,
        error_name: "RateLimitError",
        error_message: `slow down ${"r".repeat(400)}`,
        status_code: 429,
      }) + line({ role: "assistant", content: "OK" })
    );
    const liveText = live.join("");

    expect(liveText).toContain("RateLimitError");
    expect(liveText).toContain("attempt 2/5");
    expect(liveText).not.toContain("r".repeat(300));
  });

  it("still captures the session id from the resume hint", async () => {
    const { result } = await runWithStream(
      line({ role: "assistant", content: "Done" }) +
        line({
          role: "meta",
          type: "session.resume_hint",
          session_id: "session_6c2ad3ad-abcd-1234-ef56-000000000099",
        })
    );
    expect(result.sessionId).toBe("session_6c2ad3ad-abcd-1234-ef56-000000000099");
  });
});

describe("KimiProvider failure error pass-through (issue #1405)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const line = (o: unknown) => `${JSON.stringify(o)}\n`;

  it("carries the stream error name, message and status code after assistant text on non-zero exit", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    const stdout =
      line({ role: "assistant", content: "Checking the repository state." }) +
      line({
        role: "meta",
        type: "turn.step.retrying",
        failed_attempt: 1,
        next_attempt: 2,
        max_attempts: 3,
        delay_ms: 1000,
        error_name: "quota_exhausted",
        error_message: "Weekly quota exhausted",
        status_code: 429,
      });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams
    );

    const result = await provider.run({ prompt: "test", cwd: "/tmp" });
    expect(result.success).toBe(false);
    expect(result.output).toContain("Checking the repository state.");
    const diagnostic = failureDiagnostic(result);
    expect(diagnostic).toContain("quota_exhausted");
    expect(diagnostic).toContain("429");
    expect(diagnostic).toContain("Weekly quota exhausted");
  });

  it("carries the stream error name and status code when there is no assistant text", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    const stdout = line({
      role: "meta",
      type: "turn.step.retrying",
      failed_attempt: 1,
      next_attempt: 2,
      max_attempts: 3,
      delay_ms: 1000,
      error_name: "quota_exhausted",
      error_message: "5-hour window exhausted",
      status_code: 429,
    });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams
    );

    const result = await provider.run({ prompt: "test", cwd: "/tmp" });
    expect(result.success).toBe(false);
    const diagnostic = failureDiagnostic(result);
    expect(diagnostic).toContain("quota_exhausted");
    expect(diagnostic).toContain("429");
  });

  it("leaves a successful run's output unchanged even after a retried error", async () => {
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    const stdout =
      line({
        role: "meta",
        type: "turn.step.retrying",
        failed_attempt: 1,
        next_attempt: 2,
        max_attempts: 3,
        delay_ms: 1000,
        error_name: "RateLimitError",
        error_message: "slow down",
        status_code: 429,
      }) + line({ role: "assistant", content: "Recovered cleanly." });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({ stdout, exitCode: 0 }) as unknown as ChildProcessWithoutNullStreams
    );

    const result = await provider.run({ prompt: "test", cwd: "/tmp" });
    expect(result.success).toBe(true);
    expect(result.output).toBe("Recovered cleanly.");
  });

  it("carries type:'error' stream lines on non-zero exit", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    const stdout = line({
      type: "error",
      code: "session_occupied",
      message: "Session is currently in use by another process",
    });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams
    );

    const result = await provider.run({ prompt: "test", cwd: "/tmp" });
    expect(result.success).toBe(false);
    const diagnostic = failureDiagnostic(result);
    expect(diagnostic).toContain("session_occupied");
    expect(diagnostic).toContain("Session is currently in use");
  });

  // Log lines below are SOURCE-DERIVED from the Kimi 2.9.1 file-log formatter
  // (`${toISOString()} ${LABEL} ${msg}  ${key=value pairs}`, label "WARN " padded to
  // five characters) and `logRequestFailure`'s context keys. They are not a recorded
  // incident line; replace with a sanitized recorded sample when one is available.
  const failureLogLine = (ts: string, pairs: string) => `${ts} WARN  llm request failed  ${pairs}`;

  /**
   * Lay out a Kimi store like KIMI_CODE_HOME: `session_index.jsonl` plus
   * `sessions/<bucket>/<id>/logs/kimi-code.log`. `indexDirRoot` is the root the
   * index records `sessionDir` under (the in-sandbox `/tmp/kimi-home` for sandboxed runs).
   */
  async function writeKimiStore(
    storeRoot: string,
    indexDirRoot: string,
    sessions: Record<string, string[]>,
    globalLog?: string[]
  ): Promise<void> {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(storeRoot, { recursive: true });
    const index: string[] = [];
    for (const [id, logLines] of Object.entries(sessions)) {
      const logDir = join(storeRoot, "sessions", "wd_1405", id, "logs");
      mkdirSync(logDir, { recursive: true });
      writeFileSync(join(logDir, "kimi-code.log"), `${logLines.join("\n")}\n`);
      index.push(
        JSON.stringify({
          sessionId: id,
          sessionDir: `${indexDirRoot}/sessions/wd_1405/${id}`,
          workDir: "/work",
        })
      );
    }
    writeFileSync(join(storeRoot, "session_index.jsonl"), `${index.join("\n")}\n`);
    if (globalLog) {
      mkdirSync(join(storeRoot, "logs"), { recursive: true });
      writeFileSync(join(storeRoot, "logs", "kimi-code.log"), `${globalLog.join("\n")}\n`);
    }
  }

  async function withKimiHome<T>(fn: (kimiHome: string) => Promise<T>): Promise<T> {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const kimiHome = mkdtempSync(join(tmpdir(), "kimi-home-1405-"));
    const prev = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = kimiHome;
    try {
      return await fn(kimiHome);
    } finally {
      if (prev === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = prev;
      rmSync(kimiHome, { recursive: true, force: true });
    }
  }

  function mockFailedRun(stdout: string): void {
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams
    );
  }

  const SESSION = "session_1405-target";
  const resumeHint = (id: string) =>
    line({ role: "meta", type: "session.resume_hint", session_id: id });

  it("falls back to the failed run's own session log, after run start, when stdout carries no error", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const oldTs = new Date(Date.now() - 60_000).toISOString();
      const currentTs = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [
          failureLogLine(
            oldTs,
            "model=k2 errorName=stale_old_error errorMessage=old statusCode=500"
          ),
          failureLogLine(
            currentTs,
            'model=k2 errorName=quota_exhausted errorMessage="weekly limit reached" statusCode=429'
          ),
        ],
      });
      mockFailedRun(line({ role: "assistant", content: "Working on tests." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      expect(result.success).toBe(false);
      expect(result.output).toContain("Working on tests.");
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("quota_exhausted (429): weekly limit reached");
      expect(diagnostic).not.toContain("stale_old_error");
    });
  });

  it("returns no log line when the run's session is absent from the index, ignoring other sessions and the global log", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(
        kimiHome,
        kimiHome,
        {
          // A foreign session whose id contains the run's id as a substring.
          [`${SESSION}-other`]: [
            failureLogLine(ts, "errorName=foreign_session_error statusCode=500"),
          ],
        },
        [failureLogLine(ts, "errorName=global_log_error statusCode=503")]
      );
      mockFailedRun(line({ role: "assistant", content: "Still working." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      expect(result.success).toBe(false);
      expect(result.output).toBe("Still working.");
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).not.toContain("foreign_session_error");
      expect(diagnostic).not.toContain("global_log_error");
      expect(diagnostic).not.toContain("terminal error");
    });
  });

  describe("session-store boundary on the host read", () => {
    const LEAK = "errorName=outside_store_error statusCode=500";

    async function expectBareDiagnostic(content: string): Promise<void> {
      const { failureDiagnostic } = await import("../actor/failure-sink.js");
      mockFailedRun(line({ role: "assistant", content }));
      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      expect(result.success).toBe(false);
      expect(result.output).toBe(content);
      expect(failureDiagnostic(result)).not.toContain("outside_store_error");
    }

    async function withOutsideDir<T>(fn: (outside: string) => Promise<T>): Promise<T> {
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const outside = mkdtempSync(join(tmpdir(), "kimi-outside-1405-"));
      try {
        return await fn(outside);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }

    it("ignores a session log symlinked to a file outside the store", async () => {
      const { rmSync, symlinkSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      await withKimiHome((kimiHome) =>
        withOutsideDir(async (outside) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, { [SESSION]: [] });
          const target = join(outside, "kimi-code.log");
          writeFileSync(target, `${failureLogLine(ts, LEAK)}\n`);
          const logPath = join(kimiHome, "sessions", "wd_1405", SESSION, "logs", "kimi-code.log");
          rmSync(logPath);
          symlinkSync(target, logPath);
          await expectBareDiagnostic("Symlinked log.");
        })
      );
    });

    it("ignores a session directory symlinked outside the store", async () => {
      const { mkdirSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      await withKimiHome((kimiHome) =>
        withOutsideDir(async (outside) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, { [SESSION]: [] });
          mkdirSync(join(outside, "logs"));
          writeFileSync(join(outside, "logs", "kimi-code.log"), `${failureLogLine(ts, LEAK)}\n`);
          const sessionDir = join(kimiHome, "sessions", "wd_1405", SESSION);
          rmSync(sessionDir, { recursive: true });
          symlinkSync(outside, sessionDir);
          await expectBareDiagnostic("Symlinked session dir.");
        })
      );
    });

    it("ignores a session index symlinked outside the store", async () => {
      const { renameSync, symlinkSync } = await import("node:fs");
      const { join } = await import("node:path");
      await withKimiHome((kimiHome) =>
        withOutsideDir(async (outside) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {
            [SESSION]: [failureLogLine(ts, LEAK)],
          });
          const indexPath = join(kimiHome, "session_index.jsonl");
          const moved = join(outside, "session_index.jsonl");
          renameSync(indexPath, moved);
          symlinkSync(moved, indexPath);
          await expectBareDiagnostic("Symlinked index.");
        })
      );
    });

    it("ignores a non-regular file where the session log should be", async () => {
      // node:child_process is mocked in this file; load the real one through require.
      const { createRequire } = await import("node:module");
      const { execFileSync } = createRequire(import.meta.url)(
        "node:child_process"
      ) as typeof import("node:child_process");
      const { mkdirSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      await withKimiHome(async (kimiHome) => {
        await writeKimiStore(kimiHome, kimiHome, { [SESSION]: [] });
        const logPath = join(kimiHome, "sessions", "wd_1405", SESSION, "logs", "kimi-code.log");
        rmSync(logPath);
        mkdirSync(logPath);
        await expectBareDiagnostic("Directory log.");
        rmSync(logPath, { recursive: true });
        // A FIFO would block a plain open-for-read; the non-blocking open plus the fd
        // type check must reject it without hanging.
        execFileSync("mkfifo", [logPath]);
        await expectBareDiagnostic("FIFO log.");
      });
    });
  });

  /**
   * Append a session the way Kimi 2.9.1 creates one: its index entry (written at
   * session creation, before the first turn), its main-agent wire opening with the
   * session metadata and a `turn.prompt` carrying the prompt verbatim (written when
   * the turn begins, before the provider request), and its session log. Record
   * shapes follow a local Kimi 2.9.1 run against a loopback stub (PR #1407).
   * `prompt: null` models a session that never reached its first turn.
   */
  function appendKimiSession(
    storeRoot: string,
    indexDirRoot: string,
    id: string,
    logLines: string[],
    prompt: string | null = "test"
  ): void {
    const sessionPath = join(storeRoot, "sessions", "wd_1405", id);
    mkdirSync(join(sessionPath, "logs"), { recursive: true });
    writeFileSync(join(sessionPath, "logs", "kimi-code.log"), `${logLines.join("\n")}\n`);
    mkdirSync(join(sessionPath, "agents", "main"), { recursive: true });
    const wire = [
      { type: "metadata", protocol_version: "1.5", created_at: Date.now() },
      { type: "profile.bind", agentId: "main", systemPrompt: "synthetic system prompt" },
      ...(prompt === null
        ? []
        : [
            {
              type: "turn.prompt",
              agentId: "main",
              input: [{ type: "text", text: prompt }],
              origin: { kind: "user" },
              turnId: 0,
              trigger: "normal",
            },
          ]),
    ];
    writeFileSync(
      join(sessionPath, "agents", "main", "wire.jsonl"),
      `${wire.map((r) => JSON.stringify(r)).join("\n")}\n`
    );
    appendFileSync(
      join(storeRoot, "session_index.jsonl"),
      `${JSON.stringify({ sessionId: id, sessionDir: `${indexDirRoot}/sessions/wd_1405/${id}`, workDir: "/work" })}\n`
    );
  }

  interface AppendedSession {
    logLines: string[];
    prompt?: string | null;
  }

  /** A failed run whose spawn creates `sessions` in the store while it runs. */
  function mockFailedRunCreating(
    storeRoot: string,
    indexDirRoot: string,
    sessions: Record<string, string[] | AppendedSession>,
    stdout: string,
    afterAppend?: () => void
  ): void {
    vi.mocked(spawn).mockImplementationOnce((() => {
      for (const [id, spec] of Object.entries(sessions)) {
        const { logLines, prompt } = Array.isArray(spec)
          ? { logLines: spec, prompt: undefined }
          : spec;
        appendKimiSession(storeRoot, indexDirRoot, id, logLines, prompt);
      }
      afterAppend?.();
      return makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams;
    }) as unknown as typeof spawn);
  }

  const runFresh = (prompt = "test") =>
    new KimiProvider("kimi", { cliCommand: "kimi" }).run({ prompt, cwd: "/tmp", session: {} });

  // Kimi 2.9.1 emits session.resume_hint only after a turn completes, so a failed
  // fresh run (no prior -r id) has no session id in its output, and it has no
  // launch flag that names a new session. A fresh run's session is attributed only
  // when its first `turn.prompt` is exactly this run's prompt.
  describe("fresh session (no prior -r id, no resume hint)", () => {
    // Sanitized from the recorded #1405 19:09 UTC session-log line root supplied:
    // key order and the `WARN  ` / double-space layout are as recorded; the
    // timestamp is moved into the run window and the message is a placeholder.
    const recordedRefusal = (ts: string) =>
      `${ts} WARN  llm request failed  turnStep=0.1 model=kimi-code/k3 errorName=quota_exhausted errorMessage="<redacted weekly limit>" statusCode=429`;
    const PROMPT = "Synthetic #1405 fresh-run prompt\nwith a second line.";

    it("delivers the recorded refusal shape to the parent through the failure sink, despite a competing session", async () => {
      const { routeRunFailure } = await import("../actor/failure-sink.js");
      await withKimiHome(async (kimiHome) => {
        const ts = new Date(Date.now() + 5_000).toISOString();
        // An existing session refusing inside the same window.
        await writeKimiStore(kimiHome, kimiHome, {
          session_existing: [failureLogLine(ts, "errorName=existing_refusal statusCode=500")],
        });
        // A concurrent fresh session is created and refuses during this run too.
        mockFailedRunCreating(
          kimiHome,
          kimiHome,
          {
            session_competing: {
              logLines: [failureLogLine(ts, "errorName=competing_refusal statusCode=503")],
              prompt: "a different actor's prompt",
            },
            [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT },
          },
          line({ role: "meta", type: "system.version", version: "2.9.1" })
        );

        const result = await runFresh(PROMPT);
        expect(result.success).toBe(false);
        expect(result.output).toContain(
          "[terminal error: quota_exhausted (429): <redacted weekly limit>]"
        );

        const toParent: string[] = [];
        await routeRunFailure(
          {
            actors: {
              get: (id: string) =>
                (id === "w1" ? { id: "w1", parentId: "root" } : undefined) as never,
            },
            sendToParent: (_to, body) => toParent.push(body),
            postToErrorChat: null,
            rootId: "root",
            log: () => {},
          },
          "w1",
          result,
          "kimi/kimi-code/k3 @ high",
          "run-1405"
        );
        expect(toParent).toHaveLength(1);
        expect(toParent[0]).toContain("provider run kimi/kimi-code/k3 @ high failed.");
        expect(toParent[0]).toContain("quota_exhausted (429): <redacted weekly limit>");
        expect(toParent[0]).not.toContain("competing_refusal");
        expect(toParent[0]).not.toContain("existing_refusal");
        expect(toParent[0]).not.toContain("turnStep");
        expect(toParent[0]).not.toContain("kimi-code/k3 errorName");
      });
    });

    it("carries the refusal for a sandboxed fresh run through the persisted store", async () => {
      const worktree = mkdtempSync(join(tmpdir(), "kimi-sandbox-1405-fresh-"));
      const storeRoot = kimiSessionStoreDir(worktree);
      try {
        const ts = new Date(Date.now() + 5_000).toISOString();
        await writeKimiStore(storeRoot, "/tmp/kimi-home", {
          session_earlier: [failureLogLine(ts, "errorName=earlier_session_error statusCode=500")],
        });
        mockFailedRunCreating(
          storeRoot,
          "/tmp/kimi-home",
          { [SESSION]: [failureLogLine(ts, "errorName=quota_exhausted statusCode=429")] },
          line({ role: "assistant", content: "Sandboxed fresh." })
        );

        const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
          prompt: "test",
          cwd: worktree,
          session: {},
          sandbox: { worktreePath: worktree },
        });
        expect(result.output).toBe("Sandboxed fresh.\n\n[terminal error: quota_exhausted (429)]");
      } finally {
        rmSync(worktree, { recursive: true, force: true });
        rmSync(storeRoot, { recursive: true, force: true });
      }
    });

    it("attributes nothing when the run never indexed itself and one concurrent fresh session is the sole append", async () => {
      await withKimiHome(async (kimiHome) => {
        const ts = new Date(Date.now() + 5_000).toISOString();
        await writeKimiStore(kimiHome, kimiHome, {});
        mockFailedRunCreating(
          kimiHome,
          kimiHome,
          {
            session_concurrent: {
              logLines: [failureLogLine(ts, "errorName=concurrent_refusal statusCode=503")],
              prompt: "a concurrent run's prompt",
            },
          },
          line({ role: "assistant", content: "No hint." })
        );
        expect((await runFresh(PROMPT)).output).toBe("No hint.");
      });
    });

    it("attributes nothing when two appended sessions both carry this run's prompt", async () => {
      await withKimiHome(async (kimiHome) => {
        const ts = new Date(Date.now() + 5_000).toISOString();
        await writeKimiStore(kimiHome, kimiHome, {});
        mockFailedRunCreating(
          kimiHome,
          kimiHome,
          {
            [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT },
            session_twin: {
              logLines: [failureLogLine(ts, "errorName=twin_refusal statusCode=503")],
              prompt: PROMPT,
            },
          },
          line({ role: "assistant", content: "No hint." })
        );
        expect((await runFresh(PROMPT)).output).toBe("No hint.");
      });
    });

    it("attributes nothing when the appended session has no prompt yet, or a near-miss prompt", async () => {
      await withKimiHome(async (kimiHome) => {
        const ts = new Date(Date.now() + 5_000).toISOString();
        await writeKimiStore(kimiHome, kimiHome, {});
        mockFailedRunCreating(
          kimiHome,
          kimiHome,
          { [SESSION]: { logLines: [recordedRefusal(ts)], prompt: null } },
          line({ role: "assistant", content: "No hint." })
        );
        expect((await runFresh(PROMPT)).output).toBe("No hint.");

        mockFailedRunCreating(
          kimiHome,
          kimiHome,
          { session_near_miss: { logLines: [recordedRefusal(ts)], prompt: `${PROMPT}\n` } },
          line({ role: "assistant", content: "No hint." })
        );
        expect((await runFresh(PROMPT)).output).toBe("No hint.");
      });
    });

    describe("an incompletely observed append attributes nothing", () => {
      const indexPath = (home: string) => join(home, "session_index.jsonl");

      it("when a malformed record was appended alongside the run's own", async () => {
        await withKimiHome(async (kimiHome) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {});
          mockFailedRunCreating(
            kimiHome,
            kimiHome,
            { [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT } },
            line({ role: "assistant", content: "No hint." }),
            () => appendFileSync(indexPath(kimiHome), '{"sessionId": "session_cut\n')
          );
          expect((await runFresh(PROMPT)).output).toBe("No hint.");
        });
      });

      it("when the appended range ends inside a record", async () => {
        await withKimiHome(async (kimiHome) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {});
          mockFailedRunCreating(
            kimiHome,
            kimiHome,
            { [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT } },
            line({ role: "assistant", content: "No hint." }),
            () => appendFileSync(indexPath(kimiHome), '{"sessionId":"session_partial","sessionD')
          );
          expect((await runFresh(PROMPT)).output).toBe("No hint.");
        });
      });

      it("when the appended range exceeds the read bound", async () => {
        await withKimiHome(async (kimiHome) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {});
          mockFailedRunCreating(
            kimiHome,
            kimiHome,
            { [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT } },
            line({ role: "assistant", content: "No hint." }),
            () => {
              // Unread sessions past the bound could include a prompt twin.
              const filler = JSON.stringify({
                sessionId: "session_filler",
                sessionDir: `${kimiHome}/sessions/wd_1405/session_filler`,
                workDir: "/work",
                pad: "x".repeat(70 * 1024),
              });
              appendFileSync(indexPath(kimiHome), `${filler}\n`);
            }
          );
          expect((await runFresh(PROMPT)).output).toBe("No hint.");
        });
      });

      it("when more sessions were appended than are examined", async () => {
        await withKimiHome(async (kimiHome) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {});
          const sessions: Record<string, AppendedSession> = {
            [SESSION]: { logLines: [recordedRefusal(ts)], prompt: PROMPT },
          };
          for (let i = 0; i < 8; i++) {
            sessions[`session_other_${i}`] = { logLines: [], prompt: `other ${i}` };
          }
          mockFailedRunCreating(
            kimiHome,
            kimiHome,
            sessions,
            line({ role: "assistant", content: "No hint." })
          );
          expect((await runFresh(PROMPT)).output).toBe("No hint.");
        });
      });
    });

    it("does not read a session wire symlinked outside the store", async () => {
      const { symlinkSync } = await import("node:fs");
      const outside = mkdtempSync(join(tmpdir(), "kimi-1405-wire-outside-"));
      try {
        await withKimiHome(async (kimiHome) => {
          const ts = new Date(Date.now() + 5_000).toISOString();
          await writeKimiStore(kimiHome, kimiHome, {});
          const outsideWire = join(outside, "wire.jsonl");
          writeFileSync(
            outsideWire,
            `${JSON.stringify({ type: "turn.prompt", agentId: "main", input: [{ type: "text", text: PROMPT }] })}\n`
          );
          mockFailedRunCreating(
            kimiHome,
            kimiHome,
            { [SESSION]: { logLines: [recordedRefusal(ts)], prompt: null } },
            line({ role: "assistant", content: "No hint." }),
            () => {
              const wire = join(
                kimiHome,
                "sessions",
                "wd_1405",
                SESSION,
                "agents",
                "main",
                "wire.jsonl"
              );
              rmSync(wire);
              symlinkSync(outsideWire, wire);
            }
          );
          expect((await runFresh(PROMPT)).output).toBe("No hint.");
        });
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it("attributes nothing when no session entry was appended or the index was replaced", async () => {
      const { renameSync } = await import("node:fs");
      await withKimiHome(async (kimiHome) => {
        const ts = new Date(Date.now() + 5_000).toISOString();
        // Pre-existing session only: nothing appended during the run.
        await writeKimiStore(kimiHome, kimiHome, {
          [SESSION]: [failureLogLine(ts, "errorName=quota_exhausted statusCode=429")],
        });
        mockFailedRun(line({ role: "assistant", content: "No hint." }));
        expect((await runFresh()).output).toBe("No hint.");

        // Index swapped for a different file during the run: the snapshot offset no
        // longer identifies what this run appended.
        vi.mocked(spawn).mockImplementationOnce((() => {
          const indexFile = join(kimiHome, "session_index.jsonl");
          const replacement = `${indexFile}.new`;
          writeFileSync(replacement, readFileSync(indexFile));
          renameSync(replacement, indexFile);
          appendKimiSession(kimiHome, kimiHome, "session_after_swap", [
            failureLogLine(ts, "errorName=swapped_index_error statusCode=500"),
          ]);
          return makeMockChild({
            stdout: line({ role: "assistant", content: "No hint." }),
            exitCode: 1,
          }) as unknown as ChildProcessWithoutNullStreams;
        }) as unknown as typeof spawn);
        expect((await runFresh()).output).toBe("No hint.");
      });
    });
  });

  // Defensive: Kimi 2.9.1 never sends a resume hint on a failed turn, but if a later
  // version does, the stream-reported id takes precedence over the requested one.
  it("prefers a stream-reported session id over the requested one when both are present", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [failureLogLine(ts, "errorName=stream_session_quota statusCode=429")],
        session_requested: [failureLogLine(ts, "errorName=requested_session_error statusCode=500")],
      });
      mockFailedRun(line({ role: "assistant", content: "Progress." }) + resumeHint(SESSION));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: "session_requested" },
      });
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("stream_session_quota (429)");
      expect(diagnostic).not.toContain("requested_session_error");
    });
  });

  it("keeps the leading fields of a log entry Kimi clipped inside a trailing quoted value", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [
          failureLogLine(
            ts,
            `model=k2 errorName=quota_exhausted errorMessage="weekly limit reached" statusCode=429 diagnostics="{\\"requestId\\":\\"${"x".repeat(200)}`
          ),
          "truncated",
        ],
      });
      mockFailedRun(line({ role: "assistant", content: "Progress." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("quota_exhausted (429): weekly limit reached");
      expect(result.output).not.toContain("requestId");
    });
  });

  it("forwards only errorName, statusCode and errorMessage from the log line", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [
          failureLogLine(
            ts,
            [
              "turnStep=3",
              'callerNote="attached by the request source"',
              "model=kimi-k2",
              "errorName=quota_exhausted",
              'errorMessage="Weekly quota exhausted"',
              "statusCode=429",
              'diagnostics="{\\"requestId\\":\\"trace-abc-123\\"}"',
            ].join(" ")
          ),
        ],
      });
      mockFailedRun(line({ role: "assistant", content: "Progress." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("quota_exhausted (429): Weekly quota exhausted");
      for (const leaked of [
        "turnStep",
        "callerNote",
        "attached by",
        "kimi-k2",
        "diagnostics",
        "requestId",
        "trace-abc-123",
      ]) {
        expect(result.output).not.toContain(leaked);
      }
    });
  });

  it("ignores the infinite-retry backoff warning and lines without errorName", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const t1 = new Date(Date.now() + 2_000).toISOString();
      const t2 = new Date(Date.now() + 4_000).toISOString();
      const t3 = new Date(Date.now() + 6_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [
          failureLogLine(t1, "errorName=terminal_quota statusCode=429"),
          `${t2} WARN  llm request failed; retrying indefinitely (KIMI_CODE_INFINITE_RETRY)  model=k2 attempt=4 delayMs=8000 errorName=backoff_only`,
          failureLogLine(t3, "kind=quota_exhausted attempts=3"),
        ],
      });
      mockFailedRun(line({ role: "assistant", content: "Progress." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("terminal_quota (429)");
      expect(diagnostic).not.toContain("backoff_only");
      expect(diagnostic).not.toContain("kind=");
    });
  });

  it("clears a recovered retry errorLine on subsequent assistant progress so a later non-retryable log failure is reported", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(kimiHome, kimiHome, {
        [SESSION]: [
          failureLogLine(
            ts,
            'errorName=quota_exhausted errorMessage="weekly limit reached" statusCode=429'
          ),
        ],
      });
      mockFailedRun(
        line({
          role: "meta",
          type: "turn.step.retrying",
          failed_attempt: 1,
          next_attempt: 2,
          max_attempts: 3,
          delay_ms: 1000,
          error_name: "transient_502",
          error_message: "Bad Gateway",
          status_code: 502,
        }) + line({ role: "assistant", content: "Recovered and continued working." })
      );

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      expect(result.success).toBe(false);
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("quota_exhausted");
      expect(diagnostic).not.toContain("transient_502");
    });
  });

  it("maps a sandboxed index entry's in-sandbox sessionDir into the persisted store", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    const { kimiSessionStoreDir } = await import("./sandbox.js");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const worktree = mkdtempSync(join(tmpdir(), "kimi-sandbox-1405-"));
    const storeRoot = kimiSessionStoreDir(worktree);
    try {
      const ts = new Date(Date.now() + 5_000).toISOString();
      await writeKimiStore(
        storeRoot,
        "/tmp/kimi-home",
        {
          [SESSION]: [failureLogLine(ts, "errorName=target_session_quota statusCode=429")],
          session_other: [failureLogLine(ts, "errorName=other_session_error statusCode=500")],
        },
        [failureLogLine(ts, "errorName=global_log_error statusCode=503")]
      );
      mockFailedRun(line({ role: "assistant", content: "Sandboxed progress." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: worktree,
        session: { id: SESSION },
        sandbox: { worktreePath: worktree },
      });
      expect(result.success).toBe(false);
      const diagnostic = failureDiagnostic(result);
      expect(diagnostic).toContain("target_session_quota (429)");
      expect(diagnostic).not.toContain("other_session_error");
      expect(diagnostic).not.toContain("global_log_error");
    } finally {
      rmSync(worktree, { recursive: true, force: true });
      rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it("rejects an index sessionDir that would escape the store", async () => {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    await withKimiHome(async (kimiHome) => {
      const ts = new Date(Date.now() + 5_000).toISOString();
      const escaped = join(kimiHome, "outside", SESSION, "logs");
      mkdirSync(escaped, { recursive: true });
      writeFileSync(
        join(escaped, "kimi-code.log"),
        `${failureLogLine(ts, "errorName=escaped_error")}\n`
      );
      writeFileSync(
        join(kimiHome, "session_index.jsonl"),
        `${JSON.stringify({ sessionId: SESSION, sessionDir: `${kimiHome}/sessions/../outside/${SESSION}` })}\n`
      );
      mockFailedRun(line({ role: "assistant", content: "Progress." }));

      const result = await new KimiProvider("kimi", { cliCommand: "kimi" }).run({
        prompt: "test",
        cwd: "/tmp",
        session: { id: SESSION },
      });
      expect(result.output).toBe("Progress.");
    });
  });

  it("bounds and sanitizes long terminal errors so key fields survive failureDiagnostic clipping", async () => {
    const { failureDiagnostic } = await import("../actor/failure-sink.js");
    const provider = new KimiProvider("kimi", { cliCommand: "kimi" });
    const stdout =
      line({ role: "assistant", content: "Progress: ".padEnd(500, "p") }) +
      line({
        role: "meta",
        type: "turn.step.retrying",
        error_name: "quota_exhausted",
        status_code: 429,
        error_message: `Weekly limit reached ${"x".repeat(600)}`,
      });
    vi.mocked(spawn).mockReturnValue(
      makeMockChild({
        stdout,
        stderr: "Prompt turn ended with reason: failed\n",
        exitCode: 1,
      }) as unknown as ChildProcessWithoutNullStreams
    );

    const result = await provider.run({ prompt: "test", cwd: "/tmp" });
    expect(result.success).toBe(false);
    const diagnostic = failureDiagnostic(result);
    expect(diagnostic).toContain("quota_exhausted");
    expect(diagnostic).toContain("status=429");
    expect(result.output).not.toContain("x".repeat(400));
  });
});
