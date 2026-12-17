import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  COMPONENT_KINDS,
  COMPONENT_SELECTION_REFUSALS,
  ComponentSelectionError,
  PRESET_SELECTION_REFUSALS,
  PresetSelectionError,
  componentId,
  deliverableKinds,
  expandPreset,
  expandSelection,
  parseComponentId,
  parsePresetId,
  resolvePreset,
  validateSelection,
  type ComponentEntry,
  type ComponentSelection,
  type Preset,
} from '../../src/domain/component-catalog.ts';
import { validateHostManifests, type HostCapabilities, type HostManifest } from '../../src/domain/host-manifest.ts';

// Deliberately not alphabetical: catalog order is the order entries were declared.
const catalog: readonly ComponentEntry[] = [
  { id: componentId('skill', 'workflow'), kind: 'skill', name: 'workflow', description: 'Plan and track multi-step work.', assets: ['skills/workflow'] },
  { id: componentId('skill', 'testing'), kind: 'skill', name: 'testing', description: 'Write the failing test first.', assets: ['skills/testing'] },
  { id: componentId('skill', 'commits'), kind: 'skill', name: 'commits', description: 'One task, one commit.', assets: ['skills/commits'] },
];

const capabilities = (
  skillDelivery: HostCapabilities['skillDelivery'],
  instructionBlock?: boolean,
): HostCapabilities => ({
  mcpConfigSection: 'mcpServers',
  stdioEntryStyle: 'split-command',
  remoteEntryStyle: 'http',
  pluginDelivery: 'none',
  skillDelivery,
  ...(instructionBlock === undefined ? {} : { instructionBlock }),
  engramPluginSetupAgent: 'fake-host',
});

/** One manifest carrying the given capabilities, for validation tests. */
const hostFixture = (capabilities: HostCapabilities): HostManifest => ({
  id: 'claude',
  displayName: 'Claude Code',
  capabilities,
  detection: [{ kind: 'config-file', relativePath: '.claude.json' }],
});

/** Run a validation expected to refuse and hand back the typed error for assertion. */
function refusal(run: () => unknown): ComponentSelectionError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ComponentSelectionError, `expected ComponentSelectionError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the selection to be refused, but it was accepted');
}

/** Run a preset resolution expected to refuse and hand back the typed error. */
function presetRefusal(run: () => unknown): PresetSelectionError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof PresetSelectionError, `expected PresetSelectionError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the preset to be refused, but it was accepted');
}

// Deliberately not in catalog order: expansion keeps the preset's own order.
const presets: readonly Preset[] = [
  { id: 'minimal', name: 'Minimal', description: 'Just workflow.', components: ['skill/workflow'] },
  { id: 'pair', name: 'Pair', description: 'Two skills.', components: ['skill/testing', 'skill/commits'] },
];

describe('component catalog vocabulary', () => {
  test('the kind set is closed: skill, persona, subagent and command', () => {
    assert.deepEqual([...COMPONENT_KINDS], ['skill', 'persona', 'subagent', 'command']);
  });

  test('a component id is <kind>/<name>', () => {
    assert.equal(componentId('skill', 'workflow'), 'skill/workflow');
    assert.equal(componentId('skill', 'commits'), 'skill/commits');
  });

  test('a token parses back through the id constructor', () => {
    assert.equal(parseComponentId('skill/workflow'), componentId('skill', 'workflow'));
    assert.equal(parseComponentId('skill/testing'), 'skill/testing');
  });

  test('a persona token parses back through the id constructor', () => {
    assert.equal(parseComponentId('persona/neutral'), componentId('persona', 'neutral'));
  });

  test('a subagent token and a command token parse back through the id constructor', () => {
    assert.equal(parseComponentId('subagent/explorer'), componentId('subagent', 'explorer'));
    assert.equal(parseComponentId('command/check'), componentId('command', 'check'));
  });

  test('a token with an unknown kind is refused as unknown_component naming the token', () => {
    const error = refusal(() => parseComponentId('widget/thing'));
    assert.equal(error.code, 'unknown_component');
    assert.equal(error.componentId, 'widget/thing');
  });

  test('a token with no name after the kind is refused as unknown_component', () => {
    const error = refusal(() => parseComponentId('skill/'));
    assert.equal(error.code, 'unknown_component');
    assert.equal(error.componentId, 'skill/');
  });

  test('a bare name with no kind separator is refused as unknown_component', () => {
    const error = refusal(() => parseComponentId('workflow'));
    assert.equal(error.code, 'unknown_component');
    assert.equal(error.componentId, 'workflow');
  });

  test('the selection refusal codes are a closed set', () => {
    assert.deepEqual([...COMPONENT_SELECTION_REFUSALS], [
      'unknown_component',
      'duplicate_component',
      'undeliverable_component',
    ]);
  });
});

