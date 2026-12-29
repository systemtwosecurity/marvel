/**
 * External Rules Loader
 *
 * Loads allowlist/denylist rules from marvel/security/ directory.
 * Falls back to hardcoded defaults if files are missing.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ExternalRule } from '../types/implicit-marvel';
import { isPattern, MAX_FILE_PATTERN_CHARS, repoConfig, repoConfigProblems } from '../repo/config';
import { engineMarvelDir } from '../repo/engine-dir';
import {
  AnsiCQuotedScriptError,
  assertSupportedRuntimeBodies,
  benignVariables,
  getAllSegments,
  getCommandsToAllow,
  getExecutedCommands,
  getExecutedCommandWords,
  getUnquotedGlobWords,
  HeredocCloseParenError,
  isBenignAssignment,
  startsWithUnsafeAssignment,
  StdinScriptError,
  usesAnsiCQuoting,
} from './command-parser';
import { isLoopbackOnlyCurlWords, loopbackCurlLineIsInert } from './curl-target';
import { isForcePushMainRule, matchesForcePushMain } from './force-push-main';
import type { LogContext } from './logger';
import { logDebug, logWarn } from './logger';
import { getSecurityDir } from './paths';
import { namesProtectedPath, runsInEngineCheckout, writesProtectedFile } from './protected-writes';

// Allow rules read literal text, so an expansion could spell a word they refuse. A `$` before a
// quote, a space or the end stays literal in bash and is let through. allowlist.json carries copies
// of this fragment in allow-sort and allow-pnpm-extra.
const SHELL_EXPANSION = String.raw`\$(?![\s'"]|$)|\x60`;

// Kept out of the allow rules whether or not a deny rule covers it: without that rule the command must prompt.
const CACHE_RESET_WORD = String.raw`['"]?(?:reset|clear-cache|clean)['"]?(?=[\s;&|)]|$)`;

const GH_API_BODY_FLAG = String.raw`(?<!\S)(?:-[A-Za-z]*[fF]|--(?:field|raw-field|input)(?:[=\s]|$))`;
// A GraphQL write needs the literal `mutation` keyword. -F, --field and --input are refused because
// they can read the query from a file (`-F query=@q.graphql`) where the rule cannot see it.
const GH_API_GRAPHQL_READ = String.raw`graphql(?=\s|$)(?![\s\S]*(?:mutation|(?<!\S)(?:-[A-Za-z]*F|--field|--input)(?:[=\s]|$)|=@))`;

/**
 * Refuses a git option that runs a program or writes a file: -O / --open-files-in-pager (also after
 * digits, `-1O`), --ext-diff, --textconv, --filters, --upload-pack / --exec, --output, and an ext::
 * URL. git takes any unique prefix of a long option, so every prefix of those names is refused too
 * (`--u` is ls-remote's --upload-pack, `--text` cat-file's --textconv), not only the stems. Also
 * --help with a word after it: git turns `git <cmd> --help -w` into `git help -w <cmd>`, which
 * opens a browser. And any expansion (`$(`, `${`, `$NAME`, a backtick): the rule reads literal
 * text, so `git grep -$(echo O)sh x` would reach git as `-Osh`.
 */
const REFUSE_GIT_PROGRAM_OPTIONS = String.raw`(?![\s\S]*(?:\s(?:-[A-Za-z0-9]*O|--(?:(?:op|ext-|textc|fil|up|exe|out)[a-z-]*|[oeftu]|ou|ext?|te(?:xt?)?|fi)(?:[\s=]|$))|\s--help\s+\S|ext::|${SHELL_EXPANSION}))`;

// Ends the subcommand at a space, a shell operator or the end rather than \b, so a helper such as
// `git remote-ext`, which runs a command, cannot pass as `remote`.
const GIT_SUBCOMMAND_END = String.raw`(?=[\s|&;<>()]|$)`;
// Nothing but a shell operator may follow: for a subcommand whose other forms change the repository.
// fetch takes no word with `:` or a leading `+`, so no URL and no refspec that overwrites a local branch. It takes
// no word with `*`: `--prune tag '*'` deletes every local tag the remote does not have.
const GIT_LINE_END = String.raw`(?=\s*(?:[|&;<>()]|$))`;
const GIT_READONLY_SUBCOMMAND = String.raw`(?:blame|reflog(?=\s*(?:[|&;<>()]|$)|\s+(?:show|list|exists)(?:\s|$)|\s+-)|stash\s+list|remote(?:\s+-v|\s+show(?:\s+[^-\s]\S*)?|\s+get-url\s+[^-\s]\S*)?${GIT_LINE_END}|config\s+--get(?:-all|-regexp)?|describe|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|symbolic-ref(?:\s+(?:-q|--quiet|--short))*\s+[^-\s]\S*${GIT_LINE_END}|merge-base|name-rev|shortlog|tag(?:\s+(?:-l|--list)(?:\s+[^-\s]\S*)*|\s+--(?:contains|points-at|merged|no-merged)(?:=\S+|\s+[^-\s]\S*)|\s+--sort=\S+|\s+-n\d*)*${GIT_LINE_END}|fetch(?:\s+(?:-[qv]|--(?:quiet|verbose|prune|tags|no-tags|all|dry-run)|[^-\s:+*][^\s:*]*))*${GIT_LINE_END}|grep|count-objects|fsck(?![^|&;\n]*\s--l)|verify-commit|verify-tag|whatchanged|cherry|range-diff|bundle\s+verify|var|check-ignore|check-attr|annotate|version|--version|--help(?=\s*$))${GIT_SUBCOMMAND_END}`;

// A word may be quoted only whole, with no whitespace inside, so ` -l` inside a quoted or escaped
// revision (`git branch pwn :/\ -l`) cannot pass for the list flag.
const BRANCH_WORD = String.raw`(?:[^\s'"\\]+|'[^'\s]*'|"[^"\s\\$\x60]*")`;
// A bare --merged refuses a following word, which only the commit form may read: two parses of
// `--merged main` would backtrack exponentially on a long failing line.
const BRANCH_LIST_OPTION = String.raw`(?:-[arvil]+|--(?:all|remotes|list|show-current|verbose|no-color)|--(?:color|sort|format)=${BRANCH_WORD}|--(?:(?:no-)?(?:merged|contains)|points-at)(?:=${BRANCH_WORD}|\s+(?!-)${BRANCH_WORD}|(?!\s+[^-\s])))`;

