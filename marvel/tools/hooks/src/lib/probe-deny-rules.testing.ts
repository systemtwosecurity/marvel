import * as fs from 'fs';
import * as path from 'path';
import type { ExternalRule } from '../types/implicit-marvel';

/**
 * Deny rules for the gate specs: two that match executed commands, and one for each id the engine treats in a way of
 * its own: `deny-npx`, which it reads in every segment, and the style rules, whose reasons name the tool because the
 * rewrite acts only on a tool the reason names. The parser cases use `deny-probe-reset` as the rule a hidden command
 * must still reach.
 */
export const PROBE_DENY_RULES: ExternalRule[] = [
  {
    id: 'deny-probe-reset',
    type: 'regex',
    matchExecutedCommands: true,
    opaqueArgumentsOf: ['npm', 'yarn'],
    pattern: String.raw`^(?:pnpm\s+)?(?:\S*/)?nx(?:@[^\s/]*)?\s+reset(?=\s|$)|^(?:pnpm|npm\s+run|yarn(?:\s+run)?)\s+clean(?=\s|$)`,
    reason: 'Probe: a command and a script',
  },
  {
    id: 'deny-probe-delete',
    type: 'regex',
    matchExecutedCommands: true,
    pattern: String.raw`^(?:\S*/)?rm\s+(?:\S+\s+)*?(?:\S*/)?\.nx(?:/\S*)?(?=\s|$)`,
    reason: 'Probe: a delete with a target',
  },
  { id: 'deny-npx', type: 'prefix', pattern: 'npx ', reason: 'Probe: read in every segment' },
  { id: 'deny-npm-install', type: 'regex', pattern: String.raw`^npm\s+(install|i|add|ci)\b`, reason: 'Probe: style, use pnpm' },
  { id: 'deny-yarn', type: 'regex', pattern: String.raw`^yarn\s+(install|add)\b`, reason: 'Probe: style, use pnpm' },
  { id: 'deny-python-direct', type: 'regex', pattern: String.raw`^python3?\s`, reason: 'Probe: style, use uv' },
  { id: 'deny-pip-direct', type: 'regex', pattern: String.raw`^pip3?\s`, reason: 'Probe: style, use uv' },
];

/** Writes the probe rules as the `denylist.json` of a fixture project. */
export function writeProbeDenyRules(projectDir: string): void {
  const securityDir = path.join(projectDir, 'marvel', 'security');
  fs.mkdirSync(securityDir, { recursive: true });
  fs.writeFileSync(path.join(securityDir, 'denylist.json'), JSON.stringify({ rules: PROBE_DENY_RULES }));
}
