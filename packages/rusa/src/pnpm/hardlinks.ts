import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, mkdir, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolvePnpmStorePath } from "../providers/sandbox.js";

// Everything here is asynchronous on purpose (#1379): a relink scan touches
// every package file in every idle worker, and the server's event loop must
// keep answering health checks and tool calls while it runs. Files are
// processed one at a time, which also bounds the filesystem load a scan adds.

export interface PnpmHardlinkProblem {
  file: string;
  reason: "not-linked" | "missing-store-file" | "not-same-inode";
  links: number;
  storeFile?: string;
}

export interface PnpmHardlinkCheckResult {
  projectDir: string;
  storeDir: string;
  sampled: number;
  problems: PnpmHardlinkProblem[];
}

export interface PnpmRelinkResult {
  projectDir: string;
  storeDir: string;
  scanned: number;
  relinked: number;
  alreadyLinked: number;
  missingStoreFile: number;
  failed: number;
  /** True when `shouldStop` ended the pass early; counts cover the files handled so far. */
  stopped: boolean;
}

/** ENOENT/ENOTDIR: the path is not there (as opposed to unreadable). */
function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function sameFile(a: string, b: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([stat(a), stat(b)]);
    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function storeFileForDigest(hex: string, storeDir: string): string {
  return join(storeDir, "files", hex.slice(0, 2), hex.slice(2));
}

/** The content-addressed store path for `file`'s current content. */
export async function pnpmStoreFileForContent(file: string, storeDir: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return storeFileForDigest(hash.digest("hex"), storeDir);
}

async function collectPackageFiles(root: string, limit: number | null): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];

  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;

    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === ".bin") continue;
        stack.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      out.push(path);
      if (limit !== null && out.length >= limit) return out;
    }
  }

  return out;
}

export function virtualStoreDir(projectDir: string): string {
  return join(projectDir, "node_modules", ".pnpm");
}

