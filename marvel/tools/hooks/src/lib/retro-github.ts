/**
 * The GitHub reads behind the weekly retro corpus and the `dispositions` subcommand: the PRs merged
 * in a window and the review bots' comments on them, with the first human reply to each inline finding.
 * Every call is a read, made through `GhRunner`, so specs pass recorded answers.
 */

import { execFileSync } from "child_process";
import {
  extractAdvisories,
  isReviewBot,
  isReviewSummary,
  mergedDayWindows,
  parseNdjson,
  type MergedPrRef,
  type RawFinding,
} from "./retro-collector";
import { repoConfig, reviewBotLogin } from "../repo/config";
import { firstHumanReplies, type FindingReply } from "./retro-dispositions";
import { extractInjectedLessonIds } from "./retro-lesson-use";

export type GhRunner = (args: string[]) => string;

/** GitHub search returns at most 1,000 results; a day that reaches it cannot be trusted to be complete. */
const DAY_PR_LIMIT = 1000;

interface CollectedComment {
  id: number;
  in_reply_to_id: number | null;
  created_at: string;
  user: { login: string };
  body: string;
  path: string | null;
  line: number | null;
  url: string | null;
}

export interface CollectedReviews {
  prs: MergedPrRef[];
  findings: RawFinding[];
  /** The lesson ids the review context put in front of the reviewer, by PR. */
  injections: Map<number, string[]>;
  /** Endpoints whose read failed, e.g. `pulls/7/comments`; their findings are missing. */
  skippedEndpoints: string[];
}

export const runGh: GhRunner = (args) =>
  execFileSync("gh", args, { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });

function mergedPrs(repo: string, start: string, end: string, gh: GhRunner): MergedPrRef[] {
  const prsByNumber = new Map<number, MergedPrRef>();
  for (const day of mergedDayWindows(start, end)) {
    const merged = JSON.parse(
      gh([
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "merged",
        "--search",
        `merged:${day}`,
        "--json",
        "number,title,headRefName,body",
        "--limit",
        String(DAY_PR_LIMIT),
      ]),
    ) as MergedPrRef[];
    if (merged.length >= DAY_PR_LIMIT) {
      throw new Error(`${day} returned ${merged.length} merged PRs, the search limit: the window would be incomplete.`);
    }
    for (const pr of merged) prsByNumber.set(pr.number, pr);
  }
  return [...prsByNumber.values()];
}

export function collectReviews(
  repo: string,
  window: { start: string; end: string },
  gh: GhRunner = runGh,
  warn: (message: string) => void = (message) => console.error(message),
): CollectedReviews {
  const prs = mergedPrs(repo, window.start, window.end, gh);
  const findings: RawFinding[] = [];
  const injections = new Map<number, string[]>();
  const skippedEndpoints: string[] = [];
  for (const pr of prs) {
    for (const endpoint of [`pulls/${pr.number}/comments`, `issues/${pr.number}/comments`]) {
      let comments: CollectedComment[] = [];
      try {
        comments = parseNdjson<CollectedComment>(
          gh([
            "api",
            "--paginate",
            `repos/${repo}/${endpoint}`,
            "--jq",
            // STREAMING form: one object per line. `--paginate` runs the jq filter
            // per page, so a `[...]` wrapper would emit one array PER page (invalid
            // JSON for >30 comments); `.[] | {...}` concatenates as NDJSON instead.
            // `.user.login?` is null-safe: a deleted/ghost author has `user: null`,
            // which would otherwise abort jq (and lose the whole endpoint's findings).
            // `path`/`line` exist only on the inline `pulls/…/comments` endpoint; on
            // `issues/…/comments` (summary comments) both resolve to null. `line` is
            // null for an outdated inline comment, so fall back to `original_line`.
            // `in_reply_to_id` exists only on a reply in a review thread.
            '.[] | {id, in_reply_to_id: (.in_reply_to_id? // null), created_at, user: {login: (.user.login? // "")}, body: (.body // ""), path: (.path? // null), line: (.line? // .original_line? // null), url: (.html_url? // null)}',
          ]),
        );
      } catch (err) {
        warn(`Skipping ${endpoint}: ${err instanceof Error ? err.message : String(err)}`);
        skippedEndpoints.push(endpoint);
        continue;
      }
      const isThreadEndpoint = endpoint.startsWith("pulls/");
      const replies = isThreadEndpoint
        ? firstHumanReplies(
            comments.map((c) => ({
              id: c.id,
              inReplyToId: c.in_reply_to_id,
              login: c.user.login,
              body: c.body,
              createdAt: c.created_at,
              ...(c.url ? { url: c.url } : {}),
            })),
          )
        : new Map<number, FindingReply>();
      for (const c of comments) {
        if (!isThreadEndpoint && c.user.login.toLowerCase() === reviewBotLogin(repoConfig().reviewBot).toLowerCase()) {
          const injected = extractInjectedLessonIds(c.body);
          if (injected.length > 0) injections.set(pr.number, injected);
        }
        if (!c.body || !isReviewBot(c.user.login, c.body)) continue;
        const base = { pr: pr.number, prTitle: pr.title, author: c.user.login };
        if (isReviewSummary(c.body)) {
          // The summary's per-finding bullets mirror inline comments this loop
          // already collected from `pulls/…/comments`; its Advisory lines are the
          // only record of sub-floor findings, which post nowhere else.
          for (const advisory of extractAdvisories(c.body)) {
            findings.push({ ...base, body: advisory, path: null, line: null });
          }
          continue;
        }
        findings.push({
          ...base,
          id: c.id,
          body: c.body,
          path: c.path,
          line: c.line,
          ...(isThreadEndpoint ? { inline: true, reply: replies.get(c.id) ?? null } : {}),
        });
      }
    }
  }
  return { prs, findings, injections, skippedEndpoints };
}
