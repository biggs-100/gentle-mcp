import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import type { FrozenFile } from '../domain/review.js';

export const MAX_DIFF_BYTES = 8 * 1024 * 1024;

export interface DiffCapture {
  readonly diffSha256: string;
  readonly filesChanged: string[];
  readonly frozenFiles: FrozenFile[];
  readonly baseRef: string;
  readonly originalChangedLines: number;
  /**
   * The tracked diff text the fingerprint was taken from (the same captured
   * bytes, decoded once, never a second git run). A lens execution reads it
   * as the patch it reviews; untracked new files are pinned by the manifest
   * but their content is not part of this text.
   */
  readonly patch: string;
}

export type CaptureDiff = (projectRoot: string, baseRef?: string) => Promise<DiffCapture>;

const execFileAsync = promisify(execFile);

/**
 * gentle-mcp's own state must never invalidate a review: capturing findings
 * rewrites `.gentle-mcp/state.json`, so that directory is excluded from both
 * the tracked diff and the untracked fold below.
 */
const EXCLUDED_PREFIX = '.gentle-mcp';

function isExcluded(relPath: string): boolean {
  return relPath === EXCLUDED_PREFIX || relPath.startsWith(`${EXCLUDED_PREFIX}/`);
}

function isInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

async function gitText(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15_000,
    killSignal: 'SIGTERM',
  });
  return String(stdout);
}

async function gitBuffer(cwd: string, args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 15_000,
    killSignal: 'SIGTERM',
  });
  return stdout as unknown as Buffer;
}

function parseNameOnly(buffer: Buffer): string[] {
  return buffer
    .toString('utf8')
    .split('\0')
    .filter((rel) => rel.length > 0 && !isExcluded(rel));
}

interface NumstatEntry {
  readonly additions: number;
  readonly deletions: number;
  readonly path: string;
}

/**
 * Parse `git diff --numstat -z` output: NUL-terminated
 * `<additions>\t<deletions>\t<path>` entries, binary rows carrying `-` for
 * both counts (they contribute zero changed lines, mirroring gentle-ai's
 * CountChangedLines). A rename/copy entry has an empty path field followed
 * by two further NUL tokens (source, then destination); it is counted once,
 * against the destination. NOTE (ADR 0024): gentle-ai also skips
 * generated/golden files; that exclusion is deliberately NOT ported here.
 */
function parseNumstat(buffer: Buffer): NumstatEntry[] {
  const tokens = buffer.toString('utf8').split('\0');
  const entries: NumstatEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(token);
    if (!match) continue;
    let path = match[3];
    if (path.length === 0) {
      // Rename/copy: the next two tokens are source and destination paths.
      path = tokens[index + 2] ?? '';
      index += 2;
    }
    const binary = match[1] === '-' || match[2] === '-';
    entries.push({
      additions: binary ? 0 : Number.parseInt(match[1], 10),
      deletions: binary ? 0 : Number.parseInt(match[2], 10),
      path,
    });
  }
  return entries;
}

function sumNumstat(entries: readonly NumstatEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.additions + entry.deletions, 0);
}

function tooLarge(detail: string): Error {
  return new Error(`diff too large: ${detail} (cap is ${MAX_DIFF_BYTES / (1024 * 1024)} MiB)`);
}

/**
 * Freeze one changed file into its manifest entry: sha256 of its current
 * bytes, size and line count, read in chunks so a large file never loads
 * whole. A missing, escaping or non-file path records as deleted; a file
 * that exists but cannot be read fails the capture instead of being frozen
 * as deleted, and one above the diff cap is rejected rather than read.
 */
