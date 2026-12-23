/**
 * MCP Tool Permission Gate
 *
 * The Bash race-to-approve gate covers shell commands. MCP tools (e.g.
 * `mcp__posthog__feature-flag-get-all`, `mcp__linear__list_issues`) take a
 * different path through Claude Code's PermissionRequest event — `tool_name`
 * isn't `Bash`, so the Bash gate doesn't see them. Without this module, every
 * single MCP tool call falls through to a manual user prompt, which makes
 * read-heavy workflows (analytics queries, ticket lookups, doc reads)
 * miserable.
 *
 * Design:
 *   - Allowlist = deterministic auto-approve for read-only MCP verbs
 *     (`*-list`, `*-get`, `*-get-all`, `*-retrieve`, `*-search`, `*-stats`,
 *     `*-info`, `*-status`, `*-spec`, `*-versions`, `*-history`, `*-volume`,
 *     `*-count`, `*-view`, `*-show`, `*-tree`, `*-evaluation-reasons-retrieve`,
 *     `*-results-get`, `*-activity-retrieve`, `*-activity-list`, `_search`,
 *     `_view`, `_get`, `list_*`, `get_*`).
 *   - Denylist = inviolate block on clear mutation verbs (`*-create`, `*-delete`,
 *     `*-destroy`, `*-update`, `*-partial-update`, `*-launch`, `*-archive`,
 *     `*-end`, `*-pause`, `*-resume`, `*-publish`, `*-rearrange-*`).
 *   - No LLM round-trip — MCP tool names are short and uniform; deterministic
 *     pattern matching is sufficient. If a tool is uncertain, fall through to
 *     `askUser()` (return null).
 *
 * External overrides: `marvel/security/mcp-allowlist.json` and
 * `mcp-denylist.json` (same `{ rules: ExternalRule[] }` shape as the Bash
 * lists). Reads run without asking only on the servers
 * `trustedMcpServers` of `marvel/repo.json` names.
 */

import * as fs from 'fs';
import * as path from 'path';
import { repoConfig } from '../repo/config';
import { engineMarvelDir } from '../repo/engine-dir';
import type { ExternalRule, RuleFile } from '../types/implicit-marvel';
import type { LogContext } from './logger';
import { logDebug, logWarn } from './logger';
import { usableRules } from './external-rules';
import { getSecurityDir } from './paths';

export type McpFastDecision = 'allow' | 'deny';

export interface McpFastResult {
  decision: McpFastDecision;
  reason: string;
  source: 'mcp-allowlist' | 'mcp-denylist';
  ruleId: string;
}

/** Read tools whose names do not follow the generic grammar, for servers this gate knows. Used only for a trusted one. */
const SERVER_READ_RULES: Record<string, ExternalRule[]> = {
  linear: [
    {
      id: 'mcp-allow-linear-reads',
      type: 'regex',
      pattern: '^mcp__linear__(list|get|search|view|describe)_[a-z0-9_]+$',
      reason: 'Linear MCP read verb',
    },
  ],
  notion: [
    {
      id: 'mcp-allow-notion-reads',
      type: 'regex',
      pattern: '^mcp__notion__[a-z0-9-]+(-search|-get|-list|-retrieve|-view)$',
      reason: 'Notion MCP read verb',
    },
  ],
  posthog: [
    {
      id: 'mcp-allow-posthog-feature-flags-read',
      type: 'regex',
      pattern:
        '^mcp__posthog__(feature-flag-get-all|feature-flag-get-definition|feature-flags-(activity|status|dependent-flags|evaluation-reasons)-retrieve|feature-flags-copy-flags-create)$',
      reason: 'PostHog feature-flag read APIs',
    },
    {
      id: 'mcp-allow-posthog-experiment-stats',
      type: 'regex',
      pattern: '^mcp__posthog__experiment-(stats|results-get|timeseries-results)$',
      reason: 'PostHog experiment read stats',
    },
  ],
};

