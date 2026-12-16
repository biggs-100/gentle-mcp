import type { Skill, SkillSource } from '@modelcontextprotocol/server/ext/skills';

import { loadCatalog, type LoadedCatalog } from '../adapters/skill-catalog.js';
import type { SkillEntry } from '../domain/skill-registry.js';
import { HOST_ADAPTERS } from './setup.js';
import { isTerminalStatus, type TaskStatus } from '../domain/task.js';
import type { StateStore } from '../ports/state-store.js';

export type CatalogLoader = (projectRoot: string) => LoadedCatalog;

/** Default loader: canonical package skills + the project's `.agents/skills`, from disk. */
export const defaultCatalogLoader: CatalogLoader = (projectRoot) => loadCatalog({ projectRoot });

export interface SkillService {
  list(projectRoot: string): SkillEntry[];
  get(projectRoot: string, name: string): SkillEntry;
  readFile(projectRoot: string, name: string, relPath: string): string;
}

export function createSkillService(loader: CatalogLoader = defaultCatalogLoader): SkillService {
  return {
    list(projectRoot) {
      return loader(projectRoot).entries;
    },
    get(projectRoot, name) {
      const entry = loader(projectRoot).entries.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(`skill not found: ${name}`);
      return entry;
    },
    readFile(projectRoot, name, relPath) {
      return loader(projectRoot).readSkillFile(name, relPath);
    },
  };
}

export interface OpenTaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  evidenceCount: number;
}

export interface OpenReviewSummary {
  id: string;
  status: 'capturing' | 'verdict_ready' | 'correcting';
  filesChangedCount: number;
}

export interface ProjectContext {
  initialized: boolean;
  openTasks: OpenTaskSummary[];
  openReviews: OpenReviewSummary[];
  openReviewsTotal: number;
  openReviewsTruncated: boolean;
  setups: string[];
  skills: Array<{ name: string; description: string }>;
}

const MAX_OPEN_REVIEWS = 10;

export interface BuildContextOptions {
  projectRoot: string;
  maxTasks?: number;
  budgetChars?: number;
}

export const DEFAULT_CONTEXT_BUDGET_CHARS = 6000;
export const MAX_CONTEXT_BUDGET_CHARS = 20000;
const DEFAULT_MAX_TASKS = 10;

function effectiveBudget(budgetChars: number | undefined): number {
  const requested = budgetChars ?? DEFAULT_CONTEXT_BUDGET_CHARS;
  if (!Number.isFinite(requested) || requested < 0) return 0;
  return Math.min(MAX_CONTEXT_BUDGET_CHARS, Math.floor(requested));
}

const MAX_SKILL_LINE_CHARS = 1024;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function renderText(context: ProjectContext, maxTasks: number, budget: number): string {
  const render = (taskLimit: number, titleMax: number, descriptionMax: number): string => {
    const lines: string[] = [
      'gentle-mcp project context',
      `initialized: ${context.initialized ? 'true' : 'false'}`,
      `setups: ${context.setups.length > 0 ? context.setups.join(', ') : 'none'}`,
      `open tasks (${Math.min(taskLimit, context.openTasks.length)}):`,
      ...context.openTasks
        .slice(0, taskLimit)
        .map(
          (task) =>
            `- [${task.status}] ${truncate(task.title, titleMax)} (evidence: ${task.evidenceCount})`,
        ),
      ...(context.openReviewsTotal > 0
        ? [
            `open reviews (${context.openReviewsTotal}):`,
            ...context.openReviews.map(
              (review) => `- [${review.status}] ${review.id} (files changed: ${review.filesChangedCount})`,
            ),
          ]
        : []),
      'skills:',
      ...context.skills.map((skill) => `- ${skill.name}: ${truncate(skill.description, descriptionMax)}`),
    ];
    return lines.join('\n');
  };

  let text = render(maxTasks, 200, MAX_SKILL_LINE_CHARS);
  if (text.length <= budget) return text;
  text = render(maxTasks, 80, 160);
  if (text.length <= budget) return text;
  // Deterministically drop task lines, then skill lines, from the end.
  for (let limit = maxTasks - 1; limit >= 0; limit--) {
    text = render(limit, 80, 160);
    if (text.length <= budget) return text;
  }
  const withoutSkills = render(0, 80, 0).split('\n');
  while (withoutSkills.length > 4 && withoutSkills.join('\n').length > budget) {
    withoutSkills.pop();
  }
  text = withoutSkills.join('\n');
  if (text.length <= budget) return text;
  return text.slice(0, budget);
}

