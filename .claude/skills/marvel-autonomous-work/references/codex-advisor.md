# Optional Codex advisor

Use an available `codex:codex-rescue` agent only when the main skill calls for independent advice or review. If availability is unclear, run `bash .claude/skills/marvel-autonomous-work/references/detect-advisor.sh`; it reports availability only.

Every dispatch must be explicitly read-only. Begin the task prompt with: `READ-ONLY. Do not edit files, create commits, or change external state.` Do not run with `--write`; Codex Rescue otherwise defaults to an editing session.

- Give the advisor a concrete question, relevant constraints, and code/ticket evidence. Routine choices remain with the lead; user-only scope or authorization decisions remain with the user.
- **Evidence, then action.** Require file:line or ticket evidence and spot-check the cited evidence yourself; never fix on an advisor’s unsupported claim.
- Reuse the advisor with `SendMessage` for related follow-ups. It advises and does not build.
- If independent review is required, use a fresh reviewer context that did not implement the change. Follow [the shared review policy](review-funnel.md); consulting an advisor does not mandate a second reviewer or another review fleet.
