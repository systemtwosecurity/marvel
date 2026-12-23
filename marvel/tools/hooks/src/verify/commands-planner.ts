import { REPO_CONFIG_FILE, repoConfig, type VerifyCommand } from '../repo/config';
import type { PlannedTask, VerifyPlanner } from '../repo/types';
import { matchGlob } from '../lib/relevance';
import { existingFiles } from './scope';
import { VerifyError } from './tool';

const matching = ({ files: globs }: VerifyCommand, files: string[]): string[] =>
  globs === undefined ? files : files.filter((file) => globs.some((glob) => matchGlob(glob, file)));

const covers = (command: VerifyCommand, files: string[]): boolean =>
  command.files === undefined || matching(command, files).length > 0;

/** Runs the `verify.commands` that cover a changed file, in the order the config lists them. */
export function commandsPlanner(
  readCommands: () => VerifyCommand[] = () => repoConfig().verify.commands,
): VerifyPlanner {
  return {
    usage: `Usage: cli.cjs verify [<name>...]
  Runs the commands in verify.commands of ${REPO_CONFIG_FILE}, one at a time: each whose "files"
  globs match what the change touched (the diff against the merge base with the base branch, plus
  uncommitted and untracked files), each with no "files", and each named on the command line.
       cli.cjs verify --check-receipt <commit>
  Reports whether that commit's tree has a verify receipt covering every command its changes
  need. Runs no command and always exits 0.`,

    plan({ root, note }, files, named) {
      const commands = readCommands();
      if (commands.length === 0) {
        throw new VerifyError(
          `no checks are configured. Add them to verify.commands in ${REPO_CONFIG_FILE}, for example\n` +
            '  { "name": "test", "command": ["npm", "test"] }\n' +
            '  { "name": "lint", "command": ["npx", "eslint"], "files": ["**/*.ts"], "appendFiles": true }',
        );
      }
      const unknown = named.find((name) => !commands.some((command) => command.name === name));
      if (unknown !== undefined) {
        throw new VerifyError(`${unknown} is not one of the checks: ${commands.map(({ name }) => name).join(', ')}`);
      }

      const selected = commands.filter((command) => named.includes(command.name) || covers(command, files));
      note(`${files.length} changed file(s)`);
      note(`checks to run: ${selected.map(({ name }) => name).join(', ') || 'none'}`);

      const skipped: string[] = [];
      const tasks = selected.flatMap((command): PlannedTask[] => {
        const appended = command.appendFiles ? existingFiles(root, matching(command, files)) : [];
        if (command.appendFiles && appended.length === 0) {
          note(`skipped ${command.name}: the change leaves none of its files on disk`);
          skipped.push(`${command.name}:command`);
          return [];
        }
        const argv = [...command.command, ...appended];
        return [
          {
            project: command.name,
            target: command.name,
            scope: command.appendFiles ? 'changed files' : 'whole project',
            requested: argv,
            executed: argv,
          },
        ];
      });
      return { tasks, projects: selected.map(({ name }) => name).sort(), skipped, selection: {} };
    },

    coverage(_context, files) {
      return readCommands()
        .filter((command) => covers(command, files))
        .map(({ name }) => name);
    },
  };
}
