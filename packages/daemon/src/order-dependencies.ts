import { MAX_CANCEL_LINKED_WORK, MAX_ORDER_DEPTH, type CancelLinkedWork, type Order, type ThreadMeta } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { isOpenStatus } from "@cafe/protocol/status";
import type { Store } from "./store.ts";

type Pair = Pick<Order, "threadId" | "orderId">;
type Dependency = Pair & { kind: "work" | "clarification" };
type Observation = { kind: "exhausted" | "incomplete" } | { kind: "dependent"; witness: Dependency };

// A manual request can never turn into an unbounded sweep over unrelated conversations.
const MAX_CHECKS = 1024;
const PAGE_SIZE = 32;

function pendingQuestion(store: Store, meta: ThreadMeta): Observation | { kind: "parentCancelled"; parentThreadId: string } | undefined {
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
  if (close?.type === "order.closed" && close.status === "cancelled") return { kind: "parentCancelled", parentThreadId };
  return { kind: "dependent", witness: { threadId: meta.threadId, orderId, kind: "clarification" } };
}

function dependencyParents(store: Store) {
  const cache = new Map<string, Map<string, Pair | null | undefined>>();
  return ({ threadId, orderId }: Pair): Pair | null | undefined => {
    let turns = cache.get(threadId);
    if (!turns) cache.set(threadId, turns = new Map());
    if (!turns.has(orderId)) {
      const order = store.dependencyCreation(threadId, orderId);
      turns.set(orderId, !order ? undefined : order.parentThreadId && order.parentOrderId
        ? { threadId: order.parentThreadId, orderId: order.parentOrderId } : null);
    }
    return turns.get(orderId);
  };
}

/** One positive-evidence pass per retention batch, never a reverse scan per stale Thread. */
export function retainDependencyThreads(store: Store, candidates: ThreadMeta[], active: Iterable<Pair>): ThreadMeta[] {
  const retained = new Set<string>();
  const wanted = new Set(candidates.map(({ threadId }) => threadId));
  if (!wanted.size) return candidates;
  const parentOf = dependencyParents(store);
  const retain = (seed: Pair) => {
    let link: Pair | undefined = seed;
    // Bound the work even if a legacy record is damaged or points into a cycle.
    for (let depth = 0; link && depth <= MAX_ORDER_DEPTH; depth++) {
      const parent = parentOf(link);
      if (parent === undefined) break;
      if (wanted.has(link.threadId)) retained.add(link.threadId);
      link = parent ?? undefined;
    }
  };
  for (const order of active) retain(order);
  const cancellationEvidence = new Map<string, string>();
  for (const threadId of store.pendingQuestionIds()) {
    const meta = store.threads.get(threadId);
    const observation = meta && pendingQuestion(store, meta);
    if (observation?.kind === "dependent") retain(observation.witness);
    if (observation?.kind === "parentCancelled" && wanted.has(observation.parentThreadId)) {
      cancellationEvidence.set(threadId, observation.parentThreadId);
    }
  }
  let cursor: { createdAt: number; threadId: string } | undefined;
  for (;;) {
    const page = store.threads.openPage(PAGE_SIZE, cursor);
    for (const row of page) retain(row);
    if (page.length < PAGE_SIZE) break;
    cursor = page.at(-1);
  }
  // If a withdrawn question survives this sweep, keep its exact cancellation evidence. Dropping
  // the close alone would make it look unanswered again. Propagate only from survivors, once per edge.
  for (const question of cancellationEvidence.keys()) {
    if (wanted.has(question) && !retained.has(question)) continue;
    let current = question;
    for (let parent; (parent = cancellationEvidence.get(current)) !== undefined; current = parent) {
      cancellationEvidence.delete(current);
      retained.add(parent);
    }
  }
  return candidates.filter(({ threadId }) => !retained.has(threadId));
}

/** Only retained, exact local evidence, observed inside the caller's delete transaction. */
/**
 * `answerable` (Round 160): a question nobody can answer any more (its asker is gone) does not keep
 * the person from deleting; it used to block the delete with no way forward (cancel says stale,
 * answering is refused). Deleting the parent then makes it `parent_deleted`, which is final.
 */
