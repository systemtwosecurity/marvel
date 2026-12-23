/**
 * Command Parser
 *
 * Shared utility for parsing compound Bash commands.
 * Used by external-rules.ts to correctly handle
 * `cd /path && npx ...`, `source .env && pnpm tsx ...`, `# comment\ncat file`, etc.
 */

import { repoConfig } from '../repo/config';

export interface CommandSegment {
  raw: string;
  executable: string;
  args: string[];
}

/**
 * Strip leading `# ...` comment lines from a command string.
 * Preserves inline comments (e.g., `cat file # this stays`).
 */
export function stripLeadingComments(command: string): string {
  const lines = command.split("\n");
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i++;
    } else {
      break;
    }
  }
  return lines.slice(i).join("\n").trim();
}

/**
 * Split a command string on `&&`, `||`, `;` while respecting:
 * - Single and double quotes
 * - `$(...)` subshells (with nesting)
 * - Backslash escapes
 *
 * Does NOT split on `|` (pipe) — pipes are a single logical command.
 */
export function splitCompoundCommand(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let subshellDepth = 0;

  while (i < command.length) {
    const ch = command[i];

    // Backslash escape — consume next character literally
    if (ch === "\\" && !inSingleQuote && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 2;
      continue;
    }

    // Single quotes toggle (no escaping inside single quotes)
    if (ch === "'" && !inDoubleQuote && subshellDepth === 0) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      i++;
      continue;
    }

    // Double quotes toggle
    if (ch === '"' && !inSingleQuote && subshellDepth === 0) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      i++;
      continue;
    }

    // Inside quotes — consume literally
    if (inSingleQuote || inDoubleQuote) {
      current += ch;
      i++;
      continue;
    }

    // $( subshell start
    if (ch === "$" && i + 1 < command.length && command[i + 1] === "(") {
      subshellDepth++;
      current += "$(";
      i += 2;
      continue;
    }

    // Subshell end
    if (ch === ")" && subshellDepth > 0) {
      subshellDepth--;
      current += ch;
      i++;
      continue;
    }

    // Inside subshell — consume literally
    if (subshellDepth > 0) {
      current += ch;
      i++;
      continue;
    }

    // Operators: &&, ||, ;
    if (ch === "&" && i + 1 < command.length && command[i + 1] === "&") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      i += 2;
      continue;
    }

    if (ch === "|" && i + 1 < command.length && command[i + 1] === "|") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      i += 2;
      continue;
    }

    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed) segments.push(trimmed);
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  const trimmed = current.trim();
  if (trimmed) segments.push(trimmed);

  return segments;
}

function countChar(text: string, ch: string): number {
  return text.split(ch).length - 1;
}

/**
 * Drop what only introduces a segment's command: the keywords in `COMMAND_INTRODUCERS` (`do`,
 * `then`, `!`, `{`, ...), an opening `(`, and the `)` that closes it. `splitCompoundCommand` cuts
 * `while true; do curl ...; done` into `do curl ...`, and a deny rule anchored at the start of a
 * segment has to see `curl` there. A keyword may touch the `(` after it: `do(curl ...)`.
 */
