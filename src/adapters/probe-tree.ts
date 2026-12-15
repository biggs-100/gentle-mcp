import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { ProbeTreeRefusedError } from '../domain/probe-tree.js';
import type { MaterializeProbe } from '../ports/probe-tree.js';

const execFileAsync = promisify(execFile);

/**
 * Sanity cap on one manifest entry: capture already refuses files over its
 * 8 MiB diff cap, so a frozen entry above 16 MiB is not a real capture and
 * materializing it would read unbounded bytes into the probe tree.
 */
const MAX_PROBE_FILE_BYTES = 16 * 1024 * 1024;

function refused(message: string): ProbeTreeRefusedError {
  return new ProbeTreeRefusedError('probe_materialization_failed', message);
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function tail(text: string, bound = 500): string {
  const trimmed = text.trim();
  return trimmed.length <= bound ? trimmed : trimmed.slice(trimmed.length - bound);
}

function describe(error: unknown): string {
  if (error instanceof Error) return tail(error.message, 1000) || error.name;
  return tail(String(error), 1000);
}

/**
 * Run git via an argv array only, never a shell string (the same discipline
 * as `command-executor.ts`). A git failure becomes an Error carrying the
 * bounded stderr tail; the materializer wraps it as a typed refusal.
 */
async function gitText(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15_000,
      killSignal: 'SIGTERM',
      ...(env !== undefined ? { env } : {}),
    });
    return String(stdout);
  } catch (error) {
    const failure = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
    const detail = tail(String(failure.stderr ?? failure.stdout ?? failure.message ?? error));
    throw new Error(`git ${args[0] ?? ''} failed: ${detail}`);
  }
}

