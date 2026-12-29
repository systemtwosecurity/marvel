#!/bin/sh
# Impact manifest for /marvel-review --delta: deterministic enumerations the
# delta reviewer judges instead of re-deriving from recall. Agents are good at
# JUDGING enumerations and bad at PRODUCING them: a list built from memory
# misses members that one grep finds. Every section here is scripted output.
#
# Usage: sh marvel/tools/review/delta-manifest.sh <base-ref> [head-ref]
#   base-ref: the last-reviewed sha (fix-round mode) or merge-base (first pass)
#   head-ref: defaults to HEAD
# Output: markdown on stdout, pasted verbatim into the delta reviewer's prompt.
set -eu

BASE="$1"
HEAD_REF="${2:-HEAD}"
cd "$(git rev-parse --show-toplevel)"

echo "# Delta impact manifest: $BASE..$HEAD_REF"
echo

echo "## Changed files"
echo '```'
stat_lines=$(git diff --stat "$BASE" "$HEAD_REF")
printf '%s\n' "$stat_lines" | tail -30
stat_total=$(printf '%s\n' "$stat_lines" | wc -l | tr -d ' ')
[ "$stat_total" -gt 30 ] && echo "(… $((stat_total - 30)) earlier lines truncated)"
echo '```'
echo

# --- Removed-token candidates -------------------------------------------------
# Tokens that appear on removed lines but on no added line are the "old
# spellings" a fix may have left stranded elsewhere (prose, sibling configs,
# docs). Repo-wide hit counts let the reviewer see residue instantly. This is
# the scripted half of blast-radius pass 1; the reviewer still reads diff -U10
# for paraphrases no grep can match.
echo "## Removed-token residue (old spellings still present elsewhere)"
# Identifier-shaped only (snake_case, kebab-case, CamelCase, digits, flags):
# plain lowercase words are prose, and their residue counts are pure noise.
ident_re='[A-Za-z_][A-Za-z0-9_:.-]{4,}'
ident_filter() { sed 's/\.$//' | grep -E '[_.-]|[0-9]|[a-z][A-Z]' || :; }
removed_tokens=$(git diff "$BASE" "$HEAD_REF" |
  grep '^-' | grep -v '^---' |
  grep -oE "$ident_re" | ident_filter | sort -u)
added_tokens=$(git diff "$BASE" "$HEAD_REF" |
  grep '^+' | grep -v '^+++' |
  grep -oE "$ident_re" | ident_filter | sort -u)
gone_tokens=$(printf '%s\n' "$removed_tokens" | grep -Fxv -f /dev/fd/3 3<<EOF3 || :
$added_tokens
EOF3
)
if [ -z "$gone_tokens" ]; then
  echo "(none — every removed token also appears on an added line)"
else
  echo "Tokens removed by this delta, with residual hit counts at $HEAD_REF:"
  echo '```'
  gone_total=$(printf '%s\n' "$gone_tokens" | wc -l | tr -d ' ')
  # Grep AT $HEAD_REF, not the working tree — with the two-arg form (or a
  # dirty checkout) the tree can differ from the revision the header names.
  # Rev-qualified output is "rev:path:count", so the count is the last field.
  # `|| :` guards set -e: the loop's status is its last iteration's, and a
  # final zero-count token leaves the `[ ... ] && echo` chain false.
  residue_all=$(printf '%s\n' "$gone_tokens" | head -40 | while IFS= read -r tok; do
    [ -z "$tok" ] && continue
    count=$(git grep -c -F -e "$tok" "$HEAD_REF" -- ':!node_modules' 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}')
    [ "$count" -gt 0 ] && echo "$count	$tok"
  done || :)
  # >100 hits = a generic term, not residue of THIS delta's rename — but the
  # drop must be announced: the widest-blast-radius renames land here.
  residue_rows=$(printf '%s\n' "$residue_all" | sed '/^$/d' | awk -F'	' '$1 <= 100' | sort -rn)
  generic_dropped=$(printf '%s\n' "$residue_all" | sed '/^$/d' | awk -F'	' '$1 > 100 {print $2 " (" $1 " hits)"}')
  printf '%s\n' "$residue_rows" | sed '/^$/d' | head -25
  residue_total=$(printf '%s\n' "$residue_rows" | sed '/^$/d' | wc -l | tr -d ' ')
  [ "$residue_total" -eq 0 ] && [ -z "$generic_dropped" ] &&
    echo "(no residual hits — every checked removed token is gone from $HEAD_REF)"
  [ "$residue_total" -gt 25 ] && echo "(TRUNCATED: $((residue_total - 25)) more residue rows not shown)"
  [ "$gone_total" -gt 40 ] && echo "(TRUNCATED: only the first 40 of $gone_total removed tokens were checked — rerun on a narrower range)"
  if [ -n "$generic_dropped" ]; then
    echo "(OMITTED as generic, >100 hits — if one of these is a rename, sweep it by hand:"
    printf '%s\n' "$generic_dropped" | sed 's/^/  /'
    echo ")"
  fi
  echo '```'
  echo "Each nonzero row needs a disposition: stale residue to fix, or a"
  echo "legitimate unrelated use (say which)."
