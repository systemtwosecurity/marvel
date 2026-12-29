import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { repoConfig } from '../repo/config';
import { plannerOf, receiptPath, type VerifyOptions } from './command';
import { changedFiles } from './scope';
import { git, spawnTool } from './tool';

export const CHECK_RECEIPT_FLAG = '--check-receipt';

const COMMIT = /^[0-9a-f]{7,64}$/;
const HOW_TO_VERIFY =
  'receipt: to verify this tree, run `marvel/tools/hooks/scripts/marvel verify </dev/null`; this push is not blocked';

/**
 * Reports whether a commit's tree passed verify. The first line opens with `receipt: verified`,
 * `receipt: missing`, `receipt: incomplete` or `receipt: unchecked`, so a pre-push hook can read
 * that word. Report-only: it resolves 0 whatever it finds or fails on, so it cannot block a push.
 */
export async function runReceiptCheck(args: string[], options: VerifyOptions): Promise<0> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  try {
    write(`${(await checkReceipt(args, options)).join('\n')}\n`);
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0];
    write(
      `receipt: unchecked: ${reason}\nreceipt: the verify receipt could not be checked; this push is not blocked\n`,
    );
  }
  return 0;
}

async function checkReceipt(args: string[], options: VerifyOptions): Promise<string[]> {
  const [commit] = args;
  if (args.length !== 1 || !COMMIT.test(commit)) {
    throw new Error(`${CHECK_RECEIPT_FLAG} takes one commit SHA`);
  }
  const root = git(options.cwd, ['rev-parse', '--show-toplevel']);
  const tree = git(root, ['rev-parse', '--verify', `${commit}^{tree}`]);

  // Read before asking the planner what the changed files need, which can be slow: a tree with no
  // receipt is answered without it.
  const covered = receiptProjects(receiptPath(root, tree), tree);
  if (covered === undefined) {
    return [`receipt: missing: no verify receipt for tree ${tree}`, HOW_TO_VERIFY];
  }

  const base = git(root, ['merge-base', `origin/${repoConfig().baseBranch}`, commit]);
  const scratch = mkdtempSync(join(tmpdir(), 'marvel-verify-receipt-'));
  let needed: string[];
  try {
    needed = await plannerOf(options).coverage(
      { root, scratch, runTool: options.runTool ?? spawnTool },
      changedFiles(root, base, commit),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const uncovered = needed.filter((project) => !covered.has(project)).sort();
  if (uncovered.length) {
    return [`receipt: incomplete: not verified: ${uncovered.join(' ')}`, HOW_TO_VERIFY];
  }
  return [`receipt: verified: tree ${tree}`];
}

/** The projects a receipt covers, or undefined when no readable receipt names this tree. */
function receiptProjects(path: string, tree: string): Set<string> | undefined {
  let receipt: unknown;
  try {
    receipt = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (typeof receipt !== 'object' || receipt === null) return undefined;
  const { tree: recorded, projects } = receipt as { tree?: unknown; projects?: unknown };
  if (recorded !== tree || !Array.isArray(projects)) return undefined;
  return new Set(projects.filter((project): project is string => typeof project === 'string'));
}
