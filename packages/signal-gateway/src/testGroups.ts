import type { GroupSource } from "./groupDirectory";

/** A group source that always returns the same groups. For tests. */
export function fixedGroups(...aliases: string[]): GroupSource {
  return { refresh: async () => aliases.map((groupAlias) => ({ groupAlias, name: `Name ${groupAlias}` })) };
}