fi
echo

# --- Graph reach --------------------------------------------------------------
# Projects the delta AFFECTS versus projects the diff TOUCHES. The difference
# is the invisible downstream set (a package's jest config reaching every
# dependent service never shows in the diff).
echo "## Dependency-graph reach (affected but untouched projects)"
nx_status=unavailable
affected_projects=''
if [ -f node_modules/.bin/nx ]; then
  # --json pins the output format; the bare command's array output is incidental.
  affected_json=$(pnpm nx show projects --affected --json --base="$BASE" --head="$HEAD_REF" --exclude='*-e2e' 2>/dev/null | grep '^\[' || :)
  if [ -n "$affected_json" ]; then
    # A parse failure must surface as "unavailable", never as the zero-affected
    # message — that's the one outcome telling the reviewer to skip the section.
    # No `| sort` inside the if: the $() status must be node's, so a parse
    # failure (exit 3) surfaces as "unavailable" instead of "zero affected".
    if affected_projects=$(printf '%s' "$affected_json" |
      node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const a=JSON.parse(d);if(a.length)console.log(a.join("\n"))}catch{process.exit(3)}})'); then
      nx_status=ok
      affected_projects=$(printf '%s\n' "$affected_projects" | sed '/^$/d' | sort)
    fi
  fi
fi
if [ "$nx_status" = unavailable ]; then
  echo "(nx affected unavailable — enumerate dependents by hand before approving)"
elif [ -z "$affected_projects" ]; then
  echo "(nx ran successfully: zero affected projects in this range)"
