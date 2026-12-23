# Update MARVEL for Claude Code Changes

Use this workflow only when a Claude Code update changes an integration seam that MARVEL consumes.

1. Record `claude --version` as investigation evidence only.
2. Name the observed behavior change and its real MARVEL consumer.
3. Search hooks, settings, skills, and pack guidance for that exact tool, parameter, hook, or capability.
4. Update the minimum affected consumer and its behavioral tests.
5. Run the narrowest test target that covers that consumer.
6. Sweep retired terminology across `.claude/skills` and any pack in `marvel/packs` whose lessons describe Claude Code.

Do not maintain a Claude Code version lock, copy upstream tool or agent inventories, pin prompt token counts, or set a MARVEL pack's version from the upstream CLI version.
