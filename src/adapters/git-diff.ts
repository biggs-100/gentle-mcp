import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

export const MAX_DIFF_BYTES = 8 * 1024 * 1024;

export interface DiffCapture {
  readonly diffSha256: string;
  readonly filesChanged: string[];
  readonly baseRef: string;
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

function tooLarge(detail: string): Error {
  return new Error(`diff too large: ${detail} (cap is ${MAX_DIFF_BYTES / (1024 * 1024)} MiB)`);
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

  try {
    await gitText(rootReal, ['rev-parse', '--git-dir']);
  } catch {
    throw new Error(`not a git repository: ${projectRoot}`);
  }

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
    trackedChanged = [...cachedNames, ...worktreeNames];
  } else {
    trackedChanged = parseNameOnly(
      await gitBuffer(rootReal, ['diff', '--name-only', '-z', ...baseArgs, '--', '.', excludeArg]),
    );
  }

  const lsFiles = await gitBuffer(rootReal, ['ls-files', '--others', '--exclude-standard', '-z']);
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
  return { diffSha256: hash.digest('hex'), filesChanged, baseRef: label };
}