export function freezeFileEntry(rootReal: string, rel: string): FrozenFile {
  const emptySha = createHash('sha256').digest('hex');
  const isVanished = (error: unknown): boolean => (error as { code?: unknown }).code === 'ENOENT';
  const unreadable = (error: unknown): Error => {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return new Error(`cannot read frozen file ${rel}: ${String(code ?? message)}`);
  };
  const deleted: FrozenFile = { path: rel, sha256: emptySha, size: 0, lineCount: 0, deleted: true };
  const candidate = isAbsolute(rel) ? resolve(rel) : resolve(rootReal, rel);
  if (!isInside(candidate, rootReal) || !existsSync(candidate)) return deleted;
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch (error) {
    if (isVanished(error)) return deleted;
    throw unreadable(error);
  }
  if (!isInside(real, rootReal)) return deleted;
  let stat;
  try {
    stat = statSync(real);
  } catch (error) {
    if (isVanished(error)) return deleted;
    throw unreadable(error);
  }
  if (!stat.isFile()) return deleted;
  if (stat.size > MAX_DIFF_BYTES) throw tooLarge(`frozen file exceeds the cap: ${rel}`);
  const fileHash = createHash('sha256');
  let lineCount = 0;
  let lastByte = -1;
  let binary = false;
  let fd: number | undefined;
  try {
    fd = openSync(real, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      const chunk = buffer.subarray(0, bytesRead);
      fileHash.update(chunk);
      if (!binary && chunk.includes(0)) binary = true;
      for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) lineCount += 1;
      if (chunk.length > 0) lastByte = chunk[chunk.length - 1];
    }
  } catch (error) {
    if (isVanished(error)) return deleted;
    throw unreadable(error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (stat.size > 0 && lastByte !== 10) lineCount += 1;
  return {
    path: rel,
    sha256: fileHash.digest('hex'),
    size: stat.size,
    lineCount,
    ...(binary ? { binary: true } : {}),
  };
}

/**
 * Capture a deterministic fingerprint of the working-tree diff against a base
 * commit: sha256 over `git diff --binary <base> -- .` bytes plus, for each
 * untracked file (sorted), its path and bytes — so brand-new files affect the
 * hash exactly like edits do. Enumeration uses NUL-terminated plumbing output
 * (`git diff --name-only -z`, `git ls-files --others --exclude-standard -z`),
 * so non-ASCII names survive unquoted and ignored files stay out via git's
 * own rules. Git is always invoked via execFile argument arrays, never shell
 * strings. The server's own `.gentle-mcp` state directory is excluded (see
 * EXCLUDED_PREFIX). `baseRef: ""` is the stored unborn-HEAD label: it skips
 * verification and fingerprints the index against the empty tree
 * (`git diff --cached --binary`) followed by the working-tree delta against
 * the index (`git diff --binary`), so it round-trips seal.
 */
export async function captureDiff(projectRoot: string, baseRef?: string): Promise<DiffCapture> {
  const root = resolve(projectRoot);
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    throw new Error(`not a git repository: ${projectRoot}`);
  }

  let topReal: string;
  try {
    await gitText(rootReal, ['rev-parse', '--git-dir']);
    topReal = realpathSync((await gitText(rootReal, ['rev-parse', '--show-toplevel'])).trim());
  } catch {
    throw new Error(`not a git repository: ${projectRoot}`);
  }
  // Git emits repo-root-relative names even from a subdirectory cwd; the
  // manifest and filesChanged are project-relative, so strip the prefix
  // (a no-op when the project root IS the repository root).
  const prefixRel = relative(topReal, rootReal).split(sep).join('/');
  const projectPrefix = prefixRel === '.' ? '' : prefixRel;
  const stripPrefix = (rel: string): string =>
    projectPrefix && rel.startsWith(`${projectPrefix}/`) ? rel.slice(projectPrefix.length + 1) : rel;

  let label: string;
  let baseArgs: string[];
  if (baseRef === '') {
    // Stored unborn-HEAD label: index-vs-empty-tree plus worktree delta, no verification.
    label = '';
    baseArgs = [];
  } else if (baseRef !== undefined && baseRef.trim().length > 0) {
    try {
      await gitText(rootReal, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
    } catch {
      throw new Error(`invalid baseRef: ${baseRef}`);
    }
    label = baseRef;
    baseArgs = [baseRef];
  } else {
    try {
      await gitText(rootReal, ['rev-parse', '--verify', 'HEAD^{commit}']);
      label = 'HEAD';
      baseArgs = ['HEAD'];
    } catch {
      // Unborn HEAD (no commits yet): index-vs-empty-tree plus worktree delta, stored as "".
      label = '';
      baseArgs = [];
    }
  }

  const excludeArg = `:(exclude)${EXCLUDED_PREFIX}`;
  const unborn = label === '';
  let diffBytes: Buffer;
  try {
    if (unborn) {
      // Unborn HEAD has no base commit: fingerprint the index against the
      // empty tree, then the working-tree delta against the index, in that
      // order. Plain `git diff` alone would miss staged-only content and
      // would not notice content re-staged after capture.
      const cachedBytes = await gitBuffer(rootReal, ['diff', '--cached', '--binary', '--', '.', excludeArg]);
      const worktreeBytes = await gitBuffer(rootReal, ['diff', '--binary', '--', '.', excludeArg]);
      diffBytes = Buffer.concat([cachedBytes, worktreeBytes]);
    } else {
      diffBytes = await gitBuffer(rootReal, ['diff', '--binary', ...baseArgs, '--', '.', excludeArg]);
    }
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw tooLarge('tracked diff exceeds the cap');
    throw error;
  }
  if (diffBytes.length > MAX_DIFF_BYTES) throw tooLarge('tracked diff exceeds the cap');

  let trackedChanged: string[];
  if (unborn) {
    const cachedNames = parseNameOnly(
      await gitBuffer(rootReal, ['diff', '--cached', '--name-only', '-z', '--', '.', excludeArg]),
    );
    const worktreeNames = parseNameOnly(
      await gitBuffer(rootReal, ['diff', '--name-only', '-z', '--', '.', excludeArg]),
    );
    trackedChanged = [...cachedNames, ...worktreeNames].map(stripPrefix);
  } else {
    trackedChanged = parseNameOnly(
      await gitBuffer(rootReal, ['diff', '--name-only', '-z', ...baseArgs, '--', '.', excludeArg]),
    ).map(stripPrefix);
  }

  const lsFiles = await gitBuffer(rootReal, ['ls-files', '--others', '--exclude-standard', '-z']);
  // ls-files already emits cwd-relative names from a subdirectory, unlike
  // diff --name-only (repo-relative, stripped above). Stripping here too
  // would mangle a legit nested name like sub/sub/f.txt into f.txt.
  const untracked = lsFiles
    .toString('utf8')
    .split('\0')
    .filter((rel) => rel.length > 0 && !isExcluded(rel))
    .sort();

  const hash = createHash('sha256').update(diffBytes);
  let totalBytes = diffBytes.length;
  for (const rel of untracked) {
    const candidate = isAbsolute(rel) ? resolve(rel) : resolve(rootReal, rel);
    if (!isInside(candidate, rootReal) || !existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (!isInside(real, rootReal)) continue;
    const stat = statSync(real);
    if (!stat.isFile()) continue;
    totalBytes += rel.length + stat.size;
    if (totalBytes > MAX_DIFF_BYTES) throw tooLarge('tracked diff plus untracked files exceeds the cap');
    hash.update(`\nuntracked:${rel}\n`, 'utf8');
    hash.update(readFileSync(real));
  }

  const filesChanged = [...new Set([...trackedChanged, ...untracked])].sort();

  // Frozen-candidate manifest: one entry per changed file with the sha256
  // of its current bytes and its line count, so findings can cite exact
  // frozen paths/lines (see freezeFileEntry for the per-file rules).
  const frozenFiles: FrozenFile[] = filesChanged.map((rel) => freezeFileEntry(rootReal, rel));

  // Original changed lines (ADR 0024): the count the floor_two correction
  // budget is derived from at start. Born repos sum additions+deletions over
  // the tracked numstat (binary rows count zero) plus the line count of every
  // untracked non-binary frozen file; unborn repos have no base commit to
  // diff against, so every non-binary frozen file contributes its lines.
  // gentle-ai's generated/golden-file exclusion is NOT ported (see
  // parseNumstat).
  let originalChangedLines: number;
  if (unborn) {
    originalChangedLines = frozenFiles
      .filter((file) => !file.binary)
      .reduce((sum, file) => sum + file.lineCount, 0);
  } else {
    const numstat = parseNumstat(
      await gitBuffer(rootReal, ['diff', '--numstat', '-z', ...baseArgs, '--', '.', excludeArg]),
    );
    const trackedLines = sumNumstat(
      numstat.filter((entry) => !isExcluded(entry.path) && !isExcluded(stripPrefix(entry.path))),
    );
    const untrackedSet = new Set(untracked);
    const untrackedLines = frozenFiles
      .filter((file) => untrackedSet.has(file.path) && !file.binary)
      .reduce((sum, file) => sum + file.lineCount, 0);
    originalChangedLines = trackedLines + untrackedLines;
  }

  return {
    diffSha256: hash.digest('hex'),
    filesChanged,
    frozenFiles,
    baseRef: label,
    originalChangedLines,
    patch: diffBytes.toString('utf8'),
  };
}

/**
 * Snapshot existing regular files inside the project to git blobs
 * (`git hash-object -w`), recording `{path: blobSha}` for each. Missing,
 * deleted, escaping or non-regular paths are omitted. The blobs are the
 * content-addressed baseline the correction's actual changed lines are later
 * measured against (ADR 0024).
 */
export async function snapshotBlobs(projectRoot: string, paths: readonly string[]): Promise<Record<string, string>> {
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(projectRoot));
  } catch {
    throw new Error(`not a git repository: ${projectRoot}`);
  }
  const snapshot: Record<string, string> = {};
  const seen = new Set<string>();
  for (const rel of paths) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const candidate = isAbsolute(rel) ? resolve(rel) : resolve(rootReal, rel);
    if (!isInside(candidate, rootReal) || !existsSync(candidate)) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isInside(real, rootReal)) continue;
    if (!statSync(real).isFile()) continue;
    const sha = (await gitText(rootReal, ['hash-object', '-w', '--', candidate])).trim();
    if (sha.length > 0) snapshot[rel] = sha;
  }
  return snapshot;
}