function stripSegmentIntroducers(segment: string): string {
  let rest = segment;
  for (;;) {
    if (rest.startsWith("(")) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const word = /^[^\s(]+/.exec(rest)?.[0];
    if (word === undefined || !COMMAND_INTRODUCERS.has(word)) break;
    rest = rest.slice(word.length).trimStart();
  }
  // zsh's EQUALS expansion: `=curl` runs curl.
  if (/^=[^\s(=]/.test(rest)) rest = rest.slice(1);
  if (!rest.endsWith(")")) return rest;
  let end = rest.length;
  let excess = countChar(rest, ")") - countChar(rest, "(");
  while (excess > 0 && rest[end - 1] === ")") {
    excess--;
    end--;
    while (end > 0 && /\s/.test(rest[end - 1])) end--;
  }
  return rest.slice(0, end);
}

/**
 * Parse a single command segment into its components.
 */
export function parseSegment(segment: string): CommandSegment {
  const trimmed = segment.trim();
  const parts = trimmed.split(/\s+/);
  return {
    raw: trimmed,
    executable: parts[0] || "",
    args: parts.slice(1),
  };
}

/**
 * Return all parsed segments from a compound command.
 * Used by denylist scanning to check every segment individually.
 */
export function getAllSegments(command: string): CommandSegment[] {
  const stripped = stripLeadingComments(command);
  if (!stripped) return [];

  return splitCompoundCommand(stripped).map((segment) => parseSegment(stripSegmentIntroducers(segment)));
}

/**
 * Thrown by `getExecutedCommands` when a line nests deeper than it follows. The commands past that
 * depth are unknown, so a caller enforcing a deny rule must treat the line as matching.
 */
export class CommandNestingLimitError extends Error {}

/**
 * Thrown by `getExecutedCommands` when a script it would parse uses `$'...'` quoting. bash and zsh
 * decode its escapes differently, and the raw line need not show the `$'`
 * (`bash -c \$\'nx\'\ reset`), so a caller enforcing a deny rule must treat the line as matching.
 */
export class AnsiCQuotedScriptError extends Error {}

/**
 * Thrown by `getExecutedCommands` when an `env -S` script uses `\`, `$`, a newline, a vertical
 * tab, a form feed, a carriage return, a backtick or one of `; & | ( ) < > {`. env splits the
 * string with its own parser rather than the shell's: `\_` separates arguments, `\c` stops
 * processing, `\t` and `\n` insert a literal tab or newline, `${VAR}` is substituted by env
 * itself, a newline, vertical tab, form feed or carriage return separates words where this parser
 * ends the command at the newline and keeps the other three inside a word, and the shell's operators, groups, brace expansion and backticks are plain text. A script using any
 * of them runs a command this parser would read differently (`env -S 'nx\_reset'` runs `nx reset`,
 * read here as the single word `nx_reset`), so a caller enforcing a deny rule must treat the line
 * as matching. A harmless script with one of them is refused too.
 */
export class EnvSplitStringScriptError extends Error {}

/**
 * Thrown by `getExecutedCommands` for a construct with no single reading it can enforce: quoting or
 * arithmetic that bash and zsh split into different commands, a heredoc delimiter whose end line
 * the parser cannot spell, a `<<` that both shells may read as a shift (in arithmetic or an
 * unclosed `[`), a `case` inside `$(...)`, whose pattern `)` the scan would read as the
 * substitution's end, an assignment subscript the scan cannot bound, or a brace expansion
 * `expandBraces` does not model. The message names the construct. A caller enforcing a deny rule
 * must treat the line as matching.
 */
export class AmbiguousQuotingError extends Error {}

/**
 * Thrown by `getExecutedCommands` for a line that feeds an unreadable script to a shell or the
 * `source` / `.` builtins through a heredoc, here-string, pipe or process substitution.
 */
export class StdinScriptError extends Error {}

/**
 * Thrown by `getExecutedCommands` for a heredoc body line inside `$(...)`, `<(...)` or `>(...)`
 * whose `)` bash 3.2 may read as the end of the substitution, running the lines after it as
 * commands where zsh reads them as body. A caller enforcing a deny rule must treat the line as
 * matching; it is its own class so the refusal can name this cause.
 */
export class HeredocCloseParenError extends AmbiguousQuotingError {}

type QuotedSubstitution = false | "double" | "heredoc";

// Separate from the extraction flags so a runtime policy refusal cannot shadow an inviolate deny.
interface RuntimePolicyScan {
  additionalRuntimeBody: boolean;
  unsupportedRuntimeBody: boolean;
}

function recordRuntimeBody(scan: RuntimePolicyScan, supported: boolean): void {
  scan.additionalRuntimeBody = true;
  scan.unsupportedRuntimeBody ||= !supported;
}

// Shared by every parse of one line, `-c` scripts included. A feeder anywhere on the line reaches
// a shell inside a group, a `-c` script, a substitution or after `exec`, so tracking which command
// it feeds misses shapes: a shell that may read stdin is recorded, and refused once the whole line
// is parsed if the parser met a feeder outside quotes and comments.
interface LineScan extends RuntimePolicyScan {
  fed: boolean;
  stdinShell: string | null;
  globWords: Set<string>;
  expandedWords: Set<string>;
  writeTargets: WriteTarget[];
  // The one command written outside every substitution, or null where there are several or none.
  loneCommand: string[] | null;
  // The script of an `eval` that is the whole line: see the `eval` case of `stripWrappers`.
  loneEvalScript: string | null;
  runtimeBody: boolean;
  computesName: boolean;
}

/** The word after an output redirection. `computed` when an expansion, a glob or a brace gives it another value. */
export interface WriteTarget {
  word: string;
  computed: boolean;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  // bash expands `$(...)` and backticks in the body unless the delimiter is quoted.
  expands: boolean;
  readsData: boolean;
}

const HEREDOC_DATA_READERS = new Set(["cat", "grep", "tee"]);

function usesAnsiCQuotingInBody(body: string): boolean {
  // The shell may remove continuation characters or indentation before the consumer reads the text.
  return /\$[\\\n\t]*'/.test(body);
}

// Shared by every nested parse of one script. A delimiter the parser may have mis-read is never
// found, so from then on the rest of the script is parsed as commands, not skipped as body; no
// later heredoc is looked for, which keeps the scan linear.
interface ScanState extends RuntimePolicyScan {
  delimiterMissing: boolean;
  // A `$'` can also end a single-quoted word, so the gate needs the parser's quote state.
  // Inside double quotes `$'` is literal to the shell reading the line, but a runner the parser
  // does not model (`xargs sh -c "..."`, `ssh h "..."`) hands the string to a shell that decodes it.
  ansiCQuoted: boolean;
  // Set by a pipe, heredoc, here-string or process substitution outside quotes and comments.
  fed: boolean;
  runtimeBody: boolean;
  // Set where a parameter name may be built rather than written: see `computesName` in `LineScan`.
  computesName: boolean;
  // Every argument word holding a `$` expansion or a substitution that the shell will perform.
  expandedWords: Set<string>;
  // The simple commands written outside every substitution.
  writtenCommands: Set<string[]>;
  // Every word, after brace expansion, in which the shell sees an unquoted `*`, `?` or `[`. It
  // expands to the names of any files that match, and the words alone cannot say which were quoted.
  globWords: Set<string>;
  writeTargets: WriteTarget[];
  // The commands that are words of a `$((...))` or `((...))` body every shell reads as arithmetic
  // (see `isPlainArithmetic`): expression text, which no shell runs.
  arithmeticBodies: Set<string[]>;
}

const newScanState = (): ScanState => ({
  delimiterMissing: false,
  ansiCQuoted: false,
  fed: false,
  runtimeBody: false,
  additionalRuntimeBody: false,
  unsupportedRuntimeBody: false,
  computesName: false,
  expandedWords: new Set(),
  writtenCommands: new Set(),
  globWords: new Set(),
  writeTargets: [],
  arithmeticBodies: new Set(),
});

// The start of a `${...}`, after its brace, whose name is written out: an optional flag group,
// prefix operators, then the name. The flag group may hold neither `P`, which takes the name from a
// value, nor `e`, which runs a value as shell text, and of the flags with an argument only `j:...:`
// and `s:...:` are read. An empty name (`${:-x}`) and a nested expansion or quote where the name
// goes do not match either. `(?=(...))\1` keeps the prefix run from backtracking into the name.
const WRITTEN_NAME =
  /(?:\((?:[A-DF-OQ-Za-df-z0-9@#%*~!-]|[js]:[^:(){}$`]*:)*\))?(?=([\^=~#+!]*))\1(?:[A-Za-z0-9_@*?}-]|\$(?![A-Za-z0-9_{("']))/y;
// `$name`, `$1`, `$?` and zsh's `$=name` or `$+name`. `$(` and `${` are consumed as their own forms.
const UNBRACED_EXPANSION = /[A-Za-z0-9_@*#?$!=~^+-]/;
// `${name:offset}`: the offset is arithmetic. `:-`, `:=` and the other operators are not offsets.
const SUBSTRING_OFFSET_EXPANSION = /\$\{[^{}:]*:(?![-+=?#:|*^])[^}$`]*[$`]/;
const NUMERIC_CONDITION = /^-(?:eq|ne|lt|le|gt|ge)$/;
// Arithmetic expands a parameter or substitution in its text however that text is quoted.
const ARITHMETIC_EXPANSION = /[$`]/;
// An assignment to a subscript, or an array element `[i]=`: arithmetic even where the word is quoted.
const SUBSCRIPT_ASSIGNMENT = /^(?:[A-Za-z_][A-Za-z0-9_]*)?\[.*\]\+?=/s;
const LITERAL_NUMERIC_EXPRESSION = /^[0-9() \t+*/%<>&|^~!?:=-]+$/;
const LITERAL_NUMERIC_OPERAND = /^[+-]?[0-9]+$/;
const LITERAL_FLOAT_OPERAND = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const NUMERIC_OPERAND_BUILTINS = new Set(["shift", "return", "exit", "break", "continue"]);
const NUMERIC_PRINTF_CONVERSION = /%(?:[-+ #0'.0-9$]*\*|[-+ #0'.0-9$]*(?:hh|ll|[hlL])?[diouxXfFeEgGaA])/;
// zsh evaluates assignments to these integer special parameters as arithmetic.
const INTEGER_SPECIAL_ASSIGNMENT = /^(?:COLUMNS|LINES)(?:\[[^\]]*\])?\+?=/;
const LITERAL_INTEGER_SPECIAL_ASSIGNMENT = /^(?:COLUMNS|LINES)=[0-9]+$/;
const INTEGER_SPECIAL_TARGET = /^(?:COLUMNS|LINES)(?:\[[^\]]*\])?$/;
const DECIMAL_DIGITS = /^[0-9]+$/;
const LITERAL_SUBSCRIPT = /^(?:(?:\\\n)*\[(?:[0-9]+|[@*])\])+(?!(?:\\\n)*\[)/;
const UNBRACED_SUBSCRIPT = /(?:[\^=~+#]|\\\n)*(?:[A-Za-z_](?:[A-Za-z0-9_]|\\\n)*|[0-9]+|[@*?#!$-])(?:\\\n)*\[/y;
const PARAMETER_NAME_TAIL = /(?:[A-Za-z0-9_]|\\\n)*/y;
const LITERAL_SUBSTRING_BOUNDS = /:\s*[+-]?[0-9]+\s*(?::\s*[+-]?[0-9]+\s*)?\}/y;
// zsh's alias tables. A subscript, an assignment or a `${...=}` on one of them defines an alias.
const ALIAS_TABLE = /^(?:dis_)?[gs]?aliases$/;
const DIRECT_ALIAS_TABLE_WRITE = /(?:^|\{)(?:dis_)?[gs]?aliases(?:\[|\+?=|::?=)/;
const ALIAS_TABLE_WRITE = /(?:^|\{(?:\([^(){}]*\))?[\^=~#+!]*)(?:dis_)?[gs]?aliases(?:\[|\+?=|::?=)/;
const FUNCTION_TABLE = /^(?:dis_)?functions$/;
const FUNCTION_TABLE_WRITE = /(?:^|\{(?:\([^(){}]*\))?[\^=~#+!]*)(?:dis_)?functions(?:\[[^\]]*\])?(?:\+?=|::?=)/;
const COMMAND_LOOKUP_PARAMETERS = new Set(["commands", "path", "PATH"]);
const TABLE_ASSIGNMENT_OPERATOR = /(?:\+?(?:\\\n)*=|:(?:\\\n)*(?::(?:\\\n)*)?=)/y;

function isLiteralNumericExpression(body: string): boolean {
  return LITERAL_NUMERIC_EXPRESSION.test(body) && !/(?:[^<>=!]|^)=(?!=)/.test(body);
}

function isKnownIntegerOperand(operand: string): boolean {
  return LITERAL_NUMERIC_OPERAND.test(operand) || NUMBER_EXPANSION.test(operand);
}

function isKnownPrintfNumericOperand(operand: string): boolean {
  return isLiteralNumericExpression(operand) || LITERAL_FLOAT_OPERAND.test(operand) || NUMBER_EXPANSION.test(operand);
}

function recordSubscript(scan: RuntimePolicyScan, word: string): void {
  const bracket = word.indexOf("[");
  if (bracket >= 0) recordRuntimeBody(scan, LITERAL_SUBSCRIPT.test(word.slice(bracket)));
}

function recordIntegerSpecialAssignment(scan: RuntimePolicyScan, word: string): void {
  if (INTEGER_SPECIAL_ASSIGNMENT.test(word)) {
    recordRuntimeBody(scan, LITERAL_INTEGER_SPECIAL_ASSIGNMENT.test(word));
  }
}

function recordIntegerSpecialTarget(scan: RuntimePolicyScan, target: string, literalValue: boolean): void {
  if (INTEGER_SPECIAL_TARGET.test(target)) recordRuntimeBody(scan, literalValue && !target.includes("["));
}

function recordFormattedIntegerSpecialTarget(
  scan: RuntimePolicyScan,
  builtin: string,
  target: string,
  words: string[],
  destinationIndex: number,
): void {
  if (!INTEGER_SPECIAL_TARGET.test(target)) return;
  const simpleOption =
    (words[1] === "-v" && destinationIndex === 2) ||
    (words[1] === `-v${target}` && destinationIndex === 1);
  const remaining = words.slice(destinationIndex + 1);
  const values = remaining[0] === "--" ? remaining.slice(1) : remaining;
  const literalOutput =
    (values.length === 1 && DECIMAL_DIGITS.test(values[0])) ||
    (builtin === "printf" && values.length === 2 && ["%s", "%d"].includes(values[0]) &&
      DECIMAL_DIGITS.test(values[1]));
  recordIntegerSpecialTarget(scan, target, simpleOption && literalOutput);
}

function recordUnbracedSubscript(text: string, nameStart: number, scan: ScanState): void {
  UNBRACED_SUBSCRIPT.lastIndex = nameStart;
  if (UNBRACED_SUBSCRIPT.test(text)) recordSubscript(scan, text.slice(UNBRACED_SUBSCRIPT.lastIndex - 1));
}

/** Whether a word holds an expansion inside a `name[...]` subscript, which is arithmetic. */
function hasSubscriptExpansion(word: string): boolean {
  let depth = 0;
  for (let j = 0; j < word.length; j++) {
    const ch = word[j];
    if (ch === "[" && (depth > 0 || /[A-Za-z0-9_@*#?]/.test(word[j - 1] ?? ""))) depth++;
    else if (ch === "]" && depth > 0) depth--;
    else if (depth > 0 && (ch === "$" || ch === "`")) return true;
  }
  return false;
}

const hasArithmeticExpansion = (text: string): boolean =>
  hasSubscriptExpansion(text) || SUBSTRING_OFFSET_EXPANSION.test(text);

/**
 * Note a `${` at `brace` whose name is not written out. On a line that also has a shell body parsed
 * at run time, any such name may be `histchars`, which changes how zsh reads comments in that body,
 * so the line is refused. No test of the name's spelling covers the ways a shell can build one.
 */
function checkWrittenName(text: string, brace: number, scan: ScanState): void {
  WRITTEN_NAME.lastIndex = brace + 1;
  const name = WRITTEN_NAME.exec(text);
  if (!name) {
    scan.computesName = true;
    recordRuntimeBody(scan, false);
    return;
  }
  if (name[1].includes("!")) recordRuntimeBody(scan, false);
  if (text[brace + 1] === "(") {
    const flags = name[0].slice(1, name[0].indexOf(")")).replace(/[js]:[^:]*:/g, "");
    if (/[#%]/.test(flags)) recordRuntimeBody(scan, false);
  }
  const nameStart = WRITTEN_NAME.lastIndex - 1;
  PARAMETER_NAME_TAIL.lastIndex = WRITTEN_NAME.lastIndex;
  PARAMETER_NAME_TAIL.test(text);
  let suffix = PARAMETER_NAME_TAIL.lastIndex;
  const parameter = text.slice(nameStart, suffix).replace(/\\\n/g, "");
  if (text[suffix] === "[") {
    const subscript = LITERAL_SUBSCRIPT.exec(text.slice(suffix));
    recordRuntimeBody(scan, subscript !== null);
    if (subscript === null) return;
    suffix += subscript[0].length;
  }
  suffix = skipLineContinuations(text, suffix);
  if (FUNCTION_TABLE.test(parameter) || ALIAS_TABLE.test(parameter) || COMMAND_LOOKUP_PARAMETERS.has(parameter)) {
    TABLE_ASSIGNMENT_OPERATOR.lastIndex = suffix;
    if (TABLE_ASSIGNMENT_OPERATOR.test(text)) recordRuntimeBody(scan, false);
  }
  if (text[suffix] === ":" && !/[-+=?#:|*^]/.test(text[suffix + 1] ?? "")) {
    LITERAL_SUBSTRING_BOUNDS.lastIndex = suffix;
    recordRuntimeBody(scan, LITERAL_SUBSTRING_BOUNDS.test(text));
  }
}

// `2>&1` and bash's `{fd}>file` name the descriptor a redirection opens.
const REDIRECTION_FD = /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_SUBSTITUTION_DEPTH = 32;
// A nested `-c` body is parsed again, so nesting is capped to keep the scan linear.
const MAX_SHELL_C_DEPTH = 4;
// A substitution's output is unknown to the gate; this stands in for it inside the word.
const SUBSTITUTION_PLACEHOLDER = "$()";

// bash removes each backslash-newline before it reads the line, so `$\<newline>(` opens a
// substitution and `<\<newline><` is `<<`.
function skipLineContinuations(s: string, from: number): number {
  let j = from;
  while (s[j] === "\\" && s[j + 1] === "\n") j += 2;
  return j;
}

// A heredoc declared in a substitution that closes before its line ends has no body there: bash
// and zsh run the lines below as commands.
const sameLineHeredocError = (): AmbiguousQuotingError =>
  new AmbiguousQuotingError("a heredoc declared in a substitution that closes on its line");

function hasStrayCloseParen(line: string): boolean {
  let open = 0;
  for (const ch of line) {
    if (ch === "(") open++;
    else if (ch === ")" && open-- === 0) return true;
  }
  return false;
}

// bash 3.2 skips a `(` that is escaped, quoted or in backticks when it counts parens, and a quote
// may open on an earlier line. In an unquoted substitution any `)` on a line holding a `\`, a
// quote or a backtick counts as stray.
const PAREN_COUNT_UNSURE = /[\\'"`]/;

function mayEndSubstitution(line: string): boolean {
  return line.includes(")") && (PAREN_COUNT_UNSURE.test(line) || hasStrayCloseParen(line));
}

// The end of the `'`, `"` or backtick pair opened before `from` on one line, or -1. Only `'` ignores
// a `\` inside it.
function closingQuoteOnLine(line: string, from: number, quote: string): number {
  for (let j = from; j < line.length; j++) {
    if (line[j] === "\\" && quote !== "'") j++;
    else if (line[j] === quote) return j;
  }
  return -1;
}

// A body line of a quoted substitution, read the way bash 3.2 counts parens: a `\`-escaped
// character and a balanced '...', "..." or backtick pair are skipped, so `fix(scope): guard
// \`items\` (empty list)` balances while `\()` and `'(' x )` hold a stray `)`. A quote still open at
// the line's end makes the count unsure: from the next line on, every `)` reads as stray. A `$'`
// fails closed: bash 3.2 reads `$'...'` as ANSI-C quoting, where `\'` escapes the quote, so any
// `)` on that line and every `)` after it reads as stray.
//
// bash 3.2's paren count also drops a `\`-newline under a quoted delimiter, so a line ending in
// `$\` joins a next line starting with `'` into `$'`:
// `dollarBefore` carries that `$` across physical lines.
function scanQuotedBodyLine(line: string, dollarBefore: boolean): { stray: boolean; unsure: boolean } {
  if (line.includes("$'") || (dollarBefore && line.startsWith("'"))) return { stray: line.includes(")"), unsure: true };
  let open = 0;
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    if (ch === "\\") {
      j++;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const end = closingQuoteOnLine(line, j + 1, ch);
      if (end < 0) return { stray: false, unsure: true };
      j = end;
    } else if (ch === "(") {
      open++;
    } else if (ch === ")" && open-- === 0) {
      return { stray: true, unsure: false };
    }
  }
  return { stray: false, unsure: false };
}

// bash 3.2 drops CTLESC (0x01) and CTLNUL (0x7f) before it looks for the `$` of `$'`, so either byte
// between the two hides the pair from a text test.
const BASH_DROPPED_BYTES = ['\u0001', '\u007f'] as const;

// A heredoc body quote bash 3.2 may still hold open after the delimiter: a quote in the command
// text after it may close that quote and a `)` there may end the substitution.
const QUOTE = /['"`]/;
const AFTER_QUOTED_BODY_HAZARD = /[)'"`]/;

// The closers bash 3.2 still waits for at the end of a heredoc body inside `$(...)`, `<(...)` or
// `>(...)`, innermost last: `'`, `"`, a backtick, `)` for a `$(` or a bare `(`, and `}` for a `${` and `]` for a `$[`
// inside `"..."`. bash reads the body as text of the substitution, so it nests the way its
// matched-pair scan does (measured: /bin/bash 3.2.57):
// - `'...'` ends at the next `'`; `$'...'` lets a `\` escape the next character.
// - `"..."` and backticks let a `\` escape the next character. `"..."` nests a backtick, `$(`,
//   `${` and `$[`, and a `"` inside them does not close it.
// - Outside quotes a `\` skips the next character, `\"` included. A `${` outside quotes is plain
//   text, and a bare `(` counts like `$(`: the next `)` closes it.
// - A `\`-newline pair is dropped before the `#` test.
// - `#` after a space, tab or newline (not other whitespace) skips the rest of its line, but only in an unquoted substitution
//   outside any `${...}`: in `"$(...)"` or `${...$(...)}` it is plain text (`comments` is false).
// - Inside a `${...}` around the substitution (`braces`), a `${` in the body counts like `$(`.
function openBodyClosers(body: string, comments: boolean, braces: boolean): string[] {
  const stack: string[] = [")"];
  let prev = "\n";
  for (let k = 0; k < body.length; k++) {
    const ch = body[k];
    const top = stack[stack.length - 1];
    if (top === "'") {
      if (ch === "'") stack.pop();
      continue;
    }
    if (ch === "\\") {
      if (body[k + 1] === "\n") {
        k++;
        continue;
      }
      k++;
      prev = "x";
      continue;
    }
    if (top === "'$") {
      if (ch === "'") stack.pop();
    } else if (top === '"' || top === "`") {
      if (ch === top) stack.pop();
      else if (top === '"' && ch === "`") stack.push("`");
      else if (top === '"' && ch === "$" && (body[k + 1] === "(" || body[k + 1] === "{" || body[k + 1] === "[")) {
        k++;
        stack.push(body[k] === "(" ? ")" : body[k] === "{" ? "}" : "]");
      }
    } else if (ch === "#" && comments && (prev === "\n" || prev === " " || prev === "\t")) {
      while (k + 1 < body.length && body[k + 1] !== "\n") k++;
    } else if (ch === "'") {
      stack.push("'");
    } else if (ch === '"' || ch === "`") {
      stack.push(ch);
    } else if (ch === "$" && body[k + 1] === "'") {
      stack.push("'$");
      k++;
    } else if (ch === "$" && (body[k + 1] === "(" || (braces && body[k + 1] === "{"))) {
      stack.push(body[++k] === "(" ? ")" : "}");
    } else if (ch === "(") {
      stack.push(")");
    } else if (ch === top && (ch === ")" || ch === "}" || ch === "]") && stack.length > 1) {
      stack.pop();
    }
    prev = body[k];
  }
  return stack.slice(1).map((c) => (c === "'$" ? "'" : c));
}

// After bash 3.2 ends a quoted `$(` at a stray body `)`, the rest is text of the enclosing double
// quotes or heredoc body, where a `$(`, `${` or backtick runs and, in double quotes, a `"` closes
// the string.
function hasLiveTextExpansion(text: string, kind: "double" | "heredoc"): boolean {
  for (let j = 0; j < text.length; j++) {
    const ch = text[j];
    if (ch === "\\") j++;
    else if (ch === "`" || (ch === '"' && kind === "double")) return true;
    else if (ch === "$" && "({".includes(text[skipLineContinuations(text, j + 1)] ?? "_")) return true;
  }
  return false;
}

const heredocCloseParenError = (): HeredocCloseParenError =>
  new HeredocCloseParenError("a heredoc body line whose `)` may end the substitution");

function endsInOddBackslashes(s: string, start: number, end: number): boolean {
  let run = 0;
  for (let k = end - 1; k >= start && s[k] === "\\"; k--) run++;
  return run % 2 === 1;
}

// After `$$`, bash reads `'` as a plain quote and zsh reads it as opening `$'...'`. A `\'` there
// ends the string for one shell and not the other, so the two split the line differently.
function refuseEscapedAnsiCQuote(s: string, open: number): void {
  const plainEnd = s.indexOf("'", open + 1);
  if (plainEnd >= 0 && plainEnd !== closingQuote(s, open + 1, "'")) {
    throw new AmbiguousQuotingError("`\\'` inside `$'...'` after `$$`");
  }
}

// The index of the unescaped `$` just before `from`, past any line continuations, or -1.
function dollarBefore(s: string, from: number): number {
  const j = charBefore(s, from);
  if (s[j] !== "$") return -1;
  let backslashes = 0;
  while (s[j - 1 - backslashes] === "\\") backslashes++;
  return backslashes % 2 === 0 ? j : -1;
}

// The index of the character before `from`, past any line continuations.
function charBefore(s: string, from: number): number {
  let j = from - 1;
  while (j >= 1 && s[j] === "\n" && s[j - 1] === "\\") j -= 2;
  return j;
}

function followsUnescapedDollar(s: string, from: number): boolean {
  return dollarBefore(s, from) >= 0;
}

// The end of the single-quoted string opened at `open`. Both shells end a lone `$'...'` at the
// first unescaped `'`.
function singleQuoteEnd(s: string, open: number, dollar: number): number {
  if (dollar >= 0 && !followsUnescapedDollar(s, dollar)) return closingQuote(s, open + 1, "'");
  if (dollar >= 0) refuseEscapedAnsiCQuote(s, open);
  const end = s.indexOf("'", open + 1);
  return end < 0 ? s.length : end;
}

// The closing backtick, or the `'` closing a `$'...'`: both shells read `\` inside either as an
// escape, whatever else they decode differently.
function closingQuote(s: string, from: number, quote: string): number {
  let j = from;
  while (j < s.length && s[j] !== quote) j += s[j] === "\\" ? 2 : 1;
  return Math.min(j, s.length);
}

// Both shells drop the `\` before `$`, `` ` `` and `\` in a backtick body before running it, and
// also before `"` when the backticks sit inside double quotes.
function unescapeBacktickBody(body: string, inDoubleQuotes: boolean): string {
  return body.replace(inDoubleQuotes ? /\\([$`\\"])/g : /\\([$`\\])/g, "$1");
}

const MAX_BRACE_WORDS = 256;
const MAX_BRACE_BOUND = 2 ** 31 - 1;
const overBraceLimit = (): AmbiguousQuotingError =>
  new AmbiguousQuotingError(`a brace expansion over ${MAX_BRACE_WORDS} words`);

// The items of a `{a..b}` body: integers, zero-padded when either end is, or letters of one case.
// Throws before building them when there would be more than `limit`.
function braceSequence(body: string, limit: number): string[] {
  const numbers = /^(-?\d+)\.\.(-?\d+)$/.exec(body);
  const letters = /^(?:([a-z])\.\.([a-z])|([A-Z])\.\.([A-Z]))$/.exec(body);
  let ends: number[];
  if (numbers) ends = [Number(numbers[1]), Number(numbers[2])];
  else if (letters) ends = [letters[1] ?? letters[3], letters[2] ?? letters[4]].map((c) => c.charCodeAt(0));
  else throw new AmbiguousQuotingError("a brace sequence the scan does not model");
  // bash 3.2 keeps a bound in a 32-bit int and wraps past it (`nice {4294967286..4294967286}` runs
  // `nice -10`), where bash 5 and zsh count in 64 bits and `Number` rounds past 2^53.
  if (!ends.every((n) => Math.abs(n) <= MAX_BRACE_BOUND)) {
    throw new AmbiguousQuotingError("a brace sequence bound past 2^31");
  }
  const [first, last] = ends;
  if (Math.abs(last - first) >= limit) throw overBraceLimit();
  const padded = numbers !== null && (/^-?0\d/.test(numbers[1]) || /^-?0\d/.test(numbers[2]));
  const width = padded ? Math.max(numbers[1].length, numbers[2].length) : 0;
  const step = last >= first ? 1 : -1;
  const items: string[] = [];
  for (let n = first; n !== last + step; n += step) {
    if (!numbers) items.push(String.fromCharCode(n));
    else items.push((n < 0 ? "-" : "") + String(Math.abs(n)).padStart(width - (n < 0 ? 1 : 0), "0"));
  }
  return items;
}

/**
 * Both shells expand an unquoted `{a,b}` or `{a..b}` into one word per item before the command
 * runs, and leave a `{...}` with neither as written. `literal` holds the indices of `word` that
 * came from unquoted text, so a quoted or escaped `{`, `,` or `}` and the inside of `${...}` take
 * no part. A `{` opened inside another, a `}` closing none beside an expansion, a stepped or
 * quoted sequence, and an expansion of more than `MAX_BRACE_WORDS` words are refused rather than
 * modelled; a `{` left open after the last expansion stays as written, as in both shells. A word
 * that expands to nothing is refused too: bash keeps it when its own item held quotes and zsh
 * always does, and `word` no longer shows the quotes, so neither keeping nor dropping it matches
 * both shells. Dropping it would shift a command name into an option's value slot.
 */
function expandBraces(word: string, literal: ReadonlySet<number>): string[] {
  const at = (j: number, ch: string): boolean => word[j] === ch && literal.has(j);
  const pairs: { open: number; close: number; commas: number[]; sequence: boolean }[] = [];
  let open = -1;
  let commas: number[] = [];
  let sequence = false;
  let stray = false;
  let depth = 0;
  let nested = false;
  for (let j = 0; j < word.length; j++) {
    if (at(j, "{")) {
      if (depth === 0) [open, commas, sequence, nested] = [j, [], false, false];
      else nested = true;
      depth++;
    } else if (at(j, "}")) {
      if (depth === 0) {
        stray = true;
        continue;
      }
      if (--depth !== 0) continue;
      if (nested && (commas.length > 0 || sequence)) {
        throw new AmbiguousQuotingError("a nested brace expansion");
      }
      stray ||= nested;
      if (!nested) pairs.push({ open, close: j, commas, sequence });
      open = -1;
    } else if (open >= 0 && at(j, ",")) {
      commas.push(j);
    } else if (open >= 0 && at(j, ".") && at(j + 1, ".")) {
      sequence = true;
    }
  }
  if (nested && depth > 0 && (commas.length > 0 || sequence)) {
    throw new AmbiguousQuotingError("an incomplete nested brace expansion");
  }
  const expanding = pairs.filter((pair) => pair.commas.length > 0 || pair.sequence);
  if (expanding.length === 0) return [word];
  if (stray) throw new AmbiguousQuotingError("a nested or unbalanced brace expansion");

  let words = [""];
  let from = 0;
  for (const { open: start, close, commas: separators } of expanding) {
    let items: string[];
    if (separators.length > 0) {
      const bounds = [start, ...separators, close];
      items = bounds.slice(1).map((end, k) => word.slice(bounds[k] + 1, end));
      if (words.length * items.length > MAX_BRACE_WORDS) throw overBraceLimit();
    } else {
      for (let j = start + 1; j < close; j++) {
        if (!literal.has(j)) throw new AmbiguousQuotingError("a brace sequence the scan does not model");
      }
      items = braceSequence(word.slice(start + 1, close), Math.floor(MAX_BRACE_WORDS / words.length));
    }
    const prefix = word.slice(from, start);
    words = words.flatMap((head) => items.map((item) => head + prefix + item));
    from = close + 1;
  }
  const expanded = words.map((head) => head + word.slice(from));
  if (expanded.includes("")) throw new AmbiguousQuotingError("a brace expansion with an empty word");
  return expanded;
}

interface BracketIndex {
  /** The first `]` at or after each index, or -1. */
  nextClose: Int32Array;
  /** The first separator at or after each index, or -1. */
  nextSeparator: Int32Array;
  /** For each `[`, the `]` that balances it, or -1. */
  balancingClose: Int32Array;
}

// Built once per script while one command line is parsed: a search per `[` made a line of `a[ `
// quadratic, and substitutions re-enter `parseScript` on the same script between backtick bodies.
const bracketIndexes = new Map<string, BracketIndex>();

function bracketIndex(s: string): BracketIndex {
  const known = bracketIndexes.get(s);
  if (known) return known;
  const nextClose = new Int32Array(s.length + 1).fill(-1);
  const nextSeparator = new Int32Array(s.length + 1).fill(-1);
  for (let j = s.length - 1; j >= 0; j--) {
    nextClose[j] = s[j] === "]" ? j : nextClose[j + 1];
    nextSeparator[j] = /[\s;&|<>()]/.test(s[j]) ? j : nextSeparator[j + 1];
  }
  const balancingClose = new Int32Array(s.length).fill(-1);
  const opens: number[] = [];
  for (let j = 0; j < s.length; j++) {
    if (s[j] === "[") opens.push(j);
    else if (s[j] === "]" && opens.length > 0) balancingClose[opens.pop() as number] = j;
  }
  const index = { nextClose, nextSeparator, balancingClose };
  bracketIndexes.set(s, index);
  return index;
}

// The words that can stand in front of an arithmetic command. After any other word a `((` is not
// one: `echo x ((a))` is a syntax error in bash and a glob in zsh.
const ARITHMETIC_COMMAND_LEADERS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "for"]);

// Whether bash and zsh count the parens of an arithmetic body the way this scan does, so all three
// agree on where it closes. zsh counts a quoted or escaped `)` and a paren inside backticks, and
// bash does not: `((echo hi ')' ))` printed `hi )` in zsh 5.9 and was an arithmetic error in bash
// 5.2. zsh also reads subshells when the body's `[` and `]` do not balance in order (`((x ]; echo
// hi))` printed `hi`), so a body holding either is left out, an array subscript included. A paren
// inside `${...}` and a newline are left out too, unmeasured. `body` runs from the `((` to the `)`
// that balances its second paren, nested substitutions included.
function isPlainArithmetic(body: string): boolean {
  let braces = 0;
  let inBackticks = false;
  for (let j = 0; j < body.length; j++) {
    const ch = body[j];
    if (ch === "'" || ch === '"' || ch === "\\" || ch === "\n" || ch === "[" || ch === "]") return false;
    if (ch === "`") {
      inBackticks = !inBackticks;
    } else if (ch === "$" && body[j + 1] === "{") {
      braces++;
      j++;
    } else if (ch === "}" && braces > 0) {
      braces--;
    } else if ((ch === "(" || ch === ")") && (braces > 0 || inBackticks)) {
      return false;
    }
  }
  return true;
}

// How many `${...}` expansions the scan is inside, nested substitutions included: bash 3.2 does not
// read `#` as a comment in a substitution inside one.
let braceExpansionDepth = 0;

/**
 * Split a shell script into simple commands, each a list of unquoted words, in one linear scan,
 * and append them to `sink`. Separators are `&&`, `||`, `;`, `|`, `&`, newline and grouping
 * parens. Redirections, their targets, comments and quoted-delimiter heredoc bodies are dropped;
 * the bodies of `$(...)` and backticks, in words and in unquoted-delimiter heredoc bodies, are
 * parsed as commands of their own. With `inSubstitution`, the scan stops at the `)` that closes the
 * substitution. Returns the index where the scan stopped.
 */
function parseScript(
  s: string,
  start: number,
  inSubstitution: boolean,
  depth: number,
  sink: string[][],
  scan: ScanState,
  // `$((`: the caller consumed the first paren, so the body is already inside arithmetic and the
  // second paren is the one this scan sees open.
  inArithmetic = false,
  // A `$(` in double quotes or a heredoc body: where bash 3.2 ends it early, the rest is read as
  // that string or body.
  quotedSubstitution: QuotedSubstitution = false,
): number {
  if (depth > MAX_SUBSTITUTION_DEPTH) {
    throw new CommandNestingLimitError(`more than ${MAX_SUBSTITUTION_DEPTH} nested substitutions`);
  }
  if (depth > 0 && !inArithmetic) scan.runtimeBody = true;
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let wordQuoted = false;
  let dropNextWord = false;
  let nextWordIsWritten = false;
  let wordAfterBang = false;
  let heredocNext: { stripTabs: boolean } | null = null;
  let pending: PendingHeredoc[] = [];
  let boundHeredocs = 0;
  let parenDepth = 0;
  // The depth the innermost `(( ... ))` opened at, or null outside one.
  let arithmeticStart: number | null = inArithmetic ? 0 : null;
  // The commands pushed since an arithmetic body opened, until the `)` that balances its second
  // paren shows whether it is arithmetic; null outside one, and in a `((` that opens no command
  // (`cat <((nx reset))` and zsh's `: =((nx reset))` run the reset in a subshell).
  let arithmeticBody: string[][] | null = inArithmetic ? [] : null;
  // Where that body's text starts, and the paren depth just outside its second paren.
  let arithmeticBodyFrom = start;
  let arithmeticBodyOuterDepth = 0;
  // Unclosed `[`, whichever kind. Only a `]` closes one: a separator does not, since
  // `echo $[(1)<<EOF` holds the arithmetic open past the `(`.
  let openBrackets = 0;
  let inConditional = false;
  // Whether the current `[[` compares numbers, and whether any of its words expands.
  let conditionalNumeric = false;
  let conditionalExpanded = false;
  let conditionalLiteral = true;
  let conditionalTerminalDescriptor = false;
  // Whether `word` holds an expansion.
  let expanded = false;
  const markExpanded = (): void => {
    expanded = true;
    if (arithmeticStart !== null) scan.computesName = true;
  };
  // The opening depth and heredoc count distinguish redirections declared inside the parens.
  let wordParens: { depth: number; heredocs: number }[] | undefined;
  let heredocsDeclared = 0;
  // The indices of `word` that came from unquoted text, for `expandBraces`.
  let literal = new Set<number>();
  // The indices of `word` holding a `$` or backtick the shell takes literally: escaped or in `'...'`.
  let inert = new Set<number>();
  const appendInert = (text: string): void => {
    for (let j = 0; j < text.length; j++) if (text[j] === "$" || text[j] === "`") inert.add(word.length + j);
    word += text;
  };
  // A word holding a `[` names no array, so the name test runs once per word, not once per `[`:
  // each test flattens the word, which made a long `a[a[a[...` word quadratic.
  let wordHasBracket = false;
  // Where the first body line with a stray `)` starts in a quoted substitution, or -1.
  let quotedStrayFrom = -1;
  // Whether an earlier body line in this quoted substitution left a quote open at its end.
  let quotedBodyUnsure = false;
  // Whether the previous physical body line, joined at its `\`-newline, left a `$` right before
  // the next line.
  let quotedBodyDollar = false;
  // Where the command text after the first substitution heredoc body holding a `'`, `"` or
  // backtick starts, or -1.
  let afterQuotedBodyFrom = -1;
  // The closers that body leaves open past its delimiter.
  let bodyOpenClosers: string[] = [];
  let i = start;

  const checkQuotedStray = (end: number): void => {
    if (quotedSubstitution && quotedStrayFrom >= 0 && hasLiveTextExpansion(s.slice(quotedStrayFrom, end), quotedSubstitution)) {
      throw heredocCloseParenError();
    }
  };

  // Runs at the `)` that closes the substitution, so that `)` itself is not in the slice.
  const checkAfterQuotedBody = (end: number): void => {
    if (afterQuotedBodyFrom >= 0 && AFTER_QUOTED_BODY_HAZARD.test(s.slice(afterQuotedBodyFrom, end))) {
      throw heredocCloseParenError();
    }
  };

  // Runs at the `)` that closes the substitution, at `closeAt`. A quote the body left open makes bash
  // 3.2 read that `)` as quoted, so a later closer of the same kind closes it and the substitution
  // runs on to a later `)`. The outer closing `"` of a quoted `$(` counts as a later quote.
  // Any open closer counts, not only the innermost: a later one of the outer kinds closes the
  // frames in order.
  const checkBodyOpenQuote = (closeAt: number): void => {
    if (bodyOpenClosers.some((c) => s.indexOf(c, closeAt + 1) >= 0)) throw heredocCloseParenError();
  };

  const opensConditional = (): boolean => word === "[[" && !wordQuoted;

  const endWord = (): void => {
    if (!inWord) return;
    // Quoted prose may show a subscript with an escaped `$`, which the shell does not expand.
    const shellExpands = expanded && hasArithmeticExpansion(word.replace(/[$`]/g, (c: string, j: number) => (inert.has(j) ? "_" : c)));
    // Inside the parens of an array literal a leading `[` is a subscript, which the scan reads after a name.
    const element = wordParens?.length && word.startsWith("[") ? `_${word}` : word;
    const assigns = SUBSCRIPT_ASSIGNMENT.test(word) && hasArithmeticExpansion(element);
    if (shellExpands || assigns) scan.computesName = true;
    if (wordParens?.length && SUBSCRIPT_ASSIGNMENT.test(word)) {
      recordSubscript(scan, word);
    }
    if (heredocNext) {
      if (expandBraces(word, literal).join(" ") !== word) {
        throw new AmbiguousQuotingError("a brace expansion in a heredoc delimiter");
      }
      pending.push({ delimiter: word, stripTabs: heredocNext.stripTabs, expands: !wordQuoted, readsData: false });
      heredocsDeclared++;
      heredocNext = null;
    } else if (dropNextWord) {
      dropNextWord = false;
      if (nextWordIsWritten) {
        const computed = expanded || [...literal].some((j) => "*?[{".includes(word[j]));
        scan.writeTargets.push({ word, computed });
        // zsh reads `>!f` and `>! f` as `>|f`, bash as a file named `!f` or `!`. Both are recorded, and the words of
        // the command stay as bash reads them, so no command after it is hidden from the deny rules.
        if (word.startsWith("!") && !wordQuoted) {
          if (word === "!") wordAfterBang = true;
          else scan.writeTargets.push({ word: word.slice(1), computed });
        }
      }
    } else {
      if (opensConditional()) {
        inConditional = true;
        conditionalNumeric = false;
        conditionalExpanded = false;
        conditionalLiteral = true;
        conditionalTerminalDescriptor = false;
      } else if (inConditional && word === "]]" && !wordQuoted) {
        inConditional = false;
        if (conditionalNumeric && conditionalExpanded) scan.computesName = true;
        if (conditionalNumeric) recordRuntimeBody(scan, conditionalLiteral);
      } else if (inConditional) {
        if (conditionalTerminalDescriptor) recordRuntimeBody(scan, isKnownIntegerOperand(word));
        conditionalTerminalDescriptor = word === "-t";
        conditionalNumeric ||= NUMERIC_CONDITION.test(word);
        conditionalExpanded ||= ARITHMETIC_EXPANSION.test(word);
        conditionalLiteral &&=
          !expanded && (NUMERIC_CONDITION.test(word) || LITERAL_NUMERIC_OPERAND.test(word) || word === "!");
      }
      if (inSubstitution && word === "case" && !wordQuoted) {
        throw new AmbiguousQuotingError("`case` inside `$(...)`");
      }
      const braced = expandBraces(word, literal);
      if (wordAfterBang) {
        wordAfterBang = false;
        const computed = expanded || [...literal].some((j) => "*?[{".includes(word[j]));
        scan.writeTargets.push({ word, computed });
      }
      if ([...literal].some((j) => "*?[".includes(word[j]))) {
        for (const item of braced) scan.globWords.add(item);
      }
      if (expanded) {
        for (const item of braced) scan.expandedWords.add(item);
      }
      words.push(...braced);
    }
    word = "";
    literal = new Set();
    inert = new Set();
    wordHasBracket = false;
    inWord = false;
    wordQuoted = false;
    expanded = false;
  };

  const endCommand = (): void => {
    endWord();
    if (boundHeredocs < pending.length) {
      // The body arrives after the newline, when the parser has already moved past its consumer.
      const executable = words.find((word) => !COMMAND_INTRODUCERS.has(word) && !ASSIGNMENT.test(word));
      const readsData = executable !== undefined && HEREDOC_DATA_READERS.has(executable);
      for (; boundHeredocs < pending.length; boundHeredocs++) pending[boundHeredocs].readsData = readsData;
    }
    if (words.length > 0) {
      sink.push(words);
      arithmeticBody?.push(words);
      if (depth === 0) scan.writtenCommands.add(words);
    }
    words = [];
    dropNextWord = false;
    heredocNext = null;
  };

  const parseSubstitutions = (body: string): void => {
    const firstDollarBrace = body.indexOf("${");
    // Quotes in a body quote nothing, but a `$'` is counted only outside a `'...'` that opens and
    // closes on one line, so `grep 'foo$' f` in a body stays allowed.
    let lineQuote = "";
    if (hasArithmeticExpansion(body.replace(/\\[\\$`]/g, "__"))) scan.computesName = true;
    let j = 0;
    while (j < body.length) {
      if (body[j] === "\\") {
        j += 2;
      } else if (body[j] === "$" && body[skipLineContinuations(body, j + 1)] === "(") {
        const open = skipLineContinuations(body, j + 1);
        j =
          parseScript(
            body,
            open + 1,
            true,
            depth + 1,
            sink,
            scan,
            body[skipLineContinuations(body, open + 1)] === "(",
            "heredoc",
          ) + 1;
      } else if (body[j] === "`") {
        const end = closingQuote(body, j + 1, "`");
        // After a `${` in a heredoc body, zsh drops the `\` before a `"` in a backtick body and bash keeps it.
        if (firstDollarBrace >= 0 && firstDollarBrace + 2 <= j && body.slice(j + 1, end).includes('\\"')) {
          throw new AmbiguousQuotingError('`\\"` in a heredoc backtick body after `${`');
        }
        parseScript(unescapeBacktickBody(body.slice(j + 1, end), false), 0, false, depth + 1, sink, scan);
        j = end + 1;
      } else {
        const ch = body[j];
        if (ch === "\n" || ch === lineQuote) lineQuote = "";
        else if (!lineQuote && (ch === "'" || ch === '"')) lineQuote = ch;
        else if (ch === "$" && lineQuote !== "'" && body[skipLineContinuations(body, j + 1)] === "'") {
          scan.ansiCQuoted = true;
        } else if (ch === "$" && body[skipLineContinuations(body, j + 1)] === "{") {
          checkWrittenName(body, skipLineContinuations(body, j + 1), scan);
        } else if (ch === "$" && body[skipLineContinuations(body, j + 1)] === "[") {
          scan.computesName = true;
          recordRuntimeBody(scan, false);
        } else if (ch === "$") {
          recordUnbracedSubscript(body, skipLineContinuations(body, j + 1), scan);
        }
        j++;
      }
    }
  };

  const skipHeredocBodies = (): void => {
    // bash 3.2 finds the end of an unquoted `$(`, `<(` or `>(` by counting parens through heredoc
    // bodies too, so it ends one at a body line's stray `)` and runs the lines after it as
    // commands, where zsh reads them as body.
    const parensEndSubstitution = (inSubstitution && !quotedSubstitution) || (wordParens?.length ?? 0) > 0;
    for (const heredoc of pending) {
      if (scan.delimiterMissing) break;
      const bodyStart = i;
      let bodyEnd = -1;
      while (i < s.length) {
        const lineStart = i;
        let lineEnd = s.indexOf("\n", i);
        if (lineEnd < 0) lineEnd = s.length;
        // Under an unquoted delimiter both shells join a body line ending in an odd run of
        // backslashes to the next before comparing it, so `EO\` + newline + `F` ends the body.
        const parts = [s.slice(i, lineEnd)];
        let partStart = i;
        while (heredoc.expands && lineEnd < s.length && endsInOddBackslashes(s, partStart, lineEnd)) {
          parts[parts.length - 1] = parts[parts.length - 1].slice(0, -1);
          partStart = lineEnd + 1;
          lineEnd = s.indexOf("\n", partStart);
          if (lineEnd < 0) lineEnd = s.length;
          parts.push(s.slice(partStart, lineEnd));
        }
        let line = parts.join("");
        if (heredoc.stripTabs) {
          // `<<-` strips leading tabs from the joined line in bash but from the first physical
          // line only in zsh, so `\` + newline + tab + `EOF` ends the body in bash alone.
          const zshLine = parts[0].replace(/^\t+/, "") + parts.slice(1).join("");
          line = line.replace(/^\t+/, "");
          if ((line === heredoc.delimiter) !== (zshLine === heredoc.delimiter)) {
            throw new AmbiguousQuotingError("a `<<-` body line continued onto a tab");
          }
        }
        i = lineEnd + 1;
        if (parensEndSubstitution) {
          if (mayEndSubstitution(line)) throw heredocCloseParenError();
        } else if (inSubstitution && quotedStrayFrom < 0) {
          const { stray, unsure } = scanQuotedBodyLine(line, quotedBodyDollar);
          if (stray || (quotedBodyUnsure && line.includes(")"))) quotedStrayFrom = lineStart;
          quotedBodyUnsure ||= unsure;
        }
        if (!heredoc.expands) {
          const continued = endsInOddBackslashes(line, 0, line.length);
          const joined = line.slice(0, -1);
          quotedBodyDollar = continued && (joined.endsWith("$") || (joined === "" && quotedBodyDollar));
        }
        if (line === heredoc.delimiter) {
          // The `$\` of a delimiter line carries its `$` into the command text after the body.
          if ((inSubstitution || parensEndSubstitution) && quotedBodyDollar) throw heredocCloseParenError();
          bodyEnd = lineStart;
          break;
        }
      }
      if (bodyEnd < 0) {
        scan.delimiterMissing = true;
        i = bodyStart;
        break;
      }
      const bodyText = s.slice(bodyStart, bodyEnd);
      if (inSubstitution || parensEndSubstitution) {
        if (afterQuotedBodyFrom < 0 && QUOTE.test(bodyText)) afterQuotedBodyFrom = i;
        // bash scans the delimiter line too: a quote in the delimiter word stays open.
        bodyOpenClosers.push(...openBodyClosers(s.slice(bodyStart, i), braceExpansionDepth === 0 && !quotedSubstitution, braceExpansionDepth > 0));
      }
      if (!heredoc.readsData && !scan.ansiCQuoted && usesAnsiCQuotingInBody(bodyText)) {
        scan.ansiCQuoted = true;
      }
      if (heredoc.expands) parseSubstitutions(bodyText);
    }
    pending = [];
    boundHeredocs = 0;
  };

  // `$(...)` or a backtick body starting at `i`: its commands run too. Returns true when one was
  // consumed.
  const consumeSubstitution = (inDoubleQuotes: boolean): boolean => {
    if (s[i] === "$" && s[skipLineContinuations(s, i + 1)] === "(") {
      const open = skipLineContinuations(s, i + 1);
      i =
        parseScript(
          s,
          open + 1,
          true,
          depth + 1,
          sink,
          scan,
          s[skipLineContinuations(s, open + 1)] === "(",
          inDoubleQuotes ? "double" : false,
        ) + 1;
    } else if (s[i] === "`") {
      const end = closingQuote(s, i + 1, "`");
      parseScript(unescapeBacktickBody(s.slice(i + 1, end), inDoubleQuotes), 0, false, depth + 1, sink, scan);
      i = end + 1;
    } else {
      return false;
    }
    // Both shells end the body at a line holding the substitution's raw text, which the
    // placeholder does not keep.
    if (heredocNext) throw new AmbiguousQuotingError("a substitution in a heredoc delimiter");
    word += SUBSTITUTION_PLACEHOLDER;
    inWord = true;
    markExpanded();
    return true;
  };

  // `${...}` starting at `i` is part of one word, whatever spaces, `#` or `;` it holds, and its
  // substitutions still run. A `"` inside it opens a quote in which `}` is literal. In a
  // double-quoted context bash reads `'...'` directly inside `${...}` as quoting and zsh does
  // not, so the two shells end the word in different places; that form is refused. So is `$${`,
  // which bash reads as `$$` and `{` and zsh as `$` and `${`, and `${...}` in a heredoc delimiter,
  // whose quotes the delimiter would keep.
  const refuseAmbiguousExpansion = (): void => {
    if (heredocNext) throw new AmbiguousQuotingError("`${...}` in a heredoc delimiter");
    if (followsUnescapedDollar(s, i)) throw new AmbiguousQuotingError("`$${`");
  };
  const consumeParameterExpansion = (inDoubleQuotes: boolean): boolean => {
    if (s[i] !== "$" || s[skipLineContinuations(s, i + 1)] !== "{") return false;
    braceExpansionDepth++;
    try {
      return consumeBraceExpansion(inDoubleQuotes);
    } finally {
      braceExpansionDepth--;
    }
  };

  const consumeBraceExpansion = (inDoubleQuotes: boolean): boolean => {
    refuseAmbiguousExpansion();
    inWord = true;
    markExpanded();
    // One entry per open `${`: whether a `"` opened directly inside it is still open.
    const quoteOpen: boolean[] = [];
    let openQuotes = 0;
    while (i < s.length) {
      const ch = s[i];
      const top = quoteOpen.length - 1;
      if (ch === "$" && s[skipLineContinuations(s, i + 1)] === "{") {
        refuseAmbiguousExpansion();
        checkWrittenName(s, skipLineContinuations(s, i + 1), scan);
        quoteOpen.push(false);
        word += "${";
        i = skipLineContinuations(s, i + 1) + 1;
      } else if (ch === "}" && !quoteOpen[top]) {
        quoteOpen.pop();
        word += ch;
        i++;
        if (quoteOpen.length === 0) return true;
      } else if (ch === "\\") {
        word += s.slice(i, i + 2);
        i += 2;
      } else if (ch === '"') {
        quoteOpen[top] = !quoteOpen[top];
        openQuotes += quoteOpen[top] ? 1 : -1;
        word += ch;
        i++;
      } else if (ch === "'" && !quoteOpen[top]) {
        if (inDoubleQuotes || openQuotes > 0) {
          throw new AmbiguousQuotingError("`'` inside a double-quoted `${...}`");
        }
        const dollar = dollarBefore(s, i);
        if (dollar >= 0) scan.ansiCQuoted = true;
        const end = singleQuoteEnd(s, i, dollar);
        word += s.slice(i, end + 1);
        i = end + 1;
      } else if (ch === "`" && s.slice(i + 1, closingQuote(s, i + 1, "`")).includes('\\"')) {
        // Whether the `\` before that `"` survives depends on the quotes open around each `${`, and
        // bash and zsh track those differently.
        throw new AmbiguousQuotingError('`\\"` in a backtick body inside `${...}`');
      } else if (!consumeSubstitution(inDoubleQuotes || openQuotes > 0)) {
        if (ch === "$" && s[skipLineContinuations(s, i + 1)] === "'") scan.ansiCQuoted = true;
        if (ch === "$") recordUnbracedSubscript(s, skipLineContinuations(s, i + 1), scan);
        // bash runs an unquoted process substitution in a default value, `bash < ${x:-<(...)}`, and
        // zsh runs `=(...)` there too.
        const unquoted = !inDoubleQuotes && openQuotes === 0;
        if (unquoted && "<>=".includes(ch) && s[skipLineContinuations(s, i + 1)] === "(") {
          scan.fed = true;
        }
        word += ch;
        i++;
      }
    }
    return true;
  };

  while (i < s.length) {
    const ch = s[i];

    if (ch === "\\") {
      if (s[i + 1] !== "\n" && i + 1 < s.length) {
        appendInert(s[i + 1]);
        inWord = true;
        wordQuoted = true;
      }
      i += 2;
      continue;
    }

    if (ch === "'") {
      let end = s.indexOf("'", i + 1);
      if (end < 0) end = s.length;
      appendInert(s.slice(i + 1, end));
      inWord = true;
      wordQuoted = true;
      i = end + 1;
      continue;
    }

    // `$'...'` is kept raw, `$` and all. bash and zsh decode its escapes differently, so decoding
    // it here would match one shell and miss the other. In a heredoc delimiter both shells drop
    // the `$`, so it is dropped there, and an escape there would end the body on a line the raw
    // text does not spell.
    // `$"..."` is a locale-translated double-quoted string.
    if (ch === "$") {
      const next = skipLineContinuations(s, i + 1);
      if (s[next] === "[") throw new AmbiguousQuotingError("`$[...]` arithmetic");
      if (s[next] === "'") scan.ansiCQuoted = true;
      if (heredocNext && s[next] === "'" && s.slice(next + 1, closingQuote(s, next + 1, "'")).includes("\\")) {
        throw new AmbiguousQuotingError("an escape in a `$'...'` heredoc delimiter");
      }
      if (s[next] === '"' || (heredocNext && s[next] === "'")) {
        i = next;
        continue;
      }
      if (s[next] === "'") {
        const end = singleQuoteEnd(s, next, i);
        const body = s.slice(next + 1, end);
        // With no escape to decode, both shells read a lone `$'x'` as `x`.
        word += (body.includes("\\") || followsUnescapedDollar(s, i) ? "$" : "") + body;
        inWord = true;
        wordQuoted = true;
        i = end + 1;
        continue;
      }
      if (UNBRACED_EXPANSION.test(s[next] ?? "")) {
        markExpanded();
        recordUnbracedSubscript(s, next, scan);
      }
    }

    if (ch === '"') {
      inWord = true;
      wordQuoted = true;
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\" && i + 1 < s.length && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== "\n") appendInert(s[i + 1]);
          i += 2;
        } else if (!consumeParameterExpansion(true) && !consumeSubstitution(true)) {
          if (s[i] === "$" && s[skipLineContinuations(s, i + 1)] === "'") scan.ansiCQuoted = true;
          if (s[i] === "$" && UNBRACED_EXPANSION.test(s[skipLineContinuations(s, i + 1)] ?? "")) {
            markExpanded();
            recordUnbracedSubscript(s, skipLineContinuations(s, i + 1), scan);
          }
          if (s[i] === "$" && s[skipLineContinuations(s, i + 1)] === "[") {
            scan.computesName = true;
            recordRuntimeBody(scan, false);
          }
          word += s[i];
          i++;
        }
      }
      i++;
      continue;
    }

    if (consumeParameterExpansion(false) || consumeSubstitution(false)) continue;

    if (ch === " " || ch === "\t") {
      endWord();
      i++;
      continue;
    }

    if (ch === "\n") {
      endCommand();
      i++;
      skipHeredocBodies();
      continue;
    }

    // A condition can read an unquoted parenthesis as a regex token or a group delimiter.
    if ((ch === "(" && (inConditional || opensConditional())) || (ch === "#" && inConditional && !inWord)) {
      throw new AmbiguousQuotingError("unquoted `(` or `#` inside `[[...]]`");
    }

    // A `#` opening a word inside arithmetic reads two ways: zsh takes `#x` as the character code of
    // `$x`, and a `((` that turns out to be two subshells, as in `((echo hi); # it's`, makes it a
    // comment in both shells. Reading it as a word lets a quote in that comment swallow the next
    // line's command, and reading it as a comment skips the rest of `$(( #x )); nx reset`, so it is
    // refused either way.
    if (ch === "#" && !inWord && arithmeticStart !== null) {
      throw new AmbiguousQuotingError("a `#` opening a word inside arithmetic");
    }
    if (ch === "#" && !inWord) {
      let before = i - 1;
      while (s[before] === "\n" && endsInOddBackslashes(s, start, before)) before -= 2;
      const preceding = s[before];
      if (preceding === ")") {
        throw new AmbiguousQuotingError("a comment marker directly after a closing parenthesis");
      }
      if (inSubstitution || (wordParens?.length ?? 0) > 0) {
        if (preceding !== " " && preceding !== "\t" && preceding !== "\n") {
          throw new AmbiguousQuotingError("a comment marker without preceding whitespace inside a substitution");
        }
      }
      const lineEnd = s.indexOf("\n", i);
      i = lineEnd < 0 ? s.length : lineEnd;
      continue;
    }

    if (ch === ">" || ch === "<" || (ch === "&" && s[i + 1] === ">")) {
      const second = skipLineContinuations(s, i + 1);
      const third = skipLineContinuations(s, second + 1);
      // Marked before the arithmetic branch: a `((` that never closes as `))` is two subshells to
      // both shells, so `((true); bash <(echo nx reset))` runs the substitution.
      if ((ch === "<" && s[second] === "<") || s[second] === "(" || s[third] === "(") scan.fed = true;
      if ((ch === "<" || ch === ">") && s[second] === "(") scan.runtimeBody = true;
      // Inside arithmetic these are operators, and `<<` is a left shift rather than a heredoc. Both
      // shells then run the line below as a command, where a heredoc reading would skip it as body,
      // so a `<<` there is refused rather than read either way. The other operators fall through
      // as operators.
      if (arithmeticStart !== null) {
        if (ch === "<" && s[skipLineContinuations(s, i + 1)] === "<") {
          throw new AmbiguousQuotingError("`<<` inside `((...))`");
        }
        i++;
        continue;
      }
      // An unclosed `[` reads two ways and only the `<<` reads with it: bash opens a real heredoc
      // for the glob in `echo a[1<<EOF`, and takes a shift inside the subscript in `a[1<<EOF`,
      // running the line below it. Taking the shift for both would read a body line as a command,
      // where one apostrophe in the body quotes the command away; taking the heredoc for both
      // skips a command line as body. Neither is safe to guess, so the script is refused. Every
      // other operator still redirects, whichever way the bracket reads, and a here-string opens
      // no body: those fall through, or `echo [; >/dev/null nx reset` would leave `/dev/null`
      // standing as the command word.
      if (
        openBrackets > 0 &&
        ch === "<" &&
        s[skipLineContinuations(s, i + 1)] === "<" &&
        s[skipLineContinuations(s, skipLineContinuations(s, i + 1) + 1)] !== "<"
      ) {
        throw new AmbiguousQuotingError("`<<` inside an unclosed `[`");
      }
      // A descriptor is unquoted: in `env -u '2'>/dev/null nx reset` the `2` is env's value.
      if (inWord && !wordQuoted && REDIRECTION_FD.test(word)) {
        word = "";
        literal = new Set();
        wordHasBracket = false;
        inWord = false;
      }
      endWord();
      if (ch === "<" && s[second] === "<" && s[third] === "<") {
        i = third + 1;
        dropNextWord = true;
        nextWordIsWritten = false;
      } else if (ch === "<" && s[second] === "<") {
        const stripTabs = s[third] === "-";
        i = stripTabs ? third + 1 : third;
        heredocNext = { stripTabs };
      } else {
        i += ch === "&" ? 2 : 1;
        nextWordIsWritten = ch !== "<" || s[i] === ">";
        if (">&|".includes(s[i] ?? "") || (ch === "<" && s[i] === ">")) i++;
        dropNextWord = true;
      }
      continue;
    }

    if (ch === ")" && inSubstitution && parenDepth === 0) {
      endCommand();
      if (pending.length > 0) throw sameLineHeredocError();
      checkQuotedStray(i);
      checkAfterQuotedBody(i);
      checkBodyOpenQuote(i);
      return i;
    }

    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")") {
      if (ch === "|") {
        const next = skipLineContinuations(s, i + 1);
        if (s[next] === "|") {
          endCommand();
          i = next + 1;
          continue;
        }
        scan.fed = true;
      }
      // A word-initial `=(` is zsh's process substitution, which the Bash tool's zsh runs: `bash
      // =(echo nx reset)` runs the reset. An `a=(...)` array assignment is not one.
      const zshProcessSubstitution = ch === "(" && word === "=" && !wordQuoted;
      if (zshProcessSubstitution) {
        scan.fed = true;
        scan.runtimeBody = true;
      }
      if (ch === "(" && (inWord || "<>".includes(s[charBefore(s, i)]))) {
        (wordParens ??= []).push({ depth: parenDepth, heredocs: heredocsDeclared });
      }
      if (ch === "(") {
        const literalControlWord = !wordQuoted && ARITHMETIC_COMMAND_LEADERS.has(word);
        if (
          inWord && !zshProcessSubstitution && !ASSIGNMENT.test(word) && !literalControlWord &&
          !(IDENTIFIER.test(word) && s[i + 1] === ")")
        ) recordRuntimeBody(scan, false);
        // A keyword can run straight into the parens, as `for((i=0;i<1;i++))` does, so the word
        // in hand does not rule arithmetic out. Reading a subshell opened right after a word as
        // arithmetic would only read a heredoc as a shift, which leaves the body as commands.
        if (arithmeticStart === null && s[skipLineContinuations(s, i + 1)] === "(") {
          arithmeticStart = parenDepth;
          const opensCommand =
            (!inWord || (word === "for" && !wordQuoted)) &&
            words.every((leader) => ARITHMETIC_COMMAND_LEADERS.has(leader)) &&
            !"<>".includes(s[charBefore(s, i)]);
          if (opensCommand) {
            // The words in hand are a command of their own, not part of the body.
            endCommand();
            arithmeticBody = [];
            arithmeticBodyFrom = i;
            arithmeticBodyOuterDepth = parenDepth + 1;
          }
        }
        parenDepth++;
      }
      if (ch === ")") {
        // The delimiter in hand was declared inside the parens this `)` closes.
        endWord();
        parenDepth = Math.max(0, parenDepth - 1);
        if (arithmeticStart !== null && parenDepth <= arithmeticStart) arithmeticStart = null;
        // bash and zsh take `((` for arithmetic only when the `)` balancing its second paren is
        // followed at once by another: `((true); nx reset)` is two subshells and runs the reset.
        if (arithmeticBody !== null && parenDepth === arithmeticBodyOuterDepth) {
          endCommand();
          if (s[i + 1] !== ")") {
            // A `$((` that does not close as `))` is a substitution holding a subshell.
            if (inArithmetic && arithmeticBodyOuterDepth === 0) scan.runtimeBody = true;
          } else {
            const body = s.slice(arithmeticBodyFrom, i);
            if (ARITHMETIC_EXPANSION.test(body)) scan.computesName = true;
            const plainArithmetic = isPlainArithmetic(body);
            recordRuntimeBody(scan, isLiteralNumericExpression(body) && plainArithmetic);
            if (plainArithmetic) for (const command of arithmeticBody) scan.arithmeticBodies.add(command);
          }
          arithmeticBody = null;
        }
        const innermost = wordParens?.at(-1);
        if (innermost?.depth === parenDepth) {
          wordParens?.pop();
          checkAfterQuotedBody(i);
          checkBodyOpenQuote(i);
          if (!inSubstitution && wordParens?.length === 0) {
            afterQuotedBodyFrom = -1;
            bodyOpenClosers = [];
          }
          // Every heredoc still pending was declared after the last newline, so with one declared
          // since this paren opened, a pending one is inside it.
          if (pending.length > 0 && heredocsDeclared > innermost.heredocs) throw sameLineHeredocError();
        }
      }
      endCommand();
      i++;
      continue;
    }

    // Every unquoted `[` counts, whether it opens a glob, a `$[ ... ]` or an array subscript:
    // the readings differ only for a `<<` inside, which the redirection branch above refuses
    // rather than pick between. A quoted or escaped `[` never reaches here.
    if (ch === "[") {
      openBrackets++;
    } else if (ch === "]" && openBrackets > 0) {
      openBrackets--;
    }

    // bash reads `a[i j]=x` as one assignment word, `[...]` and all, when it opens a command, and
    // ends the subscript at the `]` that balances its `[`, so `a[b[1]]=x` is an assignment too.
    // Both shapes are refused in any position, since the scan does not track which word opens one.
    const namesArray = ch === "[" && !wordHasBracket && IDENTIFIER.test(word);
    if (ch === "[") wordHasBracket = true;
    if (namesArray) {
      const { nextClose, nextSeparator, balancingClose } = bracketIndex(s);
      const close = nextClose[i + 1];
      const separator = nextSeparator[i + 1];
      if (close >= 0 && /^\+?=/.test(s.slice(close + 1, close + 3)) && separator >= 0 && separator < close) {
        throw new AmbiguousQuotingError("a separator inside an assignment's `[...]`");
      }
      const balanced = balancingClose[i];
      if (balanced >= 0 && balanced !== close && /^\+?=/.test(s.slice(balanced + 1, balanced + 3))) {
        throw new AmbiguousQuotingError("a nested `[...]` inside an assignment's `[...]`");
      }
    }

    literal.add(word.length);
    word += ch;
    inWord = true;
    i++;
  }

  endCommand();
  checkQuotedStray(s.length);
  checkAfterQuotedBody(s.length);
  return s.length;
}

// Words that only introduce the command after them. `noglob`, `nocorrect` and `-` are zsh's
// precommand modifiers: zsh runs `noglob nx reset` and `- nx reset` as `nx reset`.
const COMMAND_INTRODUCERS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "noglob",
  "nocorrect",
  "-",
]);

/** The characters `env -S` reads differently than this parser. See `EnvSplitStringScriptError`. */
const ENV_SPLIT_STRING_UNREADABLE = /[\\$\n\v\f\r;&|()<>{`]/;

/**
 * The part of an `env -S` string that runs, cut at the comment env starts on a word-initial `#`.
 * env appends its argv words to whatever the string left, so the comment swallows the string's own
 * tail and not them: `env -S 'echo hi # x' TAIL` printed `hi TAIL` and `env -S '#' echo P` printed P
 * on BSD env. A `#` inside quotes or mid-word is text: `env -S "echo 'a #b' x" TAIL` printed
 * `a #b x TAIL` and `env -S 'echo a#b'` printed `a#b`. No `\` reaches here, so no escape can hide a
 * quote from this scan.
 */
function beforeEnvSplitComment(split: string): string {
  let inSingle = false;
  let inDouble = false;
  let atWordStart = true;
  for (let i = 0; i < split.length; i++) {
    const ch = split[i];
    if (ch === "#" && atWordStart && !inSingle && !inDouble) return split.slice(0, i);
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    atWordStart = !inSingle && !inDouble && /\s/.test(ch);
  }
  return split;
}

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
// A script operand that may name the shell's stdin or an inherited descriptor, which a heredoc,
// here-string or pipe on the line can feed: any path ending in `stdin` or `fd/<n>`, any glob, and
// any expansion beside a literal `/dev/`, `/proc/` or `stdin`. An operand wholly built by an
// expansion (`$X`, `$(...)`) is let through: refusing every `$` would refuse many ordinary commands.
// A bare `=` is what the parse leaves of zsh's `=(...)`, whose `(` it reads as a subshell.
const STDIN_SCRIPT = /^[-=]$|(?:^|\/)(?:stdin|fd\/+\d+)$|[?*[]|^(?=.*\$).*(?:\/dev\/|\/proc\/|stdin)/;
// The two helpers below are loops, not `.replace` regexes: `/\/+$/`, `/\d+$/` and `\$\{[^}]*\}` each
// retry from every position of a long run of `/`, digits or unclosed `${`, which is quadratic.
const trimEnd = (s: string, trimmed: (c: string) => boolean): string => {
  let end = s.length;
  while (end > 0 && trimmed(s[end - 1])) end--;
  return s.slice(0, end);
};
// Drops each `$name`, `${...}` and `$()`; an unclosed `${` stays as text.
const removeExpansions = (operand: string): string => {
  let out = "";
  let kept = 0;
  let closeMissing = false;
  for (let i = 0; i < operand.length; i++) {
    if (operand[i] !== "$") continue;
    let end = i + 1;
    while (end < operand.length && /\w/.test(operand[end])) end++;
    if (end === i + 1 && operand[end] === "{" && !closeMissing) {
      const close = operand.indexOf("}", end);
      if (close < 0) closeMissing = true;
      else end = close + 1;
    } else if (end === i + 1 && operand.startsWith("()", end)) {
      end += 2;
    }
    if (end === i + 1) continue;
    out += operand.slice(kept, i);
    kept = end;
    i = end - 1;
  }
  return out + operand.slice(kept);
};
// A bare `<n>` names a descriptor after `cd /dev/fd`.
const STDIN_PATH_END = /(?:^|\/)(?:stdin|(?:fd\/+)?\d+)$/;
const STDIN_PATHS = ["devstdin", "devfd", "procselffd"];

const isSubsequence = (part: string, whole: string): boolean => {
  let k = 0;
  for (const c of whole) if (c === part[k]) k++;
  return k === part.length;
};

// STDIN_SCRIPT, plus the paths an expansion can spell: the operand is read with each expansion
// removed and trailing `/` dropped, and refused when it ends like a stdin path or when, holding an
// expansion, its letters could be all that is left of one (`/de${x}/st${y}`). `$'...'` reaches here
// undecoded, so a `$` beside a `\` may spell anything.
const mayNameStdin = (operand: string): boolean => {
  if (STDIN_SCRIPT.test(operand) || (operand.includes("$") && operand.includes("\\"))) return true;
  const literal = trimEnd(removeExpansions(operand), (c) => c === "/");
  if (STDIN_PATH_END.test(literal)) return true;
  if (!operand.includes("$")) return false;
  const letters = trimEnd(literal.replace(/[./]/g, ""), (c) => c >= "0" && c <= "9");
  return letters !== "" && STDIN_PATHS.some((path) => isSubsequence(letters, path));
};
// A prefix assignment is a word the command follows, and bash writes three forms: `NAME=value`,
// `NAME+=value` and `name[idx]=value`. Measured: `FOO+=x echo P` and `a[0]=1 echo P` both print P
// in bash, and zsh runs the `+=` form too, so all three leave the command after them running.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
// Options whose value is the next word (or the rest of a short-option cluster), per wrapper.
const ENV_VALUE_OPTIONS = new Set([
  "-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string", "-a", "--argv0",
]);
const ENV_SPLIT_OPTIONS = new Set(["-S", "--split-string"]);
const SUDO_VALUE_OPTIONS = new Set([
  "-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from",
  "-D", "--chdir", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T",
  "--command-timeout", "-R", "--chroot",
]);
// Every long option of a Linux build of sudo 1.9.17, value-taking or not, since an abbreviation
// resolves among all of them: `--shel` is `--shell`, and `--s` is ambiguous among `--set-home`,
// `--shell` and `--stdin`. BSD builds add `--auth-type` and `--login-class`.
const SUDO_LONG_OPTIONS = new Set([
  "--askpass", "--background", "--bell", "--chdir", "--chroot", "--close-from", "--command-timeout",
  "--edit", "--group", "--help", "--host", "--list", "--login", "--no-update", "--non-interactive",
  "--other-user", "--preserve-env", "--preserve-groups", "--prompt", "--remove-timestamp",
  "--reset-timestamp", "--role", "--set-home", "--shell", "--stdin", "--type", "--user",
  "--validate", "--version",
]);
// sudo's test for a variable operand: a `=` anywhere, and no `/` or `=` first.
const SUDO_VARIABLE = /^[^/=][^=]*=/;
const TIMEOUT_VALUE_OPTIONS = new Set(["-k", "--kill-after", "-s", "--signal"]);
const NICE_VALUE_OPTIONS = new Set(["-n", "--adjustment"]);
const NPM_EXEC_VALUE_OPTIONS = new Set([
  "--package", "-c", "--call", "--workspace", "-w", "--prefix", "--cache", "--registry",
  "--userconfig", "--globalconfig", "--loglevel", "--tag",
]);
const NPX_VALUE_OPTIONS = new Set([...NPM_EXEC_VALUE_OPTIONS, "-p"]);
const NPM_EXEC_FLAGS = new Set([
  "-y", "--yes", "--no", "--workspaces", "--include-workspace-root", "--offline", "--prefer-offline",
  "--prefer-online", "--silent", "--json", "--global", "-g", "--help", "-h", "--version", "-v",
]);
const NPM_EXEC_COMMANDS = new Set(["exec", "exe", "x"]);
const NPM_NON_EXEC_COMMANDS = new Set(["install", "i", "add", "ci", "run", "run-script", "test", "start", "stop", "restart"]);
const NPX_FLAGS = new Set([...NPM_EXEC_FLAGS, "--quiet", "-q", "--no-install"]);
const YARN_VALUE_OPTIONS = new Set([
  "--cwd", "--modules-folder", "--cache-folder", "--global-folder", "--mutex", "--registry",
  "--network-timeout", "--use-yarnrc", "--package", "-p",
]);
const YARN_FLAGS = new Set([
  "--silent", "-s", "--verbose", "--offline", "--prefer-offline", "--non-interactive", "--ignore-scripts",
  "--json", "--no-progress", "--no-lockfile", "--no-bin-links", "--no-default-rc",
  "--version", "-v", "--help", "-h",
]);
const YARN_IMPLICIT_COMMANDS = new Set(["install", "add", "remove", "test", "build", "lint", "dev", "typecheck", "clean"]);
const BUNX_VALUE_OPTIONS = new Set(["-p", "--package"]);
const XARGS_VALUE_OPTIONS = new Set([
  "-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s",
  "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var",
]);
const XARGS_ATTACHED_OPTIONS = new Set(["-e", "-i", "-l"]);
const XARGS_LONG_OPTIONS = new Set([
  ...XARGS_VALUE_OPTIONS, "--eof", "--replace", "--max-lines", "--null", "--interactive",
  "--no-run-if-empty", "--open-tty", "--verbose", "--exit", "--show-limits", "--help", "--version",
].filter((option) => option.startsWith("--")));
const FLOCK_VALUE_OPTIONS = new Set([
  "-w", "--wait", "--timeout", "-E", "--conflict-exit-code", "-c", "--command", "--start", "--length",
]);
const FLOCK_LONG_OPTIONS = new Set([
  ...FLOCK_VALUE_OPTIONS, "--shared", "--exclusive", "--unlock", "--nonblock", "--close", "--no-fork",
  "--verbose", "--fcntl", "--start", "--length", "--help", "--version",
].filter((option) => option.startsWith("--")));
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_VALUE_PREDICATES = new Set([
  "-f", "-Bmin", "-Bnewer", "-Btime", "-amin", "-anewer", "-atime", "-cmin", "-cnewer", "-ctime",
  "-flags", "-fstype", "-gid", "-group", "-ilname", "-iname", "-inum", "-ipath", "-iregex", "-iwholename",
  "-links", "-lname", "-maxdepth", "-mindepth", "-mmin", "-mnewer", "-mtime", "-name", "-newer",
  "-path", "-perm", "-regex", "-samefile", "-size", "-type", "-uid", "-user", "-wholename", "-xattrname",
  "-printf", "-fprint", "-fprint0", "-fls", "-context", "-regextype",
]);
const EXEC_VALUE_OPTIONS = new Set(["-a"]);
const TIME_VALUE_OPTIONS = new Set(["-f", "--format", "-o", "--output"]);
const PNPM_VALUE_OPTIONS = new Set([
  "--filter", "-F", "-C", "--dir", "--reporter", "--loglevel", "--registry", "--store-dir",
  "--state-dir", "--npmrc-auth-file", "--https-proxy", "--http-proxy", "--no-proxy",
  "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern", "--workspace-concurrency",
  "--workspace-packages", "--resume-from", "--virtual-store-dir", "--modules-dir", "--global-dir",
  "--userconfig", "--store", "--hoist-pattern", "--public-hoist-pattern", "--prefix",
]);
const PNPM_EXEC_VALUE_OPTIONS = new Set([...PNPM_VALUE_OPTIONS, "-p", "--package"]);
const PNPM_DLX_VALUE_OPTIONS = new Set([
  ...PNPM_EXEC_VALUE_OPTIONS, "--allow-build", "--cpu", "--os", "--libc",
]);
const PNPM_FLAGS = new Set([
  "-c", "--shell-mode", "-r", "--recursive", "-s", "--silent", "-w", "--workspace-root", "--parallel",
  "--stream", "--aggregate-output", "--if-present", "--ignore-scripts", "--frozen-lockfile", "--no-frozen-lockfile",
  "--prefer-offline", "--offline", "--prod", "--dev", "--optional", "--global", "-g", "--help", "-h", "--version", "-v",
]);
const PNPM_ATTACHED_EQUALS_OPTIONS = new Set(["-F"]);
const PNPM_IMPLICIT_COMMANDS = new Set([
  "install", "i", "add", "remove", "update", "test", "build", "lint", "dev", "typecheck", "clean", "nx", "format", "format:check",
]);
// `pnpm recursive exec ...` runs the same command in every package.
const PNPM_FAN_OUT = new Set(["recursive", "multi", "m"]);
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file", "--emulate"]);
const CAFFEINATE_VALUE_OPTIONS = new Set(["-t", "-w"]);
const STDBUF_VALUE_OPTIONS = new Set(["-i", "--input", "-o", "--output", "-e", "--error"]);
const DOAS_VALUE_OPTIONS = new Set(["-u", "-C", "-a"]);
const NO_VALUE_OPTIONS: ReadonlySet<string> = new Set();
const PRINTF_VALUE_OPTIONS = new Set(["-v"]);
const PRINT_VALUE_OPTIONS = new Set(["-v", "-C", "-f", "-u", "-x", "-X"]);
const SIMPLE_SHELL_ARG = /^[A-Za-z0-9_./=+-]+$/;
const PARAMETER_DECLARATIONS = new Set(["typeset", "declare", "local", "export", "readonly", "integer", "float", "private"]);
// `-i`, `-E` and `-F` make the parameter a number, so its value is arithmetic.
const NUMERIC_DECLARATION_OPTION = /^-[A-Za-z]*[iEF]/;
// Builtins that write a parameter an argument names.
const DESTINATION_BUILTINS = new Set([
  "zstyle", "zformat", "strftime", "zparseopts", "regexp-replace", "read", "vared", "getopts",
  "getln", "pcre_match", "sysread", "zregexparse", "zselect", "zstat",
]);
// Commands whose `-v` evaluates the subscript of the name it tests.
const NAME_TESTS = new Set(["test", "[", "[["]);
// Builtins that write a parameter only under one option: the letter that names the parameter, and
// the letters that take a value.
const WRITE_OPTIONS = new Map([
  ["printf", { naming: "v", valued: "v" }],
  ["print", { naming: "v", valued: "vCfuxX" }],
  ["set", { naming: "A", valued: "Ao" }],
]);
// A word that starts this way can be an option once the shell expands it.
const MAY_BECOME_AN_OPTION = /^[-+$`*?[{(]/;
// These expand to digits, so they never become one.
const NUMBER_EXPANSION = /^\$(?:[#?$!]|\{#[A-Za-z_][A-Za-z0-9_]*\})$/;
const WHOLE_EXPANSION = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|\(\)|[0-9@*])$/;
const COMMENT_CONFIGURATION_NAME = /histchars/i;

interface ScannedOptions {
  end: number;
  values: Map<string, string>;
  /** The scan stopped on a `--` terminator, not on a `--` taken as an option's value. */
  terminated: boolean;
}

/**
 * The long option an abbreviation stands for. GNU getopt_long takes any unambiguous prefix of a
 * long option, measured on env (GNU coreutils) 9.7: `--split` and `--s` both act as
 * `--split-string`, `--un` as `--unset`, and `--d` is refused as ambiguous. An abbreviation that
 * is ambiguous among the options here is left as written and takes no value, which is what the
 * tool does with it: it exits on the ambiguity and runs nothing.
 */
function resolveLongOption(written: string, longOptions: ReadonlySet<string>): string {
  let found: string | undefined;
  for (const option of longOptions) {
    if (!option.startsWith(written)) continue;
    if (found !== undefined) return written;
    found = option;
  }
  return found ?? written;
}

interface ScanSettings {
  /** Characters that start an option word; shells also take `+x`. */
  prefixes?: string;
  /** A shell's `-oc pipefail`: a value letter in a cluster takes the next word and the scan goes on. */
  clusterValuesFromNextWord?: boolean;
  /** Add to this map instead of a new one, for options split by a subcommand or a lone `-`. */
  into?: Map<string, string>;
  /** End the scan on these options, for one the caller acts on where the wrapper acts on it. */
  stopAfter?: ReadonlySet<string>;
  /**
   * The wrapper reads long options through getopt_long, which takes unambiguous abbreviations.
   * `true` resolves them among the value-taking options; a set names every long option, for a
   * wrapper whose flags change what it runs.
   */
  abbreviated?: boolean | ReadonlySet<string>;
  attachedOnly?: ReadonlySet<string>;
  knownFlags?: ReadonlySet<string>;
  separateBooleanValues?: ReadonlySet<string>;
  strictPackageOptions?: boolean;
  attachedEquals?: ReadonlySet<string>;
}

/**
 * Read the options that start at `from` the way getopt does. `--` ends them; `--name=value` is
 * one word; any other option in `valueOptions` takes the next word as its value; and in a short
 * cluster such as `-nu root` or `-uroot`, the first value-taking letter takes the rest of the
 * cluster, or the next word when it is last. With `abbreviated`, an unambiguous prefix of a long
 * option is recorded under the full name. A flag without a value is recorded with value "".
 * A `stopAfter` option ends the scan where it is written, so a repeat of it stays in the words
 * after `end` and the first one is the one in `values`.
 */
function scanOptions(
  words: string[],
  from: number,
  valueOptions: ReadonlySet<string>,
  { prefixes = "-", clusterValuesFromNextWord = false, into, stopAfter, abbreviated = false, attachedOnly, knownFlags,
    separateBooleanValues, strictPackageOptions = false, attachedEquals }: ScanSettings = {},
): ScannedOptions {
  const values = into ?? new Map<string, string>();
  const validate = (name: string): void => {
    if (knownFlags && !knownFlags.has(name) && !valueOptions.has(name) && !attachedOnly?.has(name)) {
      throw new AmbiguousQuotingError("a launcher option with unknown argument arity");
    }
  };
  let j = from;
  const flagValue = (name: string): string => {
    if (strictPackageOptions && separateBooleanValues?.has(name) && words[j] === "null") {
      throw new AmbiguousQuotingError("a package-manager Boolean option with an ambiguous value");
    }
    if (separateBooleanValues?.has(name) && (words[j] === "true" || words[j] === "false")) return words[j++];
    return "";
  };
  while (j < words.length && words[j].length > 1 && prefixes.includes(words[j][0])) {
    const word = words[j++];
    if (word === "--") return { end: j, values, terminated: true };
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const written = eq < 0 ? word : word.slice(0, eq);
      const longOptions = abbreviated === true ? valueOptions : abbreviated;
      const name = longOptions ? resolveLongOption(written, longOptions) : written;
      validate(name);
      if (strictPackageOptions && eq >= 0 && knownFlags?.has(name) &&
          (!separateBooleanValues?.has(name) || !["true", "false"].includes(word.slice(eq + 1)))) {
        throw new AmbiguousQuotingError("a package-manager flag with an unmodelled value");
      }
      if (eq >= 0) values.set(name, word.slice(eq + 1));
      else values.set(name, valueOptions.has(name) ? (words[j++] ?? "") : flagValue(name));
      if (stopAfter?.has(name)) break;
      continue;
    }
    if (strictPackageOptions && word.length > 2) {
      const option = word.slice(0, 2);
      if (word[2] !== "=" || !attachedEquals?.has(option) || !valueOptions.has(option)) {
        throw new AmbiguousQuotingError("a package-manager option cluster with ambiguous arity");
      }
      values.set(option, word.slice(3));
      continue;
    }
    let stop = false;
    for (let k = 1; k < word.length; k++) {
      const option = word[0] + word[k];
      validate(option);
      stop = stopAfter?.has(option) ?? false;
      if (attachedOnly?.has(option)) {
        values.set(option, word.slice(k + 1));
        break;
      }
      if (!valueOptions.has(option)) {
        values.set(option, k === word.length - 1 ? flagValue(option) : "");
        if (stop) break;
        continue;
      }
      if (clusterValuesFromNextWord) {
        values.set(option, words[j++] ?? "");
        if (stop) break;
        continue;
      }
      values.set(option, k + 1 < word.length ? word.slice(k + 1) : (words[j++] ?? ""));
      break;
    }
    if (stop) break;
  }
  return { end: j, values, terminated: false };
}

function scanNpmOperands(words: string[], from: number, values: Map<string, string>): string[] {
  const operands: string[] = [];
  let j = from;
  while (j < words.length) {
    if (words[j].startsWith("-") && words[j].length > 1) {
      const options = scanOptions(words, j, NPM_EXEC_VALUE_OPTIONS, {
        knownFlags: NPM_EXEC_FLAGS, separateBooleanValues: NPM_EXEC_FLAGS, strictPackageOptions: true, into: values,
      });
      j = options.end;
      if (options.terminated) return [...operands, ...words.slice(j)];
    } else {
      operands.push(words[j++]);
    }
  }
  return operands;
}

function packageCall(values: Map<string, string>): string | undefined {
  if (values.has("-c") && values.has("--call")) {
    throw new AmbiguousQuotingError("multiple spellings of a package-manager script operand");
  }
  return values.get("-c") ?? values.get("--call");
}

/** Whether a command defines an alias, which gives a written command word another meaning. */
function definesAlias(words: string[], line: LineScan): boolean {
  const name = words[0].slice(words[0].lastIndexOf("/") + 1);
  if (name === "alias") return words.slice(1).some((word) => word.includes("=") || line.expandedWords.has(word));
  return name === "set" && words.some((word) => ALIAS_TABLE.test(word));
}

/**
 * Whether a command may write a parameter whose name is not written out: a declaration's name is
 * computed, a number it declares comes from an expansion, or a builtin that writes a parameter is
 * given one.
 */
function mayWriteComputedName(words: string[], line: LineScan): boolean {
  const name = words[0].slice(words[0].lastIndexOf("/") + 1);
  const isExpanded = (word: string): boolean => line.expandedWords.has(word) || line.globWords.has(word);
  // For arithmetic, which expands its operand again, so quoting does not hold there.
  const mayExpandLater = (word: string): boolean => isExpanded(word) || ARITHMETIC_EXPANSION.test(word);
  const namesExpanded = (word: string): boolean => isExpanded(word) || hasSubscriptExpansion(word);
  const namesExpandedParameter = (operand: string): boolean => {
    const equals = operand.indexOf("=");
    const parameter = equals === -1 ? operand : operand.slice(0, equals);
    return ARITHMETIC_EXPANSION.test(parameter) || (/[*?[]/.test(parameter) && line.globWords.has(operand));
  };
  if (PARAMETER_DECLARATIONS.has(name)) {
    const { end } = scanOptions(words, 1, NO_VALUE_OPTIONS, { prefixes: "-+" });
    const numeric =
      name === "integer" ||
      name === "float" ||
      words.slice(1, end).some((option) => NUMERIC_DECLARATION_OPTION.test(option));
    return words.slice(end).some(numeric ? mayExpandLater : namesExpandedParameter);
  }
  if (name === "let") return words.slice(1).some(mayExpandLater);
  // `unset` and a `-v` test evaluate the subscript of a name they are given, quoted or not.
  if (name === "unset" || (NAME_TESTS.has(name) && words.includes("-v"))) return words.slice(1).some(hasSubscriptExpansion);
  if (DESTINATION_BUILTINS.has(name)) return words.slice(1).some(namesExpanded);
  const writeOptions = WRITE_OPTIONS.get(name);
  if (writeOptions === undefined) return false;
  // Reads every option, because the shell splits an unquoted word before the builtin sees it.
  for (let j = 1; j < words.length; j++) {
    const word = words[j];
    if (word === "--" || word === "-") return false;
    if (isExpanded(word) && MAY_BECOME_AN_OPTION.test(word) && !NUMBER_EXPANSION.test(word)) {
      if (name === "print") recordRuntimeBody(line, false);
      return true;
    }
    // The first operand ends the options.
    if (!/^[-+]./.test(word)) return false;
    for (let k = 1; k < word.length; k++) {
      const letter = word[k];
      if (!writeOptions.valued.includes(letter)) continue;
      const attached = word.slice(k + 1);
      // `set -o` with no name prints the options, so a following option is still read.
      if (letter === "o" && (attached !== "" || /^[-+]/.test(words[j + 1] ?? ""))) break;
      const value = attached === "" ? (words[++j] ?? "") : attached;
      if (letter === writeOptions.naming && (name === "printf" || name === "print")) {
        recordFormattedIntegerSpecialTarget(line, name, value, words, j);
      }
      if (letter === writeOptions.naming && /^[A-Za-z_][A-Za-z0-9_]*\[/.test(value)) recordSubscript(line, value);
      if (isExpanded(value)) return true;
      if (letter !== writeOptions.naming) break;
      if (ARITHMETIC_EXPANSION.test(value)) return true;
      // After its array name, `set` takes every word as an element.
      if (name === "set") return false;
      break;
    }
  }
  return false;
}

/**
 * Read a `trap` action for computed names. The shell parses it when the trap fires, before later
 * commands if it is a `DEBUG` trap. Its commands are not matched against the rules.
 */
function scanTrapAction(words: string[], depth: number, line: LineScan): void {
  const action = words[1] === "--" ? words[2] : words[1];
  if (action === undefined || action.startsWith("-")) return;
  if (depth >= MAX_SHELL_C_DEPTH) {
    throw new CommandNestingLimitError(`more than ${MAX_SHELL_C_DEPTH} nested scripts`);
  }
  collectExecutedCommands(action, depth + 1, [], line);
}

function recordCommandRuntimePolicy(command: string[], name: string, line: LineScan): void {
  const operands = command.slice(1);
  if (name === "test" || name === "[") {
    for (let i = 0; i + 1 < operands.length; i++) {
      if (operands[i] === "-t" && !(name === "[" && operands[i + 1] === "]")) {
        recordRuntimeBody(line, isKnownIntegerOperand(operands[i + 1]));
      }
    }
  }
  if (name === "source" || name === "." || name === "emulate") {
    recordRuntimeBody(line, false);
  } else if (name === "trap") {
    const [action, ...signals] = operands[0] === "--" ? operands.slice(1) : operands;
    const literalSignals = signals.every(
      (signal) => /^[A-Za-z0-9]+$/.test(signal) && !line.expandedWords.has(signal),
    );
    const inspection =
      operands.length === 0 || (action === "-l" && signals.length === 0) || (action === "-p" && literalSignals);
    const reset = (action === "-" || action === "") && signals.length > 0 && literalSignals;
    recordRuntimeBody(line, inspection || reset);
  } else if (name === "let") {
    recordRuntimeBody(line, operands.every(isLiteralNumericExpression));
  } else if (name === "for" || name === "select") {
    if (operands[0] !== undefined) {
      recordIntegerSpecialTarget(
        line, operands[0], operands[1] === "in" && operands.slice(2).every((value) => DECIMAL_DIGITS.test(value)),
      );
    }
  } else if (NUMERIC_OPERAND_BUILTINS.has(name)) {
    const values = operands[0] === "--" ? operands.slice(1) : operands;
    recordRuntimeBody(line, values.length === 0 || (values.length === 1 && isKnownIntegerOperand(values[0])));
  } else if (name === "printf") {
    const { end } = scanOptions(command, 1, PRINTF_VALUE_OPTIONS);
    const format = command[end];
    if (format !== undefined) {
      if (line.expandedWords.has(format) && !NUMBER_EXPANSION.test(format)) recordRuntimeBody(line, false);
      else if (NUMERIC_PRINTF_CONVERSION.test(format.replace(/%%/g, ""))) {
        recordRuntimeBody(line, command.slice(end + 1).every(isKnownPrintfNumericOperand));
      }
    }
  } else if (name === "print" && scanOptions(command, 1, PRINT_VALUE_OPTIONS).values.has("-P")) {
    recordRuntimeBody(line, false);
  } else if (PARAMETER_DECLARATIONS.has(name)) {
    const { end } = scanOptions(command, 1, NO_VALUE_OPTIONS, { prefixes: "-+" });
    const numeric =
      name === "integer" || name === "float" || command.slice(1, end).some((option) => NUMERIC_DECLARATION_OPTION.test(option));
    if (numeric) recordRuntimeBody(line, command.length === end);
    for (const operand of command.slice(end)) {
      recordIntegerSpecialAssignment(line, operand);
      if (/^[A-Za-z_][A-Za-z0-9_]*\[/.test(operand)) recordSubscript(line, operand);
    }
  } else if (
    (name === "zstyle" && (operands.some((word) => /^-[A-Za-z]*e/.test(word)) ||
      (operands[0] !== undefined && line.expandedWords.has(operands[0])))) ||
    (name === "set" && operands.some((word) => FUNCTION_TABLE.test(word)))
  ) {
    recordRuntimeBody(line, false);
  } else if (name === "unset" || (NAME_TESTS.has(name) && command.includes("-v")) || DESTINATION_BUILTINS.has(name)) {
    for (const operand of operands) {
      if (name === "read" || name === "getopts" || name === "vared") recordIntegerSpecialTarget(line, operand, false);
      if (/^[A-Za-z_][A-Za-z0-9_]*\[/.test(operand)) recordSubscript(line, operand);
    }
  }
}

function recordExecutedCommand(command: string[], depth: number, out: string[][], line: LineScan): void {
  if (command.length === 0) return;
  const name = command[0].slice(command[0].lastIndexOf("/") + 1);
  if (name === "trap" || name === "source" || name === ".") line.runtimeBody = true;
  recordCommandRuntimePolicy(command, name, line);
  const computedCommand = line.expandedWords.has(command[0]) && command[0] !== line.loneEvalScript;
  if (computedCommand || definesAlias(command, line) || mayWriteComputedName(command, line)) line.computesName = true;
  if (name === "trap") scanTrapAction(command, depth, line);
  out.push(command);
}

/**
 * Remove the wrappers at the head of a simple command and return the command they run: keywords
 * such as `then` and `do`, `NAME=value` in its `+=` and subscript forms, and `env`, `sudo`,
 * `doas`, `timeout`, `time`, `nice`,
 * `nohup`, `setsid`, `stdbuf`, `caffeinate`, `exec`, `builtin`, `command` and `npx` with their
 * options. Direct utility operands of launchers use the same wrapper scan, and ambiguous shell-mode
 * arguments are refused. `pnpm exec`/`pnpm dlx`/`pnpx` are wrappers; any other pnpm call is kept as
 * `pnpm <script> ...` without its flags or `run`. A script run by `bash|sh|zsh -c`,
 * `pnpm exec -c`, `npx -c`, `env -S` or `eval` is parsed, and its commands go to `out`.
 */
function stripWrappers(
  words: string[], depth: number, out: string[][], line: LineScan, replacementMarkers?: readonly string[],
): string[] {
  const runtimeName = (word: string): boolean =>
    word.includes("$") || (replacementMarkers?.some((marker) => word.includes(marker)) ?? false);
  const requireLiteralOperand = (present: boolean): void => {
    if (replacementMarkers && !present) {
      throw new AmbiguousQuotingError("a launcher command operand supplied at runtime");
    }
  };
  const runScript = (script: string): string[] => {
    if (depth >= MAX_SHELL_C_DEPTH) {
      throw new CommandNestingLimitError(`more than ${MAX_SHELL_C_DEPTH} nested scripts`);
    }
    if (replacementMarkers?.some((marker) => script.includes(marker))) {
      throw new AmbiguousQuotingError("a launcher replaces text in a script at runtime");
    }
    const first = out.length;
    collectExecutedCommands(script, depth + 1, out, line);
    if (replacementMarkers && out.slice(first).some((command) => runtimeName(command[0]))) {
      throw new AmbiguousQuotingError("a launcher script with a runtime-dependent command name");
    }
    return [];
  };
  const unwrapArgv = (argv: string[], markers = replacementMarkers): string[] => {
    if (argv.length === 0) {
      requireLiteralOperand(false);
      return [];
    }
    if (depth >= MAX_SHELL_C_DEPTH) {
      throw new CommandNestingLimitError(`more than ${MAX_SHELL_C_DEPTH} nested launchers`);
    }
    if (!argv[0] || /\s/.test(argv[0])) {
      throw new AmbiguousQuotingError("a launcher utility name the scan cannot read");
    }
    const first = out.length;
    const command = stripWrappers(argv, depth + 1, out, line, markers);
    if (markers && command.length === 0 && out.length === first) {
      throw new AmbiguousQuotingError("a launcher utility name cannot be determined from its operands");
    }
    if (command.length > 0 && /\s/.test(command[0])) {
      throw new AmbiguousQuotingError("a launcher utility name the scan cannot read");
    }
    return command;
  };
  const refuseFedShell = (name: string): void => {
    line.stdinShell ??= `\`${name}\` reads its script from stdin`;
  };
  // bash sources `BASH_ENV`, and sh `ENV`, before the script it runs. `+=` sets the variable, or
  // appends to one already set (zsh), so `BASH_ENV=/dev/std BASH_ENV+=in` names stdin with no word
  // that does; every `+=` word is refused whatever its value. zsh also assigns `BASH_ENV[10]=n` to
  // the scalar, so a subscripted name is refused the same way. env reads either as another name,
  // and refusing that is the cost of one pattern. zsh also expands a later prefix word from the value
  // an earlier one just set, so `BASH_ENV=/dev/stdinX BASH_ENV=${BASH_ENV%X}` builds the path from a
  // value that names no stdin path; a value that spells the variable it assigns after a `$`, a
  // `${`, or a `$=` `$~` `$^` flag is refused. A read built from other names (`${(P)n}`) stays an accepted limit, like `BASH_ENV=$x`.
  const refuseStdinEnvFile = (word: string): void => {
    if (/^(?:BASH_ENV|ENV)(?:\+=|\[)/.test(word)) refuseFedShell(word);
    else if (/^(?:BASH_ENV|ENV)=/.test(word)) {
      const value = word.slice(word.indexOf("=") + 1);
      if (mayNameStdin(value) || /\$[=~^]*(?:\{[^}]*)?\b(?:BASH_ENV|ENV)\b/.test(value)) refuseFedShell(word);
    }
  };

  // The `{` after the current word, found once for every `function` before it.
  let nextBrace: number | undefined;
  // The caller's list is copied before the first write, and only then: a copy per `=` word made a
  // line of them quadratic.
  let ownsWords = false;
  let i = 0;
  while (i < words.length) {
    let word = words[i];
    // zsh's EQUALS option, on by default, expands a leading `=` on a word to the path of the
    // command it names, so `=nx reset` runs nx.
    if (/^=./.test(word)) {
      if (line.expandedWords.has(word)) line.expandedWords.add(word.slice(1));
      word = word.slice(1);
      if (!ownsWords) {
        words = words.slice();
        ownsWords = true;
      }
      words[i] = word;
    }
    refuseStdinEnvFile(word);
    if (COMMAND_INTRODUCERS.has(word) || ASSIGNMENT.test(word)) {
      recordIntegerSpecialAssignment(line, word);
      if (SUBSCRIPT_ASSIGNMENT.test(word)) recordSubscript(line, word);
      i++;
      continue;
    }
    // The executed view follows zsh compound introducers. The written view still requires an allow rule for the wrapper.
    if (word === "repeat") {
      if (i + 1 < words.length) recordRuntimeBody(line, isKnownIntegerOperand(words[i + 1]));
      if (i + 2 < words.length) {
        i += 2;
        continue;
      }
    }
    if (word === "}" && words[i + 1] === "always" && words[i + 2] === "{") {
      i += 3;
      continue;
    }
    // `function NAME { ...`, and zsh's `function NAME NAME... { ...`: the body runs.
    if (word === "function") {
      if (nextBrace === undefined || (nextBrace >= 0 && nextBrace <= i)) nextBrace = words.indexOf("{", i + 1);
      i = nextBrace < 0 ? i + 2 : nextBrace + 1;
      continue;
    }
    const name = word.slice(word.lastIndexOf("/") + 1);
    if (replacementMarkers && runtimeName(word)) {
      throw new AmbiguousQuotingError("a launcher utility name determined at runtime");
    }
    switch (name) {
      case "env": {
        // The first `-S` is the one env acts on, and the scan ends there: measured on BSD env,
        // `env -S 'echo first' -S 'echo second'` runs `echo first -S echo second`, so a later
        // `-S` is an argument. Reading the last one instead dropped the first script, which is
        // the one that runs. The later `-S` still has to reach the re-parse: when the first
        // script holds only options, env goes on reading and does act on it, and
        // `env -S '-u NOPE' -S 'echo second'` runs `echo second`.
        const splitOf = (values: Map<string, string>) =>
          values.get("-S") ?? values.get("--split-string");
        // A lone `-` starts with an empty environment.
        let options = scanOptions(words, i + 1, ENV_VALUE_OPTIONS, {
          stopAfter: ENV_SPLIT_OPTIONS,
          abbreviated: true,
        });
        while (splitOf(options.values) === undefined && words[options.end] === "-") {
          options = scanOptions(words, options.end + 1, ENV_VALUE_OPTIONS, {
            into: options.values,
            stopAfter: ENV_SPLIT_OPTIONS,
            abbreviated: true,
          });
        }
        const split = splitOf(options.values);
        if (split !== undefined) {
          // Only the `-S` value is read for the unreadable escapes: the words after it are
          // literal argv env appends that already went through the shell.
          if (ENV_SPLIT_STRING_UNREADABLE.test(split)) {
            throw new EnvSplitStringScriptError("an `env -S` script uses a character env reads differently than the shell");
          }
          // `env` back in front: env re-processes its own options inside the string, so
          // `env -S '-u NOPE nx reset'` runs `nx reset`, and re-entering this case strips them
          // the way it already does for options written outside the string.
          // The argv words after the `-S` value are appended whole, as arguments rather than as
          // script text: `env -S 'bash -c' 'echo PWNED_B'` printed PWNED_B on BSD env, so each
          // goes back in single-quoted. Joined raw, `nx reset` splits into two words again and
          // `bash -c` is left the script `nx`.
          const argv = words.slice(options.end).map((w) => `'${w.replaceAll("'", "'\\''")}'`);
          // Those words land after any comment the string opens, so the string is cut there first:
          // joined whole, `env -S '#' nx reset` would read as one comment line and run nothing.
          return runScript(["env", beforeEnvSplitComment(split), ...argv].join(" "));
        }
        // env sets every operand holding a `=` as a variable, not only a shell name, so
        // `env a.b=1 nx reset` runs `nx reset`. The loop head skips only names.
        i = options.end;
        while (i < words.length && words[i].indexOf("=") > 0) refuseStdinEnvFile(words[i++]);
        continue;
      }
      // `eval` runs its arguments as a script, with one level of quoting already removed. Bash and
      // zsh consume a single leading `--` as eval's option terminator, so it is not part of the
      // script; a second one is, and the shell fails on it as a command.
      case "eval": {
        line.runtimeBody = true;
        recordRuntimeBody(line, false);
        const script = words.slice(i + 1);
        if (script[0] === "--") script.shift();
        // Preserve extraction for the hard-deny tier on a lone eval. The runtime policy
        // independently refuses all eval bodies before a line can be allowed.
        if (depth === 0 && words === line.loneCommand && script.length === 1 && WHOLE_EXPANSION.test(script[0])) {
          line.loneEvalScript = script[0];
        }
        return runScript(script.join(" "));
      }
      // sudo reads a `NAME=value` operand as a variable to set and goes on reading options after it,
      // up to a `--` or the command, so `sudo FOO=1 -s` and `sudo -s FOO=1` run a shell with no
      // command, which reads its script from stdin.
      case "sudo": {
        const values = new Map<string, string>();
        let end = i + 1;
        for (;;) {
          const options = scanOptions(words, end, SUDO_VALUE_OPTIONS, { abbreviated: SUDO_LONG_OPTIONS, into: values });
          end = options.end;
          if (options.terminated || end >= words.length || !SUDO_VARIABLE.test(words[end])) break;
          // sudo consumes the operand itself, so the loop head never sees it. Whether sudoers lets
          // `BASH_ENV` through is not the gate's to know.
          refuseStdinEnvFile(words[end++]);
        }
        const shell = ["-s", "--shell", "-i", "--login"].some((flag) => values.has(flag));
        if (shell && end >= words.length) refuseFedShell(name);
        if (shell && words.slice(end).some((arg) => !SIMPLE_SHELL_ARG.test(arg))) {
          throw new AmbiguousQuotingError("a sudo shell-mode command with ambiguous arguments");
        }
        i = end;
        continue;
      }
      case "timeout":
        // The duration follows the options.
        i = scanOptions(words, i + 1, TIMEOUT_VALUE_OPTIONS, { abbreviated: true }).end + 1;
        continue;
      case "nice":
        i = scanOptions(words, i + 1, NICE_VALUE_OPTIONS, { abbreviated: true }).end;
        continue;
      case "npx": {
        const options = scanOptions(words, i + 1, NPX_VALUE_OPTIONS, {
          knownFlags: NPX_FLAGS, separateBooleanValues: NPM_EXEC_FLAGS, strictPackageOptions: true,
        });
        const call = packageCall(options.values);
        if (call !== undefined) return runScript(call);
        i = options.end;
        continue;
      }
      case "find": {
        const actions: string[][] = [];
        for (let j = i + 1; j < words.length; j++) {
          const predicate = words[j];
          if (predicate === "-fprintf") {
            j += 2;
            continue;
          }
          if (FIND_VALUE_PREDICATES.has(predicate) || /^-newer[acmBt][acmBt]$/.test(predicate)) {
            j++;
            continue;
          }
          if (predicate === "-depth" && /^[+-]?\d+$/.test(words[j + 1] ?? "")) {
            j++;
            continue;
          }
          if (!FIND_EXEC_ACTIONS.has(predicate)) continue;
          const start = j + 1;
          const batched = predicate === "-exec" || predicate === "-execdir";
          let end = start;
          while (end < words.length && words[end] !== ";" &&
            !(batched && words[end] === "+" && words[end - 1] === "{}")) end++;
          if (end === words.length || end === start) {
            throw new AmbiguousQuotingError("an incomplete find execution action");
          }
          actions.push(words.slice(start, end));
          j = end;
        }
        for (const argv of actions) {
          const command = unwrapArgv(argv, [...(replacementMarkers ?? []), "{}"]);
          recordExecutedCommand(command, depth + 1, out, line);
        }
        return words.slice(i);
      }
      case "xargs": {
        const options = scanOptions(words, i + 1, XARGS_VALUE_OPTIONS, {
          attachedOnly: XARGS_ATTACHED_OPTIONS, abbreviated: XARGS_LONG_OPTIONS,
        });
        const markers = [...(replacementMarkers ?? [])];
        for (const option of ["-I", "-J", "-i", "--replace"]) {
          if (options.values.has(option)) markers.push(options.values.get(option) || "{}");
        }
        return unwrapArgv(words.slice(options.end), markers);
      }
      case "flock": {
        const options = scanOptions(words, i + 1, FLOCK_VALUE_OPTIONS, { abbreviated: FLOCK_LONG_OPTIONS });
        requireLiteralOperand(options.end < words.length);
        if (options.end >= words.length) return words.slice(i);
        const command = scanOptions(words, options.end + 1, FLOCK_VALUE_OPTIONS, { abbreviated: FLOCK_LONG_OPTIONS });
        const call = options.values.get("-c") ?? options.values.get("--command") ??
          command.values.get("-c") ?? command.values.get("--command");
        if (call !== undefined) {
          return runScript(call);
        }
        return unwrapArgv(words.slice(command.end));
      }
      case "npm": {
        requireLiteralOperand(i + 1 < words.length);
        const prefix = scanOptions(words, i + 1, NPM_EXEC_VALUE_OPTIONS, {
          knownFlags: NPM_EXEC_FLAGS, separateBooleanValues: NPM_EXEC_FLAGS, strictPackageOptions: true,
        });
        requireLiteralOperand(prefix.end < words.length);
        if (prefix.end >= words.length) return words.slice(i);
        if (prefix.terminated) throw new AmbiguousQuotingError("an unmodelled npm option terminator before the subcommand");
        const subcommand = words[prefix.end];
        if (!NPM_EXEC_COMMANDS.has(subcommand) && !NPM_NON_EXEC_COMMANDS.has(subcommand)) {
          throw new AmbiguousQuotingError("an unmodelled npm subcommand");
        }
        const operands = scanNpmOperands(words, prefix.end + 1, prefix.values);
        const call = packageCall(prefix.values);
        if (!NPM_EXEC_COMMANDS.has(subcommand)) {
          if (call !== undefined) throw new AmbiguousQuotingError("an npm script operand outside exec");
          return ["npm", subcommand === "run-script" ? "run" : subcommand, ...operands];
        }
        if (call !== undefined) return runScript(call);
        return unwrapArgv(operands);
      }
      case "yarn": {
        const settings = { knownFlags: YARN_FLAGS, strictPackageOptions: true };
        let j = scanOptions(words, i + 1, YARN_VALUE_OPTIONS, settings).end;
        if (words[j] === "workspace") {
          requireLiteralOperand(j + 2 < words.length);
          if (j + 1 >= words.length) return words.slice(i);
          j = scanOptions(words, j + 2, YARN_VALUE_OPTIONS, settings).end;
        }
        if (words[j] === "workspaces") {
          j = scanOptions(words, j + 1, YARN_VALUE_OPTIONS, settings).end;
          if (words[j] !== "run") {
            throw new AmbiguousQuotingError("an unmodelled yarn workspaces subcommand");
          }
        }
        const subcommand = words[j];
        if (subcommand !== undefined && !["run", "exec", "dlx"].includes(subcommand) && !YARN_IMPLICIT_COMMANDS.has(subcommand)) {
          throw new AmbiguousQuotingError("an unmodelled yarn subcommand");
        }
        if (words[j] === "run" || words[j] === "exec" || words[j] === "dlx") {
          j = scanOptions(words, j + 1, YARN_VALUE_OPTIONS, settings).end;
        }
        if (subcommand === "run") recordExecutedCommand(["yarn", "run", ...words.slice(j)], depth, out, line);
        else if (YARN_IMPLICIT_COMMANDS.has(subcommand)) recordExecutedCommand(["yarn", ...words.slice(j)], depth, out, line);
        const command = unwrapArgv(words.slice(j));
        recordExecutedCommand(command, depth + 1, out, line);
        return words.slice(i);
      }
      case "bunx": {
        const options = scanOptions(words, i + 1, BUNX_VALUE_OPTIONS);
        return unwrapArgv(words.slice(options.end));
      }
      case "busybox": {
        requireLiteralOperand(i + 1 < words.length);
        if (words[i + 1] === "ash" || words[i + 1] === "hush") {
          throw new AmbiguousQuotingError("an unmodelled BusyBox shell");
        }
        if (i + 1 >= words.length || words[i + 1].startsWith("-")) return words.slice(i);
        i++;
        continue;
      }
      case "emulate": {
        const prefix = scanOptions(words, i + 1, NO_VALUE_OPTIONS);
        requireLiteralOperand(prefix.end < words.length);
        const options = scanOptions(words, prefix.end + 1, SHELL_VALUE_OPTIONS, { prefixes: "-+" });
        if (options.values.has("-c") && options.end < words.length) return runScript(words[options.end]);
        return words.slice(i);
      }
      case "exec":
        i = scanOptions(words, i + 1, EXEC_VALUE_OPTIONS).end;
        continue;
      case "time":
        i = scanOptions(words, i + 1, TIME_VALUE_OPTIONS, { abbreviated: true }).end;
        continue;
      case "nohup":
        i = scanOptions(words, i + 1, NO_VALUE_OPTIONS).end;
        continue;
      case "command": {
        const options = scanOptions(words, i + 1, NO_VALUE_OPTIONS);
        // `command -v NAME` and `command -V NAME` only look the name up.
        if (options.values.has("-v") || options.values.has("-V")) return [];
        i = options.end;
        continue;
      }
      case "caffeinate":
        i = scanOptions(words, i + 1, CAFFEINATE_VALUE_OPTIONS).end;
        continue;
      case "stdbuf":
        i = scanOptions(words, i + 1, STDBUF_VALUE_OPTIONS, { abbreviated: true }).end;
        continue;
      case "doas": {
        const options = scanOptions(words, i + 1, DOAS_VALUE_OPTIONS);
        if (options.values.has("-s") && options.end >= words.length) refuseFedShell(name);
        if (options.values.has("-s") && words.slice(options.end).some((arg) => !SIMPLE_SHELL_ARG.test(arg))) {
          throw new AmbiguousQuotingError("a doas shell-mode command with ambiguous arguments");
        }
        i = options.end;
        continue;
      }
      case "setsid":
      case "builtin":
        i = scanOptions(words, i + 1, NO_VALUE_OPTIONS).end;
        continue;
      case "pnpm":
      case "pnpx": {
        // pnpx is `pnpm dlx`. A shell-mode flag counts before or after the subcommand.
        const values = new Map<string, string>();
        const settings = {
          into: values, knownFlags: PNPM_FLAGS, separateBooleanValues: PNPM_FLAGS, strictPackageOptions: true,
          attachedEquals: PNPM_ATTACHED_EQUALS_OPTIONS,
        };
        let j = i + 1;
        let subcommand = "dlx";
        if (name === "pnpm") {
          j = scanOptions(words, j, PNPM_VALUE_OPTIONS, settings).end;
          if (PNPM_FAN_OUT.has(words[j])) {
            j = scanOptions(words, j + 1, PNPM_VALUE_OPTIONS, settings).end;
          }
          if (words[j] !== "exec" && words[j] !== "dlx") {
            if (words[j] === "run") j = scanOptions(words, j + 1, PNPM_VALUE_OPTIONS, settings).end;
            else if (j < words.length && !PNPM_IMPLICIT_COMMANDS.has(words[j])) {
              throw new AmbiguousQuotingError("an unmodelled pnpm subcommand");
            }
            requireLiteralOperand(j < words.length);
            return j < words.length ? ["pnpm", ...words.slice(j)] : [];
          }
          subcommand = words[j++];
        }
        const valueOptions = subcommand === "exec" ? PNPM_EXEC_VALUE_OPTIONS : PNPM_DLX_VALUE_OPTIONS;
        i = scanOptions(words, j, valueOptions, settings).end;
        if (values.has("-c") && values.has("--shell-mode")) {
          throw new AmbiguousQuotingError("multiple spellings of a package-manager shell mode");
        }
        const shellMode = values.get("-c") ?? values.get("--shell-mode");
        if (shellMode !== undefined && shellMode !== "false") return runScript(words.slice(i).join(" "));
        continue;
      }
    }
    if (name === "source" || name === ".") {
      const script = words[i + 1] === "--" ? words[i + 2] : words[i + 1];
      // A process-substitution operand is parsed as a redirection and leaves no script word.
      if (script === undefined || mayNameStdin(script)) refuseFedShell(name);
      return words.slice(i);
    }
    if (SHELLS.has(name)) {
      // bash reads `-oc pipefail` as `-o pipefail -c`; zsh and ksh also read `-oerrexit` as
      // `-o errexit`. Both readings that find `-c` are parsed.
      const scripts = new Set<number>();
      for (const clusterValuesFromNextWord of [true, false]) {
        const options = scanOptions(words, i + 1, SHELL_VALUE_OPTIONS, {
          prefixes: "-+",
          clusterValuesFromNextWord,
        });
        // `--version` and `--help` exit before any script is read, in every option position: measured
        // on bash, zsh, sh, ksh and dash, none ran a script piped to `-x --version` or `--version -s`.
        const exits = options.values.has("--version") || options.values.has("--help");
        if (options.values.has("-c") && options.end < words.length) scripts.add(options.end);
        else if (exits) continue;
        else if (options.values.has("-s") || options.end >= words.length || mayNameStdin(words[options.end])) {
          refuseFedShell(name);
        }
      }
      if (scripts.size === 0) return words.slice(i);
      for (const at of scripts) {
        const first = out.length;
        runScript(words[at]);
        if (at + 1 < words.length && out.slice(first).some((command) => command[0].includes("$"))) {
          throw new AmbiguousQuotingError("a shell script with a runtime-dependent command name");
        }
      }
      return [];
    }
    return words.slice(i);
  }
  return [];
}

interface ParsedScript extends RuntimePolicyScan {
  commands: string[][];
  ansiCQuoted: boolean;
  fed: boolean;
  runtimeBody: boolean;
  computesName: boolean;
  expandedWords: Set<string>;
  writtenCommands: ReadonlySet<string[]>;
  globWords: Set<string>;
  writeTargets: readonly WriteTarget[];
  /** The entries of `commands` that are arithmetic text, not commands (`ScanState.arithmeticBodies`). */
  arithmeticBodies: ReadonlySet<string[]>;
}

function parseWholeScript(script: string): ParsedScript {
  if (COMMENT_CONFIGURATION_NAME.test(script)) {
    throw new AmbiguousQuotingError("the shell comment character may change");
  }
  if (BASH_DROPPED_BYTES.some((byte) => script.includes(byte))) {
    throw new AmbiguousQuotingError("a 0x01 or 0x7f byte, which bash 3.2 drops");
  }
  const commands: string[][] = [];
  const scan = newScanState();
  parseScript(script, 0, false, 0, commands, scan);
  return {
    commands,
    ansiCQuoted: scan.ansiCQuoted,
    fed: scan.fed,
    runtimeBody: scan.runtimeBody,
    additionalRuntimeBody: scan.additionalRuntimeBody,
    unsupportedRuntimeBody: scan.unsupportedRuntimeBody,
    computesName: scan.computesName,
    expandedWords: scan.expandedWords,
    writtenCommands: scan.writtenCommands,
    globWords: scan.globWords,
    writeTargets: scan.writeTargets,
    arithmeticBodies: scan.arithmeticBodies,
  };
}

// The gate matches every executed-command rule and the `$'...'` rule against the same line, so the
// line is parsed once, and a parse that throws is not repeated for each rule.
let lastParsedLine: string | undefined;
let lastParse: ParsedScript | { error: unknown } = { error: undefined };

function parseLine(command: string): ParsedScript {
  if (command !== lastParsedLine) {
    try {
      lastParse = parseWholeScript(command);
    } catch (error) {
      lastParse = { error };
    }
    lastParsedLine = command;
  }
  if ("error" in lastParse) throw lastParse.error;
  return lastParse;
}

function collectExecutedCommands(script: string, depth: number, out: string[][], line: LineScan): void {
  const parsed = depth === 0 ? parseLine(script) : parseWholeScript(script);
  const { commands, ansiCQuoted, fed, runtimeBody, computesName, expandedWords, globWords, arithmeticBodies } = parsed;
  if (depth > 0 && ansiCQuoted) throw new AnsiCQuotedScriptError("a script uses $'...' quoting");
  if (depth === 0) line.loneCommand = parsed.writtenCommands.size === 1 ? [...parsed.writtenCommands][0] : null;
  if (fed) line.fed = true;
  if (runtimeBody) line.runtimeBody = true;
  line.additionalRuntimeBody ||= parsed.additionalRuntimeBody;
  line.unsupportedRuntimeBody ||= parsed.unsupportedRuntimeBody;
  if (computesName) line.computesName = true;
  for (const word of expandedWords) line.expandedWords.add(word);
  for (const word of globWords) line.globWords.add(word);
  line.writeTargets.push(...parsed.writeTargets);
  for (const words of commands) {
    if (words.some((word) => DIRECT_ALIAS_TABLE_WRITE.test(word))) line.computesName = true;
    for (const word of words) {
      const normalizedWord = word.replace(/\\\n/g, "");
      if (FUNCTION_TABLE_WRITE.test(normalizedWord) || (ALIAS_TABLE_WRITE.test(normalizedWord) && !DIRECT_ALIAS_TABLE_WRITE.test(word))) {
        recordRuntimeBody(line, false);
      }
    }
    if (words.some((word) => COMMENT_CONFIGURATION_NAME.test(word))) {
      throw new AmbiguousQuotingError("the shell comment character may change");
    }
    if (arithmeticBodies.has(words)) continue;
    const command = stripWrappers(words, depth, out, line);
    recordExecutedCommand(command, depth, out, line);
  }
}

let lastCommand: string | undefined;
let lastExecuted: readonly (readonly string[])[] = [];
let lastRuntimePolicyRefused = false;
let lastGlobWords: ReadonlySet<string> = new Set();
let lastWriteTargets: readonly WriteTarget[] = [];
let lastJoined: readonly string[] = [];
let lastJoinedFrom: readonly (readonly string[])[] | undefined;

/**
 * Every simple command a Bash command line runs, with its wrappers removed and its words
 * unquoted and joined by one space: `cd x && sudo -E env -u A \nx reset` yields `cd x` and
 * `nx reset`. Text that is only an argument (a commit message, an `echo`) stays inside its
 * command, so a rule anchored at the start of these strings matches the command itself. A
 * substitution's output reads as `$()`. The body of `$((...))` or `((...))` is an expression, so
 * its words are not returned where bash and zsh both read it as arithmetic; a substitution inside
 * it is. Throws `CommandNestingLimitError` past 32 nested
 * substitutions or 4 nested `-c` scripts, `AnsiCQuotedScriptError` for a `-c` script that uses
 * `$'...'` quoting, `EnvSplitStringScriptError` for an `env -S` script using a character env
 * reads differently than the shell (see the class),
 * `AmbiguousQuotingError` for a construct with no single reading (see the class), and
 * `StdinScriptError` for a shell that can read its script from stdin.
 *
 * A `coproc` body reads as the shell itself, so the commands inside it are not returned. That is an
 * accepted limit: the gate is a footgun guard, not an adversarial boundary.
 */
export function getExecutedCommands(command: string): readonly string[] {
  const words = getExecutedCommandWords(command);
  if (lastJoinedFrom !== words) {
    lastJoined = words.map((w) => w.join(" "));
    lastJoinedFrom = words;
  }
  return lastJoined;
}

/**
 * The words of each command `getExecutedCommands` returns, in the same order and unjoined, so a
 * quoted argument holding spaces stays one word. Throws what `getExecutedCommands` throws.
 */
export function getExecutedCommandWords(command: string): readonly (readonly string[])[] {
  if (command !== lastCommand) {
    const out: string[][] = [];
    try {
      const line: LineScan = {
        fed: false,
        stdinShell: null,
        globWords: new Set(),
        writeTargets: [],
        expandedWords: new Set(),
        loneCommand: null,
        loneEvalScript: null,
        runtimeBody: false,
        additionalRuntimeBody: false,
        unsupportedRuntimeBody: false,
        computesName: false,
      };
      collectExecutedCommands(command, 0, out, line);
      if (line.runtimeBody && line.computesName) {
        throw new AmbiguousQuotingError("a computed or redefined name on a line with runtime shell parsing");
      }
      if (line.fed && line.stdinShell !== null) throw new StdinScriptError(line.stdinShell);
      lastGlobWords = line.globWords;
      lastWriteTargets = line.writeTargets;
      lastRuntimePolicyRefused = line.unsupportedRuntimeBody || (line.additionalRuntimeBody && line.computesName);
    } finally {
      bracketIndexes.clear();
    }
    lastCommand = command;
    lastExecuted = out;
  }
  return lastExecuted;
}

/** Apply the runtime policy after command extraction so hard denies retain their precedence. */
export function assertSupportedRuntimeBodies(command: string): void {
  getExecutedCommandWords(command);
  if (lastRuntimePolicyRefused) throw new AmbiguousQuotingError("a run-time-parsed body outside the supported forms");
}

/**
 * The words of the commands `getExecutedCommandWords` returns in which the shell reads an unquoted
 * `*`, `?` or `[`, as expanded from braces. A word in the set may stand for several words, so
 * a caller judging what a command requests cannot trust it. A quoted word with the same text is
 * in the set too. Throws what `getExecutedCommands` throws.
 */
export function getUnquotedGlobWords(command: string): ReadonlySet<string> {
  getExecutedCommandWords(command);
  return lastGlobWords;
}

/** What the line writes through a redirection, `-c` scripts included. Throws what `getExecutedCommands` throws. */
export function getWriteTargets(command: string): readonly WriteTarget[] {
  getExecutedCommandWords(command);
  return lastWriteTargets;
}

const SETUP_COMMANDS = new Set(["cd", "pushd", "popd", "set", "shopt", "unset", "true", "false"]);

// Variables that change how a command reads or prints, or pick a setting of common build tooling or
// an AWS profile, never what program runs. Any other name can: a loader (`LD_PRELOAD`), a search
// path (`PATH`, `NODE_PATH`), a program a tool launches (`PAGER`, `GIT_EDITOR`,
// `GIT_EXTERNAL_DIFF`) or a proxy (`ALL_PROXY`).
const BENIGN_VARIABLES: ReadonlySet<string> = new Set([
  "NO_COLOR", "FORCE_COLOR", "CI", "NODE_ENV", "DEBUG", "LOG_LEVEL", "TZ", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "COLUMNS", "LINES",
  "SKIP_DELTA", "AWS_PROFILE", "AWS_REGION", "NX_DAEMON", "NX_NO_CLOUD", "NX_PLUGIN_NO_TIMEOUTS",
  "PYTHONDONTWRITEBYTECODE", "NEXT_TELEMETRY_DISABLED",
]);

/** `BENIGN_VARIABLES` and the names `marvel/repo.json` adds. */
export function benignVariables(): ReadonlySet<string> {
  return new Set([...BENIGN_VARIABLES, ...repoConfig().benignVariables]);
}

const isBenignName = (name: string): boolean =>
  BENIGN_VARIABLES.has(name) || repoConfig().benignVariables.includes(name);

/** Whether a `NAME=value` word sets a harmless variable (`NAME+=` and `NAME[i]=` do not). */
export function isBenignAssignment(word: string): boolean {
  return (
    isBenignName(word.slice(0, Math.max(word.indexOf("="), 0))) &&
    (!INTEGER_SPECIAL_ASSIGNMENT.test(word) || LITERAL_INTEGER_SPECIAL_ASSIGNMENT.test(word))
  );
}

/** Whether an operand (`NAME=value`, or a bare `NAME`) names a variable in `BENIGN_VARIABLES`. */
function isBenignOperand(word: string): boolean {
  const eq = word.indexOf("=");
  return eq === -1 ? isBenignName(word) : isBenignAssignment(word);
}

const operandsOf = (words: string[]): string[] => words.slice(1).filter((word) => !word.startsWith("-"));

/**
 * What a bare assignment or an `export` sets: the `NAME=value` words of the first, and every
 * operand of the second, since `export NAME` hands a variable the shell already holds to the
 * commands after it. Null for any other command.
 */
function variablesSet(words: string[]): string[] | null {
  if (words[0] === "export") return operandsOf(words);
  return words.every((word) => ASSIGNMENT.test(word)) ? words : null;
}

function parseWrittenCommands(command: string): string[][] | null {
  const line = command.trim();
  try {
    assertSupportedRuntimeBodies(line);
    return parseLine(line)
      .commands.map((words) => {
        let i = 0;
        while (i < words.length && COMMAND_INTRODUCERS.has(words[i])) i++;
        return words.slice(i);
      })
      .filter((words) => words.length > 0);
  } catch {
    return null;
  }
}

/**
 * The commands an allow rule must cover before the whole line may run without a prompt: every
 * simple command on the line, so one after a newline, `&`, `|`, `$(...)` or backticks counts,
 * minus setup commands (`cd`, a bare `VAR=value` or `export VAR=value` of a harmless variable)
 * that run nothing else. Keywords such as `then` are removed. A `NAME=value` word in front of a
 * command stays unless it sets a variable in `BENIGN_VARIABLES`, so a rule written for `git status`
 * covers `NO_COLOR=1 git status` but not `LD_PRELOAD=/tmp/x.so git status`, and a bare
 * `PATH=/tmp/evil` stays too. A wrapper (`npx -p pkg git status`, `sudo`,
 * `env -C`, `bash -c`) stays whole, because it can run something other than the command it names,
 * so it needs an allow rule of its own. `source` and `.` run a script, so they stay. So do the
 * words of a literal arithmetic body, which `getExecutedCommands` leaves out because they are
 * expression text. Returns null when the line cannot be parsed or the runtime policy refuses it.
 */
export function getCommandsToAllow(command: string): readonly string[] | null {
  const written = parseWrittenCommands(command);
  if (written === null) return null;
  const result: string[] = [];
  for (const words of written) {
    const variables = variablesSet(words);
    if (variables !== null) {
      if (!variables.every(isBenignOperand)) result.push(words.join(" "));
      continue;
    }
    let i = 0;
    while (i < words.length && ASSIGNMENT.test(words[i])) i++;
    if (i < words.length && !SETUP_COMMANDS.has(words[i])) {
      // Harmless words in front of the first other one are dropped, so every rule tier sees the
      // command it was written for and `startsWithUnsafeAssignment` reads the word that matters
      // even when a harmless value held a space.
      const firstUnsafe = words.slice(0, i).findIndex((word) => !isBenignAssignment(word));
      result.push(words.slice(firstUnsafe === -1 ? i : firstUnsafe).join(" "));
    }
  }
  return result;
}

/**
 * Whether a command from `getCommandsToAllow` begins with a `NAME=value` word outside
 * `BENIGN_VARIABLES`. A rule that matches anywhere in the command (`contains`, an unanchored
 * regex) would otherwise cover `LD_PRELOAD=/tmp/x.so git status` by its `git status`.
 */
export function startsWithUnsafeAssignment(command: string): boolean {
  const [first = ""] = command.trimStart().split(/\s/, 1);
  return ASSIGNMENT.test(first) && !isBenignAssignment(first);
}

/**
 * Whether a Bash command line uses `$'...'` quoting outside single quotes, in a substitution
 * included. It reads the top-level parse only: a `-c` script's own `$'...'` makes
 * `getExecutedCommands` throw instead. Throws only what parsing the line itself throws
 * (`AmbiguousQuotingError`, or `CommandNestingLimitError` past 32 nested substitutions), never an
 * error raised while unwrapping a nested script.
 */
export function usesAnsiCQuoting(command: string): boolean {
  return parseLine(command).ansiCQuoted;
}

