import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

import type { ObjectStoreHealth, PatchLink, ReviewObjectStore } from '../ports/review-object-store.js';

const STATE_DIR = '.gentle-mcp';
const SHARED_STATE_DIR = 'gentle-mcp';
const OBJECTS_DIR = 'objects';
const SHA256_DIR = 'sha256';
const PATCHES_DIR = 'patches';

/** A digest is exactly a lowercase sha256 hex: it can never carry a path segment. */
const DIGEST = /^[0-9a-f]{64}$/;

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function requireDigest(digest: string): string {
  if (!DIGEST.test(digest)) {
    throw new Error(
      `not a sha256 digest: ${JSON.stringify(digest)}; pass a 64-hex digest or a review id (run gentle-mcp doctor to list them)`,
    );
  }
  return digest;
}

/** Runs one git command in `cwd` and returns its stdout, trimmed; injectable for tests. */
export type GitRunner = (cwd: string, args: string[]) => string;

/** The shipped git invocation: synchronous and bounded, exactly as before. */
function runGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

/**
 * Whether a failed git call is the one failure that proves "not a repository":
 * git exits 128 and says so on stderr. Every other failure (git missing, a
 * timeout, a permission error, a damaged .git) proves nothing of the kind.
 */
function isNotARepository(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { status?: unknown; stderr?: unknown; message?: unknown };
  if (candidate.status !== 128) return false;
  const text =
    typeof candidate.stderr === 'string'
      ? candidate.stderr
      : Buffer.isBuffer(candidate.stderr)
        ? candidate.stderr.toString('utf8')
        : typeof candidate.message === 'string'
          ? candidate.message
          : '';
  return /not a git repository/i.test(text);
}

/** The per-project store that predates the shared one: still read, never written. */
function legacyObjectsRoot(projectRoot: string): string {
  return join(resolve(projectRoot), STATE_DIR, OBJECTS_DIR);
}

/** The active root plus, when it is the legacy fallback, why it was used. */
interface ResolvedRoot {
  readonly root: string;
  readonly fallback?: string;
}

/**
 * Where this project's objects live now. Inside a git repository the root is
 * `<git-common-dir>/gentle-mcp/objects`, so every worktree of one repository
 * shares the stored review evidence. Only a confirmed not-a-repository falls
 * back silently to the legacy per-project folder; any other git failure still
 * writes there (there is nowhere else) but carries the reason, so doctor can
 * surface it instead of hiding it. The root comes from git, never from user
 * input.
 */
function activeObjectsRoot(projectRoot: string, runGit: GitRunner): ResolvedRoot {
  const legacy = legacyObjectsRoot(projectRoot);
  try {
    const printed = runGit(projectRoot, ['rev-parse', '--git-common-dir']).trim();
    if (printed === '') return { root: legacy, fallback: 'git rev-parse --git-common-dir printed an empty path' };
    return { root: join(resolve(projectRoot, printed), SHARED_STATE_DIR, OBJECTS_DIR) };
  } catch (error) {
    if (isNotARepository(error)) return { root: legacy };
    const reason = error instanceof Error ? error.message : String(error);
    return { root: legacy, fallback: `git rev-parse --git-common-dir failed: ${reason}` };
  }
}

interface StoreRoots {
  readonly active: string;
  readonly legacy: string;
  readonly fallback?: string;
}

function storeRoots(projectRoot: string, runGit: GitRunner): StoreRoots {
  const resolved = activeObjectsRoot(projectRoot, runGit);
  return {
    active: resolved.root,
    legacy: legacyObjectsRoot(projectRoot),
    ...(resolved.fallback !== undefined ? { fallback: resolved.fallback } : {}),
  };
}

/**
 * A path confined under `<root>/<kind>/`: the root is resolved first (it may be
 * a git common dir outside the project), and every name is confined beneath
 * it. The digest is validated hex first, so the resolve check is a last-resort
 * guard against a traversal slipping through.
 */
function confinedPath(root: string, kind: string, name: string): string {
  const dir = resolve(root, kind);
  if (name === '') return dir;
  const path = resolve(dir, name);
  if (path !== join(dir, name) || !path.startsWith(dir + sep)) {
    throw new Error(`object path escapes the project store: ${path}; run gentle-mcp doctor to inspect the store`);
  }
  return path;
}

/**
 * The path a read uses: the active root first, then the legacy root as a
 * read-only fallback when the object or pointer is absent there. A present
 * active entry always wins, even a damaged one, so a stale legacy copy never
 * masks an active object. When both roots coincide (outside git) it is one path.
 */
function readPath(roots: StoreRoots, kind: string, name: string): string {
  const active = confinedPath(roots.active, kind, name);
  if (existsSync(active) || roots.legacy === roots.active) return active;
  const legacy = confinedPath(roots.legacy, kind, name);
  return existsSync(legacy) ? legacy : active;
}