export function observeDeleteDependencies(store: Store, root: ThreadMeta, answerable: (question: ThreadMeta) => boolean = () => true): Observation {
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
    if (clarification?.kind === "dependent" && (clarification.witness.kind !== "clarification" || answerable(meta))) return clarification;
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
  const parentOf = dependencyParents(store);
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
      const parent = parentOf(link);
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
    if (observation?.kind === "dependent" && (observation.witness.kind !== "clarification" || answerable(question))) return observation;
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

export class StaleOrderWithLinkedWork extends RpcError {
  readonly linkedWork: CancelLinkedWork;
  constructor(message: string, linkedWork: CancelLinkedWork) {
    super("stale_order", message);
    this.linkedWork = linkedWork;
  }
}

type CancelScope = { orderId: string } | { beforeTurn: number };

/** Positive advice from retained local records, never a census or a cancellation decision. */
export function observeCancelLinkedWork(store: Store, threadId: string, scope: CancelScope, ownsRoot: (order: Order) => boolean): CancelLinkedWork | undefined {
  const active: CancelLinkedWork["active"] = [];
  const seen = new Set<string>();
  let remaining = 256;
  let limited = false;
  const spend = (count = 1) => {
    if (remaining < count) { remaining = 0; limited = true; return false; }
    remaining -= count;
    return true;
  };
  // Each exact lookup uses two capped queries, up to five rows apiece.
  const creation = (id: string, orderId: string) => spend(10) ? store.dependencyCreation(id, orderId) : undefined;
  function* parentTurns(id: string) {
    let orderId: string | undefined;
    while (spend() && (orderId = store.threads.nextDependencyParentOrder(id, orderId)) !== undefined) yield orderId;
  }
  const visit = (order: Order, depth: number) => {
    const key = JSON.stringify([order.threadId, order.orderId]);
    if (seen.has(key)) { limited = true; return; }
    seen.add(key);
    if (depth >= MAX_ORDER_DEPTH) return;
    let after: ReturnType<Store["threads"]["dependencyChildren"]>[number] | undefined;
    while (spend()) {
      const limit = Math.min(remaining, PAGE_SIZE);
      if (!limit) { limited = true; break; }
      const page = store.threads.dependencyChildren(order.threadId, order.orderId, limit, after);
      spend(page.length);
      for (const { id } of page) {
        if (!spend()) return;
        const meta = store.threads.get(id);
        if (!meta) { limited = true; continue; }
        const inspect = (idOnThread: string) => {
          const child = creation(id, idOnThread);
          if (!child) { limited = true; return; }
          if (child.parentThreadId !== order.threadId || child.parentOrderId !== order.orderId) return;
          if (meta.orderId === idOnThread && isOpenStatus(meta.status)) {
            if ((meta.orderHost && meta.orderHost !== child.from.host) || !spend() || store.orderFacts.close(meta.file, idOnThread)) {
              // A reopened legacy ID with an earlier terminal event has no exact active attempt.
              limited = true;
            } else if (active.length < MAX_CANCEL_LINKED_WORK) {
              active.push({ threadId: id, orderId: idOnThread, host: child.from.host });
            } else {
              remaining = 0;
              limited = true;
              return;
            }
          }
          visit(child, depth + 1);
        };
        inspect(meta.orderId);
        for (const previous of parentTurns(id)) if (previous !== meta.orderId) inspect(previous);
      }
      if (page.length < limit) break;
      after = page.at(-1);
    }
  };
  let authorized = false;
  const inspectRoot = (root: Order) => {
    if (!ownsRoot(root)) return;
    authorized = true;
    visit(root, 0);
  };
  if ("orderId" in scope) {
    const root = creation(threadId, scope.orderId);
    if (root) inspectRoot(root);
  } else {
    for (const orderId of parentTurns(threadId)) {
      const root = creation(threadId, orderId);
      if (root && root.turn < scope.beforeTurn) inspectRoot(root);
    }
  }
  return authorized && (active.length || limited) ? { active, limited } : undefined;
}
