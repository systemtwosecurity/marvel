import { REPO_CONFIG_FILE, repoConfig, verifyConfigProblem, type VerifyCommand } from '../repo/config';
import type { PlannedTask, VerifyPlanner } from '../repo/types';
import { matchesWholePath } from '../lib/relevance';
import { existingFiles } from './scope';
import { VerifyError } from './tool';

const matching = ({ files: globs }: VerifyCommand, files: string[]): string[] =>
  globs === undefined ? files : files.filter((file) => globs.some((glob) => matchesWholePath(glob, file)));

const covers = (command: VerifyCommand, files: string[]): boolean =>
  command.files === undefined || matching(command, files).length > 0;

/** Runs the `verify.commands` that cover a changed file, in the order the config lists them. */
export function commandsPlanner(
  readCommands: () => VerifyCommand[] = () => repoConfig().verify.commands,
  readProblem: () => string | null = verifyConfigProblem,
): VerifyPlanner {
  /** Refuses to go on without a check the settings name but the engine could not read. */
  const configured = (): VerifyCommand[] => {
    const problem = readProblem();
    if (problem !== null) throw new VerifyError(`NOT VERIFIED; the configured checks cannot all be read: ${problem}`);
    return readCommands();
  };
  return {
    usage: `Usage: cli.cjs verify [<name>...]
  Runs the commands in verify.commands of ${REPO_CONFIG_FILE}, one at a time: each whose "files"
  globs match what the change touched (the diff against the merge base with the base branch, plus
  uncommitted and untracked files), each with no "files", and each named on the command line.
       cli.cjs verify --check-receipt <commit>
  Reports whether that commit's tree has a verify receipt covering every command its changes
  need. Runs no command and always exits 0.`,

    plan({ root, note }, files, named) {
      const commands = configured();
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
          if (named.includes(command.name)) {
            throw new VerifyError(`NOT VERIFIED; ${command.name} has nothing to run on: the change leaves none of its files on disk`);
          }
          note(`skipped ${command.name}: the change leaves none of its files on disk`);
          skipped.push(`${command.name}:command`);
          return [];
        }
        // A file at the root can be named like an option.
        const argv = [...command.command, ...appended.map((file) => (file.startsWith('-') ? `./${file}` : file))];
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
      return configured()
        .filter((command) => covers(command, files))
        .map(({ name }) => name);
    },
  };
}