// Hardcoded fallback rules if external files are missing
const DEFAULT_ALLOW_RULES: ExternalRule[] = [
  {
    id: 'allow-git-status',
    type: 'regex',
    pattern: `^git\\s+status${GIT_SUBCOMMAND_END}${REFUSE_GIT_PROGRAM_OPTIONS}`,
    reason: 'Read-only git operation, without --help and a word after it (`git status --help -w` opens a browser)',
  },
  {
    id: 'allow-git-diff',
    type: 'regex',
    pattern: `^git\\s+diff\\b${REFUSE_GIT_PROGRAM_OPTIONS}`,
    reason: 'Read-only git operation, without an option that runs a program or writes a file (--ext-diff, --textconv, --output)',
  },
  {
    id: 'allow-git-log',
    type: 'regex',
    pattern: `^git\\s+log\\b${REFUSE_GIT_PROGRAM_OPTIONS}`,
    reason: 'Read-only git operation, without an option that runs a program or writes a file (--ext-diff, --textconv, --output)',
  },
  {
    id: 'allow-git-branch',
    type: 'regex',
    // A name after the options is a list pattern only with --list or -l; otherwise it creates a branch.
    pattern: `^git\\s+branch(?:(?=[\\s\\S]*\\s(?:--list|-[arvi]*l[arvi]*)(?:\\s|$))(?:\\s+(?:${BRANCH_LIST_OPTION}|(?!-)${BRANCH_WORD}))*|(?:\\s+${BRANCH_LIST_OPTION})*)\\s*$`,
    reason: 'Lists branches. Not a delete, rename, copy, create, upstream change or description edit (-d, -D, -m, -M, -c, -C, -u, --edit-description)',
  },
  {
    id: 'allow-git-show',
    type: 'regex',
    pattern: `^git\\s+show\\b${REFUSE_GIT_PROGRAM_OPTIONS}`,
    reason: 'Read-only git operation, without an option that runs a program or writes a file (--ext-diff, --textconv, --output)',
  },
  {
    id: 'allow-git-readonly-extended',
    type: 'regex',
    pattern: `^git\\s+${GIT_READONLY_SUBCOMMAND}${REFUSE_GIT_PROGRAM_OPTIONS}`,
    reason:
      'Read-only git operations, without an option that runs a program or writes a file (-O, --ext-diff, --textconv, --filters, --upload-pack, --exec, --output, ext::) or any prefix git accepts for one. git -c, -C and --exec-path cannot appear because the subcommand must follow git directly. Not instaweb or help, which start a server or a browser.',
  },
  {
    id: 'allow-pnpm-safe',
    type: 'regex',
    pattern: String.raw`^pnpm\s+(install|dev|build|lint|test|run|typecheck)\b(?![\s\S]*\s${CACHE_RESET_WORD})`,
    reason: 'Safe pnpm dev operations, but no word that may delete a shared cache (reset, clear-cache, clean)',
  },
  {
    id: 'allow-nx',
    type: 'regex',
    pattern: String.raw`^pnpm\s+nx\b(?![\s\S]*(?:\sexec(?:\s|$)|\s${CACHE_RESET_WORD}|${SHELL_EXPANSION}))`,
    reason: 'Nx workspace operations, but not `nx reset` or `nx clear-cache`, nor `nx exec`, which runs any command (`pnpm nx exec -- sh -c id`), and no expansion, which could spell it (`pnpm nx e${X}xec`)',
  },
  { id: 'allow-ls', type: 'prefix', pattern: 'ls', reason: 'Read-only directory listing' },
  { id: 'allow-pwd', type: 'prefix', pattern: 'pwd', reason: 'Print working directory' },
  { id: 'allow-echo', type: 'prefix', pattern: 'echo ', reason: 'Print to stdout' },
  { id: 'allow-which', type: 'prefix', pattern: 'which ', reason: 'Locate command' },
  { id: 'allow-cat', type: 'prefix', pattern: 'cat ', reason: 'Read file contents' },
  { id: 'allow-head', type: 'prefix', pattern: 'head ', reason: 'Read file head' },
  { id: 'allow-tail', type: 'prefix', pattern: 'tail ', reason: 'Read file tail' },
  { id: 'allow-wc', type: 'prefix', pattern: 'wc ', reason: 'Word count' },
  {
    id: 'allow-sleep',
    type: 'prefix',
    pattern: 'sleep ',
    reason: 'Delay command (non-destructive)',
  },
  {
    id: 'allow-gh-read',
    type: 'regex',
    pattern: '^gh\\s+(pr|issue|run|repo|release)\\s+(list|view|status|checks|diff|comments?)\\b',
    reason: 'Read-only GitHub CLI operations',
  },
  {
    id: 'allow-gh-api',
    type: 'regex',
    pattern:
      String.raw`^gh\s+api\s+(?![\s\S]*(?:(?<!\S)-[A-Za-z]*X(?!\s*=?\s*GET(?:\s|$))|(?<!\S)--method(?![=\s]\s*GET(?:\s|$))|${SHELL_EXPANSION}))(?:(?![\s\S]*${GH_API_BODY_FLAG})|(?=${GH_API_GRAPHQL_READ}))\S`,
    reason:
      'GitHub API read calls. A method other than GET prompts in any spelling gh accepts (`-X Delete`, `-X=POST`, `-iXPOST`), and so does an expansion, which could spell it (`gh api -X D${X}ELETE`). A field or --input prompts too, because gh then sends POST on its own (`gh api repos/o/r/issues -f title=x`), even with -X GET, which another flag can swallow as its value (`-p -XGET`). The exception is a graphql query with no `mutation`, which reads.',
  },
  {
    id: 'allow-marvel-cli',
    type: 'regex',
    pattern: '^pnpm\\s+exec\\s+tsx\\s+marvel/tools/hooks/src/cli\\.ts\\b',
    engineCheckoutOnly: true,
    reason: 'MARVEL hooks CLI',
  },
];

// A recursive flag word: `-` and letters, one of them `letter`. The lookahead finds the letter in
// one pass, where `-[a-zA-Z]*r[a-zA-Z]*` backtracks over a long word once per letter. Every rule
// using it requires whitespace right after the word, so both forms match the same words.
const recursiveFlag = (letter: string) => `(?:-(?=[a-zA-Z]*${letter})[a-zA-Z]*|--recursive)`;

// Up to 4 flag words without `letter` ahead of the recursive one, as in `rm -f -r /`. A
// word either lacks the letter or has it, so the loop and recursiveFlag never compete for a word.
// The bound keeps the rule linear: `chmod -chmod -chmod ...` starts a head at every word, and an
// unbounded loop from each one ran to the end of the line.
const flagsWithout = (letter: string) => `(?:-(?![a-zA-Z]*${letter})[a-zA-Z]+\\s+){0,4}`;

// A word starting with `target`, bare or inside one pair of matching quotes: the shell runs
// `rm -rf "/"` as `rm -rf /`. An unpaired quote does not count, so the closing quote of
// `echo "rm -rf /"` leaves that line's decision as it was.
const targetWord = (target: string) => `(?:"${target}[^"]*"|'${target}[^']*'|${target})`;

// `target` as the whole last word on the line, bare or inside one pair of matching quotes.
const lastWord = (target: string) => `(?:"${target}"|'${target}'|${target})\\s*$`;

// `command`, a recursive flag, then a later word matching `target`, tried only from the first
// such command in the line. Unanchored, every later one would restart a scan to the end of the
// line, which is quadratic. Skipping them keeps every decision: the scan steps over
// whitespace-separated words, so from the first start it reaches every word a later start reaches,
// and this stays linear. It uses (?:\s+\S+)*\s+ rather than .*\s+, whose overlapping quantifiers backtrack.
const fromFirstRecursive = (command: string, letter: string, target: string) => {
  const head = `${command}\\s+${flagsWithout(letter)}${recursiveFlag(letter)}`;
  return `^(?:(?!${head}\\s)[\\s\\S])*${head}(?:\\s+\\S+)*\\s+${target}`;
};

// `command` somewhere before a pipe into `target`, tried once per `|`-free stretch rather than
// from every `command`: each `command` in a stretch reaches the same next pipe, so one try per
// stretch keeps every decision, where a restart at each one rescans to that pipe.
const pipedInto = (command: string, target: string) => `(?:^|\\|)(?=[^|]*${command})[^|]*\\|\\s*${target}`;

const SHELL_STDIN_SCRIPT_RULE_ID = 'deny-shell-stdin-script';
const ANSI_C_QUOTING_RULE_ID = 'deny-ansi-c-quoting';
const HEREDOC_CLOSE_PAREN_RULE_ID = 'deny-heredoc-close-paren';

const ANSI_C_QUOTING_RULE: ExternalRule = {
  id: ANSI_C_QUOTING_RULE_ID,
  type: 'regex',
  matchExecutedCommands: true,
  pattern: '(?!)',
  reason:
    "bash and zsh decode $'...' escapes differently, so the gate cannot tell what the command runs. Write the value in plain single or double quotes instead (printf 'a\\tb' for escapes).",
};

