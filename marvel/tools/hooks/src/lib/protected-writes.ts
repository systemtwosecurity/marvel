/**
 * Whether a command redirects its output into a file that decides what the gate allows, or that runs code later: the
 * gate's own files, a git directory, `.claude/` and the dotfiles of the home directory. No allow rule covers such a
 * line, since `echo` and `cat` are allowed for what they read.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getExecutedCommandWords, getWriteTargets } from './command-parser';
import { getCwdHint } from './paths';

// Without case, as the default macOS volume reads names.
const PROTECTED =
  /(?:^|\/)(?:marvel\/(?:repo\.json$|security(?:\/|$)|tools\/hooks\/(?:scripts|dist|src)(?:\/|$))|\.mcp\.json$|[^/]*\.git(?:\/|$)|\.claude(?:\/|$))/i;
/** A checkout Claude Code or Codex made there: its files are judged by their path inside it. */
const AGENT_WORKTREE = /^.*\/\.(?:claude|codex)\/worktrees\/[^/]+(?:\/|$)/;
const HOME_WORD = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;
const TEMP_WORD = /^\$(?:TMPDIR\b|\{TMPDIR(?::-\/tmp)?\})(?=\/|$)/;
const COMPUTED = /[$\x60*?[{]/;

const homeDotfile = (file: string): boolean => {
  const inHome = path.relative(os.homedir().toLowerCase(), file.toLowerCase());
  return inHome.startsWith('.') && !inHome.startsWith('..');
};

function isProtected(file: string): boolean {
  const inside = file.replace(AGENT_WORKTREE, '/');
  return PROTECTED.test(inside) || (inside === file && homeDotfile(file));
}

/** The path, and what it stands for when it or its directory is a link, a dangling one included. */
function spellings(file: string): string[] {
  const found = [file];
  const add = (read: () => string): void => {
    try {
      found.push(read());
    } catch {
      // Nothing there, or no link.
    }
  };
  add(() => path.join(fs.realpathSync(path.dirname(file)), path.basename(file)));
  add(() => path.resolve(path.dirname(file), fs.readlinkSync(file)));
  add(() => fs.realpathSync(file));
  return found;
}

const withHome = (word: string): string => word.replace(HOME_WORD, () => os.homedir());

interface Whereabouts {
  /** Every directory the line may be in at some point, from the one it starts in. */
  directories: string[];
  /** Whether it changes to one the text does not show, or to more than are worth following. */
  movedUnseen: boolean;
}

/** Each `cd` may have run or not, so the directories double with every relative one. */
const MAX_DIRECTORIES = 32;

function whereabouts(command: string): Whereabouts {
  const directories = new Set([getCwdHint() ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd()]);
  let movedUnseen = false;
  for (const [name, ...words] of getExecutedCommandWords(command)) {
    if (name !== 'cd' && name !== 'pushd') continue;
    const directory = withHome(words.find((word) => !word.startsWith('-')) ?? '~');
    // `cd -` goes to wherever the shell was before this line.
    if (COMPUTED.test(directory) || words.includes('-') || directories.size > MAX_DIRECTORIES) movedUnseen = true;
    else Array.from(directories, (from) => path.resolve(from, directory)).forEach((next) => directories.add(next));
  }
  return { directories: [...directories], movedUnseen };
}

const standsForProtected = (word: string, directories: string[]): boolean =>
  directories.some((from) => spellings(path.resolve(from, withHome(word))).some(isProtected));

/** Throws what `getExecutedCommands` throws. */
export function writesProtectedFile(command: string): boolean {
  const targets = getWriteTargets(command).filter(({ word }) => !/^(?:\d+|-|\/dev\/(?:null|stdout|stderr))$/.test(word));
  if (targets.length === 0) return false;
  const { directories, movedUnseen } = whereabouts(command);

  return targets.some(({ word, computed }) => {
    // A `..` can climb out of the temporary directory, whose place the text does not show.
    if (computed && TEMP_WORD.test(word) && !COMPUTED.test(word.replace(TEMP_WORD, '')) && !word.split('/').includes('..')) return false;
    const target = withHome(word);
    if ((computed && COMPUTED.test(target)) || target.startsWith('~')) return true;
    if (movedUnseen && !path.isAbsolute(target)) return true;
    return standsForProtected(target, directories);
  });
}

/**
 * Whether any word of the line, beside a program's own name, is the path of a protected file: an operand, the value after `=`, or a value attached
 * to a short option. For the rules of programs that can write a file they are given. Throws what
 * `getExecutedCommands` throws.
 */
export function namesProtectedPath(command: string): boolean {
  const { directories, movedUnseen } = whereabouts(command);
  if (movedUnseen) return true;
  return getExecutedCommandWords(command)
    .filter(([name]) => name !== 'cd' && name !== 'pushd')
    .flatMap(([, ...words]) => words.flatMap((word) => [word, word.slice(word.indexOf('=') + 1), ...(/^-[A-Za-z]/.test(word) ? [word.slice(2), word.slice(3)] : [])]))
    .some((word) => word !== '' && standsForProtected(word, directories));
}

const realPath = (file: string): string => {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
};

/** Whether `marvel/` in the line's directories is the engine's own, so `marvel/...` there is the engine's code. */
export function runsInEngineCheckout(command: string, marvelDir: string | null): boolean {
  if (marvelDir === null) return false;
  const { directories, movedUnseen } = whereabouts(command);
  // Only a line that opens with a plain `cd` has left the directory it starts in: one in a subshell or after `||` may not.
  const leavesFirst = directories.length > 1 && /^\s*cd\s+[^\s;&|()<>`$]+\s*(?:&&|;|\n)/.test(command);
  return !movedUnseen && directories.slice(leavesFirst ? 1 : 0).every((from) => realPath(path.join(from, 'marvel')) === realPath(marvelDir));
}
