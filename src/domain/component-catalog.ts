import type { HostCapabilities } from './host-manifest.js';

/**
 * The installable components a host can receive, modelled as catalog entries
 * (feature 0076). This module is pure: no disk, clock or network, and no
 * catalog data of its own - the shipped catalog (step 2 of the chain) is data
 * that satisfies these types, and setup decides what to deliver per host.
 *
 * The catalog started with skills only (a human decision); `persona` is the
 * second kind. The entry type stays kind-generic: adding a kind means
 * extending `COMPONENT_KINDS` and its delivery rule below, never reshaping
 * `ComponentEntry`.
 */

/**
 * The closed set of component kinds: `skill` (a directory under `skills/`),
 * `persona` (one Markdown file under `personas/`), `subagent` (one Markdown
 * file under `subagents/`) and `command` (one Markdown file under `commands/`).
 * The array is the single source the union derives from, so a new kind is one
 * entry here plus one delivery rule in `KIND_DELIVERY`.
 */
export const COMPONENT_KINDS = ['skill', 'persona', 'subagent', 'command'] as const;

export type ComponentKind = (typeof COMPONENT_KINDS)[number];

/**
 * A stable component identity, formatted `<kind>/<name>` (for example
 * `skill/workflow`). This repository has no branded id types - persisted ids
 * like `HostKind` are plain unions - so this stays a documented string alias
 * with `componentId` as its constructor rather than inventing a brand.
 */
export type ComponentId = string;

/** Build the canonical id for one named component. */
export function componentId(kind: ComponentKind, name: string): ComponentId {
  return kind + '/' + name;
}

/**
 * Parse one `<kind>/<name>` token back through `componentId`, the inverse of
 * the constructor. A token whose kind is not in `COMPONENT_KINDS` (or whose
 * name is empty) names nothing the catalog can define, so it is refused with
 * the same typed error a selection validation raises: `unknown_component`,
 * carrying the offending token.
 */
export function parseComponentId(token: string): ComponentId {
  const slash = token.indexOf('/');
  const kind = slash < 0 ? token : token.slice(0, slash);
  const name = slash < 0 ? '' : token.slice(slash + 1);
  if (!(COMPONENT_KINDS as readonly string[]).includes(kind) || name.length === 0) {
    // refusal:by-design operator-knowledge: only the operator knows which component id they meant
    throw new ComponentSelectionError('unknown_component', token, 'the selected id is not in the catalog');
  }
  return componentId(kind as ComponentKind, name);
}

/**
 * One catalog entry: identity, kind, the name a host files it under, the
 * human description, and the repo-relative source paths that make it up.
 * `assets` is what a delivery step copies (for a skill, its directory under
 * `skills/`; for a persona, subagent or command, its Markdown file under
 * `personas/`, `subagents/` or `commands/`); it stays kind-generic so a new
 * kind never reshapes the entry.
 */
export interface ComponentEntry {
  readonly id: ComponentId;
  readonly kind: ComponentKind;
  readonly name: string;
  readonly description: string;
  readonly assets: readonly string[];
}

/** What the user asked to install: ids only, resolved against the catalog. */
export type ComponentSelection = readonly ComponentId[];

/**
 * How each kind reaches a host, derived from the host's audited capability
 * tags. The record is exhaustive over `ComponentKind`, so a new kind does not
 * compile until its delivery rule is decided here.
 */
const KIND_DELIVERY: { readonly [K in ComponentKind]: (capabilities: HostCapabilities) => boolean } = {
  skill: (capabilities) => capabilities.skillDelivery !== 'none',
  // A persona is an instruction block; absent instructionBlock means false.
  persona: (capabilities) => capabilities.instructionBlock === true,
  // Subagents and commands need a host directory; absent tags mean false.
  subagent: (capabilities) => capabilities.subagentDir === true,
  command: (capabilities) => capabilities.commandDir === true,
};

/** Which component kinds a host can accept, in `COMPONENT_KINDS` order. */
export function deliverableKinds(capabilities: HostCapabilities): ComponentKind[] {
  return COMPONENT_KINDS.filter((kind) => KIND_DELIVERY[kind](capabilities));
}

/**
 * The closed set of selection refusals. Like `EXECUTION_REFUSALS`, every one
 * is decided before anything is installed.
 */
export const COMPONENT_SELECTION_REFUSALS = [
  // refusal:by-design operator-knowledge: the operator picked an id the catalog does not define; only they know which entry they meant
  'unknown_component',
  // refusal:by-design operator-knowledge: the operator listed one id twice; only they know which occurrence to drop
  'duplicate_component',
  // refusal:by-design world-action: the host capability is a fact of the world - no command makes a host deliver a kind it cannot
  'undeliverable_component',
] as const;

export type ComponentSelectionRefusal = (typeof COMPONENT_SELECTION_REFUSALS)[number];

/**
 * A named preset: a stable identity and the components it expands to. Presets
 * are data (the shipped ones live in the adapter beside the catalog); the
 * domain only knows their shape and how to expand them.
 */
export interface Preset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly components: readonly ComponentId[];
}

/**
 * The closed set of preset refusals. Like `COMPONENT_SELECTION_REFUSALS`,
 * every one is decided before anything is installed.
 */
export const PRESET_SELECTION_REFUSALS = [
  // refusal:by-design operator-knowledge: the operator named a preset the shipped set does not define; only they know which one they meant
  'unknown_preset',
] as const;

export type PresetSelectionRefusal = (typeof PRESET_SELECTION_REFUSALS)[number];

