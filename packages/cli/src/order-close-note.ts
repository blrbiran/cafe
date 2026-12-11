/**
 * #336: the one wording an `order.closed` time `linkedOpen` count can carry.
 *
 * `linkedOpen` is what the closing Host saw at that instant — historical evidence, and only a
 * lower bound when a linked task lives on another Host. It is not current progress and promises no
 * later result, so the note never says the work "is running" or that a report "will" arrive. The
 * CLI Thread timeline and the follow result share this line; other consumers (the exact-result API,
 * Pi/MCP) need their own completeness and historical-selection rules first.
 */
export function orderCloseNote(linkedOpen: number | undefined): string | undefined {
  if (linkedOpen === undefined || linkedOpen < 1) return undefined;
  return `${linkedOpen} linked task${linkedOpen === 1 ? " was" : "s were"} open here when this Order closed`;
}
