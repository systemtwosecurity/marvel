/**
 * Flags for a child `claude -p` that only classifies text it is given.
 *
 * Both are needed: `--tools ''` removes the built-in tools only. Without
 * `--strict-mcp-config` the child still connects every MCP server the user has
 * configured and is offered all of their tools, which lets untrusted text in
 * the prompt reach them and adds their definitions to the tokens of every call.
 *
 * `--tools` takes a list, so keep a flag after its empty value: a positional
 * prompt placed there would be read as a tool name.
 */
export const CHILD_CLAUDE_NO_TOOLS_ARGS = ['--tools', '', '--strict-mcp-config'] as const;