/**
 * A typed preset refusal, in the same style as `ComponentSelectionError`:
 * the message keeps the code as its prefix and `presetId` names the exact
 * token a caller can act on.
 */
export class PresetSelectionError extends Error {
  readonly code: PresetSelectionRefusal;
  readonly presetId: string;

  constructor(code: PresetSelectionRefusal, presetId: string, detail: string) {
    super(code + ': ' + detail);
    this.name = 'PresetSelectionError';
    this.code = code;
    this.presetId = presetId;
  }
}

/** A preset id is a lowercase kebab token: the shape every shipped preset uses. */
const PRESET_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Parse a `--preset` token. A token that cannot name any preset is refused with
 * the same typed error an unknown preset raises, so the CLI has one refusal to
 * forward.
 */
export function parsePresetId(token: string): string {
  if (!PRESET_ID.test(token)) {
    // refusal:by-design operator-knowledge: only the operator knows which preset they meant
    throw new PresetSelectionError('unknown_preset', token, 'the selected preset id is not a shipped preset');
  }
  return token;
}

/** Resolve one preset id against the shipped presets, refusing an unknown one. */
export function resolvePreset(presets: readonly Preset[], id: string): Preset {
  const preset = presets.find((candidate) => candidate.id === id);
  if (preset === undefined) {
    // refusal:by-design operator-knowledge: only the operator knows which preset they meant
    throw new PresetSelectionError('unknown_preset', id, 'the selected preset id is not a shipped preset');
  }
  return preset;
}

/**
 * Expand a preset to its component ids, unioned with an explicit selection.
 * Preset components come first; an explicit id the preset already names
 * collapses away, while repeats WITHIN the explicit selection are preserved so
 * `validateSelection` still refuses them exactly as it does without a preset.
 * The caller's validation re-orders the union to catalog order.
 */
export function expandPreset(preset: Preset, extraSelection: ComponentSelection = []): ComponentId[] {
  const expanded = [...preset.components];
  const presetIds = new Set(expanded);
  for (const id of extraSelection) {
    if (presetIds.has(id)) continue;
    expanded.push(id);
  }
  return expanded;
}

/**
 * A typed selection refusal. The message is a static sentence - the refusal
 * wording is a stable contract, not an interpolation - and `componentId`
 * carries the exact id a caller can act on. The message keeps the code as its
 * prefix (`unknown_component: ...`) so a caller that only forwards `message`
 * still names the refusal.
 *
 * The host is named by the capability kind that blocks delivery, never by an
 * invented id: `HostCapabilities` carries no host id (the persisted id lives
 * on `HostManifest`), so a caller holding the manifest prefixes its own.
 */
export class ComponentSelectionError extends Error {
  readonly code: ComponentSelectionRefusal;
  readonly componentId: ComponentId;

  constructor(code: ComponentSelectionRefusal, componentId: ComponentId, detail: string) {
    super(code + ': ' + detail);
    this.name = 'ComponentSelectionError';
    this.code = code;
    this.componentId = componentId;
  }
}

function indexCatalog(entries: readonly ComponentEntry[]): Map<ComponentId, ComponentEntry> {
  const byId = new Map<ComponentId, ComponentEntry>();
  for (const entry of entries) {
    if (byId.has(entry.id)) throw new Error('invalid component catalog: duplicate id ' + entry.id);
    byId.set(entry.id, entry);
  }
  return byId;
}

/**
 * Expand a selection to entries in catalog order. Deterministic by
 * construction: the catalog drives the order, so the same selection always
 * yields the same sequence. Repeated ids collapse and unknown ids are simply
 * absent - refusing them is `validateSelection`'s job, not this pure map's.
 */
export function expandSelection(
  entries: readonly ComponentEntry[],
  selection: ComponentSelection,
): readonly ComponentEntry[] {
  const selected = new Set(selection);
  return entries.filter((entry) => selected.has(entry.id));
}

/**
 * Validate a selection against the catalog and one host's capabilities, and
 * return its entries in catalog order when valid. Refuses, in selection
 * order and with the first defect winning: an id the catalog does not define
 * (`unknown_component`), an id selected twice (`duplicate_component`), or a
 * component whose kind this host cannot deliver (`undeliverable_component`).
 * Throws `ComponentSelectionError` - the domain's usual closed-set style -
 * rather than returning a partial result.
 *
 * Capabilities are assumed already validated by `validateHostManifests`; an
 * unknown delivery tag is not this function's to judge.
 */
export function validateSelection(
  entries: readonly ComponentEntry[],
  selection: ComponentSelection,
  hostCapabilities: HostCapabilities,
): readonly ComponentEntry[] {
  const byId = indexCatalog(entries);
  const deliverable = new Set(deliverableKinds(hostCapabilities));
  const seen = new Set<ComponentId>();
  for (const id of selection) {
    const entry = byId.get(id);
    if (entry === undefined) {
      // refusal:by-design operator-knowledge: only the operator knows which catalog id they meant
      throw new ComponentSelectionError('unknown_component', id, 'the selected id is not in the catalog');
    }
    if (seen.has(id)) {
      // refusal:by-design operator-knowledge: only the operator knows which occurrence to drop
      throw new ComponentSelectionError('duplicate_component', id, 'the selected id appears more than once');
    }
    seen.add(id);
    if (!deliverable.has(entry.kind)) {
      // refusal:by-design world-action: the host's delivery capability is a fact no command can change
      throw new ComponentSelectionError(
        'undeliverable_component',
        id,
        'this host cannot deliver the selected component kind',
      );
    }
  }
  return expandSelection(entries, selection);
}
