/**
 * Skill/agent prose freshness gate.
 *
 * Extends the freshness gate to stale tool references in skill PROSE (not just generated tables).
 * `mcp-cli call <server>/<tool>` is retired in favour of first-class `mcp__<server>__*` tools; this
 * gate fails CI if the old shape appears in a committed skill or agent doc.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot } from './pack-loader';

const ROOT = findProjectRoot();

// Doc trees that ship as agent/skill instructions (Claude + Codex mirror + local review agents).
const DOC_DIRS = ['.claude/skills', '.agents/skills', '.claude/agents'];

const RETIRED = [
  { re: /\bmcp-cli\s+call\s+[\w-]+\//, what: 'mcp-cli call <server>/<tool>' },
  { re: /\bmcp-cli\s+tools\s+[\w-]+/, what: 'mcp-cli tools <server>' },
  { re: /\b[\w-]+-server\/[a-z]+_\w+/, what: '<name>-server/<tool> path' },
];

function markdownFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) out.push(p);
    }
  };
  walk(abs);
  return out;
}

describe('skill/agent prose freshness', () => {
  it('no committed skill/agent doc uses a retired mcp-cli tool reference', () => {
    const violations: string[] = [];
    for (const dir of DOC_DIRS) {
      for (const file of markdownFiles(dir)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const { re, what } of RETIRED) {
          if (re.test(text)) {
            violations.push(`${path.relative(ROOT, file)} contains retired ${what}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