/**
 * Measure, per baseline path, the changed lines between the snapshotted git
 * blob and the current file content (a missing file diffs against empty, the
 * /dev/null role): materialize the blob with `git cat-file blob`, then
 * `git diff --numstat --no-index -z` the pair in a temp directory (binary
 * rows count zero, mirroring CountChangedLines). Temp files are always
 * cleaned up. Only baseline paths named in `paths` are measured (all of them
 * when `paths` is empty).
 */
export async function changedLinesSinceSnapshot(
  projectRoot: string,
  baseline: Readonly<Record<string, string>>,
  paths: readonly string[],
): Promise<Record<string, number>> {
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(projectRoot));
  } catch {
    throw new Error(`not a git repository: ${projectRoot}`);
  }
  const wanted = paths.length > 0 ? new Set(paths) : undefined;
  const targets = Object.keys(baseline).filter((path) => wanted === undefined || wanted.has(path));
  const result: Record<string, number> = {};
  if (targets.length === 0) return result;
  const tempDir = mkdtempSync(join(tmpdir(), 'gentle-mcp-snapshot-'));
  const originalTemp = join(tempDir, 'original');
  const currentTemp = join(tempDir, 'current');
  try {
    for (const rel of targets) {
      const blob = await gitBuffer(rootReal, ['cat-file', 'blob', baseline[rel]]);
      writeFileSync(originalTemp, blob);
      const candidate = isAbsolute(rel) ? resolve(rel) : resolve(rootReal, rel);
      let current: Buffer = Buffer.alloc(0);
      if (isInside(candidate, rootReal) && existsSync(candidate)) {
        const real = realpathSync(candidate);
        if (isInside(real, rootReal) && statSync(real).isFile()) current = readFileSync(real);
      }
      writeFileSync(currentTemp, current);
      let entries: NumstatEntry[] = [];
      try {
        const { stdout } = await execFileAsync('git', ['diff', '--numstat', '--no-index', '-z', '--', originalTemp, currentTemp], {
          cwd: tempDir,
          encoding: 'buffer',
          maxBuffer: 32 * 1024 * 1024,
          timeout: 15_000,
          killSignal: 'SIGTERM',
        });
        entries = parseNumstat(stdout as unknown as Buffer);
      } catch (error) {
        // `git diff --no-index` exits 1 when the files differ; that is the
        // normal case here, and its stdout still carries the numstat row.
        const code = (error as { code?: unknown }).code;
        const stdout = (error as { stdout?: unknown }).stdout;
        if (code !== 1 || typeof stdout !== 'string' && !Buffer.isBuffer(stdout)) throw error;
        entries = parseNumstat(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), 'utf8'));
      }
      result[rel] = sumNumstat(entries);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  return result;
}
