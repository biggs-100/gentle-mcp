import { Box, Text, useApp, useInput } from 'ink';
import { useEffect, useState, type ReactNode } from 'react';

/** One main-menu entry: the label shown and its one-line description. */
interface MenuItem {
  label: string;
  description: string;
}

const MENU_ITEMS: MenuItem[] = [
  { label: 'Setup', description: 'Register gentle-mcp in a host config' },
  { label: 'Status', description: 'Show project state and host records' },
  { label: 'Context', description: 'Show the project context as text' },
  { label: 'Tasks', description: 'Show workflow tasks and their evidence' },
  { label: 'Reviews', description: 'Show reviews, verdicts and findings' },
  { label: 'Backups', description: 'List, restore, pin and delete host backups' },
  { label: 'Uninstall', description: 'Remove the registration from a host' },
  { label: 'Exit', description: 'Leave the interactive shell' },
];

const EXIT_INDEX = MENU_ITEMS.length - 1;

/** Logical lines the context screen shows at once; j/k scroll past them. */
const CONTEXT_WINDOW = 20;

/** Hosts the setup and uninstall flows can target: the value they take and its display name. */
export type SetupHostChoice = 'claude' | 'opencode' | 'pi';

const HOSTS: Array<{ value: SetupHostChoice; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'pi', label: 'Pi' },
];

/**
 * What the review screen summarizes and the run executes. `host` is chosen on
 * the first screen; the component flags and the dry-run flag default to off,
 * and `components` starts empty, which means the default (every shipped skill).
 */
export interface SetupDraft {
  host?: SetupHostChoice;
  engram: boolean;
  codegraph: boolean;
  context7: boolean;
  dryRun: boolean;
  /** Selected catalog component ids; empty means the default (all shipped skills). */
  components: string[];
}

const EMPTY_DRAFT: SetupDraft = { engram: false, codegraph: false, context7: false, dryRun: false, components: [] };

/** The toggle rows of the components screen, in display order. */
const COMPONENTS: Array<{ key: 'engram' | 'codegraph' | 'context7' | 'dryRun'; label: string }> = [
  { key: 'engram', label: 'Register Engram' },
  { key: 'codegraph', label: 'Register CodeGraph' },
  { key: 'context7', label: 'Register Context7' },
  { key: 'dryRun', label: 'Dry run (write nothing)' },
];

const REVIEW_ACTIONS = ['Run setup', 'Back'] as const;

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * The fields of `setupHost`'s result the done screen reads, structurally: the
 * TUI never imports the server module, and every field is optional so an
 * injected fake (or a dry run) renders whatever it actually returned.
 */
export interface SetupSummary {
  host?: string;
  configPath?: string;
  entrypoint?: string;
  changed?: boolean;
  dryRun?: boolean;
  backupPath?: string;
  pluginPath?: string;
  engramCommand?: string[];
  codegraphCommand?: string[];
  context7Url?: string;
}

/**
 * The fields of `uninstallHost`'s result the done screen reads, structurally:
 * every field is optional so a fake or a dry run renders what it returned.
 */
export interface UninstallSummary {
  host?: string;
  configPath?: string;
  entrypoint?: string;
  changed?: boolean;
  dryRun?: boolean;
  backupPath?: string;
  pluginPath?: string;
  pluginRemoved?: boolean;
  pluginKept?: boolean;
  engramRemoved?: boolean;
  codegraphRemoved?: boolean;
  context7Removed?: boolean;
  skillsRemoved?: string[];
  skillsKept?: string[];
  workflowSkillRemoved?: boolean;
  workflowSkillKept?: boolean;
}

/**
 * The fields of the status summary the status screen reads, structurally: the
 * TUI never imports the server module, so every field is optional.
 */
export interface StatusSetup {
  configPath?: string;
  entrypoint?: string;
  registeredAt?: string;
  engram?: unknown;
  codegraph?: unknown;
  context7?: unknown;
}

/** What the CLI `status` command prints, read structurally by the status screen. */
export interface StatusSummary {
  initialized?: boolean;
  projectPath?: string;
  name?: string;
  createdAt?: string;
  setups?: Record<string, StatusSetup>;
}

type SetupOutcome = { ok: true; result: SetupSummary } | { ok: false; error: string };
type UninstallOutcome = { ok: true; result: UninstallSummary } | { ok: false; error: string };

/**
 * One managed backup as the backups list reads it, structurally (the TUI
 * never imports the server module): every field optional, coerced at the seam
 * like tasks and reviews.
 */
export interface BackupView {
  id?: string;
  host?: string;
  createdAt?: string;
  pinned?: boolean;
  fileCount?: number;
}

/**
 * The fields of a backup action result the result screen reads, structurally:
 * restore counts arrive as destination arrays from the real service (their
 * lengths are the counts), but a fake may hand over plain numbers instead.
 */
export interface BackupResultView {
  host?: string;
  backupId?: string;
  id?: string;
  dryRun?: boolean;
  deleted?: boolean;
  pinned?: boolean;
  restored?: unknown;
  removed?: unknown;
  keptModified?: unknown;
  alreadyAbsent?: unknown;
  ledgerProtection?: string;
}

type BackupActionKind = 'restore' | 'delete' | 'pin';
type BackupOutcome =
  | { ok: true; action: BackupActionKind; result: BackupResultView }
  | { ok: false; action: BackupActionKind; error: string };

/**
 * One catalog entry as the catalog picker reads it, structurally: the TUI
 * never imports the server module, so the entry is only what the screen shows
 * (id, human name, description) and every field but the id is optional.
 */
export interface CatalogEntryView {
  id: string;
  name?: string;
  description?: string;
}

/** Which screen is showing; `menu` is the shell's main list. */
type Screen =
  | 'menu'
  | 'host'
  | 'components'
  | 'skills'
  | 'review'
  | 'running'
  | 'done'
  | 'status'
  | 'context'
  | 'tasks'
  | 'task-detail'
  | 'reviews'
  | 'review-detail'
  | 'uninstall-host'
  | 'uninstall-confirm'
  | 'uninstall-running'
  | 'uninstall-done'
  | 'backup-host'
  | 'backup-list'
  | 'backup-restore-confirm'
  | 'backup-delete-confirm'
  | 'backup-running'
  | 'backup-result';

const hostLabel = (host: SetupHostChoice | undefined): string =>
  HOSTS.find((candidate) => candidate.value === host)?.label ?? '(none)';

const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

const toSummary = (result: unknown): SetupSummary =>
  typeof result === 'object' && result !== null ? (result as SetupSummary) : {};

const toUninstall = (result: unknown): UninstallSummary =>
  typeof result === 'object' && result !== null ? (result as UninstallSummary) : {};

const toStatus = (result: unknown): StatusSummary =>
  typeof result === 'object' && result !== null ? (result as StatusSummary) : {};

/**
 * The text field of what `runContext` returns, structurally: the CLI context
 * text lives in `text`, and anything else renders as empty rather than as
 * `[object Object]`.
 */
const toContextText = (result: unknown): string => {
  if (typeof result !== 'object' || result === null) return '';
  const text = (result as { text?: unknown }).text;
  return typeof text === 'string' ? text : '';
};

/**
 * One evidence entry of a task, as the tasks screen reads it structurally:
 * the TUI never imports the server module, so every field is coerced at the
 * seam and missing pieces render as absent rather than as garbage.
 */
export interface TaskEvidenceView {
  kind: string;
  ref: string;
  summary?: string;
  sha256?: string;
  recordedAt?: string;
}

/** One task as the injected tasks loader returns it: list row and detail in one payload. */
export interface TaskView {
  id: string;
  title: string;
  status: string;
  requirement?: string;
  evidence: TaskEvidenceView[];
  evidenceCount: number;
  createdAt?: string;
  updatedAt?: string;
  lastReason?: string;
}

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

