# Dependency Boundaries

Use real owned classes, modules, and collaborators. Slowness is a reason to narrow the test scope or improve setup, not
to replace the behavior being verified with a mock.

For persistence and queries, use isolated real test storage that exercises the relevant database semantics. An in-memory
database is appropriate only when it preserves the semantics under test; a map does not prove SQL constraints,
transactions, or query behavior.

Test doubles belong at true external boundaries: third-party APIs, time/randomness, or filesystem operations when
needed. Explain the reason for each double in the test or change description. A network hop to another owned service
does not make its business logic third-party behavior. Use the project's integration setup for that contract.

Reuse existing clients and adapters. Inject an external dependency where control is needed, but do not introduce
wrappers or interfaces solely to mock owned code. Prefer real temporary files when they are cheap and representative.

An external double should provide realistic boundary data or failures; assertions must exercise the production handling
of them. Verify consequential outgoing requests at that boundary when they are part of the requirement. State the
verification limit: a mocked payment provider can establish our request behavior, not successful live payment
processing.
