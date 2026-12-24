/**
 * Per-edit adherence view.
 *
 * `buildHeededRows` already asks "were there fewer corrections in runs where this pack fired?"
 * — but a run is a coarse unit: a pack injected once at minute 3 is charged with everything that
 * happened over the next hour. This view joins at the unit the injection actually addressed:
 * one Edit/Write. `pre-tool-use` writes what it showed for a file; `post-tool-use` writes whether
 * the formatter and linter came back clean for that same file moments later.
 *
 * What this measures, stated plainly so nobody reads more into the number than is there: not
 * "was the lesson obeyed" — no signal in this repo can see that without a model — but "the edit
 * this lesson was shown for came out clean." A pack whose injected edits are no cleaner than the
 * un-injected baseline is not visibly helping; that is a prompt to go look, not a verdict.
 *
 * The populations are self-selected (relevance scoring puts packs on the files they match, which
 * are not a random sample of edits), so the delta is correlational. Both denominators are printed.
 */

import { readEditOutcomes, readInjections, type EditOutcomeRecord } from './injection-log';
import { listRecentRunDirs } from './utility-ledger';

/**
 * How long after an injection an edit outcome may still be attributed to it.
 *
 * PreToolUse and PostToolUse bracket a single tool call, so the true gap is seconds; the slack is
 * for a slow lint. It is deliberately not unbounded: `pre-tool-use` suppresses re-injection for a
 * recently-shown file, so a second edit to that file arrives with no injection of its own and
 * would otherwise inherit an arbitrarily old one.
 */
export const ADHERENCE_JOIN_WINDOW_MS = 120_000;

/** Per-pack clean-rate over the edits that pack was injected for. */
export interface AdherenceRow {
  pack: string;
  /** Edits where this pack contributed at least one injected lesson. */
  edits: number;
  /** Of those, edits where every check that ran came back clean. */
  clean: number;
  /** clean / edits. */
  cleanRate: number;
}

export interface AdherenceReport {
  rows: AdherenceRow[];
  /** Edits with a format/lint result but no injection inside the join window. */
  baselineEdits: number;
  baselineCleanRate: number;
}

/**
 * Clean / dirty / no-evidence. `undefined` is the third state on purpose: an
 * edit where neither check ran is not a clean edit, and folding it into `false`
 * or `true` would let unmeasured edits move a pack's adherence rate.
 */
function isClean(outcome: EditOutcomeRecord): boolean | undefined {
  if (outcome.formatOk === undefined && outcome.lintOk === undefined) return undefined;
  return outcome.formatOk !== false && outcome.lintOk !== false;
}

/**
 * Join one run's injections to its edit outcomes.
 *
 * Outcomes are walked oldest-first, and each claims the LATEST unclaimed injection for the same
 * file at or before it — the send most likely to have shaped that edit. Claiming is 1:1, so a
 * single send cannot bank credit for every later edit of that file. Note the pairing is not
 * "first outcome after the injection": with two sends before the first edit, that edit takes the
 * newer send and the older one is left for the next edit still inside the window.
 */
function joinRun(runDir: string, onEdit: (packs: string[], clean: boolean) => void): void {
  const injections = readInjections(runDir)
    .map((rec) => ({ rec, at: Date.parse(rec.timestamp), claimed: false }))
    .filter((i) => Number.isFinite(i.at))
    .sort((a, b) => a.at - b.at);

  const outcomes = readEditOutcomes(runDir)
    .map((rec) => ({ rec, at: Date.parse(rec.timestamp) }))
    .filter((o) => Number.isFinite(o.at))
    .sort((a, b) => a.at - b.at);

  for (const outcome of outcomes) {
    const clean = isClean(outcome.rec);
    if (clean === undefined) continue; // nothing ran — neither injected nor baseline evidence

    // Latest unclaimed injection for this file at or before the outcome, inside the window.
    let match: (typeof injections)[number] | undefined;
    for (const inj of injections) {
      if (inj.claimed) continue;
      if (inj.rec.file !== outcome.rec.file) continue;
      if (inj.at > outcome.at) break;
      if (outcome.at - inj.at > ADHERENCE_JOIN_WINDOW_MS) continue;
      match = inj;
    }
    if (match) match.claimed = true;
    // `packs`, not the packs named in `lessons`: a reminder-only injection
    // shows titles the model has seen before and carries no `lessons` entries,
    // so reading them here would score a real injection into the baseline arm —
    // the control group the injected arm is measured against.
    onEdit(match ? [...new Set(match.rec.packs)] : [], clean);
  }
}

export function buildAdherenceReport(opts: {
  marvelRoot: string;
  recentRunLimit?: number;
  /** Packs below this many joined edits are omitted — a 1/1 clean rate says nothing. */
  minEdits?: number;
}): AdherenceReport {
  const minEdits = opts.minEdits ?? 5;
  const perPack = new Map<string, { edits: number; clean: number }>();
  let baselineEdits = 0;
  let baselineClean = 0;

  for (const runDir of listRecentRunDirs(opts.marvelRoot, opts.recentRunLimit ?? 50)) {
    joinRun(runDir, (packs, clean) => {
      if (packs.length === 0) {
        baselineEdits += 1;
        if (clean) baselineClean += 1;
        return;
      }
      for (const pack of packs) {
        const slot = perPack.get(pack) ?? { edits: 0, clean: 0 };
        slot.edits += 1;
        if (clean) slot.clean += 1;
        perPack.set(pack, slot);
      }
    });
  }

  const rows = [...perPack.entries()]
    .filter(([, v]) => v.edits >= minEdits)
    .map(([pack, v]) => ({ pack, edits: v.edits, clean: v.clean, cleanRate: v.clean / v.edits }))
    .sort((a, b) => b.edits - a.edits);

  return {
    rows,
    baselineEdits,
    baselineCleanRate: baselineEdits === 0 ? 0 : baselineClean / baselineEdits,
  };
}

const pct = (n: number): string => `${(n * 100).toFixed(0)}%`;

export function renderAdherence(report: AdherenceReport): string {
  if (report.rows.length === 0 && report.baselineEdits === 0) {
    return '_No per-edit adherence data yet — `edit-outcomes.jsonl` starts filling on the next edit._';
  }
  const lines: string[] = [
    'Per-edit clean rate — did the edit a pack was injected for pass format+lint? Compare each pack against the un-injected baseline. Correlational: packs fire on the files they match, not on a random sample of edits.',
    '',
    '| Pack | Edits | Clean | Rate | vs baseline |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];
  for (const row of report.rows) {
    const delta = row.cleanRate - report.baselineCleanRate;
    const sign = delta >= 0 ? '+' : '';
    lines.push(
      `| ${row.pack} | ${row.edits} | ${row.clean} | ${pct(row.cleanRate)} | ${sign}${pct(delta)} |`,
    );
  }
  if (report.rows.length === 0) {
    lines.push('| _(no pack has enough joined edits yet)_ |  |  |  |  |');
  }
  lines.push('');
  lines.push(
    `Baseline (edits with no injection in the ${ADHERENCE_JOIN_WINDOW_MS / 1000}s window): ${pct(report.baselineCleanRate)} clean of ${report.baselineEdits}.`,
  );
  return lines.join('\n');
}