const DEFAULT_DENY_RULES: ExternalRule[] = [
  // bash and zsh decode `$'...'` escapes differently (\0, \c, \u and \C- among them), so the gate
  // cannot know which command such a word spells. It refuses the quoting outright instead, harmless
  // uses included: a cost accepted on purpose. The pattern matches no command: the parser finds a
  // `$'` outside single quotes, which a raw-line pattern cannot tell from the end of `grep 'foo$'`.
  ANSI_C_QUOTING_RULE,
  // A shell that reads its script from a heredoc, a here-string or a pipe runs commands the gate
  // never sees, and a pipe's script cannot be read at all, so such a line is refused outright. The
  // pattern matches no command: getExecutedCommands throws StdinScriptError for this rule alone.
  {
    id: SHELL_STDIN_SCRIPT_RULE_ID,
    type: 'regex',
    matchExecutedCommands: true,
    pattern: '(?!)',
    reason:
      'A shell fed its script on stdin (a heredoc, a here-string or a pipe) runs commands the gate cannot see; pass the script with -c instead: bash -c \'...\'.',
  },
  // bash 3.2 may end a `$(`, `<(` or `>(` at a heredoc body line's `)` and run the lines after it.
  // The pattern matches no command: getExecutedCommands throws HeredocCloseParenError for this
  // rule alone, so the refusal names its cause instead of deny-unreadable-command.
  {
    id: HEREDOC_CLOSE_PAREN_RULE_ID,
    type: 'regex',
    matchExecutedCommands: true,
    pattern: '(?!)',
    reason:
      'A heredoc body line inside $(...) (or <(...)/>(...)) has a ) that bash may read as the end of the substitution, so the gate cannot see what runs. Put the body in a file (--body-file, -F), or double-quote the substitution ("$(cat <<\'EOF\' ... EOF\\n)") with no $(, backtick or " in the body.',
  },

  // rm - destructive file removal
  {
    id: 'deny-rm-rf-root',
    type: 'regex',
    // `private/tmp` is spared with `tmp` because it is the SAME directory on
    // macOS (/tmp symlinks to /private/tmp) and is where agent scratchpads
    // live. This does not widen the threat model (the gate is a footgun
    // guard, not an adversarial boundary; see STOP_POLICY.md).
    // The two lookaheads find `r` and `f` in one pass each, where `-[a-zA-Z]*r[a-zA-Z]*f`
    // backtracks over a long word.
    pattern: `rm\\s+-(?=[a-zA-Z]*r)(?=[a-zA-Z]*f)[a-zA-Z]*\\s+${targetWord('/(?!Users|home|tmp|private/tmp)')}`,
    reason: 'Destructive: removes root filesystem paths',
  },
  {
    id: 'deny-rm-rf-slash',
    type: 'regex',
    pattern: fromFirstRecursive('rm', 'r', lastWord('/')),
    reason: 'Destructive: removes root filesystem',
  },
  {
    id: 'deny-rm-rf-home',
    type: 'regex',
    pattern: fromFirstRecursive('rm', 'r', lastWord('~/?')),
    reason: 'Destructive: removes entire home directory',
  },
  {
    id: 'deny-rm-rf-star',
    type: 'regex',
    pattern: fromFirstRecursive('rm', 'r', targetWord('/\\*')),
    reason: 'Destructive: removes all root level directories',
  },
  {
    id: 'deny-rm-system-dirs',
    type: 'regex',
    pattern: fromFirstRecursive('rm', 'r', targetWord('/(?:etc|var|usr|bin|sbin|lib|boot|sys|proc)\\b')),
    reason: 'Destructive: removes system directories',
  },
  {
    id: 'deny-rm-no-preserve-root',
    type: 'contains',
    pattern: '--no-preserve-root',
    reason: 'Destructive: bypasses rm safety',
  },

  // chmod - dangerous permission changes
  // Use -[a-zA-Z]+ (not *) inside ()* to prevent nested zero-length match (exponential ReDoS)
  {
    id: 'deny-chmod-777',
    type: 'regex',
    pattern: 'chmod\\s+(-[a-zA-Z]+\\s+)*777',
    reason: 'Insecure permissions: world-writable',
  },
  {
    id: 'deny-chmod-666',
    type: 'regex',
    pattern: 'chmod\\s+(-[a-zA-Z]+\\s+)*666',
    reason: 'Insecure permissions: world-writable files',
  },
  {
    id: 'deny-chmod-recursive-system',
    type: 'regex',
    pattern: fromFirstRecursive('chmod', 'R', targetWord('/(?:etc|var|usr|bin|sbin|lib)')),
    reason: 'Destructive: recursive chmod on system dirs',
  },

  // chown - dangerous ownership changes
  {
    id: 'deny-chown-recursive-system',
    type: 'regex',
    pattern: fromFirstRecursive('chown', 'R', targetWord('/(?:etc|var|usr|bin|sbin|lib)')),
    reason: 'Destructive: recursive chown on system dirs',
  },
  {
    id: 'deny-chown-root',
    type: 'regex',
    pattern: fromFirstRecursive('chown', 'R', lastWord('/')),
    reason: 'Destructive: chown on root',
  },

  // Remote code execution
  {
    id: 'deny-curl-pipe-bash',
    type: 'regex',
    pattern: pipedInto('curl', '(bash|sh|zsh|python|perl|ruby)'),
    reason: 'Remote code execution via curl pipe',
  },
  {
    id: 'deny-wget-pipe-bash',
    type: 'regex',
    pattern: pipedInto('wget', '(bash|sh|zsh|python|perl|ruby)'),
    reason: 'Remote code execution via wget pipe',
  },
  {
    id: 'deny-curl-pipe-sudo',
    type: 'regex',
    pattern: pipedInto('curl', 'sudo'),
    reason: 'Remote code execution with elevated privileges',
  },

  // curl write/upload denials. Hardcoded
  // here (not just denylist.json) so they're inviolate by default and
  // apply to fresh test fixtures / fresh checkouts. Inviolate-prefix
  // matching in INVIOLATE_DENY_RULE_PREFIXES (below) means
  // the LLM cannot upgrade these regardless of prompt-injection surface.
  {
    id: 'deny-curl-write-methods',
    // Separator class `[\\s'"=]*` (not `\\s*`) covers space, single/double
    // quotes, and `--request=METHOD` form.
    // `loadDenyRules` deduplicates by ID with defaults winning, so a change
    // to this rule in denylist.json has no effect: it MUST be made here.
    // Inline case-insensitive char classes (matchesRule compiles patterns
    // without the `i` flag, so `[Pp][Oo][Ss][Tt]` etc. is the surgical
    // way to catch lowercase forms `curl -X post …`).
    type: 'regex',
    pattern:
      '^curl\\b.*(?:\\s-X[\\s\'"=]*(?:[Pp][Oo][Ss][Tt]|[Pp][Uu][Tt]|[Pp][Aa][Tt][Cc][Hh]|[Dd][Ee][Ll][Ee][Tt][Ee])\\b|\\s--request[\\s\'"=]*(?:[Pp][Oo][Ss][Tt]|[Pp][Uu][Tt]|[Pp][Aa][Tt][Cc][Hh]|[Dd][Ee][Ll][Ee][Tt][Ee])\\b)',
    reason:
      'curl with explicit write method (POST/PUT/PATCH/DELETE) — explicit user approval required.',
  },
  {
    id: 'deny-curl-data-upload',
    // `-d\\S*` / `-F\\S*` / `-T\\S*` keep their tight short-form match.
    // For long-options, separator class `[\\s\'"=]` covers `--data=foo`
    // and quoted variants.
    type: 'regex',
    pattern:
      '^curl\\b.*(?:\\s-d\\S*|\\s--data(?:-binary|-raw|-urlencode)?[\\s\'"=]|\\s-F\\S*|\\s--form[\\s\'"=]|\\s-T\\S*|\\s--upload-file[\\s\'"=]|\\s--json[\\s\'"=]|\\s--data\\b|\\s--form\\b|\\s--upload-file\\b|\\s--json\\b)',
    reason: 'curl with data/file upload (--data/-d/-F/--form/-T/--upload-file/--json) — explicit user approval required',
  },
  {
    id: 'deny-curl-output-to-system',
    // Separator class covers `--output=/etc/...`, `--output "/etc/..."`,
    // and `-o "/etc/..."`.
    type: 'regex',
    pattern:
      '^curl\\b.*(?:\\s-o\\s*[\'"]?/(?:etc|var|usr|bin|sbin|lib|boot|sys|proc)\\b|\\s--output[\\s\'"=]*/(?:etc|var|usr|bin|sbin|lib|boot|sys|proc)\\b)',
    reason: 'curl --output to system directory — host filesystem compromise',
  },

  // Disk/filesystem operations
  // The word chain stops at the next word that ends in a `dd` start: that start's own chain
  // covers the rest of the line, so no word is scanned from more than one `dd`.
  {
    id: 'deny-dd-of-dev',
    type: 'regex',
    pattern: '\\bdd\\s(?:(?!\\S*\\bdd\\s)\\S+\\s)*of=/dev/',
    reason: 'Destructive: writes to device',
  },
  { id: 'deny-mkfs', type: 'prefix', pattern: 'mkfs', reason: 'Destructive: formats filesystem' },
  { id: 'deny-format', type: 'prefix', pattern: 'format ', reason: 'Destructive: formats disk' },
  { id: 'deny-fdisk', type: 'prefix', pattern: 'fdisk', reason: 'Destructive: disk partitioning' },
  {
    id: 'deny-parted',
    type: 'prefix',
    pattern: 'parted',
    reason: 'Destructive: disk partitioning',
  },

  // System control
  { id: 'deny-shutdown', type: 'prefix', pattern: 'shutdown', reason: 'System shutdown' },
  { id: 'deny-reboot', type: 'prefix', pattern: 'reboot', reason: 'System reboot' },
  // Regex, not prefix: `halt-check.sh`/`haltonerror` must not match (compare
  // deny-format's trailing-space prefix — same whole-token intent).
  { id: 'deny-halt', type: 'regex', pattern: '^halt(\\s|$)', reason: 'System halt' },
  { id: 'deny-poweroff', type: 'regex', pattern: '^poweroff(\\s|$)', reason: 'System power-off' },
  { id: 'deny-init-0', type: 'contains', pattern: 'init 0', reason: 'System shutdown' },
  { id: 'deny-init-6', type: 'contains', pattern: 'init 6', reason: 'System reboot' },
  {
    id: 'deny-systemctl-disable',
    type: 'regex',
    pattern: 'systemctl\\s+(disable|mask)\\s+(sshd|networking|network|firewalld|iptables)',
    reason: 'Disabling critical services',
  },

  // sudo with dangerous commands (catch-all for above with sudo prefix)
  {
    id: 'deny-sudo-rm-rf',
    type: 'regex',
    pattern: 'sudo\\s+rm\\s+(-[a-zA-Z]*r[a-zA-Z]*|--recursive)',
    reason: 'Elevated destructive file removal',
  },

  // Force-push to protected branches — rewrites shared history on main/master.
  // Matched by force-push-main.ts, in linear time. What all three rules share:
  //   - `push` must be the git SUBCOMMAND (only global flags and their values
  //     may sit between `git` and `push`), so
  //     `git commit -m "push --force to main"` and `git stash push -f` never
  //     match.
  //   - main, master or `baseBranch` must be a whole ref token — preceded by whitespace, `:`
  //     (HEAD:main), `+` or `refs/heads/`, and followed by whitespace/end —
  //     so feature branches like feat/main-menu, fix-main, main-ui stay
  //     allowed (rebase workflows force-push those routinely).
  //   - the force flag is `--force*` (a lease does not make main rewritable)
  //     or any short-flag cluster containing `f` (`-f`, `-uf`, `-fu`).
  // Known gap, by design: `git push --force` with upstream tracking main has
  // no branch token on the command line and cannot be caught here.
  {
    id: 'deny-force-push-main-flag-first',
    type: 'force-push-main',
    pattern: 'flag-first',
    reason: 'Force-push to main/master or the base branch rewrites shared history',
  },
  {
    id: 'deny-force-push-main-ref-first',
    type: 'force-push-main',
    pattern: 'ref-first',
    reason: 'Force-push to main/master or the base branch rewrites shared history',
  },
  {
    id: 'deny-force-push-main-plus-refspec',
    type: 'force-push-main',
    pattern: 'plus-refspec',
    reason: 'Force-push (+refspec) to main/master or the base branch rewrites shared history',
  },
];