const asOptString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

const asCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const toTasks = (result: unknown): TaskView[] => {
  if (!Array.isArray(result)) return [];
  const tasks: TaskView[] = [];
  for (const entry of result) {
    const item = asObject(entry);
    if (item === null) continue;
    const evidence: TaskEvidenceView[] = [];
    if (Array.isArray(item.evidence)) {
      for (const evidenceEntry of item.evidence) {
        const evidenceItem = asObject(evidenceEntry);
        if (evidenceItem === null) continue;
        evidence.push({
          kind: asString(evidenceItem.kind),
          ref: asString(evidenceItem.ref),
          ...(asOptString(evidenceItem.summary) !== undefined ? { summary: asOptString(evidenceItem.summary) } : {}),
          ...(asOptString(evidenceItem.sha256) !== undefined ? { sha256: asOptString(evidenceItem.sha256) } : {}),
          ...(asOptString(evidenceItem.recordedAt) !== undefined ? { recordedAt: asOptString(evidenceItem.recordedAt) } : {}),
        });
      }
    }
    tasks.push({
      id: asString(item.id),
      title: asString(item.title),
      status: asString(item.status),
      ...(asOptString(item.requirement) !== undefined ? { requirement: asOptString(item.requirement) } : {}),
      evidence,
      evidenceCount: asCount(item.evidenceCount) ?? evidence.length,
      ...(asOptString(item.createdAt) !== undefined ? { createdAt: asOptString(item.createdAt) } : {}),
      ...(asOptString(item.updatedAt) !== undefined ? { updatedAt: asOptString(item.updatedAt) } : {}),
      ...(asOptString(item.lastReason) !== undefined ? { lastReason: asOptString(item.lastReason) } : {}),
    });
  }
  return tasks;
};

/** The logical lines of a task detail screen, windowed by the same scroll logic as Context. */
const taskDetailLines = (task: TaskView): string[] => {
  const lines = [
    `Title: ${task.title || task.id || '(untitled)'}`,
    `Status: ${task.status || '(unknown)'}`,
    ...(task.requirement !== undefined ? [`Requirement: ${task.requirement}`] : []),
    ...(task.updatedAt !== undefined ? [`Updated: ${task.updatedAt}`] : []),
    ...(task.lastReason !== undefined ? [`Last reason: ${task.lastReason}`] : []),
    `Evidence (${task.evidence.length}):`,
  ];
  if (task.evidence.length === 0) {
    lines.push('(no evidence)');
  } else {
    for (const entry of task.evidence) {
      const summary = entry.summary !== undefined ? ` — ${entry.summary}` : '';
      const recordedAt = entry.recordedAt !== undefined ? ` (${entry.recordedAt})` : '';
      lines.push(`- [${entry.kind || '?'}] ${entry.ref}${summary}${recordedAt}`);
    }
  }
  return lines;
};

/** One review finding as the reviews screen reads it, structurally (see TaskEvidenceView). */
export interface ReviewFindingView {
  severity: string;
  lens?: string;
  path?: string;
  line?: number;
  message: string;
  refuted: boolean;
  refutedBy?: string;
  addressedBy?: string;
}

/** One review as the injected reviews loader returns it: list row and detail in one payload. */
export interface ReviewView {
  id: string;
  status: string;
  verdict?: string;
  riskTier?: string;
  revision?: number;
  evidenceCount?: number;
  findings: ReviewFindingView[];
  findingsCount: number;
  /** Blockers that still stand: a refuted or addressed blocker no longer counts against the review. */
  blockerCount: number;
}

const toReviews = (result: unknown): ReviewView[] => {
  if (!Array.isArray(result)) return [];
  const reviews: ReviewView[] = [];
  for (const entry of result) {
    const item = asObject(entry);
    if (item === null) continue;
    const findings: ReviewFindingView[] = [];
    if (Array.isArray(item.findings)) {
      for (const findingEntry of item.findings) {
        const finding = asObject(findingEntry);
        if (finding === null) continue;
        const refutedBy = asOptString(finding.refutedBy);
        const addressedBy = asOptString(finding.addressedBy);
        findings.push({
          severity: asString(finding.severity),
          ...(asOptString(finding.lens) !== undefined ? { lens: asOptString(finding.lens) } : {}),
          ...(asOptString(finding.path) !== undefined ? { path: asOptString(finding.path) } : {}),
          ...(asCount(finding.line) !== undefined ? { line: asCount(finding.line) } : {}),
          message: asString(finding.message),
          refuted: finding.refuted === true || refutedBy !== undefined,
          ...(refutedBy !== undefined ? { refutedBy } : {}),
          ...(addressedBy !== undefined ? { addressedBy } : {}),
        });
      }
    }
    reviews.push({
      id: asString(item.id),
      status: asString(item.status),
      ...(asOptString(item.verdict) !== undefined ? { verdict: asOptString(item.verdict) } : {}),
      ...(asOptString(item.riskTier) !== undefined ? { riskTier: asOptString(item.riskTier) } : {}),
      ...(asCount(item.revision) !== undefined ? { revision: asCount(item.revision) } : {}),
      ...(asCount(item.evidenceCount) !== undefined ? { evidenceCount: asCount(item.evidenceCount) } : {}),
      findings,
      findingsCount: asCount(item.findingsCount) ?? findings.length,
      // Standing blockers only: a refuted or addressed (corrected) blocker no
      // longer counts. Derived from the findings whenever the payload carries
      // them; a payload without findings keeps a provided count as-is.
      blockerCount: Array.isArray(item.findings)
        ? findings.filter(
            (finding) => finding.severity === 'blocker' && !finding.refuted && finding.refutedBy === undefined && finding.addressedBy === undefined,
          ).length
        : (asCount(item.blockerCount) ?? 0),
    });
  }
  return reviews;
};

/** The logical lines of a review detail screen, windowed like the context screen. */
const reviewDetailLines = (review: ReviewView): string[] => {
  const lines = [
    `Id: ${review.id || '(unknown)'}`,
    `Status: ${review.status || '(unknown)'}`,
    ...(review.verdict !== undefined ? [`Verdict: ${review.verdict}`] : []),
    ...(review.riskTier !== undefined ? [`Risk tier: ${review.riskTier}`] : []),
    ...(review.revision !== undefined ? [`Revision: ${review.revision}`] : []),
    ...(review.evidenceCount !== undefined ? [`Evidence: ${review.evidenceCount}`] : []),
    `Findings (${review.findingsCount}, ${review.blockerCount} blockers):`,
  ];
  if (review.findings.length === 0) {
    lines.push('(no findings)');
  } else {
    for (const finding of review.findings) {
      const where = finding.path !== undefined ? ` ${finding.path}${finding.line !== undefined ? `:${finding.line}` : ''}` : '';
      const lens = finding.lens !== undefined ? ` ${finding.lens}` : '';
      const refuted = finding.refuted
        ? ` (refuted${finding.refutedBy !== undefined ? ` by ${finding.refutedBy}` : ''})`
        : '';
      const addressed = finding.addressedBy !== undefined ? ` (addressed by ${finding.addressedBy})` : '';
      lines.push(`- [${finding.severity || '?'}]${lens}${where}: ${finding.message}${refuted}${addressed}`);
    }
  }
  return lines;
};

/**
 * The catalog entries the picker lists, coerced at the seam like tasks and
 * backups: an entry without an id names nothing selectable and is dropped, and
 * a missing name or description simply renders absent.
 */
const toCatalog = (result: unknown): CatalogEntryView[] => {
  if (!Array.isArray(result)) return [];
  const entries: CatalogEntryView[] = [];
  for (const entry of result) {
    const item = asObject(entry);
    if (item === null) continue;
    const id = asOptString(item.id);
    if (id === undefined) continue;
    entries.push({
      id,
      ...(asOptString(item.name) !== undefined ? { name: asOptString(item.name) } : {}),
      ...(asOptString(item.description) !== undefined ? { description: asOptString(item.description) } : {}),
    });
  }
  return entries;
};

