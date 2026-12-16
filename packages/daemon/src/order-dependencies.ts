import type { Order, ThreadMeta } from "@cafe/protocol";
import { isOpenStatus } from "@cafe/protocol/status";
import type { Store } from "./store.ts";

type Pair = Pick<Order, "threadId" | "orderId">;
type Dependency = Pair & { kind: "work" | "clarification" };
type Observation = { kind: "exhausted" | "incomplete" } | { kind: "dependent"; witness: Dependency };

// A manual request can never turn into an unbounded sweep over unrelated conversations.
const MAX_CHECKS = 1024;
const PAGE_SIZE = 32;

function pendingQuestion(store: Store, meta: ThreadMeta): Observation | undefined {
  if (!meta.clarification) return;
  const orderId = meta.clarification.orderId;
  const publication = store.dependencyCreation(meta.threadId, orderId);
  if (!publication?.needsHuman || !publication.parentThreadId || !publication.parentOrderId) return { kind: "incomplete" };
  const { parentThreadId, parentOrderId } = publication;
  if (parentThreadId !== meta.parentThreadId || parentOrderId !== meta.parentOrderId) return { kind: "incomplete" };
  const { order: answer, incomplete } = store.dependencyAnswer(meta.threadId);
  if (incomplete) return { kind: "incomplete" };
  if (answer) {
    if (answer.parentThreadId !== parentThreadId || answer.parentOrderId !== parentOrderId) return { kind: "incomplete" };
    const revived = meta.orderId === answer.orderId && isOpenStatus(meta.status);
    if (revived || !store.orderFacts.close(meta.file, answer.orderId)) {
      return { kind: "dependent", witness: { threadId: meta.threadId, orderId: answer.orderId, kind: "work" } };
    }
    return;
  }
  if (store.manuallyDeletedOrder(parentThreadId, parentOrderId)) return;
  const parent = store.threads.get(parentThreadId);
  const close = parent && store.orderFacts.close(parent.file, parentOrderId)?.event;
  if (close?.type === "order.closed" && close.status === "cancelled") return;
  return { kind: "dependent", witness: { threadId: meta.threadId, orderId, kind: "clarification" } };
}

/** Only retained, exact local evidence, observed inside the caller's delete transaction. */
export function observeDeleteDependencies(store: Store, root: ThreadMeta): Observation {
  let budget = MAX_CHECKS;
  let incomplete = false;
  const queue: Array<{ threadId: string; parent?: Pair }> = [{ threadId: root.threadId }];
  const seen = new Set([root.threadId]);
  for (let index = 0; index < queue.length; index++) {
    const { threadId, parent } = queue[index]!;
    const meta = index === 0 ? root : store.threads.get(threadId);
    const creation = parent && meta && store.dependencyCreation(threadId, meta.orderId);
    if (!meta || (parent && (!creation || creation.parentThreadId !== parent.threadId || creation.parentOrderId !== parent.orderId))) {
      incomplete = true;
      continue;
    }
    const clarification = pendingQuestion(store, meta);
    if (clarification?.kind === "dependent") return clarification;
    incomplete ||= clarification?.kind === "incomplete";
    if (index > 0 && isOpenStatus(meta.status)) {
      return { kind: "dependent", witness: { threadId: meta.threadId, orderId: meta.orderId, kind: "work" } };
    }
    let turn: string | undefined;
    while ((turn = store.threads.nextDependencyParentOrder(meta.threadId, turn)) !== undefined) {
      if (--budget < 0) return { kind: "incomplete" };
      const order = store.dependencyCreation(meta.threadId, turn);
      if (!order) {
        incomplete = true;
        continue;
      }
      if (parent && (order.parentThreadId !== parent.threadId || order.parentOrderId !== parent.orderId)) continue;
      let page = store.threads.dependencyChildren(meta.threadId, turn, PAGE_SIZE);
      while (page.length) {
        for (const entry of page) {
          if (--budget < 0) return { kind: "incomplete" };
          if (seen.has(entry.id)) {
            incomplete = true;
            continue;
          }
          queue.push({ threadId: entry.id, parent: { threadId: meta.threadId, orderId: turn } });
          seen.add(entry.id);
        }
        if (page.length < PAGE_SIZE) break;
        page = store.threads.dependencyChildren(meta.threadId, turn, PAGE_SIZE, page.at(-1));
      }
    }
  }
  // Old releases could add a parent on a later turn without updating the Thread's index key.
  const parents = new Map<string, Pair | null | undefined>();
  const linksToRoot = (seed: Pair): boolean => {
    let link: Pair | undefined = seed;
    const walked = new Set<string>();
    while (link) {
      if (--budget < 0) {
        incomplete = true;
        return false;
      }
      const key = JSON.stringify([link.threadId, link.orderId]);
      if (walked.has(key)) {
        incomplete = true;
        return false;
      }
      walked.add(key);
      if (!parents.has(key)) {
        const order = store.dependencyCreation(link.threadId, link.orderId);
        parents.set(key, order && (order.parentThreadId && order.parentOrderId
          ? { threadId: order.parentThreadId, orderId: order.parentOrderId } : null));
      }
      const parent = parents.get(key);
      if (parent === undefined) {
        incomplete ||= seen.has(link.threadId);
        return false;
      }
      if (parent?.threadId === root.threadId) {
        if (store.dependencyCreation(root.threadId, parent.orderId)) return true;
        incomplete = true;
        return false;
      }
      link = parent ?? undefined;
    }
    return false;
  };
  for (const id of store.pendingQuestionIds()) {
    if (budget < 0) return { kind: "incomplete" };
    if (seen.has(id)) continue;
    const question = store.threads.get(id);
    if (!question?.clarification || !linksToRoot({ threadId: id, orderId: question.clarification.orderId })) continue;
    const observation = pendingQuestion(store, question);
    if (observation?.kind === "dependent") return observation;
    incomplete ||= observation?.kind === "incomplete";
  }
  let cursor: { createdAt: number; threadId: string } | undefined;
  for (;;) {
    const page = store.threads.openPage(PAGE_SIZE, cursor);
    for (const open of page) {
      if (budget < 0) return { kind: "incomplete" };
      if (linksToRoot(open)) {
        return { kind: "dependent", witness: { kind: "work", threadId: open.threadId, orderId: open.orderId } };
      }
    }
    if (page.length < PAGE_SIZE) break;
    cursor = page.at(-1);
  }
  return { kind: incomplete ? "incomplete" : "exhausted" };
}
