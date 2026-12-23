/**
 * The three `deny-force-push-main-*` deny rules, matched in time linear in the command length.
 *
 * Each rule matches exactly where its regex below does, with `baseBranch` of `marvel/repo.json` beside `main|master`. These were the former regexes, except that
 * flag-first's `(?=\s)` was `\s`, which consumed the whitespace a ref right after the flag
 * needs:
 *
 *   prefix        git\s+(-\S+\s+([^-\s|&;]\S*\s+)?)*push\s
 *   flag-first    prefix ([^|&;]*\s)?(--force[^\s|&;]*|-[a-zA-Z]*f[a-zA-Z]*)(?=\s)[^|&;]*([\s:+]|refs/heads/)(main|master)(\s|$)
 *   ref-first     prefix ([^|&;]*([\s:+]|refs/heads/))?(main|master)\s[^|&;]*(--force[^\s|&;]*|-[a-zA-Z]*f[a-zA-Z]*)(\s|$)
 *   plus-refspec  prefix [^|&;]*\+(\S+:)?(main|master)(\s|$)
 *
 * Unanchored, those regexes restarted at every `git` and rescanned the rest of the line from each
 * start. Here one pass over the words finds every position where the prefix can end, and a rule's
 * tail is tested at only the first of them in each `|&;`-free stretch: a tail starts its scan inside
 * that stretch, and if it holds from a later position in the stretch it holds from an earlier one.
 */

import { repoConfig } from '../repo/config';

export const FORCE_PUSH_MAIN_RULES = ['flag-first', 'ref-first', 'plus-refspec'] as const;
export type ForcePushMainRule = (typeof FORCE_PUSH_MAIN_RULES)[number];

export function isForcePushMainRule(name: string): name is ForcePushMainRule {
  return (FORCE_PUSH_MAIN_RULES as readonly string[]).includes(name);
}

// The lookahead finds the `f` in one pass, where `-[a-zA-Z]*f[a-zA-Z]*` backtracks over a long
// flag word once per letter.
const FORCE_FLAG_WORD = /^(?:--force[^\s|&;]*|-(?=[a-zA-Z]*f)[a-zA-Z]*)$/;

interface MainRefs {
  ref: RegExp;
  atEnd: RegExp;
  beforeSpace: string;
}
const refsByBase = new Map<string, MainRefs>();

/** `main`, `master` and the repository's base branch, in the shapes the three rules look for. */
function mainRefs(): MainRefs {
  const { baseBranch } = repoConfig();
  let refs = refsByBase.get(baseBranch);
  if (!refs) {
    const names = `(?:main|master|${RegExp.escape(baseBranch)})`;
    refs = {
      ref: new RegExp(String.raw`(?:[\s:+]|refs\/heads\/)${names}(?:\s|$)`),
      atEnd: new RegExp(`${names}$`),
      beforeSpace: String.raw`${names}\s`,
    };
    refsByBase.set(baseBranch, refs);
  }
  return refs;
}

interface Word {
  start: number;
  end: number;
}

const isSeparator = (char: string) => char === '|' || char === '&' || char === ';';

function wordsStartingIn(text: string, from: number, to: number): Word[] {
  const words: Word[] = [];
  const word = /\S+/g;
  word.lastIndex = from;
  for (let match = word.exec(text); match && match.index < to; match = word.exec(text)) {
    words.push({ start: match.index, end: match.index + match[0].length });
  }
  return words;
}

// The text from `from` to the end of the stretch, plus the separator that ends it, so that `$`
// matches only at the end of the command.
const restOfStretch = (text: string, from: number, stop: number) =>
  text.slice(from, Math.min(stop + 1, text.length));

/** Every position just past a `push\s` that the git prefix reaches, in order. */
function prefixEnds(text: string, atStart: boolean): number[] {
  const ends: number[] = [];
  // Every live prefix parse is in one of two states: the next word may be a -flag or `push`
  // (just after a `git` word or a flag's value), or it may also be a value (just after a -flag).
  let afterValue = false;
  let afterFlag = false;
  const word = /\S+/g;
  for (let match = word.exec(text); match; match = word.exec(text)) {
    const w = match[0];
    const end = match.index + w.length;
    // Every step of the prefix needs whitespace after its word.
    if (end === text.length) {
      break;
    }
    const live: boolean = afterValue || afterFlag;
    if (live && w === 'push') {
      ends.push(end + 1);
    }
    const isValue: boolean = afterFlag && w[0] !== '-' && !isSeparator(w[0]);
    afterFlag = live && w[0] === '-' && w.length > 1;
    afterValue = isValue || (w.endsWith('git') && (!atStart || match.index === 0));
  }
  return ends;
}

function flagFirst(text: string, from: number, stop: number): boolean {
  for (const word of wordsStartingIn(text, from, stop)) {
    if (FORCE_FLAG_WORD.test(text.slice(word.start, word.end))) {
      return mainRefs().ref.test(restOfStretch(text, word.end, stop));
    }
  }
  return false;
}

function endsWithForceFlag(text: string, word: Word): boolean {
  if (text.slice(word.start, word.end).includes('--force')) {
    return true;
  }
  let letters = word.end;
  while (letters > word.start && /[a-zA-Z]/.test(text[letters - 1])) {
    letters--;
  }
  return letters > word.start && text[letters - 1] === '-' && text.slice(letters, word.end).includes('f');
}

function refFirst(text: string, from: number, stop: number): boolean {
  const ref = new RegExp(mainRefs().beforeSpace, 'g');
  const stretch = restOfStretch(text, from, stop);
  for (let match = ref.exec(stretch); match; match = ref.exec(stretch)) {
    const at = from + match.index;
    const afterSeparator = at - 1 >= from && /[\s:+]/.test(text[at - 1]);
    const afterRefsHeads = at - 11 >= from && text.slice(at - 11, at) === 'refs/heads/';
    if (at === from || afterSeparator || afterRefsHeads) {
      const tail = at + match[0].length;
      return wordsStartingIn(text, tail, stop).some((word) => word.end <= stop && endsWithForceFlag(text, word));
    }
  }
  return false;
}

function plusRefspec(text: string, from: number, stop: number): boolean {
  const { atEnd } = mainRefs();
  for (const word of wordsStartingIn(text, from, stop)) {
    const ref = atEnd.exec(text.slice(word.start, word.end));
    if (!ref) {
      continue;
    }
    const mark = word.start + ref.index - 1;
    if (mark < word.start) {
      continue;
    }
    if (text[mark] === '+' && mark < stop) {
      return true;
    }
    // `+src:main`: the `+` needs at least one character before the `:`, and may sit before a
    // separator that the source runs across.
    const plus = word.start + text.slice(word.start, word.end).indexOf('+');
    if (text[mark] === ':' && plus >= word.start && plus < stop && plus <= mark - 2) {
      return true;
    }
  }
  return false;
}

const TAILS: Record<ForcePushMainRule, (text: string, from: number, stop: number) => boolean> = {
  'flag-first': flagFirst,
  'ref-first': refFirst,
  'plus-refspec': plusRefspec,
};

/** Parsed command words must not restart a Git prefix at a later argument. */
export function matchesForcePushMain(command: string, rule: ForcePushMainRule, atStart = false): boolean {
  const tail = TAILS[rule];
  let stop = -1;
  for (const from of prefixEnds(command, atStart)) {
    if (from <= stop) {
      continue;
    }
    stop = from;
    while (stop < command.length && !isSeparator(command[stop])) {
      stop++;
    }
    if (tail(command, from, stop)) {
      return true;
    }
  }
  return false;
}