/** Write atomically through a sibling temp file, the state store's convention. */
function writeAtomic(path: string, bytes: Buffer): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${basename(path)}.tmp-${process.pid}`);
  try {
    writeFileSync(temp, bytes);
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Temp already gone; surface the original error.
    }
    throw error;
  }
}

/** Options for the filesystem store; tests inject the git invocation. */
export interface FileReviewObjectStoreOptions {
  /** The git invocation; defaults to the real synchronous git. */
  readonly runGit?: GitRunner;
}

/**
 * Filesystem CAS: objects at `<root>/sha256/<hex>`, pointers at
 * `<root>/patches/<diffSha256>`, where `<root>` is the git common dir's
 * `gentle-mcp/objects` inside a repository and `.gentle-mcp/objects` outside it
 * (or when git failed for any reason other than a confirmed non-repository).
 * Writes always go to the active root; reads fall back to the legacy folder.
 */
export class FileReviewObjectStore implements ReviewObjectStore {
  private readonly runGit: GitRunner;

  constructor(options: FileReviewObjectStoreOptions = {}) {
    this.runGit = options.runGit ?? runGitSync;
  }

  private roots(projectRoot: string): StoreRoots {
    return storeRoots(projectRoot, this.runGit);
  }

  put(projectRoot: string, bytes: Buffer): string {
    const digest = sha256(bytes);
    const path = confinedPath(this.roots(projectRoot).active, SHA256_DIR, digest);
    // Dedupe by digest: identical bytes leave one object. A file already at
    // the key is rewritten only when it does not hash to its own key.
    if (existsSync(path) && sha256(readFileSync(path)) === digest) return digest;
    writeAtomic(path, bytes);
    return digest;
  }

  get(projectRoot: string, digest: string): Buffer | null {
    const path = readPath(this.roots(projectRoot), SHA256_DIR, requireDigest(digest));
    return existsSync(path) ? readFileSync(path) : null;
  }

  has(projectRoot: string, digest: string): boolean {
    return existsSync(readPath(this.roots(projectRoot), SHA256_DIR, requireDigest(digest)));
  }

  list(projectRoot: string): string[] {
    return this.listUnder(this.roots(projectRoot));
  }

  private listUnder(roots: StoreRoots): string[] {
    const digests = new Set<string>();
    for (const root of roots.legacy === roots.active ? [roots.active] : [roots.active, roots.legacy]) {
      const dir = confinedPath(root, SHA256_DIR, '');
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir)) {
        if (DIGEST.test(name)) digests.add(name);
      }
    }
    return [...digests].sort();
  }

  putPatch(projectRoot: string, diffSha256: string, objectDigest: string): void {
    requireDigest(objectDigest);
    const path = confinedPath(this.roots(projectRoot).active, PATCHES_DIR, requireDigest(diffSha256));
    writeAtomic(path, Buffer.from(`${objectDigest}\n`, 'utf8'));
  }

  patchObject(projectRoot: string, diffSha256: string): string | null {
    const path = readPath(this.roots(projectRoot), PATCHES_DIR, requireDigest(diffSha256));
    if (!existsSync(path)) return null;
    const digest = readFileSync(path, 'utf8').trim();
    return DIGEST.test(digest) ? digest : null;
  }

  health(projectRoot: string): ObjectStoreHealth {
    // A broken store must never take the whole doctor report down with it:
    // an unlistable store is reported, an unreadable object is counted, and
    // only an object that reads but does not hash to its key is corrupted.
    const roots = this.roots(projectRoot);
    const root = {
      root: roots.active,
      ...(roots.fallback !== undefined ? { fallback: roots.fallback } : {}),
    };
    let digests: string[];
    try {
      digests = this.listUnder(roots);
    } catch (error) {
      return {
        ...root,
        total: 0,
        verified: 0,
        corrupted: [],
        unreadable: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const corrupted: string[] = [];
    const unreadable: string[] = [];
    for (const digest of digests) {
      const path = readPath(roots, SHA256_DIR, digest);
      let bytes: Buffer;
      try {
        bytes = readFileSync(path);
      } catch {
        unreadable.push(digest);
        continue;
      }
      if (sha256(bytes) !== digest) corrupted.push(digest);
    }
    return {
      ...root,
      total: digests.length,
      verified: digests.length - corrupted.length - unreadable.length,
      corrupted,
      unreadable,
    };
  }

  patchLink(projectRoot: string, diffSha256: string): PatchLink {
    // Read-only diagnosis: an unreadable pointer or object is reported, never
    // thrown, so one damaged entry cannot take the whole doctor report down.
    let object: string | null;
    try {
      object = this.patchObject(projectRoot, diffSha256);
    } catch {
      return { diffSha256, present: false, verified: false, unreadable: true };
    }
    if (object === null) return { diffSha256, present: false, verified: false };
    let bytes: Buffer | null;
    try {
      bytes = this.get(projectRoot, object);
    } catch {
      return { diffSha256, object, present: false, verified: false, unreadable: true };
    }
    if (bytes === null) return { diffSha256, object, present: false, verified: false };
    return { diffSha256, object, present: true, verified: sha256(bytes) === object };
  }
}
