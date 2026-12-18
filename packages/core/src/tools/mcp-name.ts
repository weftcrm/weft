// SPDX-License-Identifier: AGPL-3.0-only
// MCP clients accept tool names made only of ASCII letters, digits, "_" and
// "-" (at most 64 characters). Internal keys such as `quote.create` keep their
// dots in the database and in permissions. Only the name sent to clients changes.
export const MCP_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function mcpToolName(key: string) {
  const name = key.replaceAll(".", "_");
  if (!MCP_TOOL_NAME.test(name)) throw new Error(`Invalid MCP tool name for ${key}`);
  return name;
}

// Map each exposed name to its internal key. Reject a name that two keys share.
export function mcpToolNames(keys: Iterable<string>) {
  const names = new Map<string, string>();
  for (const key of keys) {
    const name = mcpToolName(key);
    const other = names.get(name);
    if (other !== undefined && other !== key)
      throw new Error(`MCP tool name ${name} is shared by ${other} and ${key}`);
    names.set(name, key);
  }
  return names;
}