function sha256Of(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Refuse when any ancestor segment between `probeDir` and `target` is a
 * symlink. `outputPathFor` proves the lexical path stays inside the tree,
 * but a symlinked parent (planted by the base checkout or the patch) would
 * silently redirect reads, writes and removals outside it; `lstat` on each
 * ancestor segment names the link without following it. A missing ancestor
 * ends the walk: nothing below it exists yet, so there is no link to cross.
 */
async function assertNoSymlinkAncestors(probeDir: string, target: string): Promise<void> {
  const segments = relative(probeDir, target)
    .split(sep)
    .filter((segment) => segment.length > 0);
  let current = probeDir;
  for (const segment of segments.slice(0, -1)) {
    current = join(current, segment);
    let stat;
    try {
      stat = await lstat(current);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      throw new ProbeTreeRefusedError(
        'probe_symlink_refused',
        `probe path traverses a symlinked directory: ${relative(probeDir, current)}`,
      );
    }
  }
}

function symlinkRefused(entryPath: string): ProbeTreeRefusedError {
  return new ProbeTreeRefusedError('probe_symlink_refused', `frozen file in the probe tree is a symlink: ${entryPath}`);
}

/**
 * The probe-tree adapter (ADR 0034): materialize one frozen candidate into a
 * fresh temp tree outside the project so a relayed refuter can reproduce a
 * blocker against the exact frozen bytes.
 *
 * Capture semantics this adapts to (`captureDiff` in git-diff.ts): the patch
 * is `git diff --binary` output - textual binary deltas included - decoded
 * as UTF-8, so `git apply` can replay it; untracked files are NOT in the
 * patch at all, only in the manifest, so the overlay below is what brings
 * brand-new files into the tree; deleted files appear both as patch hunks
 * and as `deleted` manifest entries; an unborn HEAD stores `baseRef: ""`
 * with a patch against the empty tree and no base to check out.
 *
 * Experimentally verified: `git apply` works outside a repository (no
 * throwaway `git init` inside the probe root is needed), and an empty patch
 * is skipped because `git apply` refuses empty input.
 */
export function createProbeMaterializer(): MaterializeProbe {
  return async (request) => {
    let probeRoot: string | undefined;
    try {
      if (request.frozenFiles.some((entry) => entry.size > MAX_PROBE_FILE_BYTES)) {
        throw refused(
          `frozen entry exceeds the ${MAX_PROBE_FILE_BYTES / (1024 * 1024)} MiB probe cap: ${
            request.frozenFiles.find((entry) => entry.size > MAX_PROBE_FILE_BYTES)?.path ?? ''
          }`,
        );
      }

      const projectRootReal = await realpath(resolve(request.projectRoot));
      const topReal = realpathSync((await gitText(projectRootReal, ['rev-parse', '--show-toplevel'])).trim());
      const prefixPosix = relative(topReal, projectRootReal).split(sep).join('/');

      probeRoot = await mkdtemp(join(tmpdir(), 'gentle-mcp-probe-'));
      const treeRoot = join(probeRoot, 'tree');
      await mkdir(treeRoot, { recursive: true });
      // The probe tree mirrors the repository layout `git apply` expects;
      // when the project is a subdirectory, the returned probeDir is that
      // subdirectory inside the tree, so manifest (project-relative) paths
      // resolve identically in both layouts.
      const probeDir = prefixPosix.length > 0 ? join(treeRoot, ...prefixPosix.split('/')) : treeRoot;

      const outputPathFor = (relPath: string): string => {
        const candidate = resolve(probeDir, relPath);
        if (!isInside(candidate, probeDir) || candidate === probeDir) {
          throw refused(`frozen path escapes the probe tree: ${relPath}`);
        }
        return candidate;
      };

      // Base tree: tracked files at baseRef, via plumbing that needs no repo
      // registration and no tar. The throwaway index lives in the probe root,
      // never inside the tree and never inside the project.
      const indexFile = join(probeRoot, 'index');
      if (request.baseRef.length > 0) {
        const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexFile };
        await gitText(projectRootReal, ['-C', projectRootReal, 'read-tree', request.baseRef], env);
        // `core.autocrlf=false` keeps the checkout blob-exact: a host with
        // autocrlf on would otherwise smudge CRLF into base-context files.
        await gitText(
          projectRootReal,
          ['-C', projectRootReal, '-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f', `--prefix=${treeRoot}${sep}`],
          env,
        );
      }

      // Tracked patch: written inside the probe root, never inside the tree.
      if (request.patch.trim().length > 0) {
        const patchFile = join(probeRoot, 'candidate.patch');
        await writeFile(patchFile, request.patch, 'utf8');
        await gitText(treeRoot, ['apply', patchFile]);
        await rm(patchFile, { force: true });
      }
      await rm(indexFile, { force: true });

      // Overlay per manifest entry: deleted entries must be absent; every
      // other entry either already matches the manifest in the probe tree or
      // is copied from the live worktree only after its bytes hash-verify.
      for (const entry of request.frozenFiles) {
        const outputPath = outputPathFor(entry.path);
        if (entry.deleted === true) {
          await assertNoSymlinkAncestors(probeDir, outputPath);
          await rm(outputPath, { recursive: true, force: true });
          continue;
        }
        // Hash-match keep: inspect with lstat first and never follow a
        // symlink - `readFile` alone would happily verify the bytes at the
        // link target and keep a tree whose entry is not a regular file.
        await assertNoSymlinkAncestors(probeDir, outputPath);
        let probeStat;
        try {
          probeStat = await lstat(outputPath);
        } catch {
          probeStat = undefined;
        }
        if (probeStat?.isSymbolicLink()) throw symlinkRefused(entry.path);
        let probeSha: string | undefined;
        if (probeStat?.isFile()) {
          try {
            probeSha = sha256Of(await readFile(outputPath));
          } catch {
            probeSha = undefined;
          }
        }
        if (probeSha === entry.sha256) continue;

        const sourcePath = resolve(projectRootReal, entry.path);
        if (!isInside(sourcePath, projectRootReal)) {
          throw refused(`frozen path escapes the project worktree: ${entry.path}`);
        }
        let sourceStat;
        try {
          sourceStat = await lstat(sourcePath);
        } catch (error) {
          throw refused(`frozen file is missing from the worktree: ${entry.path} (${describe(error)})`);
        }
        if (sourceStat.isSymbolicLink()) {
          throw new ProbeTreeRefusedError('probe_symlink_refused', `frozen file is a symlink: ${entry.path}`);
        }
        if (!sourceStat.isFile()) {
          throw refused(`frozen file is not a regular file: ${entry.path}`);
        }
        if (sourceStat.size > MAX_PROBE_FILE_BYTES) {
          throw refused(`frozen file exceeds the probe cap: ${entry.path}`);
        }
        const bytes = await readFile(sourcePath);
        const digest = sha256Of(bytes);
        if (digest !== entry.sha256) {
          throw refused(
            `frozen file ${entry.path} does not match the manifest (expected sha256 ${entry.sha256}, got ${digest}); refusing to write unverified bytes`,
          );
        }
        // Before touching the target: no ancestor may be a symlink (the
        // mkdir below would otherwise create directories at the link
        // target), and the target itself, when it exists, may not be one
        // either - writing through it would escape the probe tree.
        await assertNoSymlinkAncestors(probeDir, outputPath);
        await mkdir(dirname(outputPath), { recursive: true });
        try {
          if ((await lstat(outputPath)).isSymbolicLink()) throw symlinkRefused(entry.path);
        } catch (error) {
          if (error instanceof ProbeTreeRefusedError) throw error;
          // No probe file yet: the write below creates it.
        }
        await writeFile(outputPath, bytes);
      }

      // Final verification over EVERY manifest entry. Extra base files not
      // in the manifest are legitimate context and are not counted.
      let verifiedFiles = 0;
      for (const entry of request.frozenFiles) {
        const outputPath = outputPathFor(entry.path);
        if (entry.deleted === true) {
          let present = true;
          try {
            await lstat(outputPath);
          } catch {
            present = false;
          }
          if (present) throw refused(`deleted frozen file is still present in the probe tree: ${entry.path}`);
          continue;
        }
        // Same lstat discipline as the overlay: a symlink (or a symlinked
        // ancestor) is never followed, however its target bytes may hash.
        await assertNoSymlinkAncestors(probeDir, outputPath);
        let probeStat;
        try {
          probeStat = await lstat(outputPath);
        } catch (error) {
          throw refused(`frozen file is missing from the probe tree: ${entry.path} (${describe(error)})`);
        }
        if (probeStat.isSymbolicLink()) throw symlinkRefused(entry.path);
        if (!probeStat.isFile()) {
          throw refused(`frozen file is not a regular file in the probe tree: ${entry.path}`);
        }
        let probeBytes: Buffer;
        try {
          probeBytes = await readFile(outputPath);
        } catch (error) {
          throw refused(`frozen file is missing from the probe tree: ${entry.path} (${describe(error)})`);
        }
        const digest = sha256Of(probeBytes);
        if (digest !== entry.sha256) {
          throw refused(
            `probe file ${entry.path} does not match the frozen manifest (expected sha256 ${entry.sha256}, got ${digest})`,
          );
        }
        verifiedFiles += 1;
      }

      return {
        probeDir,
        verifiedFiles,
        dispose: async () => {
          if (probeRoot !== undefined) {
            await rm(probeRoot, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      if (probeRoot !== undefined) {
        await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      if (error instanceof ProbeTreeRefusedError) throw error;
      throw refused(describe(error));
    }
  };
}
