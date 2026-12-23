# Codebase-Design Principles (Angle H)

Self-contained vocabulary and bar for the module-depth angle. Read this when
running Angle H; it does not depend on any external skill or on CLAUDE.md being
injected. The aim of a deep module is leverage for callers, locality for
maintainers, and testability for everyone: judge the diff against that.

## Glossary: use these terms exactly

Don't substitute "component," "service," "API," or "boundary." Consistent
language is the point.

- **Module**: anything with an interface and an implementation: a function,
  class, package, or tier-spanning slice. Scale-agnostic.
- **Interface**: _everything_ a caller must know to use the module correctly:
  the type signature, but also invariants, ordering constraints, error modes,
  required configuration, and performance characteristics. Wider than "API" or
  "signature" (those are only the type-level surface).
- **Implementation**: what's inside the module, its body of code.
- **Depth**: leverage at the interface: how much behavior a caller (or test)
  exercises per unit of interface they must learn. **Deep** = large behavior
  behind a small interface; **shallow** = interface nearly as complex as the
  implementation.
- **Seam** _(Feathers)_: a place where behavior can be altered without editing
  in that place; the _location_ where a module's interface lives. Where the seam
  goes is its own decision, distinct from what sits behind it.
- **Adapter**: a concrete thing that satisfies an interface at a seam.
  Describes a _role_ (which slot it fills), not substance.
- **Leverage**: what callers get from depth: more capability per unit of
  interface learned. One implementation pays back across N call sites and M tests.
- **Locality**: what maintainers get from depth: change, bugs, and verification
  concentrate in one place instead of spreading across callers.

## Deep vs shallow

- **Deep** = small interface + lots of implementation. Few methods, simple
  params, complex logic hidden. _Prefer this._
- **Shallow** = large interface + thin implementation that just passes through.
  _Avoid: and flag when the diff adds one._

When judging a new interface the diff introduces, ask: could it expose fewer
methods? simpler parameters? hide more complexity inside?

## The four principles (the bar Angle H applies)

1. **Depth is a property of the interface, not the implementation.** A deep
   module can be internally composed of small, swappable parts: they just aren't
   part of the interface. Internal seams (private, used by the module's own tests)
   are fine; the external seam is the one that must stay small.
2. **The deletion test.** Imagine deleting the module. If complexity vanishes, it
   was a pass-through: flag it. If complexity reappears across N callers, it was
   earning its keep: leave it (or, for a missed deepening, recommend adding it).
3. **The interface is the test surface.** Callers and tests cross the same seam.
   If a test has to reach _past_ the interface — mocking the module's own
   collaborators, asserting on intermediate state — the module is the wrong
   shape. That awkwardness is a design signal, not a testing problem.
4. **One adapter = hypothetical seam; two = real.** Don't introduce a port,
   interface type, or DI seam unless something actually varies across it
   (production + a genuine test fake counts; an imagined future adapter does not).
   A single-adapter seam is indirection: recommend collapsing to the concrete.

## Testability is a depth signal

Good interfaces make testing natural; awkward tests reveal shallow shape:

- **Accept dependencies, don't create them**: `processOrder(order, gateway)`
  over `processOrder(order)` that does `new StripeGateway()` inside.
- **Return results, don't bury side effects**: `calculateDiscount(cart):
  Discount` over `applyDiscount(cart): void` that mutates `cart.total`.
- **Small surface area**: fewer methods and params mean fewer tests and simpler
  setup.

When the diff makes any of these worse, that's an Angle H finding (the cost is
the harder-to-test seam it introduced).

## Applying this in review

These principles judge the _shape_ of what the diff added, not pre-existing code.
Every Angle H finding names a concrete cost: the file to delete, the callers
that re-derive the same shape, the seam with one adapter, the comment that's
really a type. "Could be cleaner" with no named cost is not a finding. Refactor
recommendations are advisory (`design:`, low severity) and must pass the deletion
test; never recommend a seam or abstraction whose only justification is a
hypothetical future caller (KISS/YAGNI).
