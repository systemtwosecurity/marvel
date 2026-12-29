# Tests That Protect Behavior

## Observe through the public interface

To verify creation and persistence, write and read through the supported API with real storage:

```typescript
const created = await users.create({ name: 'Alice' });
const retrieved = await users.get(created.id);
expect(retrieved).toMatchObject({ id: created.id, name: 'Alice' });
```

A direct database query would miss a broken public read path. A mocked repository would miss a broken write. Use an
isolated real test database when the production behavior relies on queries or database constraints.

## Establish an independent expected result

For a contract that totals integer cents:

```typescript
expect(calculateTotal([{ cents: 1000 }, { cents: 500 }])).toBe(1500);
```

The expected result comes from a worked example. Repeating the implementation's `reduce` in the assertion risks copying
its mistake, although such a test can still catch some changes; it is not necessarily a tautology. Asserting an imported
constant equals itself, or asserting only what a mock was configured to return, proves nothing about the required
behavior. A literal copied from an unverified production result has the same oracle problem.

## Detect missing and extra results

For a filter contract, create both matching and nonmatching records through the API, then assert the returned IDs:

```typescript
const matching = await bookmarks.create({ type: 'article', url: 'https://example.com/a' });
await bookmarks.create({ type: 'video', url: 'https://example.com/b' });
const result = await bookmarks.list({ type: 'article' });
expect(result.items.map((item) => item.id)).toEqual([matching.id]);
```

This requires an isolated dataset. A `forEach` assertion on item types alone passes on an empty result. Choose data that
makes the wrong implementation distinguishable: different tenants for isolation, distinct timestamps for field
preservation, and both matching and nonmatching records for filters.

## Assert the contract, not incidental mechanics

- Errors: assert the contract's status, code, or error type. Assert exact wording only when wording is the requirement.
- External effects: recording requests to a third-party boundary can prove payload, recipient, or duplicate-send
  behavior. Internal call counts are not a substitute for observing the effect.
- Async behavior: use controllable time or a synchronization barrier to reach the relevant ordering. Arbitrary sleeps do
  not establish overlap. Settle and await pending operations during cleanup.
- UI behavior: perform the interaction and observe its outcome. Check pending-state behavior while the operation is
  pending, not after success. Visual-only changes may be better verified directly.

One behavior can need several assertions. Keep the ones that would detect a plausible failure of that behavior.