/**
 * Project context for `context_get` and the CLI `context` command: whether
 * the project is initialized, its open tasks, host setups, and the served
 * skill catalog, plus a compact deterministic text rendering whose length
 * never exceeds `budgetChars` (default 6000, hard cap 20000). Read-only:
 * loading uninitialized state creates nothing.
 */
export function buildContext(
  store: StateStore,
  loader: CatalogLoader,
  opts: BuildContextOptions,
): { context: ProjectContext; text: string } {
  const maxTasks = opts.maxTasks ?? DEFAULT_MAX_TASKS;
  if (!Number.isInteger(maxTasks) || maxTasks < 0) {
    throw new Error('invalid maxTasks: must be a non-negative integer');
  }
  const state = store.load(opts.projectRoot);
  const openTasks: OpenTaskSummary[] = (state?.tasks ?? [])
    .filter((task) => !isTerminalStatus(task.status))
    .slice(0, maxTasks)
    .map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      evidenceCount: task.evidence.length,
    }));
  const allOpenReviews = (state?.reviews ?? []).filter(
    (review) => review.status === 'capturing' || review.status === 'verdict_ready' || review.status === 'correcting',
  );
  const openReviewsTotal = allOpenReviews.length;
  const openReviews: OpenReviewSummary[] = allOpenReviews.slice(0, MAX_OPEN_REVIEWS).map((review) => ({
    id: review.id,
    // Narrowed by the filter above to the open statuses.
    status: review.status as OpenReviewSummary['status'],
    filesChangedCount: review.filesChanged.length,
  }));
  const setups = state
    ? (Object.keys(HOST_ADAPTERS) as Array<keyof typeof HOST_ADAPTERS>).filter(
        (host) => state.setups[host] !== undefined,
      )
    : [];
  const skills = loader(opts.projectRoot).entries.map((entry) => ({
    name: entry.name,
    description: entry.description,
  }));
  const context: ProjectContext = {
    initialized: state !== null,
    openTasks,
    openReviews,
    openReviewsTotal,
    openReviewsTruncated: openReviewsTotal > MAX_OPEN_REVIEWS,
    setups: [...setups],
    skills,
  };
  return { context, text: renderText(context, maxTasks, effectiveBudget(opts.budgetChars)) };
}

/** Map a domain catalog entry onto the SDK SEP-2640 `Skill` wire shape. */
export function toSdkSkill(entry: SkillEntry): Skill {
  return {
    uri: entry.uri,
    frontmatter: { name: entry.name, description: entry.description },
    resources: entry.resources.map((resource) => ({ ...resource })),
  };
}

function parseSkillUri(uri: string): { name: string; relPath: string } | undefined {
  const match = /^skill:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match) return undefined;
  let name = match[1];
  let relPath = match[2];
  try {
    name = decodeURIComponent(name);
    relPath = decodeURIComponent(relPath);
  } catch {
    // Keep the raw segments; confinement checks below still gate the read.
  }
  return { name, relPath };
}

/**
 * `SkillSource` for the SDK Skills extension, backed by the same catalog
 * loader as the tools. The protocol carries no project path, so it serves
 * the catalog for the server process working directory.
 */
export function createSkillSource(loader: CatalogLoader = defaultCatalogLoader): SkillSource {
  const service = createSkillService(loader);
  const currentProject = () => process.cwd();
  return {
    async list() {
      return { skills: service.list(currentProject()).map(toSdkSkill) };
    },
    async get(uri) {
      const parsed = parseSkillUri(uri);
      if (!parsed || parsed.relPath !== 'SKILL.md') return undefined;
      try {
        return toSdkSkill(service.get(currentProject(), parsed.name));
      } catch {
        return undefined;
      }
    },
    async read(uri) {
      const parsed = parseSkillUri(uri);
      if (!parsed) return undefined;
      try {
        return { text: service.readFile(currentProject(), parsed.name, parsed.relPath), mimeType: 'text/markdown' };
      } catch {
        return undefined;
      }
    },
    async listResources() {
      return service.list(currentProject()).flatMap((entry) =>
        entry.resources.map((resource) => ({
          uri: resource.uri,
          name: resource.uri.slice('skill://'.length),
          mimeType: 'text/markdown',
        })),
      );
    },
  };
}
