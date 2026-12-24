---
name: marvel-codebase-design
description: Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module's interface, find deepening opportunities, decide where a seam goes, split a file that has grown too long, encode an invariant in the type system, make code more testable or AI-navigable, or when another skill needs the deep-module vocabulary.
---

# Codebase Design

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. Use this language and these principles wherever code is being designed or restructured. The aim is leverage for callers, locality for maintainers, and testability for everyone.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

Before proposing a design, read the decision records (ADRs) for the area; carry their constraints into the design.
If a decision changes, revise or supersede its ADR by the standalone decision path in the
[ADR workflow](../marvel-adr/references/workflow.md), using `.claude/skills/marvel-domain-modeling/ADR-FORMAT.md`.

## Glossary

Use these terms exactly: don't substitute "component," "service," "API," or "boundary." Consistent language is the whole point.

**Module**: anything with an interface and an implementation. Deliberately scale-agnostic: a function, class, package, or tier-spanning slice. _Avoid_: unit, component, service.

**Interface**: everything a caller must know to use the module correctly: the type signature, but also invariants, ordering constraints, error modes, required configuration, and performance characteristics. _Avoid_: API, signature (too narrow, they refer only to the type-level surface).

**Implementation**: what's inside a module, its body of code. Distinct from **Adapter**: a thing can be a small adapter with a large implementation (a Postgres repo) or a large adapter with a small implementation (an in-memory fake). Reach for "adapter" when the seam is the topic; "implementation" otherwise.

**Depth**: leverage at the interface: the amount of behaviour a caller (or test) can exercise per unit of interface they have to learn. A module is **deep** when a large amount of behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam** _(Michael Feathers)_: a place where you can alter behaviour without editing in that place; the *location* at which a module's interface lives. Where to put the seam is its own design decision, distinct from what goes behind it. _Avoid_: boundary (overloaded with DDD's bounded context).

**Adapter**: a concrete thing that satisfies an interface at a seam. Describes *role* (what slot it fills), not substance (what's inside).

**Leverage**: what callers get from depth: more capability per unit of interface they learn. One implementation pays back across N call sites and M tests.

**Locality**: what maintainers get from depth: change, bugs, knowledge, and verification concentrate in one place rather than spreading across callers. Fix once, fixed everywhere.

## Deep vs shallow

**Deep module** = small interface + lots of implementation:

```
┌─────────────────────┐
│   Small Interface   │  ← Few methods, simple params
├─────────────────────┤
│                     │
│  Deep Implementation│  ← Complex logic hidden
│                     │
└─────────────────────┘
```

**Shallow module** = large interface + little implementation (avoid):

```
┌─────────────────────────────────┐
│       Large Interface           │  ← Many methods, complex params
├─────────────────────────────────┤
│  Thin Implementation            │  ← Just passes through
└─────────────────────────────────┘
```

When designing an interface, ask:

- Can I reduce the number of methods?
- Can I simplify the parameters?
- Can I hide more complexity inside?

## Principles

- **Depth is a property of the interface, not the implementation.** A deep module can be internally composed of small, mockable, swappable parts: they just aren't part of the interface. A module can have **internal seams** (private to its implementation, used by its own tests) as well as the **external seam** at its interface.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test *past* the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it.

## Encode invariants in the type system

A constraint restated in prose is a constraint the next caller forgets. When a value is only valid because of where it
came from, or carries a shape/unit/provenance the type doesn't show, mint a distinct type so the compiler checks it at
every call site: Python `NewType`/`Literal`, TS branded types and discriminated unions, Rust newtypes.

The trigger is a comment you just wrote: "must be sorted", "must come from the blessed loader", "always milliseconds",
"already validated". That comment is a type waiting to be written. So is a bug that came from passing a
plausible-but-wrong value of the same underlying type: a bare `string`, a raw `list[dict]`, a number in the wrong unit.

**Brand at construction, not consumption.** Validate once where the value is built, and downstream code receives a type
that cannot be wrong instead of N defensive re-checks. A static type enforces provenance and shape, not runtime
contents: pair it with a single guard at that same construction site when the runtime case is a real regression risk,
never scattered across consumers.

Keep it cheap: this is a newtype at one seam, not a validation framework. If enforcing the invariant needs more than a
thin wrapper at one or two construction sites, it is the wrong seam: reconsider before building scaffolding.

## File length and module boundaries

Soft ceilings: ~300 lines for a React component, ~400 for a service or controller, ~500 for a Python module. Past that
the file is doing too much; split before adding more. Before appending to a file already over the ceiling, ask whether
the new code belongs in a sibling: a hook, util, sub-component, or a method on a different service. "Just add it here"
is how 1500-line components happen.

Splitting heuristics:

- Multiple `useState`/`useEffect` clusters that don't share state → extract custom hooks.
- Helpers used by one module → keep them colocated; used by two or more → lift to `utils/`/`lib/`.
- A class whose methods don't share private state → two modules wearing a trench coat.
- A long `switch`/`if-else` dispatching on a type field → a table or strategy map in its own file.

Raw line count is not the trigger: *unrelated concerns piling up* is. A cohesive 600-line file with one responsibility
is fine. When you do split, **move, don't copy**: update imports and delete the original. Leftover dead exports and
re-export shims rot.

## Designing for testability

Good interfaces make testing natural:

1. **Accept dependencies, don't create them.**

   ```typescript
   // Testable
   function processOrder(order, paymentGateway) {}

   // Hard to test
   function processOrder(order) {
     const gateway = new StripeGateway();
   }
   ```

2. **Return results, don't produce side effects.**

   ```typescript
   // Testable
   function calculateDiscount(cart): Discount {}

   // Hard to test
   function applyDiscount(cart): void {
     cart.total -= discount;
   }
   ```

3. **Small surface area.** Fewer methods = fewer tests needed. Fewer params = simpler test setup.

## Relationships

- A **Module** has exactly one **Interface** (the surface it presents to callers and tests).
- **Depth** is a property of a **Module**, measured against its **Interface**.
- A **Seam** is where a **Module**'s **Interface** lives.
- An **Adapter** sits at a **Seam** and satisfies the **Interface**.
- **Depth** produces **Leverage** for callers and **Locality** for maintainers.

## Rejected framings

- **Depth as ratio of implementation-lines to interface-lines** (Ousterhout): rewards padding the implementation. We use depth-as-leverage instead.
- **"Interface" as the TypeScript `interface` keyword or a class's public methods**: too narrow: interface here includes every fact a caller must know.
- **"Boundary"**: overloaded with DDD's bounded context. Say **seam** or **interface**.

## Going deeper

- **Deepening a cluster given its dependencies**: see [DEEPENING.md](DEEPENING.md): dependency categories, seam discipline, and replace-don't-layer testing.
- **Challenging a design before planning**: see [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md): use the risk-scaled design challenge, beginning with an evidence and reuse dossier; structural work compares alternatives on depth, locality, and seam placement before an independent verdict.

Done when the design names its interface, test seam and binding ADRs and records any changed decision.
Next: `marvel-plan`.