describe('deliverable kinds per host', () => {
  test('a host that copies skills wholesale accepts the skill kind', () => {
    assert.deepEqual(deliverableKinds(capabilities('wholesale-copy')), ['skill']);
  });

  test('a host with no skill delivery accepts no kind', () => {
    assert.deepEqual(deliverableKinds(capabilities('none')), []);
  });

  test('a host that declares instruction blocks accepts personas', () => {
    assert.deepEqual(deliverableKinds(capabilities('none', true)), ['persona']);
  });

  test('instructionBlock false is the same as absent: no persona is offered', () => {
    assert.deepEqual(deliverableKinds(capabilities('none', false)), []);
  });

  test('a persona selected for a host without instruction blocks is refused as undeliverable_component', () => {
    const personaCatalog: readonly ComponentEntry[] = [
      { id: 'persona/neutral', kind: 'persona', name: 'neutral', description: 'Neutral.', assets: ['personas/neutral.md'] },
    ];
    const error = refusal(() => validateSelection(personaCatalog, ['persona/neutral'], capabilities('wholesale-copy')));
    assert.equal(error.code, 'undeliverable_component');
    assert.equal(error.componentId, 'persona/neutral');
  });

  test('subagentDir and commandDir absent means no subagent or command is offered', () => {
    assert.deepEqual(deliverableKinds(capabilities('none')), []);
  });

  test('a host declaring subagentDir accepts subagents', () => {
    assert.deepEqual(deliverableKinds({ ...capabilities('none'), subagentDir: true }), ['subagent']);
  });

  test('a host declaring commandDir accepts commands', () => {
    assert.deepEqual(deliverableKinds({ ...capabilities('none'), commandDir: true }), ['command']);
  });

  test('subagentDir false is the same as absent: no subagent is offered', () => {
    assert.deepEqual(deliverableKinds({ ...capabilities('none'), subagentDir: false }), []);
  });

  test('a subagent selected for a host without subagentDir is refused as undeliverable_component', () => {
    const subagentCatalog: readonly ComponentEntry[] = [
      { id: 'subagent/explorer', kind: 'subagent', name: 'explorer', description: 'Map the repo.', assets: ['subagents/explorer.md'] },
    ];
    const error = refusal(() => validateSelection(subagentCatalog, ['subagent/explorer'], capabilities('none')));
    assert.equal(error.code, 'undeliverable_component');
    assert.equal(error.componentId, 'subagent/explorer');
  });
});

describe('host capability tags for subagent and command delivery', () => {
  test('subagentDir and commandDir must be booleans when present', () => {
    assert.throws(
      () => validateHostManifests([hostFixture({ ...capabilities('none'), subagentDir: 'yes' as never })]),
      /subagentDir/,
    );
    assert.throws(
      () => validateHostManifests([hostFixture({ ...capabilities('none'), commandDir: 'yes' as never })]),
      /commandDir/,
    );
  });

  test('subagentDir and commandDir true are accepted', () => {
    validateHostManifests([hostFixture({ ...capabilities('none'), subagentDir: true, commandDir: true })]);
  });
});

describe('expanding a selection', () => {
  test('an empty selection expands to nothing', () => {
    assert.deepEqual(expandSelection(catalog, []), []);
  });

  test('entries come back in catalog order, not selection order', () => {
    const expanded = expandSelection(catalog, [componentId('skill', 'commits'), componentId('skill', 'workflow')]);
    assert.deepEqual(expanded.map((entry) => entry.id), ['skill/workflow', 'skill/commits']);
  });

  test("repeated and unknown ids collapse away: refusing them is validation's job", () => {
    const expanded = expandSelection(catalog, [
      componentId('skill', 'testing'),
      componentId('skill', 'ghost'),
      componentId('skill', 'testing'),
    ]);
    assert.deepEqual(expanded.map((entry) => entry.id), ['skill/testing']);
  });

  test('expanding does not mutate the catalog or the selection', () => {
    const entries: readonly ComponentEntry[] = catalog.map((entry) => ({ ...entry }));
    const selection: ComponentSelection = Object.freeze([componentId('skill', 'testing')]);
    const before = JSON.stringify(entries);
    expandSelection(entries, selection);
    assert.equal(JSON.stringify(entries), before);
    assert.deepEqual([...selection], ['skill/testing']);
  });
});