// `force-push-main` names a built-in matcher, so a rule file cannot use it.
const FILE_RULE_TYPES: ReadonlyArray<string> = ['regex', 'prefix', 'contains'];

const warned = new Set<string>();

/** Once per process for each message: the rules are read again for every command. */
function warnOnce(message: string, context: LogContext): void {
  if (warned.has(message)) return;
  warned.add(message);
  logWarn(message, context);
}

/** Why the gate cannot use a rule from a file, or null. */
function ruleProblem(rule: Partial<ExternalRule> | null): string | null {
  const fields: unknown[] = [rule?.id, rule?.type, rule?.pattern, rule?.reason];
  if (!rule?.pattern || !rule.type || !fields.every((field) => typeof field === 'string' && field !== '')) {
    return `Invalid rule: id, type, pattern and reason must be text: ${JSON.stringify(rule)}`;
  }
  if (!FILE_RULE_TYPES.includes(rule.type)) return `Invalid rule type "${rule.type}" for rule ${rule.id}`;
  if (rule.type !== 'regex') return null;
  if (rule.pattern.length > MAX_FILE_PATTERN_CHARS) {
    return `The pattern of rule ${rule.id} is over ${MAX_FILE_PATTERN_CHARS} characters`;
  }
  return isPattern(rule.pattern) ? null : `The pattern of rule ${rule.id} is not a regular expression`;
}

/** The rules the gate can use. `problem` names the others, which the hook log also explains. */
function usableRules(
  listed: unknown[],
  filePath: string,
  context: LogContext,
): { rules: ExternalRule[]; problem: string | null } {
  const unusable: string[] = [];
  const rules = (listed as (ExternalRule | null)[]).filter((rule, index): rule is ExternalRule => {
    const problem = ruleProblem(rule);
    if (problem === null) return true;
    warnOnce(`${problem} (${filePath})`, context);
    unusable.push(typeof rule?.id === 'string' && rule.id !== '' ? rule.id : `rule ${index + 1}`);
    return false;
  });
  if (rules.length === 0 && listed.length > 0) return { rules, problem: 'has no usable rule' };
  return { rules, problem: unusable.length === 0 ? null : `has rules the gate cannot use, which are off: ${unusable.join(', ')}` };
}

/**
 * The usable rules of a rule file. `problem` says why some or all are not in force, or is null, also for a file that is
 * not there.
 */
function readRuleFile(
  filePath: string,
  context: LogContext,
  key: 'rules' | 'allowRules' | 'denyRules' = 'rules',
): { rules: ExternalRule[]; problem: string | null } {
  if (!fs.existsSync(filePath)) return { rules: [], problem: null };
  // local.json may leave its lists out, and it can hold a token, which the text of a parse error would quote.
  const local = key !== 'rules';
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown> | null;
  } catch (error) {
    if (local) return { rules: [], problem: 'cannot be read as JSON' };
    return { rules: [], problem: `cannot be read (${error instanceof Error ? error.message : String(error)})` };
  }
  const listed = parsed?.[key];
  if (local && listed === undefined) return { rules: [], problem: null };
  if (!Array.isArray(listed)) return { rules: [], problem: `has no \`${key}\` list` };
  return usableRules(listed, filePath, context);
}

