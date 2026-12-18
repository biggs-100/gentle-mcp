import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { loadComponentCatalog } from '../adapters/component-catalog.js';
import { JsonStateStore } from '../adapters/json-state-store.js';
import { BACKUP_RETENTION_DEFAULT } from '../domain/backup-policy.js';
import { deliverableKinds, parseComponentId, type ComponentEntry, type ComponentId, type ComponentKind } from '../domain/component-catalog.js';
import { isManagedBlockRecord, type InstalledFileRecord, type KeptModifiedFile } from '../domain/install-ledger.js';
import { removeManagedBlock, spliceManagedBlock } from '../domain/managed-block.js';
import { withSetup, type HostKind } from '../domain/project-state.js';
import type { StateStore } from '../ports/state-store.js';
import {
  HOST_ADAPTERS,
  assertOwnedDestination,
  createManagedBackup,
  discardManagedBackup,
  getHostAdapter,
  managedBlockDigest,
  normalizePathForComparison,
  pruneManagedBackups,
  repoRootDir,
  sha256FileHex,
  writeBytesAtomic,
  type BackupServiceOptions,
  type SnapshotDestination,
} from './setup.js';

/**
 * The `sync` verb (feature 0080, step 5 of the installer ecosystem): reconcile
 * what a host has installed with what the shipped catalog and its recorded
 * component selection say it should have.
 *
 * It is the reconcile verb the installer ecosystem needs. Setup installs and
 * uninstall removes; neither repairs. `sync` restores a missing owned file,
 * refreshes an owned file whose catalog source moved ahead, keeps (and
 * reports) bytes the user changed, and retires a file whose component the
 * catalog no longer ships or the selection no longer lists - the case
 * `uninstall --component` deliberately refuses, since it cannot derive a
 * drifted component's files from a catalog entry that is gone.
 *
 * Every write goes through the same machinery setup uses: one managed backup
 * of every destination before it changes, the SHA-256 ownership ledger as the
 * proof of what is ours, and the state store's lock around the whole
 * load -> plan -> write -> save sequence. There is deliberately no second
 * write path here.
 */

/** One ledgered file retired from a host: the path dropped from the ledger and where its bytes went. */
export interface RetiredFileReport {
  path: string;
  /** Managed backup holding the removed bytes; absent on dry-run or when the file was already gone. */
  backupId?: string;
}

/** The outcome of one host's reconcile. */
export interface SyncHostReport {
  host: HostKind;
  dryRun: boolean;
  /** Whether this run changed (or, on dry-run, would change) any file, ledger or component list. */
  changed: boolean;
  /** Files installed because their component had no ledger records at all. */
  added: string[];
  /** Owned files rewritten from the catalog (a stale copy or a deleted file). */
  refreshed: string[];
  /** Ledgered files dropped because no desired component owns them any more (catalog drift or a shorter selection). */
  retired: RetiredFileReport[];
  /** Owned files whose current bytes are neither the ledger's nor the catalog's: preserved. */
  keptModified: KeptModifiedFile[];
  /** Owned files already holding the catalog bytes. */
  unchanged: string[];
  /** Managed backup this run created; absent when nothing was written. */
  backupId?: string;
  /** Managed backups pruned by retention after this run, oldest first. */
  backupsPruned?: string[];
  /** Non-fatal problems after a successful sync (e.g. retention pruning failed). */
  warnings?: string[];
  /** Present only when this host's transaction failed: the error, in one line. */
  error?: string;
}

export interface SyncOptions {
  projectPath: string;
  /** Overrides the config path recorded in state; the record's own path is the default. */
  configPath?: string;
  pluginsDir?: string;
  skillsDir?: string;
  backupsDir?: string;
  entrypoint: string;
  dryRun: boolean;
  now?: Date;
  store?: StateStore;
  /** Unpinned managed backups retained per host after this run; defaults to BACKUP_RETENTION_DEFAULT. */
  backupRetentionKeep?: number;
  /** Catalog loader override (tests/embedding); defaults to the shipped skills tree. */
  catalogLoader?: (repoRoot: string) => ComponentEntry[];
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function skillNameOf(id: ComponentId): string {
  // parseComponentId is the inverse constructor: it refuses a token the
  // catalog could not define, so a corrupt state id fails loud here. Its name
  // segment must still be a single safe directory name: state is input, and a
  // traversal id would otherwise turn the retired-file join into an escape.
  const canonical = parseComponentId(id);
  const name = canonical.slice(canonical.indexOf('/') + 1);
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    // refusal:by-design operator-knowledge: a corrupt state id is not something sync can guess a safe meaning for
    throw new Error(`invalid component id in state: ${id}; run gentle-mcp setup to rewrite the record`);
  }
  return name;
}

