# Optional in-runtime advisor

Use an available read-only advisor profile only when the main skill calls for independent advice or review. Keep the caller’s model unless the user requests another model.

- Give the advisor a concrete question, relevant constraints, and code/ticket evidence. Routine choices remain with the lead; user-only scope or authorization decisions remain with the user.
- **Evidence, then action.** Require file:line or ticket evidence and spot-check the cited evidence yourself; never fix on an advisor’s unsupported claim.
- Reuse the advisor with `SendMessage` for related follow-ups. It advises and does not build.
- If independent review is required, use a fresh reviewer context that did not implement the change. Follow [the shared review policy](review-funnel.md); consulting an advisor does not mandate a second reviewer or another review fleet.