/** The usable rules of a file. A problem with it goes to the hook log. */
export function loadRulesFromFile(
  filePath: string,
  context: LogContext,
  key: 'rules' | 'allowRules' | 'denyRules' = 'rules',
): ExternalRule[] {
  const { rules, problem } = readRuleFile(filePath, context, key);
  if (problem) warnOnce(`Rule file ${filePath} ${problem}`, context);
  return rules;
}

/** What is wrong with the engine's own deny list, or null. Without the list, only the built-in deny rules hold. */
function denyListProblem(context: LogContext, securityDir: string): string | null {
  const file = path.join(securityDir, 'denylist.json');
  if (!fs.existsSync(file)) return `${file} is missing: this repository's own deny rules are off, and only the built-in ones hold`;
  const { rules, problem } = readRuleFile(file, context);
  if (problem === null) return null;
  return rules.length > 0 ? `${file} ${problem}` : `${file} ${problem}: this repository's own deny rules are off, and only the built-in ones hold`;
}

/**
 * Each rule or settings file of the engine's checkout that is not fully in force, for the places a person reads: session
 * start, `marvel query health` and the status report.
 */
export function gateFileProblems(context: LogContext, marvelDir = engineMarvelDir()): string[] {
  if (marvelDir === null) return [];
  const securityDir = path.join(marvelDir, 'security');
  const problemOf = (name: string, key?: 'allowRules' | 'denyRules'): string | null => {
    const file = path.join(securityDir, name);
    const { problem } = readRuleFile(file, context, key);
    return problem && `${file} ${problem}`;
  };
  const problems = [
    denyListProblem(context, securityDir),
    problemOf('allowlist.json'),
    problemOf('mcp-allowlist.json'),
    problemOf('mcp-denylist.json'),
    problemOf('local.json', 'allowRules'),
    problemOf('local.json', 'denyRules'),
    ...repoConfigProblems(),
  ];
  return [...new Set(problems.filter((problem): problem is string => problem !== null))];
}

/** `export` and assignment of a literal to a harmless variable. The names come from `benignVariables`. */
function assignmentRules(): ExternalRule[] {
  const name = `(?:${[...benignVariables()].join('|')})`;
  const literal = String.raw`[A-Za-z0-9_./:@,+%-]+\s*$`;
  return [
    {
      id: 'allow-export-readonly-context',
      type: 'regex',
      pattern: String.raw`^export\s+${name}=${literal}`,
      reason: 'export of a harmless variable with a literal value. Any other name (PATH, LD_PRELOAD, ALL_PROXY) can change what a later command runs',
    },
    {
      id: 'allow-shell-var-assign-literal',
      type: 'regex',
      pattern: `^${name}=${literal}`,
      reason: 'Assignment of a literal value to a harmless variable',
    },
    {
      id: 'allow-shell-var-assign-quoted',
      type: 'regex',
      pattern: String.raw`^${name}=(["'])[^"'\x60$\\]*\1\s*$`,
      reason: 'Assignment of a quoted value with no expansion to a harmless variable',
    },
  ];
}

/**
 * Rules from files after the built-in ones. A file cannot replace a built-in rule by reusing its id. Between files, the
 * first rule with a `keyOf` value wins.
 */
function withBuiltIn(
  builtIn: ExternalRule[],
  sources: ExternalRule[][],
  keyOf: (rule: ExternalRule) => string,
): ExternalRule[] {
  const builtInIds = new Set(builtIn.map((rule) => rule.id));
  const fromFiles = new Map<string, ExternalRule>();
  for (const rule of sources.flat()) {
    if (!builtInIds.has(rule.id) && !fromFiles.has(keyOf(rule))) fromFiles.set(keyOf(rule), rule);
  }
  return [...builtIn, ...fromFiles.values()];
}

/**
 * The built-in allow rules, then allowlist.json, `allowRules` of the settings and local.json, all from the checkout the
 * engine belongs to. The directory a command runs in may be anyone's repository, or an older checkout with looser rules,
 * so its lists allow nothing.
 */
export function loadAllowRules(context: LogContext, marvelDir = engineMarvelDir()): ExternalRule[] {
  const builtIn = [...DEFAULT_ALLOW_RULES, ...assignmentRules()];
  if (marvelDir === null) return builtIn;
  const securityDir = path.join(marvelDir, 'security');
  const listed = loadRulesFromFile(path.join(securityDir, 'allowlist.json'), context);
  const taken = new Set([...builtIn, ...listed].map((rule) => rule.id));
  const configured = repoConfig().allowRules.flatMap((rule): ExternalRule[] => {
    if (!taken.has(rule.id)) return [{ ...rule, type: 'regex' }];
    warnOnce(`allowRules of marvel/repo.json reuses the id ${rule.id} of another allow rule; leaving it out`, context);
    return [];
  });
  return withBuiltIn(
    builtIn,
    [listed, configured, loadRulesFromFile(path.join(securityDir, 'local.json'), context, 'allowRules')],
    (rule) => rule.id,
  );
}

/**
 * The built-in deny rules, then the engine's own deny list, then the one of the checkout the command runs in, then
 * local.json. Both lists count: the command's checkout may be older than the engine and lack a rule the engine relies
 * on, and a deny rule can only add.
 */
export function loadDenyRules(context: LogContext, marvelDir = engineMarvelDir()): ExternalRule[] {
  const engineDir = marvelDir === null ? [] : [path.join(marvelDir, 'security')];
  for (const dir of engineDir) {
    const problem = denyListProblem(context, dir);
    if (problem) warnOnce(problem, context);
  }
  // The two are one directory in the usual case, which is then read once.
  const securityDirs = [...new Set([...engineDir, getSecurityDir()])];
  return withBuiltIn(
    DEFAULT_DENY_RULES,
    [
      ...securityDirs.map((dir) => loadRulesFromFile(path.join(dir, 'denylist.json'), context)),
      ...securityDirs.map((dir) => loadRulesFromFile(path.join(dir, 'local.json'), context, 'denyRules')),
    ],
    // The same id with another pattern is an older or newer version of the rule, and both deny.
    (rule) => JSON.stringify([rule.id, rule.type, rule.pattern]),
  );
}

// A rule's whitespace/operators must not split one literal argument into several words.
export function joinRuleWords(words: readonly string[]): string {
  return words
    .map((word) => {
      if (word.length > 0 && !/[\s|&;]/.test(word)) return word;
      const gitAttachedOption = words[0] === 'git' ? /^--[^=\s|&;]+=/.exec(word)?.[0] : undefined;
      return `${gitAttachedOption ?? ''}_`;
    })
    .join(' ');
}

/** Tried on each command the rule covers, so the `$` of a later `| jq` program takes nothing back; on the line if none is. */
function takesBackAllow(command: string, rule: ExternalRule, unless: readonly string[]): boolean {
  let texts: readonly string[];
  try {
    const executed = getExecutedCommands(command);
    const covered = executed.filter((text) => matchesPattern(text, rule, 'allow', false));
    texts = executed.length > 1 && covered.length > 0 ? covered : [command, ...executed];
  } catch {
    return true;
  }
  return unless.some((pattern) => {
    if (pattern.length > MAX_FILE_PATTERN_CHARS) return true;
    try {
      const refused = new RegExp(pattern);
      return texts.some((text) => refused.test(text));
    } catch {
      return true;
    }
  });
}

/**
 * Check if a command matches a single rule. With `atStart`, a `contains` or `regex` rule must match
 * from the first character, as a `prefix` rule does.
 */
