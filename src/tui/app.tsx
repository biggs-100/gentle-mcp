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
  { label: 'Uninstall', description: 'Remove the registration from a host' },
  { label: 'Exit', description: 'Leave the interactive shell' },
];

const EXIT_INDEX = MENU_ITEMS.length - 1;

/** Hosts the setup flow can register into: the value setupHost takes and its display name. */
export type SetupHostChoice = 'claude' | 'opencode';

const HOSTS: Array<{ value: SetupHostChoice; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'opencode', label: 'OpenCode' },
];

/**
 * What the review screen summarizes and the run executes. `host` is chosen on
 * the first screen; the component flags and the dry-run flag default to off.
 */
export interface SetupDraft {
  host?: SetupHostChoice;
  engram: boolean;
  codegraph: boolean;
  context7: boolean;
  dryRun: boolean;
}

const EMPTY_DRAFT: SetupDraft = { engram: false, codegraph: false, context7: false, dryRun: false };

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

type SetupOutcome = { ok: true; result: SetupSummary } | { ok: false; error: string };

/** Which screen of the setup flow is showing; `menu` is the shell's main list. */
type Screen = 'menu' | 'host' | 'components' | 'review' | 'running' | 'done';

const hostLabel = (host: SetupHostChoice | undefined): string =>
  HOSTS.find((candidate) => candidate.value === host)?.label ?? '(none)';

const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

const toSummary = (result: unknown): SetupSummary =>
  typeof result === 'object' && result !== null ? (result as SetupSummary) : {};

