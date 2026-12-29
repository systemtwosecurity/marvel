# SPICIER: the scenario quality bar

A scenario is a story that introduces the target customer, describes a real situation in which the customer has a need,
explains why that need is important, and articulates what qualities a good solution would have: **without saying
anything about exactly how that solution would work**. (That definition is the book's, near-verbatim; the SPICIER
mnemonic is how the SFE community packages its qualities, not a term from the book text.)

Run every scenario through the seven attributes. Score each **pass** or **needs work**, and for every "needs work",
quote the sentence that fails it: an audit that doesn't point at a sentence isn't actionable.

| Attribute                 | Pass test                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **S**tory                 | It has a protagonist, a trigger that creates tension, and a resolution. A reader can say what changed for whom.  |
| **P**ersonal details      | The context and goals are specific enough that a different persona would need a different story.                 |
| **I**mplementation-free   | No tables, services, models, endpoints, or architecture. "What and why", never "how".                            |
| **C**ustomer's story      | Told from the persona's side of the screen. The product appears only as the persona experiences it.              |
| **I**nsight               | It reveals something non-obvious about the need: a reader learns why the obvious alternative isn't enough.      |
| **E**motions, Environment | You can feel the pressure and see the surroundings: the overdue list, the month-end close, the tools they use.  |
| **R**esearch              | The details are grounded in named evidence (a customer, production telemetry, a support thread), not invented.  |

## Common failures

The examples use a made-up invoicing product and its persona Dana, a bookkeeper at a small agency.

**Names the solution instead of the need.** "Dana wants a receivables dashboard with an ageing chart" fails I (and
usually C). The scenario is: _Dana closes the month and immediately needs to answer "Who still owes us, and will they
pay?" — today that's seven manual lookups and the answer is unreliable._ The dashboard is one brainstormed answer; it
belongs in the spec, if it survives.

**Generic to the point of uselessness.** "Build an email client": every team interprets it differently and ships a
hodge-podge optimal for no one. Likewise, "bookkeepers want better visibility" carries no insight, no trigger, no bar.

**Invented persona fiction.** "Sarah, 34, a busy office manager at a mid-size firm": if none of those details came from
research and none would change the solution, they fail P and R. Ground the persona in a real account shape (the
bookkeeper at a customer you interviewed) or mark the research gap as an open question in the doc.

**The emotional beat is missing.** The line "the gap between 'I sent the invoice' and 'I know it will be paid' is
where Dana lives in anxiety" is what E looks like. Without it, the team can't judge how much the solution matters.

## The big story is graded here too

A PR-FAQ announces a product by name: that's allowed. The SPICIER bar applies with full force to its **worked example**,
the scenario nucleus inside the announcement. In a PR-FAQ for the invoicing product, that could be a month-end passage:
the books close Friday, two clients are 30 days late and a third disputes a line item, the agency bills in dollars and
euros, and the product chases the late clients but leaves the dispute to Dana. Specific setup, real trigger, honest gap.
If the worked example in a draft big story couldn't pass SPICIER, the announcement is hype on an empty center.

## What to do with a failure

- Mechanism leaked (I) → move the "how" into the spec and rewrite the beat as what the persona experiences.
- Product-voice (C) → rewrite the sentence starting from the persona's screen, inbox, or queue.
- No insight (middle I) → either find the insight in the research or admit the scenario is a duplicate and merge it.
- Fiction (P/R) → replace with named evidence, or keep the scenario and log the missing research as an open question:
  never silently keep invented detail.