function sameLedger(a: readonly InstalledFileRecord[], b: readonly InstalledFileRecord[]): boolean {
  const sort = (records: readonly InstalledFileRecord[]) => [...records].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  const left = sort(a);
  const right = sort(b);
  return (
    left.length === right.length &&
    left.every(
      (record, index) =>
        record.path === right[index].path &&
        record.sha256 === right[index].sha256 &&
        record.kind === right[index].kind &&
        JSON.stringify(record.blockIds ?? null) === JSON.stringify(right[index].blockIds ?? null),
    )
  );
}

function failedReport(host: HostKind, dryRun: boolean, error: unknown): SyncHostReport {
  return {
    host,
    dryRun,
    changed: false,
    added: [],
    refreshed: [],
    retired: [],
    keptModified: [],
    unchanged: [],
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Reconcile one host. The whole load -> plan -> write -> save sequence runs
 * under the project state lock: the state read inside it is the freshest one
 * (the 0079 follow-up: a pre-lock snapshot must never overwrite a concurrent
 * same-host change), and no other process can interleave between the ledger we
 * hash against and the ledger we save.
 */
export async function syncHost(host: HostKind, opts: SyncOptions): Promise<SyncHostReport> {
  const store = opts.store ?? new JsonStateStore();
  const projectRoot = resolve(opts.projectPath);
  const run = (): SyncHostReport => reconcileHost(host, opts, store, projectRoot);
  return store.withLock !== undefined ? store.withLock(projectRoot, run) : run();
}

/**
 * Sync every host that has a setup record, in HOST_ADAPTERS registry order.
 * Each host is its own transaction: one host's failure is reported on that
 * host and never aborts the rest (the caller exits 1 if any report carries an
 * error).
 */
export async function syncAllHosts(opts: SyncOptions): Promise<SyncHostReport[]> {
  const store = opts.store ?? new JsonStateStore();
  const projectRoot = resolve(opts.projectPath);
  const state = store.load(projectRoot);
  const hosts = (Object.keys(HOST_ADAPTERS) as HostKind[]).filter((host) => state?.setups[host] !== undefined);
  if (hosts.length === 0) {
    throw new Error(`sync has nothing to reconcile: no setup records in ${projectRoot}; run gentle-mcp setup <host> first`);
  }
  const reports: SyncHostReport[] = [];
  for (const host of hosts) {
    try {
      reports.push(await syncHost(host, opts));
    } catch (error) {
      reports.push(failedReport(host, opts.dryRun, error));
    }
  }
  return reports;
}

/** One line per host plus the non-empty detail lists, in the backup command's style. */
export function formatSyncReport(report: SyncHostReport): string {
  if (report.error !== undefined) return `sync ${report.host}: failed: ${report.error}\n`;
  const lines = [
    `sync ${report.host}${report.dryRun ? ' (dry-run)' : ''}: ${report.changed ? 'changed' : 'unchanged'} ` +
      `(${report.added.length} added, ${report.refreshed.length} refreshed, ${report.retired.length} retired, ` +
      `${report.keptModified.length} kept-modified, ${report.unchanged.length} unchanged)`,
  ];
  for (const path of report.added) lines.push(`  added: ${path}`);
  for (const path of report.refreshed) lines.push(`  refreshed: ${path}`);
  for (const id of report.retired) lines.push(`  retired: ${id.path}${id.backupId !== undefined ? ` (backup ${id.backupId})` : ''}`);
  for (const file of report.keptModified) lines.push(`  kept-modified (user bytes preserved): ${file.path}`);
  if (report.backupId !== undefined) lines.push(`  backup: ${report.backupId}`);
  for (const warning of report.warnings ?? []) lines.push(`  warning: ${warning}`);
  return `${lines.join('\n')}\n`;
}

function reconcileHost(host: HostKind, opts: SyncOptions, store: StateStore, projectRoot: string): SyncHostReport {
  const nowIso = (opts.now ?? new Date()).toISOString();
  // Fresh read inside the caller's lock: never plan against a stale snapshot.
  const state = store.load(projectRoot);
  const record = state?.setups[host];
  if (state === null || record === undefined) {
    throw new Error(`no setup record for host ${host} in ${projectRoot}; run gentle-mcp setup ${host} first`);
  }

  const adapter = getHostAdapter(host);
  const layout = adapter.resolveLayout({
    configPath: opts.configPath ?? record.configPath,
    ...(opts.pluginsDir !== undefined ? { pluginsDir: opts.pluginsDir } : {}),
    ...(opts.skillsDir !== undefined ? { skillsDir: opts.skillsDir } : {}),
    ...(opts.backupsDir !== undefined ? { backupsDir: opts.backupsDir } : {}),
  });
  const repoRoot = repoRootDir();  const catalogSkillsRoot = join(repoRoot, 'skills');
  if (!existsSync(catalogSkillsRoot)) {
    throw new Error(`the shipped skills tree is missing at ${catalogSkillsRoot}; run gentle-mcp setup from a complete installation`);
  }
  const catalog = (
    opts.catalogLoader ??
    ((root: string) =>
      loadComponentCatalog({
        skillsRoot: join(root, 'skills'),
        personasRoot: join(root, 'personas'),
        subagentsRoot: join(root, 'subagents'),
        commandsRoot: join(root, 'commands'),
        rootDir: root,
      }))
  )(repoRoot);
  // A recorded selection plus an empty catalog is never a legitimate "every
  // component was retired": an unreadable or empty tree would turn every
  // recorded component into a removal. Refuse instead of mass-removing.
  if (catalog.length === 0 && ((record.components?.length ?? 0) > 0 || (record.installedFiles?.length ?? 0) > 0)) {
    throw new Error(`the component catalog at ${catalogSkillsRoot} is empty but host ${host} records installed components or files; restore the skills tree or run gentle-mcp setup ${host} from a complete installation`);
  }

  // The always-present persona entry keeps `catalog.length` above zero even
  // when every file-backed tree is gone, so the emptiness guard above cannot
  // see a half-installed catalog. Key the refusal on what this host can
  // actually deliver as FILES: a persona owns a managed block, never a
  // wholesale file, so it is no evidence that any skill, subagent or command
  // file still ships. With no file-backed entry and recorded components or
  // files, retiring would mass-remove the whole ledger.
  const fileBackedKinds = new Set<ComponentKind>(
    deliverableKinds(adapter.manifest.capabilities).filter((kind) => kind !== 'persona'),
  );
  if (
    !catalog.some((entry) => fileBackedKinds.has(entry.kind)) &&
    ((record.components?.length ?? 0) > 0 || (record.installedFiles?.length ?? 0) > 0)
  ) {
    throw new Error(`host ${host} can deliver no file-backed component from the catalog at ${repoRoot} but records installed components or files; restore the shipped trees or run gentle-mcp setup ${host} from a complete installation`);
  }

  // Undefined components mean a FULL install, not "nothing selected": the
  // desired set is the whole shipped catalog, and the record's component list
  // must stay undefined (never rewritten to []).
  const recordedComponents = record.components;
  // A recorded id is input: refuse a corrupt name segment up front. Ownership
  // below is derived from the catalog, never from the id, so this is the last
  // place a traversal token could ever be trusted.
  for (const id of recordedComponents ?? []) skillNameOf(id);
  const components = recordedComponents ?? catalog.map((entry) => entry.id);
  const catalogById = new Map(catalog.map((entry) => [entry.id, entry]));
  // What the host should have: the recorded (or whole-catalog) components that
  // the catalog still defines. A recorded id the catalog lost is not desired -
  // its files retire below - but the id stays in `components` for reporting.
  const desiredComponents = new Set(components.filter((id) => catalogById.has(id)));
  const confinement: BackupServiceOptions = {
    configPath: layout.configPath,
    ...(layout.pluginsDir !== undefined ? { pluginsDir: layout.pluginsDir } : {}),
    ...(layout.skillsDir !== undefined ? { skillsDir: layout.skillsDir } : {}),
    ...(layout.subagentsDir !== undefined ? { subagentsDir: layout.subagentsDir } : {}),
    ...(layout.commandsDir !== undefined ? { commandsDir: layout.commandsDir } : {}),
    ...(opts.backupsDir !== undefined ? { backupsDir: opts.backupsDir } : {}),
  };

  const ownedPlans = adapter.planOwnedFiles(layout, opts.entrypoint, repoRoot);
  const desiredFiles = ownedPlans.filter(
    (file) => file.component !== undefined && desiredComponents.has(file.component),
  );
  const desiredByPath = new Map(desiredFiles.map((file) => [normalizePathForComparison(file.path), file]));

  // Ownership of every planned path comes from the adapter's own filing: a
  // component that left the catalog (or a selection) is still recognizable as
  // the owner of its old files, because the plan carries its id, not a lookup.
  const ownerByPath = new Map<string, ComponentId>();
  for (const file of ownedPlans) {
    if (file.component !== undefined) ownerByPath.set(normalizePathForComparison(file.path), file.component);
  }
  // The merged config and the copied plugin are host infrastructure, not
  // component files: uninstall owns them, sync never retires them.
  const exactHostFiles = new Set(adapter.ownedRoots(layout).exactFiles.map((path) => normalizePathForComparison(path)));

  const ledger = record.installedFiles ?? [];
  // Managed-block records own a block inside a shared file, not the file, so
  // they reconcile by splicing below instead of the whole-file loop.
  const wholeFileLedger = ledger.filter((entry) => !isManagedBlockRecord(entry));
  const blockLedger = ledger.filter(isManagedBlockRecord);
  const ledgerPaths = new Set(ledger.map((entry) => normalizePathForComparison(entry.path)));
  const added: string[] = [];
  const refreshed: string[] = [];
  const unchanged: string[] = [];
  const keptModified: KeptModifiedFile[] = [];
  const retiredPaths: string[] = [];
  const snapshots: SnapshotDestination[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const removals: string[] = [];
  const nextLedger: InstalledFileRecord[] = [];

  // 1. Reconcile every ledgered file against its catalog source, or retire it
  //    when no desired component owns it any more.
  for (const entry of wholeFileLedger) {
    const key = normalizePathForComparison(entry.path);
    const owner = ownerByPath.get(key);
    const plan = desiredByPath.get(key);
    if (owner !== undefined && desiredComponents.has(owner) && plan !== undefined) {
      const catalogSha256 = sha256Text(plan.desired);
      const current = existsSync(entry.path) ? sha256FileHex(entry.path) : null;
      if (current === null) {
        // Deleted while still owned: absence is damage, not a user decision.
        snapshots.push({ path: entry.path, existed: false });
        writes.push({ path: entry.path, content: plan.desired });
        refreshed.push(entry.path);
        nextLedger.push({ path: entry.path, sha256: catalogSha256 });
      } else if (current === entry.sha256) {
        if (current !== catalogSha256) {
          // Ours, untouched, but the catalog moved ahead: refresh.
          snapshots.push({ path: entry.path, existed: true });
          writes.push({ path: entry.path, content: plan.desired });
          refreshed.push(entry.path);
          nextLedger.push({ path: entry.path, sha256: catalogSha256 });
        } else {
          unchanged.push(entry.path);
          nextLedger.push(entry);
        }
      } else if (current === catalogSha256) {
        // Already at catalog bytes by another route: keep the file, adopt the hash.
        unchanged.push(entry.path);
        nextLedger.push({ path: entry.path, sha256: catalogSha256 });
      } else {
        // Differs from BOTH the ledger and the catalog: the user's now.
        keptModified.push({ path: entry.path, expectedSha256: entry.sha256, actualSha256: current });
        nextLedger.push(entry);
      }
      continue;
    }

    if (exactHostFiles.has(key)) {
      // Host infrastructure: kept while present, pruned when gone.
      if (existsSync(entry.path)) nextLedger.push(entry);
      continue;
    }

    // Orphan: the catalog no longer ships its component, or the selection no
    // longer lists it. State is input, so the path is confined before anything
    // moves, and only bytes still matching the ledger are removed; anything
    // else is the user's and stays reported, never deleted and never silent.
    assertOwnedDestination(host, confinement, entry.path);
    if (!existsSync(entry.path)) {
      retiredPaths.push(entry.path); // record dropped: the file is already gone
      continue;
    }
    const current = sha256FileHex(entry.path);
    if (current !== entry.sha256) {
      keptModified.push({ path: entry.path, expectedSha256: entry.sha256, actualSha256: current });
      nextLedger.push(entry);
      continue;
    }
    snapshots.push({ path: entry.path, existed: true });
    removals.push(entry.path);
    retiredPaths.push(entry.path);
  }

  // 1b. Managed blocks: the persona lives inside a file the user also edits,
  //     so reconcile splices the owned block only - refresh when the shipped
  //     text moved ahead, keep a user-edited block, retire a block whose
  //     component left the selection or the catalog. A full install
  //     (components undefined) keeps every block it already has, exactly as
  //     it neither adds nor drops skill files.
  for (const record of blockLedger) {
    const ids = [...(record.blockIds ?? [])].sort();
    if (ids.length === 0) {
      nextLedger.push(record);
      continue;
    }
    // State is input, exactly as in the orphan branch above: the managed-block
    // path must be confined to the host's owned roots before it is read,
    // rewritten, backed up or unlinked. The legitimate instruction file is an
    // owned root, so only a corrupted or hand-edited ledger is refused here.
    assertOwnedDestination(host, confinement, record.path);
    const text = existsSync(record.path) ? readFileSync(record.path, 'utf8') : null;
    const desiredIds =
      recordedComponents === undefined
        ? ids
        : ids.filter((id) => recordedComponents.includes(id) && catalogById.has(id));
    const shipped = new Map<ComponentId, string>();
    for (const id of ids) {
      const entry = catalogById.get(id);
      if (entry?.kind === 'persona' && entry.assets[0] !== undefined) {
        shipped.set(id, readFileSync(resolve(repoRoot, entry.assets[0]), 'utf8'));
      }
    }
    if (text === null) {
      // The instruction file vanished: absence is damage, not a decision.
      let rebuilt = '';
      for (const id of desiredIds) {
        const content = shipped.get(id);
        if (content !== undefined) rebuilt = spliceManagedBlock(rebuilt, id, content);
      }
      if (rebuilt.length === 0) continue;
      snapshots.push({ path: record.path, existed: false });
      writes.push({ path: record.path, content: rebuilt });
      added.push(record.path);
      nextLedger.push({ ...record, sha256: managedBlockDigest(rebuilt, desiredIds), blockIds: desiredIds });
      continue;
    }
    const currentDigest = managedBlockDigest(text, ids);
    let shippedText = '';
    for (const [id, content] of shipped) shippedText = spliceManagedBlock(shippedText, id, content);
    const matchesShipped = shipped.size > 0 && currentDigest === managedBlockDigest(shippedText, ids);
    if (currentDigest !== record.sha256 && !matchesShipped) {
      // Differs from BOTH the recorded and the shipped text: the user's now.
      keptModified.push({ path: record.path, expectedSha256: record.sha256, actualSha256: currentDigest });
      nextLedger.push(record);
      continue;
    }
    let desiredText = text;
    for (const id of ids) if (!desiredIds.includes(id)) desiredText = removeManagedBlock(desiredText, id).text;
    for (const id of desiredIds) {
      const content = shipped.get(id);
      if (content !== undefined) desiredText = spliceManagedBlock(desiredText, id, content);
    }
    if (desiredIds.length === 0 && desiredText.trim().length === 0) {
      snapshots.push({ path: record.path, existed: true });
      removals.push(record.path);
      retiredPaths.push(record.path);
      continue;
    }
    if (desiredText === text) {
      unchanged.push(record.path);
      nextLedger.push({ ...record, sha256: managedBlockDigest(text, desiredIds), blockIds: desiredIds });
      continue;
    }
    snapshots.push({ path: record.path, existed: true });
    writes.push({ path: record.path, content: desiredText });
    if (desiredIds.length === 0) retiredPaths.push(record.path);
    else refreshed.push(record.path);
    if (desiredIds.length > 0) {
      nextLedger.push({ ...record, sha256: managedBlockDigest(desiredText, desiredIds), blockIds: desiredIds });
    }
  }

  // 2. A desired component with no ledger records at all is missing: install
  //    its files through the same plan setup uses, filtered to that component.
  for (const component of new Set(desiredFiles.map((file) => file.component))) {
    const files = desiredFiles.filter((file) => file.component === component);
    if (files.some((file) => ledgerPaths.has(normalizePathForComparison(file.path)))) continue;
    for (const file of files) {
      const catalogSha256 = sha256Text(file.desired);
      const existed = existsSync(file.path);
      if (existed && sha256FileHex(file.path) === catalogSha256) {
        unchanged.push(file.path);
      } else {
        snapshots.push({ path: file.path, existed });
        writes.push({ path: file.path, content: file.desired });
        added.push(file.path);
      }
      nextLedger.push({ path: file.path, sha256: catalogSha256 });
    }
  }

  const deduped = new Map<string, InstalledFileRecord>();
  for (const entry of nextLedger) deduped.set(normalizePathForComparison(entry.path), entry);
  const savedLedger = [...deduped.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  // A persona component survives in state only while its block record does:
  // the same rule file-backed components follow through desiredComponents.
  const savedBlockIds = new Set(
    savedLedger.filter(isManagedBlockRecord).flatMap((entry) => entry.blockIds ?? []),
  );
  const savedComponents =
    recordedComponents === undefined
      ? undefined
      : components.filter((id) => desiredComponents.has(id) || savedBlockIds.has(id));
  const componentsChanged = JSON.stringify(savedComponents ?? null) !== JSON.stringify(record.components ?? null);
  const changed = writes.length > 0 || removals.length > 0 || componentsChanged || !sameLedger(ledger, savedLedger);
  const retiredReport = (backupId?: string): RetiredFileReport[] =>
    retiredPaths.map((path) => ({ path, ...(backupId !== undefined ? { backupId } : {}) }));

  const report: SyncHostReport = {
    host,
    dryRun: opts.dryRun,
    changed,
    added,
    refreshed,
    retired: retiredReport(),
    keptModified,
    unchanged,
  };

  // A dry-run is the same plan with every write suppressed: no backup, no
  // bytes, no state save.
  if (opts.dryRun) return report;

  const uniqueSnapshots = new Map<string, SnapshotDestination>();
  for (const destination of snapshots) uniqueSnapshots.set(normalizePathForComparison(destination.path), destination);
  const backupDestinations = [...uniqueSnapshots.values()];

  let backupId: string | undefined;
  const applied: Array<{ path: string; previous: Buffer | null }> = [];
  try {
    if (backupDestinations.length > 0) {
      backupId = createManagedBackup(host, layout.backupsRoot, backupDestinations, nowIso).id;
      report.retired = retiredReport(backupId);
    }
    for (const write of writes) {
      const previous = existsSync(write.path) ? readFileSync(write.path) : null;
      writeBytesAtomic(write.path, Buffer.from(write.content, 'utf8'));
      applied.push({ path: write.path, previous });
    }
    for (const path of removals) {
      const previous = readFileSync(path);
      unlinkSync(path);
      applied.push({ path, previous });
    }
    // Still inside the lock: save the ledger and component list this run
    // actually reconciled, never a pre-lock snapshot. A full install
    // (components undefined) stays undefined: the list is omitted, and
    // withSetup preserves the existing (absent) value.
    const { components: _recordedComponents, ...recordWithoutComponents } = record;
    store.save(
      projectRoot,
      withSetup(state, host, {
        ...recordWithoutComponents,
        ...(savedComponents !== undefined ? { components: savedComponents } : {}),
        installedFiles: savedLedger,
      }),
    );
  } catch (error) {
    const unrestored: string[] = [];
    for (const action of [...applied].reverse()) {
      try {
        if (action.previous === null) {
          if (existsSync(action.path)) unlinkSync(action.path);
        } else {
          writeBytesAtomic(action.path, action.previous);
        }
      } catch {
        unrestored.push(action.path);
      }
    }
    if (backupId !== undefined && unrestored.length > 0) {
      // A restore that failed leaves the managed backup as the only recovery
      // path: keep it and name it (and the unrestored paths) in the failure.
      throw new Error(
        `sync failed (${error instanceof Error ? error.message : String(error)}); managed backup ${backupId} kept because these paths could not be restored: ${unrestored.join(', ')}; restore them with gentle-mcp backup restore --host ${host} --id ${backupId}`,
      );
    }
    if (backupId !== undefined) discardManagedBackup(layout.backupsRoot, backupId);
    throw error;
  }

  if (backupId !== undefined) {
    report.backupId = backupId;
    try {
      const pruned = pruneManagedBackups(
        layout.backupsRoot,
        opts.backupRetentionKeep ?? BACKUP_RETENTION_DEFAULT,
        backupId,
      );
      if (pruned.length > 0) report.backupsPruned = pruned;
    } catch (error) {
      report.warnings = [`backup retention pruning failed: ${error instanceof Error ? error.message : String(error)}`];
    }
  }
  return report;
}