export interface TuiAppProps {
  /** Installed gentle-mcp version, shown in the header. */
  version: string;
  /** Called when the user leaves the shell (Exit item, q or Escape on the menu). */
  onExit: () => void;
  /** Project the setup registers for; shown on review. */
  projectPath?: string;
  /** Server entrypoint the setup registers; shown on review. */
  entrypoint?: string;
  /** Runs one setup request. Injected by `runTui` (and by tests). */
  runSetup?: (draft: SetupDraft) => Promise<unknown>;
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
 * The shell: a main menu plus the five-screen setup flow (host, components,
 * review, running, done). One question per screen; Esc always mirrors the
 * Back row; the request runs only after the review screen's explicit confirm.
 */
export function TuiApp({ version, onExit, projectPath, entrypoint, runSetup }: TuiAppProps) {
  const { exit } = useApp();
  const [selected, setSelected] = useState(0);
  const [placeholder, setPlaceholder] = useState<string | null>(null);
  const [screen, setScreen] = useState<Screen>('menu');
  const [hostIndex, setHostIndex] = useState(0);
  const [componentIndex, setComponentIndex] = useState(0);
  const [reviewIndex, setReviewIndex] = useState(0);
  const [draft, setDraft] = useState<SetupDraft>(EMPTY_DRAFT);
  const [outcome, setOutcome] = useState<SetupOutcome | null>(null);
  const [spinnerFrame, setSpinnerFrame] = useState(0);

  const leave = () => {
    onExit();
    exit();
  };

  const projectPathLabel = projectPath ?? process.cwd();
  const entrypointLabel = entrypoint ?? 'dist/index.js (this build)';

  // Spins only while setup runs; the cleanup clears the interval as soon as the
  // screen changes, so a finished run leaves no timer behind.
  useEffect(() => {
    if (screen !== 'running') return;
    const timer = setInterval(() => setSpinnerFrame((frame) => frame + 1), 100);
    return () => clearInterval(timer);
  }, [screen]);

  const startSetup = () => {
    setSpinnerFrame(0);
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
        setOutcome({ ok: false, error: error instanceof Error ? error.message : String(error) });
        setScreen('done');
      },
    );
  };

  const backFromDone = () => {
    setOutcome(null);
    setDraft(EMPTY_DRAFT);
    setHostIndex(0);
    setComponentIndex(0);
    setReviewIndex(0);
    setScreen('menu');
  };

  useInput((input, key) => {
    const back = key.escape || key.backspace;
    const up = key.upArrow || input === 'k';
    const down = key.downArrow || input === 'j';

    // Running ignores every key: no cancel, no exit, no navigation.
    if (screen === 'running') return;

    if (placeholder !== null) {
      if (back) setPlaceholder(null);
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
        setReviewIndex(0);
        setScreen('review');
      } else if (back) setScreen('host');
      return;
    }

    if (screen === 'review') {
      if (up || down) setReviewIndex((current) => (current + (up ? -1 : 1) + REVIEW_ACTIONS.length) % REVIEW_ACTIONS.length);
      else if (key.return) {
        if (reviewIndex === 0) startSetup();
        else setScreen('components');
      } else if (back) setScreen('components');
      return;
    }

    // Menu.
    if (up || down) setSelected((current) => (current + (up ? -1 : 1) + MENU_ITEMS.length) % MENU_ITEMS.length);
    else if (key.return) {
      if (selected === EXIT_INDEX) leave();
      else if (MENU_ITEMS[selected].label === 'Setup') setScreen('host');
      else setPlaceholder(MENU_ITEMS[selected].label);
    } else if (back || input === 'q') leave();
  });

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
    if (screen === 'review') {
      return (
        <Panel title="Setup · review">
          <Text>Host: {hostLabel(draft.host)}</Text>
          <Text>Project path: {projectPathLabel}</Text>
          <Text>Server entrypoint: {entrypointLabel}</Text>
          <Text>Register Engram: {yesNo(draft.engram)}</Text>
          <Text>Register CodeGraph: {yesNo(draft.codegraph)}</Text>
          <Text>Register Context7: {yesNo(draft.context7)}</Text>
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
      return (
        <Panel title="Setup · running">
          <Text>
            {SPINNER[spinnerFrame % SPINNER.length]} Running setup for {hostLabel(draft.host)}...
          </Text>
          <Text dimColor>This cannot be cancelled; wait for it to finish.</Text>
        </Panel>
      );
    }
    // done
    if (outcome === null) return null;
    if (!outcome.ok) {
      return (
        <Panel title="Setup · result">
          <Text color="red">Setup failed</Text>
          <Text>{outcome.error}</Text>
          <Text dimColor>Fix the error above (often a missing binary or a config permission) and try again.</Text>
          <Keys>enter return to the menu</Keys>
        </Panel>
      );
    }
    const result = outcome.result;
    return (
      <Panel title="Setup · result">
        <Text color="green">Setup complete</Text>
        {result.dryRun ? <Text dimColor>Dry run: nothing was written.</Text> : null}
        {result.changed === false ? <Text dimColor>Nothing to change: the host config already matched.</Text> : null}
        {result.configPath !== undefined ? <Text>Host config: {result.configPath}</Text> : null}
        {result.entrypoint !== undefined ? <Text>Entrypoint: {result.entrypoint}</Text> : null}
        {result.pluginPath !== undefined ? <Text>Plugin: {result.pluginPath}</Text> : null}
        {result.engramCommand !== undefined ? <Text>Registered Engram: {result.engramCommand.join(' ')}</Text> : null}
        {result.codegraphCommand !== undefined ? <Text>Registered CodeGraph: {result.codegraphCommand.join(' ')}</Text> : null}
        {result.context7Url !== undefined ? <Text>Registered Context7: {result.context7Url}</Text> : null}
        {result.backupPath !== undefined ? <Text>Backup: {result.backupPath}</Text> : null}
        <Keys>enter return to the menu</Keys>
      </Panel>
    );
  };

  return (
    <Box flexDirection="column">
      <Text bold>
        gentle-mcp <Text dimColor>v{version}</Text>
      </Text>
      {screen !== 'menu' ? (
        renderSetup()
      ) : placeholder !== null ? (
        <Panel title={placeholder}>
          <Text dimColor>coming in the next slice</Text>
          <Keys>esc/backspace back</Keys>
        </Panel>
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