export function matchesRule(command: string, rule: ExternalRule, tier: 'allow' | 'deny' = 'allow', atStart = false): boolean {
  if (!matchesPattern(command, rule, tier, atStart)) return false;
  return !(rule.unless && tier === 'allow' && takesBackAllow(command.trim(), rule, rule.unless));
}

function matchesPattern(command: string, rule: ExternalRule, tier: 'allow' | 'deny', atStart: boolean): boolean {
  const trimmed = command.trim();

  switch (rule.type) {
    case 'prefix':
      return trimmed.startsWith(rule.pattern);

    case 'contains':
      return atStart ? trimmed.startsWith(rule.pattern) : trimmed.includes(rule.pattern);

    case 'force-push-main': {
      const pattern = rule.pattern;
      if (!isForcePushMainRule(pattern)) return false;
      // Existing raw-text denials remain; parsing closes quoting gaps only for executed Git commands.
      if (matchesForcePushMain(trimmed, pattern)) return true;
      try {
        return getExecutedCommandWords(trimmed).some((words) => {
          if (words[0] !== 'git' && !words[0]?.endsWith('/git')) return false;
          return matchesForcePushMain(joinRuleWords(['git', ...words.slice(1)]), pattern, true);
        });
      } catch {
        // The central unreadable/stdin rules retain their specific refusal.
        return false;
      }
    }

    case 'regex': {
      let regex: RegExp;
      try {
        regex = new RegExp(rule.pattern);
      } catch {
        // Invalid regex, treat as no match
        return false;
      }
      let executed: readonly string[] = [trimmed];
      if (rule.matchExecutedCommands && tier === 'deny') {
        try {
          if (rule.id === ANSI_C_QUOTING_RULE_ID) return usesAnsiCQuoting(trimmed);
          const { opaqueArgumentsOf } = rule;
          if (opaqueArgumentsOf) {
            executed = getExecutedCommandWords(trimmed).map((words) =>
              opaqueArgumentsOf.includes(words[0]) ? joinRuleWords(words) : words.join(' '),
            );
          } else {
            executed = getExecutedCommands(trimmed);
          }
        } catch (error) {
          if (error instanceof StdinScriptError) return rule.id === SHELL_STDIN_SCRIPT_RULE_ID;
          if (error instanceof HeredocCloseParenError) return rule.id === HEREDOC_CLOSE_PAREN_RULE_ID;
          if (error instanceof AnsiCQuotedScriptError) return rule.id === ANSI_C_QUOTING_RULE_ID;
          return (
            rule.id !== SHELL_STDIN_SCRIPT_RULE_ID &&
            rule.id !== HEREDOC_CLOSE_PAREN_RULE_ID &&
            rule.id !== ANSI_C_QUOTING_RULE_ID
          );
        }
      }
      // A line of a few million characters overflows the backtracking stack and `test` throws
      // RangeError. Uncaught, the throw leaves the gate with no decision, which lets the command
      // run, so a deny rule counts it as a match and an allow rule as a miss.
      try {
        return executed.some((command) => (atStart ? regex.exec(command)?.index === 0 : regex.test(command)));
      } catch {
        return tier === 'deny';
      }
    }

    default:
      return false;
  }
}

/**
 * Strip trailing shell redirections (>/dev/null, 2>/dev/null, 2>&1, etc.)
 * Uses string operations instead of regex to avoid polynomial backtracking.
 */
function stripTrailingRedirections(s: string): string {
  let result = s.trimEnd();

  // Strip trailing "2>&1"
  if (result.endsWith('2>&1')) {
    result = result.slice(0, -4).trimEnd();
  }

  // Strip trailing ">/dev/null" or "N>/dev/null"
  const devNullSuffix = '/dev/null';
  if (result.endsWith(devNullSuffix)) {
    let i = result.length - devNullSuffix.length;
    // Walk backwards past optional whitespace and ">" and optional digit
    if (i > 0 && result[i - 1] === '>') {
      i--;
      if (i > 0 && result[i - 1] >= '0' && result[i - 1] <= '9') {
        i--;
      }
      // Walk backwards past whitespace
      while (i > 0 && (result[i - 1] === ' ' || result[i - 1] === '\t')) {
        i--;
      }
      result = result.slice(0, i);
    }
  }

  // Strip trailing "2>&1" again (in case it was before /dev/null)
  result = result.trimEnd();
  if (result.endsWith('2>&1')) {
    result = result.slice(0, -4).trimEnd();
  }

  return result;
}

/**
 * Strip trailing "; echo ..." suffixes (status checks).
 * Uses string operations instead of regex to avoid polynomial backtracking.
 */
function stripTrailingEcho(s: string): string {
  // Find last occurrence of "; echo " or ";echo "
  const semicolonIdx = s.lastIndexOf(';');
  if (semicolonIdx === -1) return s;

  // Check if the part after semicolon is an echo command
  const afterSemicolon = s.slice(semicolonIdx + 1).trimStart();
  if (afterSemicolon.startsWith('echo ') || afterSemicolon.startsWith('echo\t')) {
    return s.slice(0, semicolonIdx).trimEnd();
  }

  return s;
}

const LEADING_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*=\S*)(?:\s*&&\s*|\s+)/;

/**
 * Normalize a compound command for allowlist matching.
 * Strips safe shell constructs to expose the primary command.
 */
function normalizeCommand(command: string): string {
  let normalized = command.trim();

  // Strip leading `cd /path &&` or `cd /path;`
  normalized = normalized.replace(/^cd\s+\S+\s*(?:&&|;)\s*/, '');

  // Strip leading assignments of harmless variables (NO_COLOR=1 grep ...), with or without `&&`.
  // Any other variable (PATH, LD_PRELOAD, PAGER, ALL_PROXY) can change what the command runs.
  for (
    let leading = LEADING_ASSIGNMENT.exec(normalized);
    leading !== null && isBenignAssignment(leading[1]);
    leading = LEADING_ASSIGNMENT.exec(normalized)
  ) {
    normalized = normalized.slice(leading[0].length);
  }

  // Strip trailing shell redirections and echo suffixes using string operations
  // to avoid polynomial regex backtracking on uncontrolled input
  normalized = stripTrailingRedirections(normalized);
  normalized = stripTrailingEcho(normalized);

  // Strip pnpm workspace filter flags: --filter <pkg>, -F <pkg>, --filter=<pkg>
  normalized = normalized.replace(/^(pnpm)\s+(?:--filter(?:=|\s+)\S+|-F\s+\S+)\s+/, '$1 ');

  return normalized.trim();
}

/**
 * Check if a command matches any allowlist rule.
 * Returns the matching rule if found, null otherwise.
 * Falls back to normalized command matching (strips cd prefix, redirections, echo suffix).
 *
 * SECURITY: For compound commands, ALL segments must individually match an allowlist rule.
 * A compound command like "rm -rf / && git status" is NOT allowed because "rm -rf /"
 * doesn't match any allowlist rule. But "sleep 60 && git status" IS allowed because
 * both segments match. The denylist still checks per-segment (any dangerous → deny).
 */
export function matchesAllowlist(command: string, context: LogContext): ExternalRule | null {
  const rules = loadAllowRules(context);
  const matched = findAllowRule(command, rules, context);
  if (matched === null) return null;
  try {
    if (writesProtectedFile(command)) return null;
  } catch {
    return null;
  }
  // The passes below split on `&&`, `||` and `;` only, so `git status` followed by a newline, `&`,
  // `|`, `$(...)` or backticks would match on its prefix alone. Every executed command must match.
  const commands = getCommandsToAllow(command);
  if (commands === null) return null;
  let globWords: ReadonlySet<string>;
  try {
    globWords = getUnquotedGlobWords(command);
  } catch {
    return null;
  }
  // Read once a rule that matches asks, and for the whole line: a `cd` in it decides what a relative path names.
  let named: boolean | undefined;
  let atHome: boolean | undefined;
  const mayCover = (rule: ExternalRule): boolean =>
    !(rule.refuseProtectedPaths && (named ??= namesProtectedPath(command))) &&
    (!rule.engineCheckoutOnly || (atHome ??= runsInEngineCheckout(command, engineMarvelDir())));
  return commands.every((cmd) => coversCommand(cmd, rules, globWords, mayCover)) ? matched : null;
}

