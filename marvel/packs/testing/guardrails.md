# Testing

Best practices for writing reliable, maintainable tests, whatever the language or test framework.

## Test Naming

- Use descriptive test names that read as sentences: "returns an error when the input is empty"
- Group related tests under the name of the unit they test
- Name test files to match their source: `utils.ts` -> `utils.test.ts`, `utils.py` -> `test_utils.py`

## Arrange-Act-Assert

- Structure every test with the Arrange-Act-Assert pattern
- Separate the three phases with blank lines for readability
- Keep the "act" phase to a single function call or operation

## Test Independence

- Each test must be fully independent; never rely on execution order
- Use a setup step that runs before each test rather than depending on prior test state
- Clean up side effects after each test when necessary

## Mocking

- Mock at boundaries only: network calls, file system, external services
- Prefer dependency injection over replacing whole modules when possible
- Reset mocks between tests to prevent cross-test contamination

## Assertions

- Use strong, specific assertions; avoid loose checks, such as "is truthy", for objects
- Assert on exact values when practical; test edge cases and error paths
- Compare objects by their contents, not by reference

## Behavior Over Implementation

- Test observable behavior and outputs, not internal implementation details
- Avoid testing private methods directly; exercise them through public APIs
- Refactoring the implementation should not break tests if behavior is unchanged