else
  changed_files=$(git diff --no-renames --name-only "$BASE" "$HEAD_REF")
  echo "Affected projects (via nx graph); projects with no directly changed file"
  echo "are reached only through dependencies — check their contract with what changed:"
  echo '```'
  # Resolve every project root in ONE pass over the tracked project.json /
  # package.json files: a `pnpm nx show project` subprocess per project would
  # make the manifest slowest in exactly the wide-blast-radius case it exists
  # to explain. The map is name→dirname; projects it misses (no explicit name
  # field) fall back to the per-project lookup below.
  root_map=$(git ls-files -- '*/project.json' '*/package.json' | node -e '
    const fs = require("fs");
    let d = "";
    process.stdin.on("data", (c) => (d += c)).on("end", () => {
      const out = new Map();
      for (const f of d.split("\n").filter(Boolean)) {
        try {
          const name = JSON.parse(fs.readFileSync(f, "utf8")).name;
          const dir = f.replace(/\/[^/]+$/, "");
          // project.json wins over package.json for the same dir/name.
          if (name && (!out.has(name) || f.endsWith("project.json"))) out.set(name, dir);
        } catch {}
      }
      for (const [n, r] of out) console.log(n + "\t" + r);
    });
  ' 2>/dev/null || :)
  printf '%s\n' "$affected_projects" | while IFS= read -r proj; do
    root=$(printf '%s\n' "$root_map" | awk -F'	' -v p="$proj" '$1 == p { print $2; exit }')
    if [ -z "$root" ]; then
      root=$(pnpm nx show project "$proj" --json 2>/dev/null | grep '^{' | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{process.stdout.write(JSON.parse(d).root||"")}catch{}})')
    fi
    if [ -z "$root" ]; then
      echo "UNRESOLVED: $proj (no project.json/package.json name match and nx show project gave no parseable root — check by hand)"
      continue
    fi
    hit=no
    for f in $changed_files; do
      # Exact containment: a changed file under services/api must not mark
      # services/api-x or a nested services/api/... project as touched.
      case "$f" in "$root"/*) hit=yes ;; esac
    done
    if [ "$hit" = no ]; then echo "GRAPH-ONLY: $proj ($root)"; fi
  done || :
  echo '```'
fi
echo

# --- Doc / prose staleness ----------------------------------------------------
# Docs, CLAUDE.md, and skill references that mention a changed file's basename
# or a removed token are candidate stale prose. Update or state "still accurate".
echo "## Doc-surface mentions"
# AGENTS.md is CLAUDE.md's Codex mirror and .github/ can carry a CI reviewer's
# prompts — both are agent-facing prose that goes stale exactly like docs/.
doc_globs="docs CLAUDE.md AGENTS.md .github .claude/skills .agents/skills marvel/packs README.md"
# Generic basenames (every skill has a SKILL.md/workflow.md; every project a
# package.json) match dozens of unrelated docs and drown the real mentions.
changed_file_list=$(git diff --no-renames --name-only "$BASE" "$HEAD_REF")
basenames=$(printf '%s\n' "$changed_file_list" | xargs -n1 basename 2>/dev/null | sort -u |
  grep -vE '^(index\.|__init__\.|SKILL\.md$|workflow\.md$|README\.md$|CLAUDE\.md$|package\.json$|project\.json$|jest\.config|eslint\.config|tsconfig)' || :)
echo '```'
# Grep AT $HEAD_REF (same reason as the residue section); rev-qualified
# output is "rev:path", so strip the rev prefix back to a bare path.
doc_hits=$({
  for b in $basenames; do
    # `git grep -l` exits 1 on zero matches; unguarded as the loop's last
    # command it kills this set -e subshell and silently truncates the section.
    # shellcheck disable=SC2086 # doc_globs is a deliberate pathspec word-split
    git grep -l -F -e "$b" "$HEAD_REF" -- $doc_globs 2>/dev/null || :
  done
  printf '%s\n' "$gone_tokens" | head -15 | while IFS= read -r tok; do
    [ -z "$tok" ] && continue
    # shellcheck disable=SC2086 # doc_globs is a deliberate pathspec word-split
    git grep -l -F -e "$tok" "$HEAD_REF" -- $doc_globs 2>/dev/null || :
  done
} | sed 's/^[^:]*://' | grep -Fxv -f /dev/fd/4 4<<EOF4 || :
$changed_file_list
EOF4
)
# Files the delta itself changed are excluded: the reviewer already reads them
# in the diff, and self-references would consume the cap below.
if [ -z "$(printf '%s' "$doc_hits" | tr -d '[:space:]')" ]; then
  echo "(none — no doc-surface file mentions a changed basename or removed token)"
else
  printf '%s\n' "$doc_hits" | sed '/^$/d' | sort | uniq -c | sort -rn | head -20
  doc_total=$(printf '%s\n' "$doc_hits" | sed '/^$/d' | sort -u | wc -l | tr -d ' ')
  [ "$doc_total" -gt 20 ] && echo "(TRUNCATED: $((doc_total - 20)) more distinct docs matched)"
fi
gone_count=$(printf '%s\n' "$gone_tokens" | sed '/^$/d' | wc -l | tr -d ' ')
[ "$gone_count" -gt 15 ] && echo "(NOTE: doc search covered only the first 15 of $gone_count removed tokens)"
echo '```'
echo "Each listed doc needs a disposition: update, or 'still accurate because …'."
echo

# --- Mirror drift -------------------------------------------------------------
echo "## .claude / .agents skill-mirror drift"
drift=$(git diff --no-renames --name-only "$BASE" "$HEAD_REF" | grep -E '^\.(claude|agents)/skills/' | sed -E 's#^\.(claude|agents)/#(mirror)/#' | sort | uniq -u |
  while IFS= read -r m; do
    # Only a skill mirrored on both sides can drift — skills that exist on one
    # side only (Codex-only or Claude-only) are intentional, not defects. Check
    # the skill DIRECTORY, not the file: a file added or deleted on one side of
    # a mirrored skill is exactly the drift this section must surface. Resolve
    # existence at $BASE, not the working tree — a whole-skill one-side delete
    # leaves no directory in the checkout but is still drift.
    rel=${m#"(mirror)/"}
    skill_dir=$(printf '%s' "$rel" | cut -d/ -f1-2)
    [ -n "$(git ls-tree -d --name-only "$BASE" -- ".claude/$skill_dir" 2>/dev/null)" ] &&
      [ -n "$(git ls-tree -d --name-only "$BASE" -- ".agents/$skill_dir" 2>/dev/null)" ] &&
      echo "$m"
  done || :)
if [ -z "$drift" ]; then
  echo "(none — mirrored skill files changed on both sides or not at all)"
else
  echo '```'
  printf '%s\n' "$drift"
  echo '```'
  echo "These skill files changed on ONE side of the .claude/.agents mirror only."
fi