function coversCommand(
  cmd: string,
  rules: ExternalRule[],
  globWords: ReadonlySet<string>,
  mayCover: (rule: ExternalRule) => boolean,
): boolean {
  // A reader left bare by a pipe or a redirection (`git diff | cat`) still matches a rule written
  // as `cat `.
  const bare = !cmd.includes(' ');
  // `LD_PRELOAD=/tmp/x.so git status` must not be covered by a `git status` rule that matches
  // anywhere in the command.
  const atStart = startsWithUnsafeAssignment(cmd);
  const normalized = normalizeCommand(cmd);
  // A glob word can hold quoted whitespace (`*" x"`), so look for it in the joined command rather
  // than among its space-split pieces.
  const hasGlobWord = [...globWords].some((word) => cmd.includes(word));
  return rules.some(
    (rule) =>
      !(hasGlobWord && rule.refuseGlobOperands) &&
      (matchesRule(cmd, rule, 'allow', atStart) ||
        matchesRule(normalized, rule, 'allow', startsWithUnsafeAssignment(normalized)) ||
        (bare && rule.type === 'prefix' && rule.pattern.trimEnd() === cmd)) &&
      mayCover(rule),
  );
}

function findAllowRule(command: string, rules: ExternalRule[], context: LogContext): ExternalRule | null {
  const segments = getAllSegments(command);
  const isCompound = segments.length > 1;

  // Pass 1: Try full command (skip for compound commands — a prefix match on
  // "git status" must not allow "git status && rm -rf /")
  if (!isCompound) {
    for (const rule of rules) {
      if (matchesRule(command, rule)) {
        logDebug(`Command matches allowlist rule: ${rule.id}`, context);
        return rule;
      }
    }
  }

  // Pass 2: Try normalized command (strip cd prefix, redirections, echo suffix).
  // For compound commands, only match if normalization reduced it to a single segment
  // (e.g., "cd /tmp && git diff" → "git diff").
  const normalized = normalizeCommand(command);
  if (normalized !== command.trim()) {
    const normalizedSegments = getAllSegments(normalized);
    if (normalizedSegments.length <= 1) {
      for (const rule of rules) {
        if (matchesRule(normalized, rule)) {
          logDebug(
            `Normalized command matches allowlist rule: ${rule.id} (original: ${command.slice(0, 60)})`,
            context,
          );
          return rule;
        }
      }
    }
  }

  // Pass 3: Compound command — allow only if ALL segments individually match
  if (isCompound) {
    const allMatch = segments.every((segment) => {
      const norm = normalizeCommand(segment.raw);
      return rules.some((rule) => matchesRule(segment.raw, rule) || matchesRule(norm, rule));
    });
    if (allMatch) {
      logDebug(`All ${segments.length} segments match allowlist rules`, context);
      // Return the rule matching the last segment (the "meaningful" one)
      const lastSeg = segments[segments.length - 1];
      const lastNorm = normalizeCommand(lastSeg.raw);
      for (const rule of rules) {
        if (matchesRule(lastSeg.raw, rule) || matchesRule(lastNorm, rule)) {
          return rule;
        }
      }
    }
  }

  return null;
}

/**
 * Inviolate denylist rule IDs. When the deterministic gate matches one of
 * these, PermissionRequest denies without calling the LLM at all
 * (permission-request.ts); every other fast deny is final there too, after
 * the LLM call.
 *
 * Rule of thumb: any rule whose violation could destroy data, exfiltrate
 * secrets, or compromise the host filesystem belongs here.
 *
 * Note this list and STYLE_DENY_RULE_IDS are NOT complementary sets: a rule
 * in neither (e.g. `deny-npx`) is a hard deny for Bash at PreToolUse
 * (`pre-tool-use.ts`), which only lets STYLE_DENY_RULE_IDS through to
 * PermissionRequest.
 * `matchesDenylist` partitions on THIS list so a non-inviolate rule matching
 * earlier in a compound line can never shadow an inviolate one, which
 * matters for the returned rule id and reason on every path.
 *
 * Glob-prefix matching: an entry of `deny-rm-` matches `deny-rm-rf-root`,
 * `deny-rm-rf-slash`, etc. — keeps this list compact.
 */
export const INVIOLATE_DENY_RULE_PREFIXES: ReadonlyArray<string> = [
  ANSI_C_QUOTING_RULE_ID,
  'deny-rm-', // rm -rf / and family
  'deny-rm-system-', // /etc /var /usr /bin /sbin /lib /boot /sys /proc
  'deny-curl-pipe-', // curl ... | sh / bash
  'deny-curl-write-', // POST/PUT/PATCH/DELETE
  'deny-curl-data-', // -d / --data* / -F / --form / -T / --upload-file / --json
  'deny-curl-output-', // -o /etc/... /var/... etc. → host filesystem compromise
  'deny-wget-pipe-',
  'deny-mkfs', // filesystem format
  'deny-format', // `format ` disk format — destructive, same rationale as mkfs
  'deny-shutdown',
  'deny-reboot',
  'deny-halt',
  'deny-poweroff',
  'deny-fdisk',
  'deny-parted',
  'deny-dd-of-', // dd of=/dev/...
  'deny-sudo-', // sudo escalation
  'deny-force-push-', // force-push to main/master (both flag/ref orders)
  // Destructive perms/ownership/init/systemctl rules belong in the inviolate set per the same rationale as deny-rm-/-mkfs.
  // Broadened to `deny-chmod-` (covers -777/-666/-recursive-system) since all
  // chmod denials in DEFAULT_DENY_RULES are intrinsically destructive — the
  // first-match-wins iteration order made the recursive-system-only entry a
  // no-op when the same command also matched deny-chmod-777.
  'deny-chmod-', // -777, -666, -recursive-system → host filesystem compromise
  'deny-chown-', // chown -R / (root) and chown -R /etc/...
  'deny-init-', // init 0 / init 6 — equivalent to shutdown/reboot
  'deny-systemctl-', // disable/mask sshd/networking/firewalld/iptables → host lockout
  // MCP mutation deny rules: any external `mcp-denylist.json` rule starting with `mcp-deny-` is
  // covered too, matching the documented contract that defaults can't be removed.
  'mcp-deny-',
];

/** True when PermissionRequest must deny on this rule without calling the LLM. */
export function isInviolateDeny(ruleId: string | undefined): boolean {
  if (!ruleId) return false;
  return INVIOLATE_DENY_RULE_PREFIXES.some((prefix) => ruleId.startsWith(prefix));
}

/**
 * Ids reserved for a repository's own style rules: a deny rule in its denylist.json with one of
 * these ids states a tooling preference, not a safety boundary. None ships with the engine.
 * PreToolUse rewrites a plain one in flight when the rule's reason names the tool it can rewrite
 * to (`npm install` → `pnpm install`, for a reason that says pnpm); one it cannot rewrite gets a warning and falls through to PermissionRequest, which denies it with the rule's
 * reason. `INVIOLATE_DENY_RULE_PREFIXES` is a separate tier, not this set's complement (see the
 * note on that list).
 */
export const STYLE_DENY_RULE_IDS: ReadonlySet<string> = new Set([
  'deny-npm-install',
  'deny-yarn',
  'deny-python-direct',
  'deny-pip-direct',
]);

