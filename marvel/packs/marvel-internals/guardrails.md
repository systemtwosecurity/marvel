# Guardrails: marvel-internals

Rules for editing MARVEL's own implementation.

## Run lifecycle and ownership

### Ownership resolves through one seam

**RULE: Reset, reads, claims, writes, tracking, recovery and diagnostics all go through the same owner resolver.**

Each session ID owns exactly one run, and compaction and resume reuse it. A supplied owner ID must prove direct
ownership. It must never fall back to the latest run, which would hand one session's state to another. Only a caller
without a session may use the newest run. When you add a phase to the lifecycle, route it through the resolver instead
of reading the run directory directly.

### Test daemon lifecycle changes against a real daemon

**RULE: A change to the daemon's session, shutdown or reaper code needs a spec that drives a real daemon process.**

A faked daemon cannot show ordering faults between the socket and the request handlers. Assert timing and process exit,
not only the response body.

## Locks and file writes

### Locks must survive every crash state

**RULE: Taking over a dead owner's lock is an atomic single-winner claim, not read-PID, remove, rmdir, mkdir.**

The multi-step form lets two contenders both see a dead owner and both succeed. Use an operation that can have only one
winner, such as a hard link. Test every state a crash can leave behind: owner plus reclaim marker, reclaim marker only,
and empty directory.

### Say which guarantee an atomic rename buys

**RULE: `rename(2)` prevents torn reads. It does not prevent lost updates.**

Two writers that each read, modify, write a temporary file and rename will both succeed, and the second discards the
first one's change. Where concurrent writers exist, use a real process lock. A modification-time check only narrows the
window.

## Entrypoints, wrappers and scripts

### A source-mode fallback keeps the wrapper's guarantees

**RULE: When a wrapper falls back to a lower-level source entrypoint, propagate the skip signals.**

Otherwise the source entrypoint repeats build or bootstrap work outside the wrapper's lock and timeout policy. Teardown
must still notify a lifecycle owner that is running.

### Scripts establish their own preconditions

**RULE: Create directories, normalize arguments and request machine-readable output at the top of the script.**

Keep "the query returned nothing" separate from "the source was unavailable", and log which one happened. A signal
handler finishes its cleanup, clears the timers it armed, and then exits the process.

## Pack loading and prompt text

### Score the override signals before a hard gate returns

**RULE: A gate that returns early must be evaluated after the signals meant to override it.**

An early return placed above the override makes the override dead code that reads as live. Compute the override first,
guard the gate with it, and test that every declared entry is still reachable.

### Count what a narrowing change mutes

**RULE: Before removing a widening fallback, count the lessons it was reaching and read a sample.**

Narrowing an applicability gate is silent: a muted lesson looks the same as a lesson that was never written. Get the
count and the list before you make the change.

### Reusing prompt text revalidates its claims

**RULE: Re-read a string that makes claims about its position or context at every new insertion point.**

A constant that says "the lessons below" is true only where lessons follow it. In another place the same words can be
false without a character changing. Pin the order with a test when the text depends on it.