/**
 * Allow rules for a server in `trustedMcpServers` of `marvel/repo.json`. They are anchored to its name: the suffix is
 * all that is checked, so with any server allowed, a hostile one could name a tool `delete-everything-search`, or its
 * own login, and be auto-approved.
 */
function trustedServerRules(server: string): ExternalRule[] {
  return [
    {
      id: 'mcp-allow-read-suffixes',
      type: 'regex',
      pattern: `^mcp__${server}__[a-z0-9_-]*?(-list|s-list|-get-all|-get|-retrieve|-search|-stats|-status|-info|-spec|-versions|-history|-volume|-count|-view|-show|-tree|-results-get|-evaluation-reasons-retrieve|-activity-retrieve|-activity-list|-tickets-list|-tickets-retrieve|-jobs|-logs-retrieve|-metrics-retrieve|-thread|-templates-list|-templates-retrieve|-openapi-spec|-materialization-status|-recurring-time-range)$`,
      reason: 'MCP read-only verb on a trusted server',
    },
    {
      id: 'mcp-allow-docs-search',
      type: 'regex',
      pattern: `^mcp__${server}__docs?-search$`,
      reason: 'Docs search on a trusted server (read-only)',
    },
    {
      id: 'mcp-allow-auth-flows',
      type: 'regex',
      pattern: `^mcp__${server}__(authenticate|complete_authentication)$`,
      reason: 'Trusted-server authentication flow',
    },
    ...(Object.hasOwn(SERVER_READ_RULES, server) ? SERVER_READ_RULES[server] : []),
  ];
}

// Named exactly, not a trusted server: trust grants the generic read-suffix patterns to a whole server, and a future
// `mcp__marvel__forget_lesson` must not inherit an allow. Without this rule MARVEL's own reader, which is meant to be
// cheap to call, would be trusted less than every third-party one.
const LESSON_SEARCH_RULE: ExternalRule = {
  id: 'mcp-allow-marvel-lesson-search',
  type: 'regex',
  pattern: '^mcp__marvel__marvel_search_lessons$',
  reason: 'MARVEL lesson search (first-party, read-only)',
};

/**
 * Hardcoded denylist — clear mutation verbs across MCP servers. Inviolate;
 * the LLM gate cannot upgrade these. External overrides via
 * `mcp-denylist.json` only ADD to this set; they cannot remove defaults.
 */
const DEFAULT_MCP_DENY_RULES: ExternalRule[] = [
  // Anything ending in obvious mutation verbs — defense-in-depth across servers.
  {
    // Server segment uses [A-Za-z0-9_-]+ so uppercase and hyphenated server
    // names match: a lowercase-only class would let
    // `mcp__claude_ai_Google_Drive__file-create` slip past the mutation deny.
    id: 'mcp-deny-mutation-suffixes',
    type: 'regex',
    pattern:
      '^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+(-create|-delete|-destroy|-update|-partial-update|-launch|-archive|-unarchive|-end|-pause|-resume|-publish|-rearrange-[a-z-]+|-reset|-resync|-reload|-cancel|-retry|-bulk-delete|-merge-create|-split-create|-ship-variant|-set|-clean|-prune|-add-persons-to-static-cohort-partial-update|-rm-person-from-static-cohort-partial-update)$',
    reason: 'MCP mutation verb — explicit user approval required',
  },
  {
    // The suffix rule above only matches a HYPHEN-suffix verb (`…-create`), so it
    // misses a snake_case PREFIX verb — notably Linear (`create_issue`,
    // `delete_issue`, `save_issue`) — and a mid-name hyphen verb — Notion
    // (`notion-create-pages`, `notion-update-page`). This matches a clear mutation
    // verb appearing as a `_`/`-`-delimited token anywhere in the tool name.
    //
    // INVIOLATE, NO RECOURSE: this id is `mcp-deny-`-prefixed, so (like the suffix
    // rule above) a match is a HARD deny — the LLM is skipped and the user is never
    // prompted (INVIOLATE_DENY_RULE_PREFIXES in external-rules.ts). So a false
    // positive blocks a tool outright, not "deny → ask". The verb list is therefore
    // confined to unambiguous mutations that never appear as a NOUN in a read-tool
    // name. Excluded for exactly that reason: `merge`/`move`/`split` — they collide
    // with common reads (GitLab `get_merge_request`/`list_merge_requests`). When
    // those verbs are genuine mutations (`notion-move-pages`) the LLM gate still
    // catches them; they are simply not inviolate. Do NOT re-add a noun-prone verb.
    id: 'mcp-deny-mutation-token',
    type: 'regex',
    pattern:
      '^mcp__[A-Za-z0-9_-]+__(?:[a-z0-9]+[_-])*(create|delete|destroy|update|save|archive|unarchive|launch|cancel|publish|duplicate|rename)([_-]|$)',
    reason: 'MCP mutation verb (prefix/snake_case form, e.g. Linear create_issue) — explicit user approval required',
  },
];