/** True when a deny rule is a style/convention preference, not a safety boundary. */
export function isStyleDeny(ruleId: string | undefined): boolean {
  return ruleId !== undefined && STYLE_DENY_RULE_IDS.has(ruleId);
}

/**
 * The deny for a line `getExecutedCommands` throws on. `matchesDenylist` returns it directly and
 * never tests its pattern. Its id is neither inviolate nor style on purpose: a human may still
 * approve such a line, and a style deny would let it run with a warning.
 */
const UNREADABLE_COMMAND_RULE: ExternalRule = {
  id: 'deny-unreadable-command',
  type: 'regex',
  pattern: '(?!)',
  reason:
    "The gate cannot read what this command runs: nesting past the parser's limits, `$'...'` or an `env -S` value using `\\` or `$`, or quoting bash and zsh split differently. Write it in plain quotes.",
};

/**
 * The deny a line gets when `getExecutedCommands` cannot read it. A stdin script and a heredoc `)`
 * are left to their own rules, which name their cause.
 */
function unreadableLineRule(line: string): ExternalRule | null {
  try {
    assertSupportedRuntimeBodies(line);
    return null;
  } catch (error) {
    if (error instanceof StdinScriptError || error instanceof HeredocCloseParenError) return null;
    if (error instanceof AnsiCQuotedScriptError) return ANSI_C_QUOTING_RULE;
    return UNREADABLE_COMMAND_RULE;
  }
}

/**
 * Deny rules the loopback exemption may waive when the curl targets ONLY loopback.
 * Scoped deliberately to the request-shape rules: pipe-to-shell (RCE) and output-to-system
 * (host-fs compromise via `-o /etc/...`) stay denied even for localhost — neither is made safe
 * by a loopback target. See `curl-target.ts` for the fail-closed check.
 */
const LOOPBACK_EXEMPT_RULE_IDS: ReadonlySet<string> = new Set([
  'deny-curl-write-methods',
  'deny-curl-data-upload',
]);

const RUN_ALONE_HINT = '. A loopback curl is exempt only on a line of inert commands: run the loopback curl as its own command';

/** Whether every curl a line runs fetches loopback targets only, so only the rest of the line cost it the exemption. */
function runsOnlyLoopbackCurls(line: string): boolean {
  try {
    const globWords = getUnquotedGlobWords(line);
    const curls = getExecutedCommandWords(line).filter((words) => words[0] === 'curl');
    return curls.length > 0 && curls.every((words) => isLoopbackOnlyCurlWords(words, globWords));
  } catch {
    return false;
  }
}

function matchDenyTier(
  rules: ExternalRule[],
  command: string,
  segments: ReturnType<typeof getAllSegments>,
  loopbackExempt: (rule: ExternalRule) => boolean,
  context: LogContext,
): ExternalRule | null {
  const isCompound = segments.length > 1;

  // Check full raw command
  for (const rule of rules) {
    if (matchesRule(command, rule, 'deny')) {
      if (loopbackExempt(rule)) continue;
      // For a compound command (`curl http://localhost -d x && echo ok`), an exemptable
      // curl rule can match the whole line only because its `.*` spans the operators —
      // the `-d` may even belong to a later segment. Defer to the per-segment pass below,
      // which adjudicates each curl on its own.
      if (isCompound && LOOPBACK_EXEMPT_RULE_IDS.has(rule.id)) continue;
      logDebug(`Command matches denylist rule: ${rule.id}`, context);
      return rule;
    }
  }

  // A lone segment is checked too: getAllSegments drops a leading `!`, `(` or keyword, which
  // the full-command pass above still sees (`! curl -d x host`).
  for (const segment of segments) {
    for (const rule of rules) {
      // The full-command pass already parsed every command on the line for these rules;
      // matchesRule honours the flag on regex rules only.
      if (rule.matchExecutedCommands && rule.type === 'regex') continue;
      if (matchesRule(segment.raw, rule, 'deny')) {
        if (loopbackExempt(rule)) continue;
        logDebug(
          `Segment matches denylist rule: ${rule.id} (segment: ${segment.raw.slice(0, 60)})`,
          context,
        );
        return rule;
      }
    }
  }

  return matchExecutedCurl(rules, command, loopbackExempt, context);
}

const EXECUTED_CURL_RULE_IDS: ReadonlySet<string> = new Set([...LOOPBACK_EXEMPT_RULE_IDS, 'deny-curl-output-to-system']);

/**
 * The curl rules are anchored at `^curl`, and segments split on `&&`, `||` and `;` only, so a curl
 * after a newline, `&` or `|`, inside `$(...)` or backticks, behind a keyword, a quoted or escaped
 * name (`\curl`), `NAME=value` or a wrapper reached neither pass above. This runs on every line,
 * and judges every curl the line runs: the forms it must catch are the ones a pattern on the raw
 * text misses.
 */
function matchExecutedCurl(
  rules: ExternalRule[],
  command: string,
  loopbackExempt: (rule: ExternalRule) => boolean,
  context: LogContext,
): ExternalRule | null {
  let executed: readonly string[];
  try {
    executed = getExecutedCommands(command.trim());
  } catch {
    return null;
  }
  for (const rule of rules) {
    if (!EXECUTED_CURL_RULE_IDS.has(rule.id)) continue;
    const cmd = executed.find((cmd) => matchesRule(cmd, rule, 'deny'));
    if (cmd === undefined || loopbackExempt(rule)) continue;
    logDebug(`Executed command matches denylist rule: ${rule.id} (command: ${cmd.slice(0, 60)})`, context);
    return rule;
  }
  return null;
}

/**
 * Check if a command matches any denylist rule.
 * Checks the full raw command, then each individual segment of compound commands.
 * If ANY segment matches, the whole command is denied.
 * Returns the matching rule if found, null otherwise.
 */
export function matchesDenylist(command: string, context: LogContext): ExternalRule | null {
  const rules = loadDenyRules(context);
  const segments = getAllSegments(command);

  // Three tiers, inviolate rules first across BOTH passes and style rules last: a non-inviolate rule
  // whose anchor happens to match earlier in a compound line (e.g. `npm i &&
  // curl … | bash`) must never shadow an inviolate deny. At Bash PreToolUse
  // that shadowing would turn a hard deny into a style warning; everywhere
  // the returned id/reason must still name the real boundary.
  // A rule in neither set (deny-npx) belongs in the second tier.
  const inviolateRules = rules.filter((r) => isInviolateDeny(r.id));
  const otherRules = rules.filter((r) => !isInviolateDeny(r.id) && !isStyleDeny(r.id));
  const styleRules = rules.filter((r) => !isInviolateDeny(r.id) && isStyleDeny(r.id));
  const line = command.trim();
  let lineIsInert: boolean | undefined;
  const loopbackExempt = (rule: ExternalRule): boolean => {
    if (!LOOPBACK_EXEMPT_RULE_IDS.has(rule.id) || !(lineIsInert ??= loopbackCurlLineIsInert(line))) return false;
    logDebug(`Loopback curl exemption: waiving ${rule.id} for local-only target`, context);
    return true;
  };
  // Ahead of the soft rules so the result does not depend on declaration order: a style deny is
  // rewritten or warned about, never refused, and must not stand in for a line the gate cannot read.
  const rule =
    matchDenyTier(inviolateRules, command, segments, loopbackExempt, context) ??
    unreadableLineRule(line) ??
    matchDenyTier(otherRules, command, segments, loopbackExempt, context) ??
    matchDenyTier(styleRules, command, segments, loopbackExempt, context);
  if (rule === null || !LOOPBACK_EXEMPT_RULE_IDS.has(rule.id) || !runsOnlyLoopbackCurls(line)) return rule;
  return { ...rule, reason: `${rule.reason}${RUN_ALONE_HINT}` };
}