describe('validating a selection against a host', () => {
  test('an empty selection is valid even for a host that delivers nothing', () => {
    assert.deepEqual(validateSelection(catalog, [], capabilities('none')), []);
  });

  test('a known, unique, deliverable selection returns its entries in catalog order', () => {
    const selected = [componentId('skill', 'commits'), componentId('skill', 'workflow')];
    const expanded = validateSelection(catalog, selected, capabilities('wholesale-copy'));
    assert.deepEqual(expanded.map((entry) => entry.id), ['skill/workflow', 'skill/commits']);
  });

  test('an entry keeps its asset locators through expansion and validation', () => {
    const selected = [componentId('skill', 'workflow')];
    assert.deepEqual(expandSelection(catalog, selected)[0]?.assets, ['skills/workflow']);
    assert.deepEqual(validateSelection(catalog, selected, capabilities('wholesale-copy'))[0]?.assets, ['skills/workflow']);
  });

  test('an id not in the catalog is refused as unknown_component naming the id', () => {
    const error = refusal(() =>
      validateSelection(catalog, [componentId('skill', 'ghost')], capabilities('wholesale-copy')),
    );
    assert.equal(error.code, 'unknown_component');
    assert.equal(error.componentId, 'skill/ghost');
    assert.equal(error.message, 'unknown_component: the selected id is not in the catalog');
  });

  test('the same id twice is refused as duplicate_component', () => {
    const error = refusal(() =>
      validateSelection(
        catalog,
        [componentId('skill', 'testing'), componentId('skill', 'testing')],
        capabilities('wholesale-copy'),
      ),
    );
    assert.equal(error.code, 'duplicate_component');
    assert.equal(error.componentId, 'skill/testing');
    assert.equal(error.message, 'duplicate_component: the selected id appears more than once');
  });

  test('a skill selected for a host with skillDelivery none is refused as undeliverable_component', () => {
    const error = refusal(() => validateSelection(catalog, [componentId('skill', 'workflow')], capabilities('none')));
    assert.equal(error.code, 'undeliverable_component');
    assert.equal(error.componentId, 'skill/workflow');
    assert.equal(error.message, 'undeliverable_component: this host cannot deliver the selected component kind');
  });

  test('the first defect in selection order wins: an undeliverable first occurrence is not reported as a duplicate', () => {
    const error = refusal(() =>
      validateSelection(
        catalog,
        [componentId('skill', 'workflow'), componentId('skill', 'workflow')],
        capabilities('none'),
      ),
    );
    assert.equal(error.code, 'undeliverable_component');
    assert.equal(error.componentId, 'skill/workflow');
  });

  test('validation does not mutate the catalog or the selection', () => {
    const entries: readonly ComponentEntry[] = catalog.map((entry) => ({ ...entry }));
    const selection: ComponentSelection = Object.freeze([
      componentId('skill', 'testing'),
      componentId('skill', 'workflow'),
    ]);
    const before = JSON.stringify(entries);
    validateSelection(entries, selection, capabilities('wholesale-copy'));
    assert.equal(JSON.stringify(entries), before);
    assert.deepEqual([...selection], ['skill/testing', 'skill/workflow']);
  });

  test('a catalog that defines one id twice fails loudly as an invalid catalog, not a selection refusal', () => {
    const doubled: readonly ComponentEntry[] = [catalog[0]!, { ...catalog[0]!, description: 'again' }];
    assert.throws(() => validateSelection(doubled, [], capabilities('wholesale-copy')), /invalid component catalog/);
  });
});

describe('named presets', () => {
  test('the preset refusal codes are a closed set', () => {
    assert.deepEqual([...PRESET_SELECTION_REFUSALS], ['unknown_preset']);
  });

  test('a lowercase kebab token parses back unchanged', () => {
    assert.equal(parsePresetId('minimal'), 'minimal');
    assert.equal(parsePresetId('my-preset-2'), 'my-preset-2');
  });

  test('a token that cannot name a preset is refused as unknown_preset naming the token', () => {
    for (const token of ['', 'Minimal', 'two words', 'under_score']) {
      const error = presetRefusal(() => parsePresetId(token));
      assert.equal(error.code, 'unknown_preset');
      assert.equal(error.presetId, token);
    }
  });

  test('resolving a known preset returns it', () => {
    assert.equal(resolvePreset(presets, 'minimal').id, 'minimal');
  });

  test('an unknown preset id is refused as unknown_preset naming the id', () => {
    const error = presetRefusal(() => resolvePreset(presets, 'ghost'));
    assert.equal(error.code, 'unknown_preset');
    assert.equal(error.presetId, 'ghost');
    assert.equal(error.message, 'unknown_preset: the selected preset id is not a shipped preset');
  });

  test('a preset expands to exactly its components', () => {
    assert.deepEqual(expandPreset(presets[1]!), ['skill/testing', 'skill/commits']);
  });

  test('expanding unions with an explicit selection, dropping ids the preset already names', () => {
    assert.deepEqual(expandPreset(presets[1]!, ['skill/commits', 'skill/workflow']), [
      'skill/testing',
      'skill/commits',
      'skill/workflow',
    ]);
  });

  test('a repeat within the explicit selection survives expansion so validation still refuses it', () => {
    assert.deepEqual(expandPreset(presets[0]!, ['skill/testing', 'skill/testing']), [
      'skill/workflow',
      'skill/testing',
      'skill/testing',
    ]);
  });

  test('expanding does not mutate the preset or the selection', () => {
    const frozen: Preset = Object.freeze({ ...presets[1]!, components: Object.freeze(['skill/testing']) });
    const selection: ComponentSelection = Object.freeze(['skill/workflow']);
    expandPreset(frozen, selection);
    assert.deepEqual([...frozen.components], ['skill/testing']);
    assert.deepEqual([...selection], ['skill/workflow']);
  });
});
