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

/**
 * The repository's git common dir, resolved against the project root, or null
 * when the folder is not a git repository (or git is unavailable). git commonly
 * prints a path relative to the working directory (`.git`), so the output is
 * always resolved against the project root before use.
 */
function gitCommonDir(projectRoot: string): string | null {
  try {
    const printed = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
    return printed === '' ? null : resolve(projectRoot, printed);
  } catch {
    return null;
  }
}

/** The per-project store that predates the shared one: still read, never written. */
function legacyObjectsRoot(projectRoot: string): string {
  return join(resolve(projectRoot), STATE_DIR, OBJECTS_DIR);
}

/**
 * Where this project's objects live now. Inside a git repository the root is
 * `<git-common-dir>/gentle-mcp/objects`, so every worktree of one repository
 * shares the stored review evidence; outside git it stays the legacy
 * per-project folder. The root comes from git, never from user input.
 */
function activeObjectsRoot(projectRoot: string): string {
  const common = gitCommonDir(projectRoot);
  return common === null ? legacyObjectsRoot(projectRoot) : join(common, SHARED_STATE_DIR, OBJECTS_DIR);
}

interface StoreRoots {
  readonly active: string;
  readonly legacy: string;
}

function storeRoots(projectRoot: string): StoreRoots {
  return { active: activeObjectsRoot(projectRoot), legacy: legacyObjectsRoot(projectRoot) };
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

/**
 * Filesystem CAS: objects at `<root>/sha256/<hex>`, pointers at
 * `<root>/patches/<diffSha256>`, where `<root>` is the git common dir's
 * `gentle-mcp/objects` inside a repository and `.gentle-mcp/objects` outside it.
 * Writes always go to the active root; reads fall back to the legacy folder.
 */
export class FileReviewObjectStore implements ReviewObjectStore {
  put(projectRoot: string, bytes: Buffer): string {
    const digest = sha256(bytes);
    const path = confinedPath(activeObjectsRoot(projectRoot), SHA256_DIR, digest);
    // Dedupe by digest: identical bytes leave one object. A file already at
    // the key is rewritten only when it does not hash to its own key.
    if (existsSync(path) && sha256(readFileSync(path)) === digest) return digest;
    writeAtomic(path, bytes);
    return digest;
  }

  get(projectRoot: string, digest: string): Buffer | null {
    const path = readPath(storeRoots(projectRoot), SHA256_DIR, requireDigest(digest));
    return existsSync(path) ? readFileSync(path) : null;
  }

  has(projectRoot: string, digest: string): boolean {
    return existsSync(readPath(storeRoots(projectRoot), SHA256_DIR, requireDigest(digest)));
  }

  list(projectRoot: string): string[] {
    const roots = storeRoots(projectRoot);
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
    const path = confinedPath(activeObjectsRoot(projectRoot), PATCHES_DIR, requireDigest(diffSha256));
    writeAtomic(path, Buffer.from(`${objectDigest}\n`, 'utf8'));
  }

  patchObject(projectRoot: string, diffSha256: string): string | null {
    const path = readPath(storeRoots(projectRoot), PATCHES_DIR, requireDigest(diffSha256));
    if (!existsSync(path)) return null;
    const digest = readFileSync(path, 'utf8').trim();
    return DIGEST.test(digest) ? digest : null;
  }

  health(projectRoot: string): ObjectStoreHealth {
    // A broken store must never take the whole doctor report down with it:
    // an unlistable store is reported, an unreadable object is counted, and
    // only an object that reads but does not hash to its key is corrupted.
    let digests: string[];
    try {
      digests = this.list(projectRoot);
    } catch (error) {
      return { total: 0, verified: 0, corrupted: [], unreadable: [], error: error instanceof Error ? error.message : String(error) };
    }
    const roots = storeRoots(projectRoot);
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
    return { total: digests.length, verified: digests.length - corrupted.length - unreadable.length, corrupted, unreadable };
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
