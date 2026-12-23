# The house vignette format

Write with the canonical personas from the persona registry. A vignette is one scenario in written form; a **vignette
set** is the decomposition of one big story.

## Per vignette

```markdown
## Vignette N — <the capability this uniquely demonstrates>

**Persona:** <canonical persona + variant, org shape, stack — e.g. "Dana (Agency) — bookkeeper at a 20-person agency that bills in two currencies">

**Scenario:** <the SPICIER story: a named person, a trigger, the tension, what they do, how it resolves.
8–15 sentences. Concrete artifacts (the invoice, the reminder, the bank statement) appear as the persona sees them.>

**What this uniquely shows:** <1–3 sentences: the capability, and why the other vignettes don't already cover it.
If you can't say what's unique, merge this vignette into the one that owns it.>

**Framed metric:** <the customer-experience measure that judges this scenario, plus the product analytics event(s) that
will observe it — e.g. "time from month end to every invoice paid or chased; events: month_closed, reminder_sent,
payment_matched">
```

## Per set

After the vignettes, three sections:

**Dimensions covered**: a table: `# | Persona | Capability it unlocks | Value score`. Scores are 1–10 **with the
reason**, and honesty beats advocacy: "2 (you'll have this anyway)" is a legitimate score, and it keeps a vignette
from inflating scope.

**Open product questions**: every unresolved decision the vignettes surfaced, including unresolved comments carried
over from the source big story. Number them and give a recommended answer, `marvel-grill`-style. Do not resolve them by
picking silently.

**How this informs the spec**: the scope law, stated for this set: which capabilities are load-bearing across
vignettes, and the reminder that a capability required by no vignette is out of scope while a vignette the spec can't
satisfy means the spec is missing something.

## Set-level rules

- **3–7 vignettes.** Above seven, cut the set, not the completion: two scenarios 100% solved beat four 80% solved.
- **Every claim in the big story lands in a vignette.** If the announcement promises it and no vignette shows it, either
  write the vignette or flag the claim as unbacked.
- **Beats are extractable.** Each vignette's story should decompose into nameable beats: that's what tickets will trace
  to. If a story resists decomposition it is probably a feature list wearing a narrative.
- **Personas are canonical.** Use the names (and their evidence-backed variants) from the persona registry — the
  single home — never a new name minted for the doc.