const toBackups = (result: unknown): BackupView[] => {
  if (!Array.isArray(result)) return [];
  const backups: BackupView[] = [];
  for (const entry of result) {
    const item = asObject(entry);
    if (item === null) continue;
    backups.push({
      ...(asOptString(item.id) !== undefined ? { id: asOptString(item.id) } : {}),
      ...(asOptString(item.host) !== undefined ? { host: asOptString(item.host) } : {}),
      ...(asOptString(item.createdAt) !== undefined ? { createdAt: asOptString(item.createdAt) } : {}),
      pinned: item.pinned === true,
      fileCount: asCount(item.fileCount) ?? (Array.isArray(item.files) ? item.files.length : 0),
    });
  }
  return backups;
};

const toBackupResult = (result: unknown): BackupResultView => {
  const item = asObject(result);
  if (item === null) return {};
  const view: BackupResultView = {};
  const host = asOptString(item.host);
  if (host !== undefined) view.host = host;
  const backupId = asOptString(item.backupId);
  if (backupId !== undefined) view.backupId = backupId;
  const id = asOptString(item.id);
  if (id !== undefined) view.id = id;
  if (typeof item.dryRun === 'boolean') view.dryRun = item.dryRun;
  if (typeof item.deleted === 'boolean') view.deleted = item.deleted;
  if (typeof item.pinned === 'boolean') view.pinned = item.pinned;
  if (Array.isArray(item.restored) || typeof item.restored === 'number') view.restored = item.restored;
  if (Array.isArray(item.removed) || typeof item.removed === 'number') view.removed = item.removed;
  if (Array.isArray(item.keptModified) || typeof item.keptModified === 'number') view.keptModified = item.keptModified;
  if (Array.isArray(item.alreadyAbsent) || typeof item.alreadyAbsent === 'number') view.alreadyAbsent = item.alreadyAbsent;
  const ledgerProtection = asOptString(item.ledgerProtection);
  if (ledgerProtection !== undefined) view.ledgerProtection = ledgerProtection;
  return view;
};

/** How many destinations one restore lane names: an array's length, or the number itself. */
const countOf = (value: unknown): number | undefined => (Array.isArray(value) ? value.length : asCount(value));

const shortId = (id: string): string => (id.length > 8 ? id.slice(0, 8) : id);

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The servers one host record says gentle-mcp registered there. */
const setupServers = (setup: StatusSetup): string[] => [
  'gentle-mcp',
  ...(setup.engram !== undefined ? ['engram'] : []),
  ...(setup.codegraph !== undefined ? ['codegraph'] : []),
  ...(setup.context7 !== undefined ? ['context7'] : []),
];

export interface TuiAppProps {
  /** Installed gentle-mcp version, shown in the header. */
  version: string;
  /** Called when the user leaves the shell (Exit item, q or Escape on the menu). */
  onExit: () => void;
  /** Project the actions target; shown on review and in the status screen. */
  projectPath?: string;
  /** Server entrypoint the setup registers; shown on review. */
  entrypoint?: string;
  /** Runs one setup request. Injected by `runTui` (and by tests). */
  runSetup?: (draft: SetupDraft) => Promise<unknown>;
  /** Loads the project state summary. Injected by `runTui` (and by tests). */
  runStatus?: () => unknown;
  /** Loads the project context text. Injected by `runTui` (and by tests). */
  runContext?: () => unknown;
  /** Loads the project tasks (list rows plus their evidence). Injected by `runTui` (and by tests). */
  runTasks?: () => unknown;
  /** Loads the project reviews (list rows plus their findings). Injected by `runTui` (and by tests). */
  runReviews?: () => unknown;
  /** Loads the shipped component catalog for the setup picker. Injected by `runTui` (and by tests). */
  runComponents?: () => unknown;
  /** Runs one uninstall request. Injected by `runTui` (and by tests). */
  runUninstall?: (host: SetupHostChoice) => Promise<unknown>;
  /** Loads one host's managed backups, newest first. Injected by `runTui` (and by tests). */
  runListBackups?: (host: SetupHostChoice) => unknown;
  /** Restores one managed backup. Injected by `runTui` (and by tests). */
  runRestoreBackup?: (host: SetupHostChoice, backupId: string) => Promise<unknown>;
  /** Deletes one managed backup. Injected by `runTui` (and by tests). */
  runDeleteBackup?: (host: SetupHostChoice, backupId: string) => Promise<unknown>;
  /** Pins or unpins one managed backup. Injected by `runTui` (and by tests). */
  runSetBackupPinned?: (host: SetupHostChoice, backupId: string, pinned: boolean) => Promise<unknown>;
}

/** A footer line: the keys that do something on the current screen. */
function Keys({ children }: { children: string }) {
  return (
    <Box marginTop={1}>
      <Text dimColor>{children}</Text>
    </Box>
  );
}

/** A bordered screen body with a bold title. */
function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1} marginTop={1}>
      <Text bold>{title}</Text>
      {children}
    </Box>
  );
}

/** One selectable row: the pointer marks the active row, inverse highlights it. */
function Row({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <Text inverse={active}>
      {active ? '❯' : ' '} {children}
    </Text>
  );
}

/**
 * The waiting screen shared by setup and uninstall: a spinner and the running
 * label. It owns its timer, so it starts on mount and stops on unmount.
 */
function RunningPanel({ title, label }: { title: string; label: string }) {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((current) => current + 1), 100);
    return () => clearInterval(timer);
  }, []);
  return (
    <Panel title={title}>
      <Text>
        {SPINNER[frame % SPINNER.length]} {label}
      </Text>
      <Text dimColor>This cannot be cancelled; wait for it to finish.</Text>
    </Panel>
  );
}

/** The result screen shared by setup and uninstall: a verdict, its details, Enter back. */
function ResultPanel({
  title,
  ok,
  heading,
  footer = 'enter return to the menu',
  children,
}: {
  title: string;
  ok: boolean;
  heading: string;
  footer?: string;
  children: ReactNode;
}) {
  return (
    <Panel title={title}>
      <Text color={ok ? 'green' : 'red'}>{heading}</Text>
      {children}
      <Keys>{footer}</Keys>
    </Panel>
  );
}

/**
 * The shell: a main menu plus the setup flow (host, components, skills,
 * review, running, done), the read-only status, context, tasks and reviews
 * screens, the backups flow (host, list, restore/delete confirm, running,
 * done) and the uninstall flow (host, confirm, running, done). One question
 * per screen; Esc always goes
 * back one screen; a request runs only after an explicit confirm.
 */
