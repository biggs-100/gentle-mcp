import { Box, Text, useApp, useInput } from 'ink';
import { useState } from 'react';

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

export interface TuiAppProps {
  /** Installed gentle-mcp version, shown in the header. */
  version: string;
  /** Called when the user leaves the shell (Exit item, q or Escape). */
  onExit: () => void;
}

/**
 * Main-menu shell: a bordered list with a wrapping selection, placeholder
 * screens for the actions, and a key footer. Slice A wires navigation only;
 * the actions land in the next slice.
 */
export function TuiApp({ version, onExit }: TuiAppProps) {
  const { exit } = useApp();
  const [selected, setSelected] = useState(0);
  const [openScreen, setOpenScreen] = useState<string | null>(null);

  const leave = () => {
    onExit();
    exit();
  };

  const move = (delta: number) => {
    setSelected((current) => (current + delta + MENU_ITEMS.length) % MENU_ITEMS.length);
  };

  useInput((input, key) => {
    if (openScreen !== null) {
      if (key.escape || key.backspace || input === 'q') {
        if (input === 'q') leave();
        else setOpenScreen(null);
      }
      return;
    }
    if (key.upArrow || input === 'k') move(-1);
    else if (key.downArrow || input === 'j') move(1);
    else if (key.return) {
      if (selected === EXIT_INDEX) leave();
      else setOpenScreen(MENU_ITEMS[selected].label);
    } else if (key.escape || input === 'q') leave();
  });

  return (
    <Box flexDirection="column">
      <Text bold>
        gentle-mcp <Text dimColor>v{version}</Text>
      </Text>
      {openScreen === null ? (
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
          <Box marginTop={1}>
            <Text dimColor>↑/↓ or k/j move · enter select · q/esc exit</Text>
          </Box>
        </>
      ) : (
        <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1} marginTop={1}>
          <Text bold>{openScreen}</Text>
          <Text dimColor>coming in the next slice</Text>
          <Box marginTop={1}>
            <Text dimColor>esc/backspace back · q quit</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
}
