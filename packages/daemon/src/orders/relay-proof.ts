import { createHash } from "node:crypto";
import { canonicalJson, OrderAssignmentDelivery, type Order } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";

/**
 * Round 92 (#319 v9): the assignment body hash and the relay proof check, moved out of the Daemon.
 * They read no Daemon state; they hash and throw, so they live beside the Order shell rather than in
 * the dependency-free `domain/` kernel.
 */

/** The body hash an assignment pins: the JSON wire shape, so omitted optional properties match on reload and at the recipient. */
export function assignmentHash(order: Order, targetAgentId: string, targetHostId: string): string {
  const wire = JSON.parse(JSON.stringify({ order, targetAgentId, targetHostId }));
  return createHash("sha256").update(canonicalJson(wire)).digest("hex");
}

/**
 * A relayed Order must carry the owning Host's canonical assignment proof: the creation event, the
 * assignment event that names this target with this body hash, and (for a replacement) the unbroken
 * lineage of preceding Orders from the same Host. Pure; throws `bad_assignment`/`assignment_required`.
 */
export function verifyRelayProof(order: Order, agentId: string, raw: unknown): OrderAssignmentDelivery {
  const result = OrderAssignmentDelivery.safeParse(raw);
  if (!result.success) throw new RpcError("assignment_required", "relay requires a canonical assignment reference");
  const proof = result.data;
  const reference = proof.assignment;
  const creation = proof.creation;
  const ancestors = proof.predecessors ?? [];
  if (ancestors.length) {
    let previousId: string | undefined;
    const orderIds = new Set([order.orderId]);
    for (const ancestor of ancestors) {
      const prior = ancestor.event;
      if (orderIds.has(ancestor.orderId) || ancestor.threadId !== order.threadId || prior.order.threadId !== order.threadId ||
          ancestor.host !== creation.host || ancestor.eventHostId !== creation.eventHostId || prior.order.from.host !== creation.host ||
          ancestor.orderId !== prior.order.orderId || (prior.type === "order.replaced" ? prior.previousOrderId !== previousId : previousId !== undefined)) {
        throw new RpcError("bad_assignment", "replacement lineage does not match the owning Host or preceding Order");
      }
      orderIds.add(ancestor.orderId);
      previousId = ancestor.orderId;
    }
    if (creation.event.type !== "order.replaced" || creation.event.previousOrderId !== previousId) {
      throw new RpcError("bad_assignment", "replacement lineage does not end at the preceding Order");
    }
  }
  const assigned = proof.assignmentEvent;
  const assignmentRef = assigned.event.type === "order.assigned"
    ? assigned.event.assignment
    : assigned.event.assignments.find((item) => item.assignmentId === reference.assignmentId);
  if (!assignmentRef || assigned.eventId !== proof.assignmentEventId || assigned.orderId !== order.orderId || assigned.threadId !== order.threadId ||
      assigned.host !== creation.host || assigned.eventHostId !== creation.eventHostId ||
      canonicalJson(assignmentRef) !== canonicalJson(reference) ||
      creation.eventId !== proof.orderCreatedEventId || creation.orderId !== order.orderId || creation.threadId !== order.threadId ||
      creation.event.order.orderId !== order.orderId || creation.event.order.threadId !== order.threadId ||
      creation.host !== order.from.host || creation.event.order.from.host !== creation.host ||
      (creation.eventHostId !== undefined && creation.eventHostId !== proof.ownerHostId) || reference.targetAgentId !== agentId ||
      reference.bodyHash !== assignmentHash(order, agentId, reference.targetHostId)) {
    throw new RpcError("bad_assignment", "relayed Order does not match its assignment");
  }
  return proof;
}