export async function readPnpmStoreDirFromModulesYaml(projectDir: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(join(projectDir, "node_modules", ".modules.yaml"), "utf8");
  } catch (err) {
    // Only an absent manifest falls back to the default store; a manifest that
    // exists but cannot be read is an error, as it was before #1379.
    if (isAbsent(err)) return null;
    throw err;
  }
  const match = /^storeDir:\s*(.+)\s*$/m.exec(text);
  return match ? match[1].trim().replace(/^['"]|['"]$/g, "") : null;
}

export async function checkPnpmHardlinks(opts: {
  projectDir: string;
  storeDir: string;
  sampleLimit?: number;
}): Promise<PnpmHardlinkCheckResult> {
  const sampleLimit = opts.sampleLimit ?? 64;
  const files = await collectPackageFiles(virtualStoreDir(opts.projectDir), sampleLimit);
  const problems: PnpmHardlinkProblem[] = [];

  for (const file of files) {
    const fileStat = await stat(file);
    const storeFile = await pnpmStoreFileForContent(file, opts.storeDir);
    if (!(await exists(storeFile))) {
      problems.push({ file, reason: "missing-store-file", links: fileStat.nlink });
      continue;
    }
    if (fileStat.nlink <= 1) {
      problems.push({ file, reason: "not-linked", links: fileStat.nlink, storeFile });
      continue;
    }
    if (!(await sameFile(file, storeFile))) {
      problems.push({ file, reason: "not-same-inode", links: fileStat.nlink, storeFile });
    }
  }

  return {
    projectDir: opts.projectDir,
    storeDir: opts.storeDir,
    sampled: files.length,
    problems,
  };
}

export async function relinkPnpmProject(opts: {
  projectDir: string;
  storeDir: string;
  dryRun?: boolean;
  /**
   * Polled before each file is counted or changed. Returning true ends the pass
   * without touching further files (#1379: a worker whose run starts while the
   * scan is suspended must be left alone from then on).
   */
  shouldStop?: () => boolean;
}): Promise<PnpmRelinkResult> {
  const files = await collectPackageFiles(virtualStoreDir(opts.projectDir), null);
  const result: PnpmRelinkResult = {
    projectDir: opts.projectDir,
    storeDir: opts.storeDir,
    scanned: 0,
    relinked: 0,
    alreadyLinked: 0,
    missingStoreFile: 0,
    failed: 0,
    stopped: false,
  };

  for (const file of files) {
    if (opts.shouldStop?.()) {
      result.stopped = true;
      break;
    }
    result.scanned += 1;
    const before = await stat(file);
    if (before.nlink > 1) {
      result.alreadyLinked += 1;
      continue;
    }
    const storeFile = await pnpmStoreFileForContent(file, opts.storeDir);
    // One stat of the store file answers both "is it there" and "is it already
    // this file" (`before` is the file's own stat).
    const storeStat = await stat(storeFile).catch(() => null);
    if (storeStat === null) {
      result.missingStoreFile += 1;
      continue;
    }
    if (storeStat.dev === before.dev && storeStat.ino === before.ino) {
      result.alreadyLinked += 1;
      continue;
    }
    // Everything above ran across awaits. The caller keeps the worker from
    // starting runs for the whole pass (ActorMesh.holdRuns); as a backstop,
    // liveness and the file's stat are re-checked as the last step before the
    // change: in a dry run before counting, otherwise after the store link is
    // staged at a temporary name and immediately before the single rename.
    //
    // Replace the file only if it is still the same unlinked file with the
    // same size and mtime, so a writer's content is never swapped for the
    // store's. This catches replacement (new inode) and resizing writes; a
    // same-size in-place rewrite inside one filesystem timestamp tick is not
    // visible to stat.
    const changedSinceHash = async (): Promise<boolean> => {
      const current = await stat(file).catch(() => null);
      return (
        current === null ||
        current.ino !== before.ino ||
        current.nlink !== before.nlink ||
        current.size !== before.size ||
        current.mtimeMs !== before.mtimeMs
      );
    };
    const stopBeforeChange = () => {
      result.scanned -= 1;
      result.stopped = true;
    };

    if (opts.dryRun) {
      const changed = await changedSinceHash();
      // Synchronous, with no await between it and the count.
      if (opts.shouldStop?.()) {
        stopBeforeChange();
        break;
      }
      if (changed) result.failed += 1;
      else result.relinked += 1;
      continue;
    }

    const tmp = join(dirname(file), `.${basename(file)}.rusa-hardlink-${process.pid}`);
    const dropTmp = () =>
      unlink(tmp).catch(() => {
        /* absent */
      });
    if (opts.shouldStop?.()) {
      stopBeforeChange();
      break;
    }
    try {
      await dropTmp();
      await link(storeFile, tmp);
      const changed = await changedSinceHash();
      // Synchronous, with no await between it and issuing the rename.
      const stop = opts.shouldStop?.() === true;
      if (stop || changed) {
        await dropTmp();
        if (stop) {
          stopBeforeChange();
          break;
        }
        result.failed += 1;
        continue;
      }
      await rename(tmp, file);
      result.relinked += 1;
    } catch {
      result.failed += 1;
      await dropTmp();
    }
  }

  return result;
}

export async function resolvePnpmStoreDir(projectDir: string, storeDir?: string): Promise<string> {
  return (
    storeDir ??
    (await readPnpmStoreDirFromModulesYaml(projectDir)) ??
    process.env.NPM_CONFIG_STORE_DIR ??
    process.env.npm_config_store_dir ??
    resolvePnpmStorePath()
  );
}

export async function findPnpmProjects(root: string, maxDepth = 4): Promise<string[]> {
  const projects: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const pnpmDir = virtualStoreDir(current.dir);
    if (await exists(pnpmDir)) {
      projects.push(current.dir);
      continue;
    }
    if (current.depth >= maxDepth) continue;
    for (const entry of await readdir(current.dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      stack.push({ dir: join(current.dir, entry.name), depth: current.depth + 1 });
    }
  }

  return projects.sort();
}

export async function ensurePnpmStoreDir(storeDir: string): Promise<void> {
  await mkdir(join(storeDir, "files"), { recursive: true });
}
