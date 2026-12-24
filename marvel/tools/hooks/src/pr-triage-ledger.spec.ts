import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const LEDGER_SCRIPT = path.resolve(__dirname, '../../scripts/pr-triage-ledger.sh');
const PR = '4242';

// `gh` is the only external boundary `audit` crosses. This stand-in answers `repo view` and
// every `api` call, and appends each invocation to $GH_LOG so the spec can read what was posted.
const GH_STUB = `#!/bin/bash
printf '%s\\n---\\n' "$*" >>"$GH_LOG"
case "$1" in
  repo) echo "example/repo" ;;
  api) echo 9001 ;;
esac
`;

let root: string;
let ledgerDir: string;
let ghLog: string;
let binDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-triage-ledger-'));
  ledgerDir = path.join(root, 'ledgers');
  binDir = path.join(root, 'bin');
  ghLog = path.join(root, 'gh.log');
  fs.mkdirSync(ledgerDir);
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, 'gh'), GH_STUB, { mode: 0o755 });
  fs.writeFileSync(ghLog, '');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeLedger(fields: Record<string, unknown>): void {
  fs.writeFileSync(path.join(ledgerDir, `ledger-${PR}.json`), JSON.stringify(fields));
}

function runLedger(subcommand: 'audit' | 'verdict') {
  return spawnSync('bash', [LEDGER_SCRIPT, subcommand, PR], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
      PR_TRIAGE_LEDGER_DIR: ledgerDir,
      GH_LOG: ghLog,
    },
    encoding: 'utf8',
  });
}

function ghApiCalls(): string[] {
  return fs
    .readFileSync(ghLog, 'utf8')
    .split('\n---\n')
    .filter((call) => call.startsWith('api '));
}

describe('pr-triage-ledger.sh audit', () => {
  // The real input: inside $(( )) bash evaluates a variable's string value as an arithmetic
  // expression, and a subscript on a set name (`pr` is cmd_audit's own local) runs command
  // substitution.
  it('skips the audit without evaluating a grants value that is not an integer', () => {
    const marker = path.join(root, 'evaluated');
    writeLedger({ remediation_cycle: 1, grants: `pr[$(touch ${marker})]` });

    const result = runLedger('audit');

    expect(result.status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.stderr).toContain(`WARN: pr-triage-ledger audit: ledger for PR ${PR}`);
    expect(ghApiCalls()).toEqual([]);
  });

  it('skips the audit when remediation_cycle is not an integer', () => {
    writeLedger({ remediation_cycle: 'corrupt', grants: 0 });

    const result = runLedger('audit');

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`WARN: pr-triage-ledger audit: ledger for PR ${PR}`);
    expect(ghApiCalls()).toEqual([]);
  });

  // Bash reads a leading zero as octal, so `$(( 2 * 08 ))` aborts the script with "value too
  // great for base" before any WARN.
  it('skips the audit when grants has a leading zero', () => {
    writeLedger({ remediation_cycle: 1, grants: '08' });

    const result = runLedger('audit');

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`WARN: pr-triage-ledger audit: ledger for PR ${PR}`);
    expect(ghApiCalls()).toEqual([]);
  });

  it('posts the cycle against a cap of 2 + 2 per grant', () => {
    writeLedger({ remediation_cycle: 3, grants: 1 });

    const result = runLedger('audit');

    expect(result.status).toBe(0);
    expect(ghApiCalls()).toEqual([expect.stringContaining('| Remediation cycle | 3 of 4 |')]);
  });

  it('reads a ledger with no grants field as zero grants', () => {
    writeLedger({ remediation_cycle: 0 });

    const result = runLedger('audit');

    expect(result.status).toBe(0);
    expect(ghApiCalls()).toEqual([expect.stringContaining('| Remediation cycle | 0 of 2 |')]);
  });
});

describe('pr-triage-ledger.sh verdict', () => {
  it('fails closed when grants has a leading zero', () => {
    writeLedger({ remediation_cycle: 1, grants: '08' });

    const result = runLedger('verdict');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CYCLE=unknown\nCAP=2\nAT_CAP=1\nREASON=cap');
  });

  it('reports a readable ledger under its cap as not at cap', () => {
    writeLedger({ remediation_cycle: 1, grants: 1 });

    const result = runLedger('verdict');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CYCLE=1\nCAP=4\nAT_CAP=0\nREASON=none');
  });

  it('escalates on diff growth past 1.5x the opening size plus 200 lines', () => {
    writeLedger({ remediation_cycle: 1, grants: 1, baseline_diff_size: 80, last_diff_size: 500 });

    const result = runLedger('verdict');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AT_CAP=1\nREASON=diff_growth');
  });

  // `[ 080 -ge 50 ]` reads 80 and passes, then `$(( 080 * 3 / 2 + 200 ))` aborts on the octal.
  it('treats a baseline_diff_size with a leading zero as unknown', () => {
    writeLedger({ remediation_cycle: 1, grants: 1, baseline_diff_size: '080', last_diff_size: 500 });

    const result = runLedger('verdict');

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('AT_CAP=0\nREASON=none');
  });
});