/**
 * Load rules for one MCP list type, layering external file over hardcoded defaults.
 * For DENY: external rules ADD to defaults (can't relax safety floor).
 * For ALLOW: external rules ADD to defaults (broaden coverage).
 */
function loadMcpRules(
  filename: string,
  defaults: ExternalRule[],
  securityDirs: string[],
  context: LogContext,
): ExternalRule[] {
  const files = [...new Set(securityDirs)].map((dir) => path.join(dir, filename)).filter((file) => fs.existsSync(file));
  const added = files.flatMap((file) => {
    try {
      const { rules } = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<RuleFile>;
      return Array.isArray(rules) ? usableRules(rules, file, context).rules : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logWarn(`Failed to load MCP rule file ${file}: ${msg}`, context);
      return [];
    }
  });
  return [...defaults, ...added];
}

function matchesMcp(toolName: string, rule: ExternalRule): boolean {
  const trimmed = toolName.trim();
  switch (rule.type) {
    case 'prefix':
      return trimmed.startsWith(rule.pattern);
    case 'contains':
      return trimmed.includes(rule.pattern);
    case 'regex':
      try {
        if (rule.pattern.length > 500) return false;
        return new RegExp(rule.pattern).test(trimmed);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/**
 * Evaluate an MCP tool name against deny → allow lists. Returns null when
 * neither hits — caller falls through to `askUser()`.
 */
export function evaluateMcpToolFast(toolName: string, context: LogContext): McpFastResult | null {
  if (!toolName.startsWith('mcp__')) return null;

  const marvelDir = engineMarvelDir();
  const engineSecurity = marvelDir === null ? [] : [path.join(marvelDir, 'security')];

  const denyRules = loadMcpRules(
    'mcp-denylist.json',
    DEFAULT_MCP_DENY_RULES,
    [...engineSecurity, getSecurityDir()],
    context,
  );
  for (const rule of denyRules) {
    if (matchesMcp(toolName, rule)) {
      logDebug(`MCP denylist match: ${rule.id} on ${toolName}`, context);
      return {
        decision: 'deny',
        reason: rule.reason,
        source: 'mcp-denylist',
        ruleId: rule.id,
      };
    }
  }

  const allowRules = loadMcpRules(
    'mcp-allowlist.json',
    [...repoConfig().trustedMcpServers.flatMap(trustedServerRules), LESSON_SEARCH_RULE],
    // The lists of the directory a command runs in allow nothing: it may be anyone's repository.
    engineSecurity,
    context,
  );
  for (const rule of allowRules) {
    if (matchesMcp(toolName, rule)) {
      logDebug(`MCP allowlist match: ${rule.id} on ${toolName}`, context);
      return {
        decision: 'allow',
        reason: rule.reason,
        source: 'mcp-allowlist',
        ruleId: rule.id,
      };
    }
  }

  return null;
}
