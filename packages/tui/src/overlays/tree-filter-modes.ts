/** Available session-tree display filters. */
export const TREE_FILTER_MODES = ["default", "no-tools", "user-only", "labeled-only", "all"] as const;
/** Session-tree display filter. */
export type TreeFilterMode = (typeof TREE_FILTER_MODES)[number];
