import * as fs from 'fs';
import * as path from 'path';
import { EXPECTED_HOOK_EVENTS } from '../schema/settings-types';

/** Gives a fixture project settings that subscribe to every event `query health` requires. */
export function writeHookSettings(projectDir: string): void {
  const entry = [{ hooks: [{ type: 'command', command: 'marvel/tools/hooks/scripts/marvel-hook.sh' }] }];
  const hooks = Object.fromEntries(EXPECTED_HOOK_EVENTS.map((event) => [event, entry]));
  fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, '.claude', 'settings.json'), JSON.stringify({ hooks }));
}