export function TuiApp({ version, onExit, projectPath, entrypoint, runSetup, runStatus, runContext, runTasks, runReviews, runComponents, runUninstall, runListBackups, runRestoreBackup, runDeleteBackup, runSetBackupPinned }: TuiAppProps) {
  const { exit } = useApp();
  const [selected, setSelected] = useState(0);
  const [screen, setScreen] = useState<Screen>('menu');
  const [hostIndex, setHostIndex] = useState(0);
  const [componentIndex, setComponentIndex] = useState(0);
  const [catalog, setCatalog] = useState<CatalogEntryView[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogIndex, setCatalogIndex] = useState(0);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [draft, setDraft] = useState<SetupDraft>(EMPTY_DRAFT);
  const [outcome, setOutcome] = useState<SetupOutcome | null>(null);
  const [status, setStatus] = useState<StatusSummary | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [contextText, setContextText] = useState<string | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  const [contextOffset, setContextOffset] = useState(0);
  const [tasks, setTasks] = useState<TaskView[] | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [taskIndex, setTaskIndex] = useState(0);
  const [taskOffset, setTaskOffset] = useState(0);
  const [reviews, setReviews] = useState<ReviewView[] | null>(null);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [reviewListIndex, setReviewListIndex] = useState(0);
  const [reviewOffset, setReviewOffset] = useState(0);
  const [uninstallHostIndex, setUninstallHostIndex] = useState(0);
  const [uninstallOutcome, setUninstallOutcome] = useState<UninstallOutcome | null>(null);
  const [backupHostIndex, setBackupHostIndex] = useState(0);
  const [backups, setBackups] = useState<BackupView[] | null>(null);
  const [backupsError, setBackupsError] = useState<string | null>(null);
  const [backupIndex, setBackupIndex] = useState(0);
  const [backupOutcome, setBackupOutcome] = useState<BackupOutcome | null>(null);
  const [backupAction, setBackupAction] = useState<BackupActionKind>('restore');
  const [backupActionId, setBackupActionId] = useState('');
  const [backupActionPinned, setBackupActionPinned] = useState(false);

  const leave = () => {
    onExit();
    exit();
  };

  const projectPathLabel = projectPath ?? process.cwd();
  const entrypointLabel = entrypoint ?? 'dist/index.js (this build)';

  const startSetup = () => {
    setOutcome(null);
    setScreen('running');
    if (runSetup === undefined) {
      setOutcome({ ok: false, error: 'setup is not available in this build' });
      setScreen('done');
      return;
    }
    // Promise.resolve().then(...) also turns a synchronous throw (e.g. a
    // missing binary resolved before any await) into the rejection the done
    // screen renders, instead of escaping Ink's stdin handler.
    Promise.resolve()
      .then(() => runSetup({ ...draft }))
      .then(
        (result) => {
          setOutcome({ ok: true, result: toSummary(result) });
          setScreen('done');
        },
        (error: unknown) => {
          setOutcome({ ok: false, error: errorMessage(error) });
          setScreen('done');
        },
      );
  };

  const refreshStatus = () => {
    if (runStatus === undefined) {
      setStatus(null);
      setStatusError('status is not available in this build');
      return;
    }
    try {
      setStatus(toStatus(runStatus()));
      setStatusError(null);
    } catch (error) {
      setStatus(null);
      setStatusError(errorMessage(error));
    }
  };

  // A refresh goes back to the top: the window offset belongs to the text it
  // was scrolling, and keeping it would point past a shorter new text.
  const refreshContext = () => {
    setContextOffset(0);
    if (runContext === undefined) {
      setContextText(null);
      setContextError('context is not available in this build');
      return;
    }
    try {
      setContextText(toContextText(runContext()));
      setContextError(null);
    } catch (error) {
      setContextText(null);
      setContextError(errorMessage(error));
    }
  };

  // Tasks and reviews load through Promise.resolve().then(...) like setup: a
  // synchronous throw from the loader becomes the rejection the error panel
  // renders, and an async loader resolves the same way. One payload per
  // entity carries both the list rows and the detail content.
  const refreshTasks = () => {
    if (runTasks === undefined) {
      setTasks(null);
      setTasksError('tasks are not available in this build');
      return;
    }
    setTasks(null);
    setTasksError(null);
    Promise.resolve()
      .then(() => runTasks())
      .then(
        (result) => {
          setTasks(toTasks(result));
        },
        (error: unknown) => {
          setTasks(null);
          setTasksError(errorMessage(error));
        },
      );
  };

  const refreshReviews = () => {
    if (runReviews === undefined) {
      setReviews(null);
      setReviewsError('reviews are not available in this build');
      return;
    }
    setReviews(null);
    setReviewsError(null);
    Promise.resolve()
      .then(() => runReviews())
      .then(
        (result) => {
          setReviews(toReviews(result));
        },
        (error: unknown) => {
          setReviews(null);
          setReviewsError(errorMessage(error));
        },
      );
  };

  // The catalog loads like tasks and reviews: Promise.resolve().then(...)
  // turns a synchronous throw into the rejection the error panel renders. The
  // pointer clamps onto the trailing "Continue" row when the list shrinks.
  const refreshComponents = () => {
    if (runComponents === undefined) {
      setCatalog(null);
      setCatalogError('components are not available in this build');
      return;
    }
    setCatalog(null);
    setCatalogError(null);
    Promise.resolve()
      .then(() => runComponents())
      .then(
        (result) => {
          const list = toCatalog(result);
          setCatalog(list);
          setCatalogIndex((current) => Math.min(current, list.length));
        },
        (error: unknown) => {
          setCatalog(null);
          setCatalogError(errorMessage(error));
        },
      );
  };

  const startUninstall = (host: SetupHostChoice) => {
    setUninstallOutcome(null);
    setScreen('uninstall-running');
    if (runUninstall === undefined) {
      setUninstallOutcome({ ok: false, error: 'uninstall is not available in this build' });
      setScreen('uninstall-done');
      return;
    }
    Promise.resolve()
      .then(() => runUninstall(host))
      .then(
        (result) => {
          setUninstallOutcome({ ok: true, result: toUninstall(result) });
          setScreen('uninstall-done');
        },
        (error: unknown) => {
          setUninstallOutcome({ ok: false, error: errorMessage(error) });
          setScreen('uninstall-done');
        },
      );
  };

  // Backups load like tasks and reviews: Promise.resolve().then(...) turns a
  // synchronous throw into the rejection the error panel renders. The rows
  // arrive newest-first from the service and are shown exactly as returned.
  const refreshBackups = (host: SetupHostChoice = HOSTS[backupHostIndex].value) => {
    if (runListBackups === undefined) {
      setBackups(null);
      setBackupsError('backups are not available in this build');
      return;
    }
    setBackups(null);
    setBackupsError(null);
    Promise.resolve()
      .then(() => runListBackups(host))
      .then(
        (result) => {
          const list = toBackups(result);
          setBackups(list);
          // A refresh can shrink the list past the selection (a deleted row):
          // clamp it onto the last surviving row instead of stranding it.
          setBackupIndex((current) => Math.min(current, Math.max(0, list.length - 1)));
        },
        (error: unknown) => {
          setBackups(null);
          setBackupsError(errorMessage(error));
        },
      );
  };

  const startBackupAction = (action: BackupActionKind) => {
    const backup = backups?.[backupIndex];
    if (backup === undefined) return;
    const host = HOSTS[backupHostIndex].value;
    const backupId = backup.id ?? '';
    const pinned = !(backup.pinned === true);
    setBackupOutcome(null);
    setBackupAction(action);
    setBackupActionId(backupId);
    setBackupActionPinned(pinned);
    setScreen('backup-running');
    // Like setup/uninstall, a synchronous throw becomes the rejection the
    // result screen renders instead of escaping Ink's stdin handler.
    Promise.resolve()
      .then(() => {
        if (action === 'restore') {
          if (runRestoreBackup === undefined) throw new Error('backup restore is not available in this build');
          return runRestoreBackup(host, backupId);
        }
        if (action === 'delete') {
          if (runDeleteBackup === undefined) throw new Error('backup delete is not available in this build');
          return runDeleteBackup(host, backupId);
        }
        if (runSetBackupPinned === undefined) throw new Error('backup pin is not available in this build');
        return runSetBackupPinned(host, backupId, pinned);
      })
      .then(
        (result) => {
          setBackupOutcome({ ok: true, action, result: toBackupResult(result) });
          // Refresh behind the result screen, so Enter back lands on the
          // list as the action left it (pin flipped, deleted row gone).
          refreshBackups(host);
          setScreen('backup-result');
        },
        (error: unknown) => {
          setBackupOutcome({ ok: false, action, error: errorMessage(error) });
          setScreen('backup-result');
        },
      );
  };

  const backFromBackupResult = () => {
    setBackupOutcome(null);
    setScreen('backup-list');
  };

  const backFromDone = () => {
    setOutcome(null);
    setDraft(EMPTY_DRAFT);
    setHostIndex(0);
    setComponentIndex(0);
    setCatalogIndex(0);
    setReviewIndex(0);
    setScreen('menu');
  };

  const backFromUninstallDone = () => {
    setUninstallOutcome(null);
    setUninstallHostIndex(0);
    setScreen('menu');
  };

  useInput((input, key) => {
    const back = key.escape || key.backspace;
    const up = key.upArrow || input === 'k';
    const down = key.downArrow || input === 'j';

    // A running operation ignores every key: no cancel, no exit, no navigation.
    if (screen === 'running' || screen === 'uninstall-running' || screen === 'backup-running') return;

    if (screen === 'status') {
      if (input === 'r') refreshStatus();
      else if (back) setScreen('menu');
      return;
    }

    if (screen === 'context') {
      // The window is clamped to the logical line count, so holding j stops on
      // the last screen instead of scrolling into empty space.
      const lineCount = (contextText ?? '').split('\n').length;
      const maxOffset = Math.max(0, lineCount - CONTEXT_WINDOW);
      if (down) setContextOffset((current) => Math.min(maxOffset, current + 1));
      else if (up) setContextOffset((current) => Math.max(0, current - 1));
      else if (input === 'r') refreshContext();
      else if (back) setScreen('menu');
      return;
    }

    if (screen === 'tasks') {
      const count = tasks?.length ?? 0;
      if ((up || down) && count > 0) setTaskIndex((current) => (current + (up ? -1 : 1) + count) % count);
      else if (key.return && count > 0) {
        setTaskOffset(0);
        setScreen('task-detail');
      } else if (input === 'r') refreshTasks();
      else if (back) setScreen('menu');
      return;
    }

    if (screen === 'task-detail') {
      // Same clamped window as the context screen, over the detail lines.
      const task = tasks?.[taskIndex];
      const lineCount = task === undefined ? 0 : taskDetailLines(task).length;
      const maxOffset = Math.max(0, lineCount - CONTEXT_WINDOW);
      if (down) setTaskOffset((current) => Math.min(maxOffset, current + 1));
      else if (up) setTaskOffset((current) => Math.max(0, current - 1));
      else if (input === 'r') {
        setTaskOffset(0);
        refreshTasks();
      } else if (back) setScreen('tasks');
      return;
    }

    if (screen === 'reviews') {
      const count = reviews?.length ?? 0;
      if ((up || down) && count > 0) setReviewListIndex((current) => (current + (up ? -1 : 1) + count) % count);
      else if (key.return && count > 0) {
        setReviewOffset(0);
        setScreen('review-detail');
      } else if (input === 'r') refreshReviews();
      else if (back) setScreen('menu');
      return;
    }

    if (screen === 'review-detail') {
      const review = reviews?.[reviewListIndex];
      const lineCount = review === undefined ? 0 : reviewDetailLines(review).length;
      const maxOffset = Math.max(0, lineCount - CONTEXT_WINDOW);
      if (down) setReviewOffset((current) => Math.min(maxOffset, current + 1));
      else if (up) setReviewOffset((current) => Math.max(0, current - 1));
      else if (input === 'r') {
        setReviewOffset(0);
        refreshReviews();
      } else if (back) setScreen('reviews');
      return;
    }

    if (screen === 'uninstall-host') {
      if (up || down) setUninstallHostIndex((current) => (current + (up ? -1 : 1) + HOSTS.length) % HOSTS.length);
      else if (key.return) setScreen('uninstall-confirm');
      else if (back) setScreen('menu');
      return;
    }

    if (screen === 'uninstall-confirm') {
      if (key.return) startUninstall(HOSTS[uninstallHostIndex].value);
      else if (back) setScreen('uninstall-host');
      return;
    }

    if (screen === 'uninstall-done') {
      if (key.return) backFromUninstallDone();
      return;
    }

    if (screen === 'backup-host') {
      if (up || down) setBackupHostIndex((current) => (current + (up ? -1 : 1) + HOSTS.length) % HOSTS.length);
      else if (key.return) {
        setBackupIndex(0);
        refreshBackups(HOSTS[backupHostIndex].value);
        setScreen('backup-list');
      } else if (back) setScreen('menu');
      return;
    }

    if (screen === 'backup-list') {
      if (backupsError !== null) {
        if (input === 'r') refreshBackups();
        else if (back) setScreen('backup-host');
        return;
      }
      const count = backups?.length ?? 0;
      if ((up || down) && count > 0) setBackupIndex((current) => (current + (up ? -1 : 1) + count) % count);
      // r restores here (not refresh, as on the read-only lists): with nothing
      // selected there is nothing to restore, so it refreshes instead.
      else if (input === 'r' && count > 0) setScreen('backup-restore-confirm');
      else if (input === 'r') refreshBackups();
      else if (input === 'p' && count > 0) startBackupAction('pin');
      else if (input === 'd' && count > 0) setScreen('backup-delete-confirm');
      else if (back) setScreen('backup-host');
      return;
    }

    if (screen === 'backup-restore-confirm') {
      if (key.return) startBackupAction('restore');
      else if (back) setScreen('backup-list');
      return;
    }

    if (screen === 'backup-delete-confirm') {
      if (key.return) startBackupAction('delete');
      else if (back) setScreen('backup-list');
      return;
    }

    if (screen === 'backup-result') {
      if (key.return || back) backFromBackupResult();
      return;
    }

    if (screen === 'done') {
      if (key.return) backFromDone();
      return;
    }

    if (screen === 'host') {
      if (up || down) setHostIndex((current) => (current + (up ? -1 : 1) + HOSTS.length) % HOSTS.length);
      else if (key.return) {
        setDraft((current) => ({ ...current, host: HOSTS[hostIndex].value }));
        setScreen('components');
      } else if (back) setScreen('menu');
      return;
    }

    if (screen === 'components') {
      if (up || down) setComponentIndex((current) => (current + (up ? -1 : 1) + COMPONENTS.length) % COMPONENTS.length);
      else if (input === ' ') {
        const toggle = COMPONENTS[componentIndex].key;
        setDraft((current) => ({ ...current, [toggle]: !current[toggle] }));
      } else if (key.return) {
        setCatalogIndex(0);
        refreshComponents();
        setScreen('skills');
      } else if (back) setScreen('host');
      return;
    }

    if (screen === 'skills') {
      if (catalogError !== null) {
        if (input === 'r') refreshComponents();
        else if (back) setScreen('components');
        return;
      }
      if (catalog === null) {
        if (back) setScreen('components');
        return;
      }
      // The rows are the catalog entries plus one trailing "Continue to review".
      const rows = catalog.length + 1;
      if (up || down) setCatalogIndex((current) => (current + (up ? -1 : 1) + rows) % rows);
      else if (key.return || input === ' ') {
        if (catalogIndex >= catalog.length) {
          if (key.return) {
            setReviewIndex(0);
            setScreen('review');
          }
        } else {
          const id = catalog[catalogIndex].id;
          setDraft((current) => ({
            ...current,
            components: current.components.includes(id)
              ? current.components.filter((entry) => entry !== id)
              : [...current.components, id],
          }));
        }
      } else if (back) setScreen('components');
      return;
    }

    if (screen === 'review') {
      if (up || down) setReviewIndex((current) => (current + (up ? -1 : 1) + REVIEW_ACTIONS.length) % REVIEW_ACTIONS.length);
      else if (key.return) {
        if (reviewIndex === 0) startSetup();
        else setScreen('skills');
      } else if (back) setScreen('skills');
      return;
    }

    // Menu.
    if (up || down) setSelected((current) => (current + (up ? -1 : 1) + MENU_ITEMS.length) % MENU_ITEMS.length);
    else if (key.return) {
      if (selected === EXIT_INDEX) leave();
      else if (MENU_ITEMS[selected].label === 'Setup') setScreen('host');
      else if (MENU_ITEMS[selected].label === 'Status') {
        refreshStatus();
        setScreen('status');
      } else if (MENU_ITEMS[selected].label === 'Context') {
        refreshContext();
        setScreen('context');
      } else if (MENU_ITEMS[selected].label === 'Tasks') {
        refreshTasks();
        setScreen('tasks');
      } else if (MENU_ITEMS[selected].label === 'Reviews') {
        refreshReviews();
        setScreen('reviews');
      } else if (MENU_ITEMS[selected].label === 'Backups') setScreen('backup-host');
      else if (MENU_ITEMS[selected].label === 'Uninstall') setScreen('uninstall-host');
    } else if (back || input === 'q') leave();
  });

  const renderStatus = () => (
    <Panel title="Status">
      {statusError !== null ? (
        <>
          <Text color="red">Could not read the project state</Text>
          <Text>{statusError}</Text>
          <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
        </>
      ) : status === null ? (
        <Text dimColor>Loading...</Text>
      ) : (
        <>
          <Text>Initialized: {yesNo(status.initialized === true)}</Text>
          <Text>Project path: {status.projectPath ?? projectPathLabel}</Text>
          {status.initialized === true ? (
            <>
              {status.name !== undefined ? <Text>Name: {status.name}</Text> : null}
              {status.createdAt !== undefined ? <Text>Created: {status.createdAt}</Text> : null}
              {Object.entries(status.setups ?? {}).map(([host, setup]) => (
                <Text key={host}>
                  {host} · {setupServers(setup ?? {}).join(', ')}
                </Text>
              ))}
            </>
          ) : (
            <Text dimColor>No project state in {status.projectPath ?? projectPathLabel}</Text>
          )}
        </>
      )}
      <Keys>r refresh · esc back</Keys>
    </Panel>
  );

  const renderContext = () => {
    if (contextError !== null) {
      return (
        <Panel title="Context">
          <Text color="red">Could not read the project context</Text>
          <Text>{contextError}</Text>
          <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
          <Keys>r retry · esc back</Keys>
        </Panel>
      );
    }
    if (contextText === null) {
      return (
        <Panel title="Context">
          <Text dimColor>Loading...</Text>
          <Keys>esc back</Keys>
        </Panel>
      );
    }
    if (contextText === '') {
      return (
        <Panel title="Context">
          <Text dimColor>(no context)</Text>
          <Keys>r refresh · esc back</Keys>
        </Panel>
      );
    }
    // Ink wraps a long line on screen but the window counts logical lines: the
    // slice is taken on the text's own line breaks, so nothing is cut silently
    // and j always moves exactly one source line.
    const allLines = contextText.split('\n');
    const offset = Math.min(contextOffset, Math.max(0, allLines.length - CONTEXT_WINDOW));
    const visible = allLines.slice(offset, offset + CONTEXT_WINDOW);
    const overflows = allLines.length > CONTEXT_WINDOW;
    const range = `lines ${offset + 1}-${offset + visible.length} of ${allLines.length}`;
    const keys = `${overflows ? 'j/k or ↑/↓ scroll · ' : ''}r refresh · esc back`;
    return (
      <Panel title="Context">
        {overflows ? <Text dimColor>{range}</Text> : null}
        {visible.map((line, index) => (
          <Text key={offset + index}>{line}</Text>
        ))}
        <Keys>{keys}</Keys>
      </Panel>
    );
  };

  // The context screen's window, shared: slice on logical lines, clamp the
  // offset, carry the range header only when the content overflows.
  const renderWindowed = (title: string, lines: string[], offset: number, keys: string) => {
    const clamped = Math.min(offset, Math.max(0, lines.length - CONTEXT_WINDOW));
    const visible = lines.slice(clamped, clamped + CONTEXT_WINDOW);
    const overflows = lines.length > CONTEXT_WINDOW;
    const range = `lines ${clamped + 1}-${clamped + visible.length} of ${lines.length}`;
    return (
      <Panel title={title}>
        {overflows ? <Text dimColor>{range}</Text> : null}
        {visible.map((line, index) => (
          <Text key={clamped + index}>{line}</Text>
        ))}
        <Keys>{`${overflows ? 'j/k or ↑/↓ scroll · ' : ''}${keys}`}</Keys>
      </Panel>
    );
  };

  const renderTasks = () => {
    if (screen === 'task-detail') {
      // Error precedence mirrors the list screen: a failed refresh must show
      // its error panel (with the r retry hint), never a stranded Loading.
      if (tasksError !== null) {
        return (
          <Panel title="Task">
            <Text color="red">Could not read the project tasks</Text>
            <Text>{tasksError}</Text>
            <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
            <Keys>r retry · esc back</Keys>
          </Panel>
        );
      }
      const task = tasks?.[taskIndex];
      if (task === undefined) {
        // Still loading only while no payload has landed; a loaded list that
        // no longer reaches the selected index is a gone entry, not Loading.
        return tasks === null ? (
          <Panel title="Task">
            <Text dimColor>Loading...</Text>
            <Keys>esc back</Keys>
          </Panel>
        ) : (
          <Panel title="Task">
            <Text dimColor>This task is no longer available</Text>
            <Keys>r refresh · esc back</Keys>
          </Panel>
        );
      }
      return renderWindowed(`Task · ${shortId(task.id) || task.title}`, taskDetailLines(task), taskOffset, 'r refresh · esc back');
    }
    if (tasksError !== null) {
      return (
        <Panel title="Tasks">
          <Text color="red">Could not read the project tasks</Text>
          <Text>{tasksError}</Text>
          <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
          <Keys>r retry · esc back</Keys>
        </Panel>
      );
    }
    if (tasks === null) {
      return (
        <Panel title="Tasks">
          <Text dimColor>Loading...</Text>
          <Keys>esc back</Keys>
        </Panel>
      );
    }
    if (tasks.length === 0) {
      return (
        <Panel title="Tasks">
          <Text dimColor>(no tasks)</Text>
          <Keys>r refresh · esc back</Keys>
        </Panel>
      );
    }
    return (
      <Panel title="Tasks">
        {tasks.map((task, index) => (
          <Row key={task.id || index} active={index === taskIndex}>
            {task.title || task.id} · {task.status} · {task.evidenceCount} evidence
          </Row>
        ))}
        <Keys>↑/↓ or k/j move · enter details · r refresh · esc back</Keys>
      </Panel>
    );
  };

  const renderReviews = () => {
    if (screen === 'review-detail') {
      // Error precedence mirrors the list screen: a failed refresh must show
      // its error panel (with the r retry hint), never a stranded Loading.
      if (reviewsError !== null) {
        return (
          <Panel title="Review">
            <Text color="red">Could not read the project reviews</Text>
            <Text>{reviewsError}</Text>
            <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
            <Keys>r retry · esc back</Keys>
          </Panel>
        );
      }
      const review = reviews?.[reviewListIndex];
      if (review === undefined) {
        // Still loading only while no payload has landed; a loaded list that
        // no longer reaches the selected index is a gone entry, not Loading.
        return reviews === null ? (
          <Panel title="Review">
            <Text dimColor>Loading...</Text>
            <Keys>esc back</Keys>
          </Panel>
        ) : (
          <Panel title="Review">
            <Text dimColor>This review is no longer available</Text>
            <Keys>r refresh · esc back</Keys>
          </Panel>
        );
      }
      return renderWindowed(`Review · ${shortId(review.id)}`, reviewDetailLines(review), reviewOffset, 'r refresh · esc back');
    }
    if (reviewsError !== null) {
      return (
        <Panel title="Reviews">
          <Text color="red">Could not read the project reviews</Text>
          <Text>{reviewsError}</Text>
          <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
          <Keys>r retry · esc back</Keys>
        </Panel>
      );
    }
    if (reviews === null) {
      return (
        <Panel title="Reviews">
          <Text dimColor>Loading...</Text>
          <Keys>esc back</Keys>
        </Panel>
      );
    }
    if (reviews.length === 0) {
      return (
        <Panel title="Reviews">
          <Text dimColor>(no reviews)</Text>
          <Keys>r refresh · esc back</Keys>
        </Panel>
      );
    }
    return (
      <Panel title="Reviews">
        {reviews.map((review, index) => (
          <Row key={review.id || index} active={index === reviewListIndex}>
            {shortId(review.id)} · {review.status}
            {review.verdict !== undefined ? ` · ${review.verdict}` : ''} · {review.findingsCount} findings · {review.blockerCount} blockers
          </Row>
        ))}
        <Keys>↑/↓ or k/j move · enter details · r refresh · esc back</Keys>
      </Panel>
    );
  };

  const renderUninstall = () => {
    if (screen === 'uninstall-host') {
      return (
        <Panel title="Uninstall · host">
          {HOSTS.map((host, index) => (
            <Row key={host.value} active={index === uninstallHostIndex}>
              {host.label}
            </Row>
          ))}
          <Keys>↑/↓ or k/j move · enter select · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'uninstall-confirm') {
      const host = HOSTS[uninstallHostIndex].value;
      return (
        <Panel title="Uninstall · confirm">
          <Text>
            This removes gentle-mcp from {hostLabel(host)} and restores its config backup.
          </Text>
          <Text dimColor>
            Every entry gentle-mcp recorded for that host goes with it (Engram, CodeGraph, Context7, the plugin and
            copied skills). Servers someone else registered stay.
          </Text>
          <Text dimColor>Press Enter to confirm, Esc to go back.</Text>
          <Keys>enter confirm · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'uninstall-running') {
      return (
        <RunningPanel
          title="Uninstall · running"
          label={`Running uninstall for ${hostLabel(HOSTS[uninstallHostIndex].value)}...`}
        />
      );
    }
    // uninstall-done
    if (uninstallOutcome === null) return null;
    if (!uninstallOutcome.ok) {
      return (
        <ResultPanel title="Uninstall · result" ok={false} heading="Uninstall failed">
          <Text>{uninstallOutcome.error}</Text>
          <Text dimColor>Fix the error above (often a config permission) and try again.</Text>
        </ResultPanel>
      );
    }
    const result = uninstallOutcome.result;
    const skillsRemoved = result.skillsRemoved ?? [];
    const skillsKept = result.skillsKept ?? [];
    return (
      <ResultPanel title="Uninstall · result" ok heading="Uninstall complete">
        {result.dryRun ? <Text dimColor>Dry run: nothing was written.</Text> : null}
        {result.changed === false ? <Text dimColor>Nothing to change: the host config already matched.</Text> : null}
        {result.configPath !== undefined ? <Text>Host config: {result.configPath}</Text> : null}
        {result.backupPath !== undefined ? <Text>Backup of the previous config: {result.backupPath}</Text> : null}
        {result.pluginPath !== undefined ? (
          <Text>
            Plugin: {result.pluginPath}
            {result.pluginRemoved ? ' (removed)' : result.pluginKept ? ' (kept: not ours)' : ''}
          </Text>
        ) : null}
        {result.engramRemoved ? <Text>Registered Engram: removed</Text> : null}
        {result.codegraphRemoved ? <Text>Registered CodeGraph: removed</Text> : null}
        {result.context7Removed ? <Text>Registered Context7: removed</Text> : null}
        {skillsRemoved.length > 0 ? <Text>Skills removed: {skillsRemoved.join(', ')}</Text> : null}
        {skillsKept.length > 0 ? <Text>Skills kept: {skillsKept.join(', ')}</Text> : null}
      </ResultPanel>
    );
  };

  const renderBackups = () => {
    const host = HOSTS[backupHostIndex].value;
    if (screen === 'backup-host') {
      return (
        <Panel title="Backups · host">
          {HOSTS.map((candidate, index) => (
            <Row key={candidate.value} active={index === backupHostIndex}>
              {candidate.label}
            </Row>
          ))}
          <Keys>↑/↓ or k/j move · enter select · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'backup-running') {
      const verb = backupAction === 'restore' ? 'Restoring' : backupAction === 'delete' ? 'Deleting' : backupActionPinned ? 'Pinning' : 'Unpinning';
      return <RunningPanel title="Backups · running" label={`${verb} backup ${backupActionId} for ${hostLabel(host)}...`} />;
    }
    if (screen === 'backup-result') {
      if (backupOutcome === null) return null;
      const footer = 'enter return to the backups list · esc back';
      if (!backupOutcome.ok) {
        return (
          <ResultPanel title="Backups · result" ok={false} heading="Backup action failed" footer={footer}>
            <Text>{backupOutcome.error}</Text>
            <Text dimColor>Fix the error above (a pinned backup must be unpinned before deleting) and try again.</Text>
          </ResultPanel>
        );
      }
      const result = backupOutcome.result;
      const backupId = result.backupId ?? result.id ?? backupActionId;
      if (backupOutcome.action === 'restore') {
        const restored = countOf(result.restored);
        const removed = countOf(result.removed);
        const keptModified = countOf(result.keptModified);
        const alreadyAbsent = countOf(result.alreadyAbsent);
        return (
          <ResultPanel title="Backups · result" ok heading="Restore complete" footer={footer}>
            <Text>Backup: {backupId}</Text>
            {result.dryRun ? <Text dimColor>Dry run: nothing was written.</Text> : null}
            {restored !== undefined ? <Text>Restored: {restored}</Text> : null}
            {removed !== undefined ? <Text>Removed: {removed}</Text> : null}
            {keptModified !== undefined ? <Text>Kept modified: {keptModified}</Text> : null}
            {alreadyAbsent !== undefined ? <Text>Already absent: {alreadyAbsent}</Text> : null}
            {result.ledgerProtection === 'unavailable' ? (
              <Text dimColor>Ledger protection unavailable: user-modified files could not be preserved by this restore.</Text>
            ) : null}
          </ResultPanel>
        );
      }
      if (backupOutcome.action === 'delete') {
        return (
          <ResultPanel title="Backups · result" ok heading="Backup deleted" footer={footer}>
            <Text>Deleted backup {backupId} for {hostLabel(host)}</Text>
          </ResultPanel>
        );
      }
      const pinned = result.pinned ?? backupActionPinned;
      return (
        <ResultPanel title="Backups · result" ok heading={pinned ? 'Backup pinned' : 'Backup unpinned'} footer={footer}>
          <Text>{pinned ? 'Pinned' : 'Unpinned'} backup {backupId} for {hostLabel(host)}</Text>
        </ResultPanel>
      );
    }
    if (screen === 'backup-restore-confirm' || screen === 'backup-delete-confirm') {
      const backup = backups?.[backupIndex];
      if (backup === undefined) {
        return (
          <Panel title={screen === 'backup-restore-confirm' ? 'Backups · restore' : 'Backups · delete'}>
            <Text dimColor>This backup is no longer available</Text>
            <Keys>esc back</Keys>
          </Panel>
        );
      }
      const restore = screen === 'backup-restore-confirm';
      return (
        <Panel title={restore ? 'Backups · restore' : 'Backups · delete'}>
          <Text>Backup: {backup.id || '(unnamed backup)'}</Text>
          <Text>Host: {hostLabel(host)}</Text>
          <Text>Files: {backup.fileCount ?? 0}</Text>
          {restore ? (
            <Text dimColor>
              Destinations are overwritten from the backup. Files you modified since setup are kept untouched.
            </Text>
          ) : (
            <Text dimColor>This permanently deletes the managed backup and its stored files. It cannot be undone.</Text>
          )}
          <Text dimColor>Press Enter to confirm, Esc to go back.</Text>
          <Keys>enter confirm · esc back</Keys>
        </Panel>
      );
    }
    // backup-list
    if (backupsError !== null) {
      return (
        <Panel title="Backups">
          <Text color="red">Could not read the managed backups</Text>
          <Text>{backupsError}</Text>
          <Text dimColor>Check that the project path exists and is readable, then press r to retry.</Text>
          <Keys>r retry · esc back</Keys>
        </Panel>
      );
    }
    if (backups === null) {
      return (
        <Panel title="Backups">
          <Text dimColor>Loading...</Text>
          <Keys>esc back</Keys>
        </Panel>
      );
    }
    if (backups.length === 0) {
      return (
        <Panel title="Backups">
          <Text dimColor>(no managed backups)</Text>
          <Keys>r refresh · esc back</Keys>
        </Panel>
      );
    }
    return (
      <Panel title={`Backups · ${hostLabel(host)}`}>
        {backups.map((backup, index) => (
          <Row key={backup.id || index} active={index === backupIndex}>
            {backup.id || '(unnamed backup)'} · {backup.createdAt ?? '(unknown date)'} · {backup.pinned === true ? 'pinned' : 'unpinned'} ·{' '}
            {backup.fileCount ?? 0} file(s)
          </Row>
        ))}
        <Keys>↑/↓ or k/j move · p pin/unpin · r restore · d delete · esc back</Keys>
      </Panel>
    );
  };

  const renderSetup = () => {
    if (screen === 'host') {
      return (
        <Panel title="Setup · host">
          {HOSTS.map((host, index) => (
            <Row key={host.value} active={index === hostIndex}>
              {host.label}
            </Row>
          ))}
          <Keys>↑/↓ or k/j move · enter select · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'components') {
      return (
        <Panel title="Setup · components">
          {COMPONENTS.map((component, index) => (
            <Row key={component.key} active={index === componentIndex}>
              [{draft[component.key] ? 'x' : ' '}] {component.label}
            </Row>
          ))}
          <Keys>↑/↓ or k/j move · space toggle · enter continue · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'skills') {
      if (catalogError !== null) {
        return (
          <Panel title="Setup · skills">
            <Text color="red">Could not read the component catalog</Text>
            <Text>{catalogError}</Text>
            <Text dimColor>Check that the skills directory is readable, then press r to retry.</Text>
            <Keys>r retry · esc back</Keys>
          </Panel>
        );
      }
      if (catalog === null) {
        return (
          <Panel title="Setup · skills">
            <Text dimColor>Loading...</Text>
            <Keys>esc back</Keys>
          </Panel>
        );
      }
      const header = `Selected: ${draft.components.length} · none selected means the default (all shipped skills)`;
      if (catalog.length === 0) {
        return (
          <Panel title="Setup · skills">
            <Text dimColor>{header}</Text>
            <Text dimColor>(no components in the catalog)</Text>
            <Row active>Continue to review</Row>
            <Keys>enter continue · esc back</Keys>
          </Panel>
        );
      }
      return (
        <Panel title="Setup · skills">
          <Text dimColor>{header}</Text>
          {catalog.map((entry, index) => (
            <Row key={entry.id} active={index === catalogIndex}>
              [{draft.components.includes(entry.id) ? 'x' : ' '}] {entry.name ?? entry.id}
              {entry.description !== undefined ? ` · ${entry.description}` : ''}
            </Row>
          ))}
          <Row active={catalogIndex === catalog.length}>Continue to review</Row>
          <Keys>↑/↓ or k/j move · space/enter toggle · enter continue · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'review') {
      return (
        <Panel title="Setup · review">
          <Text>Host: {hostLabel(draft.host)}</Text>
          <Text>Project path: {projectPathLabel}</Text>
          <Text>Server entrypoint: {entrypointLabel}</Text>
          <Text>Register Engram: {yesNo(draft.engram)}</Text>
          <Text>Register CodeGraph: {yesNo(draft.codegraph)}</Text>
          <Text>Register Context7: {yesNo(draft.context7)}</Text>
          <Text>Components: {draft.components.length > 0 ? draft.components.join(', ') : 'default: all shipped skills'}</Text>
          <Text>Dry run: {yesNo(draft.dryRun)}</Text>
          <Box marginTop={1} flexDirection="column">
            {REVIEW_ACTIONS.map((action, index) => (
              <Row key={action} active={index === reviewIndex}>
                {action}
              </Row>
            ))}
          </Box>
          <Keys>↑/↓ or k/j move · enter confirm · esc back</Keys>
        </Panel>
      );
    }
    if (screen === 'running') {
      return <RunningPanel title="Setup · running" label={`Running setup for ${hostLabel(draft.host)}...`} />;
    }
    // done
    if (outcome === null) return null;
    if (!outcome.ok) {
      return (
        <ResultPanel title="Setup · result" ok={false} heading="Setup failed">
          <Text>{outcome.error}</Text>
          <Text dimColor>Fix the error above (often a missing binary or a config permission) and try again.</Text>
        </ResultPanel>
      );
    }
    const result = outcome.result;
    return (
      <ResultPanel title="Setup · result" ok heading="Setup complete">
        {result.dryRun ? <Text dimColor>Dry run: nothing was written.</Text> : null}
        {result.changed === false ? <Text dimColor>Nothing to change: the host config already matched.</Text> : null}
        {result.configPath !== undefined ? <Text>Host config: {result.configPath}</Text> : null}
        {result.entrypoint !== undefined ? <Text>Entrypoint: {result.entrypoint}</Text> : null}
        {result.pluginPath !== undefined ? <Text>Plugin: {result.pluginPath}</Text> : null}
        {result.engramCommand !== undefined ? <Text>Registered Engram: {result.engramCommand.join(' ')}</Text> : null}
        {result.codegraphCommand !== undefined ? <Text>Registered CodeGraph: {result.codegraphCommand.join(' ')}</Text> : null}
        {result.context7Url !== undefined ? <Text>Registered Context7: {result.context7Url}</Text> : null}
        {result.backupPath !== undefined ? <Text>Backup: {result.backupPath}</Text> : null}
      </ResultPanel>
    );
  };

  const renderScreen = () => {
    if (screen === 'status') return renderStatus();
    if (screen === 'context') return renderContext();
    if (screen === 'tasks' || screen === 'task-detail') return renderTasks();
    if (screen === 'reviews' || screen === 'review-detail') return renderReviews();
    if (screen === 'uninstall-host' || screen === 'uninstall-confirm' || screen === 'uninstall-running' || screen === 'uninstall-done') {
      return renderUninstall();
    }
    if (
      screen === 'backup-host' ||
      screen === 'backup-list' ||
      screen === 'backup-restore-confirm' ||
      screen === 'backup-delete-confirm' ||
      screen === 'backup-running' ||
      screen === 'backup-result'
    ) {
      return renderBackups();
    }
    return renderSetup();
  };

  return (
    <Box flexDirection="column">
      <Text bold>
        gentle-mcp <Text dimColor>v{version}</Text>
      </Text>
      {screen !== 'menu' ? (
        renderScreen()
      ) : (
        <>
          <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1} marginTop={1}>
            {MENU_ITEMS.map((item, index) => {
              const active = index === selected;
              return (
                <Text key={item.label} inverse={active}>
                  {active ? '❯' : ' '} {item.label}
                  <Text dimColor={!active}>  {item.description}</Text>
                </Text>
              );
            })}
          </Box>
          <Keys>↑/↓ or k/j move · enter select · q/esc exit</Keys>
        </>
      )}
    </Box>
  );
}
