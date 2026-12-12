import { createHash } from "node:crypto";
import type { AgentRecord, Order, RoutingDecision, RoutingHint } from "@cafe/protocol";
import { historyPenalty, overlappingDeclines, tokenize, topicHanzi } from "./hints.ts";
import { noOwnerDecision } from "./orders/routing.ts";

export interface RouteInput {
  order: Order;
  /** Baristas eligible for this Order (already excludes the Customer and the call chain). */
  candidates: AgentRecord[];
  /** Recent outcomes by agentId (auxiliary; absent when `router.learn` is off or there is no history). */
  hints?: Map<string, RoutingHint>;
  /** The customer explicitly asked everyone (`cafe ask --broadcast`, the Web "ask everyone" control). */
  broadcast?: boolean;
}

/** Bounded fan-out when no Barista clearly owns the question. */
export const TOP_K = 3;

export interface Router {
  readonly name: RoutingDecision["router"];
  decide(input: RouteInput): Promise<RoutingDecision>;
}

/** True if every token of `phrase` is in `body` (a CJK tag like "数据库" becomes the bigrams 数据 + 据库). */
function mentions(body: Set<string>, phrase: string): boolean {
  const t = tokenize(phrase);
  if (t.size === 0) return false;
  for (const x of t) if (!body.has(x)) return false;
  return true;
}

/**
 * Artifact/intent words that identify a role more precisely than a domain word.
 * "Please update the README for the billing service" contains "billing", but the
 * work is documentation: a candidate whose text uses the docs vocabulary wins
 * (#39). Each group fires only when the Order contains one of its action words
 * and the candidate describes that area; the raw text test keeps the singular
 * verb "document" from firing on the noun "documents".
 */
const INTENT_GROUPS: ReadonlyArray<{ test: RegExp; words: readonly string[] }> = [
  { test: /\b(readme|changelog|documentation|docs|guide)\b|\bdocument\b(?!s)/i, words: ["readme", "changelog", "documentation", "doc", "guide", "reference"] },
  { test: /\b(deploy|deployment|rollout|release|pipeline)\b/i, words: ["deploy", "deployment", "rollout", "release", "pipeline", "kubernetes", "terraform"] },
  { test: /\b(rotate|credential|secret|oauth|permission|authentication)\b/i, words: ["rotate", "credential", "secret", "oauth", "permission", "authentication", "auth"] },
];

/** Longer tokens are more specific: `elasticsearch` should beat a generic `index` hit. */
const specific = (t: string) => (t.length >= 8 ? 2 : 0);

/**
 * Round 120 (#333): whether this Barista can start work now. A member waiting at a terminal
 * dialog, or already at its concurrency limit, is still eligible — ownership decides first — but it
 * must not beat an equally good idle member. `busy` alone is not enough: busy covers "doing work"
 * and "blocked at a dialog" alike.
 */
export function isAvailable(c: Pick<AgentRecord, "waitingFor" | "activeOrders" | "concurrency">): boolean {
  if (c.waitingFor) return false;
  return (c.activeOrders?.length ?? 0) < Math.max(1, c.concurrency);
}

/** A short, model-readable availability label; the same predicate the rules tie-break uses. */
export function availabilityLabel(c: Pick<AgentRecord, "waitingFor" | "activeOrders" | "concurrency">): string {
  if (c.waitingFor) return "waiting";
  const active = c.activeOrders?.length ?? 0;
  return isAvailable(c) ? "yes" : `${active}/${Math.max(1, c.concurrency)} orders`;
}

// A rough guard for English conjunctions, not a general language parser. A second matching
// noun phrase ("compare billing and search latency") is not an independent request or symptom.
const describesTask = /^(?:please\s+)?(?:add|check|correct|debug|document|explain|fix|implement|investigate|remove|review|rotate|test|update|verify)\b|\b(?:is|are|was|were|being|has|have|fails?|shows?|returns?)\b|\berror\s+(?:in|on)\b/i;

/**
 * Round 120 (#333): the one test for "this clause is a task someone could own". The rules path uses
 * it to decide whether a two-clause question may fan out; the model path uses the same function to
 * decide whether private parts may be sent. A comparison ("compare billing, and search latency") is
 * a single task and must not become two private halves on either path.
 */
export function describesTaskClause(text: string): boolean {
  return describesTask.test(text);
}

/**
 * An explicit two-clause question (v4-7 #39). Returns the two clause texts verbatim, or undefined
 * when the split is not mechanical and safe to explain. Deliberately narrow: the rules router never
 * rewrites the customer's words, only splits on a conjunction that separates two whole clauses.
 */
export function splitClauses(body: string): [string, string] | undefined {
  // English: ", and " / ", also " / " and also " (never a bare "and", which joins within a clause).
  const en = body.match(/^(.{3,}?)(?:,\s*(?:and|also)\s+|\s+and\s+also\s+)(.{3,})$/i);
  if (en) return [en[1]!.trim(), en[2]!.trim()];
  // CJK punctuation or 以及 between two clauses.
  const cjk = body.match(/^(.{2,}?)\s*(?:[；;]|以及)\s*(.{2,})$/);
  if (cjk) return [cjk[1]!.trim(), cjk[2]!.trim()];
  return undefined;
}

/**
 * Deterministic fallback: keyword overlap between the Order body and each
 * Barista's name/tags/description/scope.
 *
 * Ranking is (description score, then idle bonus minus history penalty). The
 * penalty is < 1, so history only reorders Baristas that tie on the description.
 * With no strong match, the top-k candidates are asked together (bounded
 * fan-out) instead of broadcasting to everyone; an explicit broadcast still
 * reaches all of them (#39).
 */
export class RulesRouter implements Router {
  readonly name = "rules" as const;

  /** Keyword score of one candidate against one text; shared by whole-body and per-clause scoring. */
  private score(c: AgentRecord, body: Set<string>, raw: string): { score: number; weak: number; topicChars: number } {
    const text = tokenize(`${c.name} ${c.duty ?? ""} ${c.tags.join(" ")} ${c.description} ${c.scope.join(" ")}`);
    const hanzi = topicHanzi(`${c.name} ${c.duty ?? ""} ${c.tags.join(" ")} ${c.description} ${c.scope.join(" ")}`);
    const asked = topicHanzi(raw);
    let topicChars = 0;
    for (const ch of asked) if (hanzi.has(ch)) topicChars++;
    let score = 0;
    if (mentions(body, c.name)) score += 5;
    // A duty is a responsibility label ("tester", "writer"): stronger than a generic token,
    // weaker than the agent's exact name (v4-11).
    if (c.duty && mentions(body, c.duty)) score += 4;
    for (const t of c.tags) {
      if (mentions(body, t)) score += 3 + specific(t);
    }
    for (const t of text) if (body.has(t)) score += 1 + specific(t);
    for (const group of INTENT_GROUPS) {
      if (group.test.test(raw) && group.words.some((w) => text.has(w))) score += 10;
    }
    // Weak signal for the top-k fallback: how many body tokens this Barista mentions at all.
    const weak = [...body].filter((t) => text.has(t)).length;
    return { score, weak, topicChars };
  }

  async decide({ order, candidates, hints, broadcast }: RouteInput): Promise<RoutingDecision> {
    if (candidates.length === 0) return { targets: [], mode: "broadcast", reason: "no eligible baristas", router: "rules", candidates: [], confidence: 0, fanout: 0 };
    if (broadcast) return { targets: candidates.map((c) => c.agentId), mode: "broadcast", reason: "customer asked everyone", router: "rules", candidates: [], confidence: 1, fanout: candidates.length };
    const body = tokenize(order.body);
    const scored = candidates
      .map((c) => {
        const { score, weak, topicChars } = this.score(c, body, order.body);
        const penalty = historyPenalty(hints?.get(c.agentId), body);
        const tiebreak = (c.status === "idle" ? 0.5 : 0) - penalty;
        return { c, score, weak, topicChars, penalty, tiebreak, available: isAvailable(c) };
      })
      // Round 120 (#333): availability is a tie-break only, like history. A strictly better
      // description match still wins, so ownership is never overridden by load.
      .sort((a, b) => b.score - a.score || b.weak - a.weak || Number(b.available) - Number(a.available) || b.tiebreak - a.tiebreak);
    const matched = scored.filter((s) => s.score >= 1);
    const best = matched[0];
    if (best) {
      // A punctuation mark alone can introduce context about one task. Score each clause
      // independently before widening delivery. Only the stricter split can carry private parts.
      if (matched.length >= 2) {
        const parts = splitClauses(order.body);
        const clauses = parts ?? order.body.split(/\b(?:and(?:\s+also)?|also|plus|as well as)\b|并且|同时|还有/i).map((part) => part.trim());
        const cjkBoundary = /[；;]|以及|并且|同时|还有/.test(order.body);
        const owners = (cjkBoundary || clauses.every((part) => describesTaskClause(part))) ? this.clauseOwners(clauses, candidates) : undefined;
        if (owners) {
          const targets = owners.map((c) => c.agentId);
          const otherMatches = matched.filter((s) => !targets.includes(s.c.agentId));
          return {
            targets,
            mode: "multicast",
            reason: parts ? `two-clause split: ${owners.map((c) => `${c.address} gets its own half`).join(", ")}`
              : `separable parts with owners ${owners.map((c) => c.address).join(", ")}`,
            router: "rules",
            candidates: otherMatches.slice(0, TOP_K).map((s) => s.c.agentId),
            confidence: parts ? 0.65 : 0.6,
            fanout: targets.length,
            ...(parts ? { variants: { [targets[0]!]: parts[0], [targets[1]!]: parts[1] } } : {}),
          };
        }
      }
      // Only Baristas that tied with the target on the description were actually moved by history.
      const demoted = matched.filter((s) => s !== best && s.score === best.score && s.penalty > best.penalty);
      const history = demoted.length
        ? `; history: ${demoted.map((s) => `${s.c.address} declined similar orders`).join(", ")}`
        : "";
      const runnerUp = matched[1];
      const closeCall = runnerUp !== undefined && runnerUp.score >= best.score * 0.6;
      const whyNot = matched
        .filter((s) => s !== best)
        .slice(0, 3)
        .map((s) => ({ agentId: s.c.agentId, reason: demoted.includes(s) ? "recently declined similar orders" : `description score ${s.score} < ${best.score}` }));
      return {
        targets: [best.c.agentId],
        mode: "unicast",
        reason: `keyword match (score ${best.score}) on ${best.c.address}${history}`,
        router: "rules",
        candidates: matched.slice(1).map((s) => s.c.agentId),
        confidence: best.score >= 3 ? (closeCall ? 0.75 : 0.9) : 0.65,
        fanout: 1,
        ...(whyNot.length ? { whyNot } : {}),
        ...(demoted.length ? { demoted: demoted.map((s) => s.c.agentId) } : {}),
      };
    }
    // Bounded fan-out: the caller chose top-k over asking nobody and over
    // broadcasting to the whole network.
    const top = scored.slice(0, Math.min(TOP_K, scored.length));
    const leftOut = scored.slice(top.length, top.length + 3);
    // Round 120 (#333): a body that shares no token, stem or content character with any candidate is
    // not a borderline question, it is one nobody owns. Say so instead of silently asking three.
    // The hanzi test keeps a CJK abbreviation (`库连不上了` vs the tag `数据库`) a live question even
    // when its bigrams miss: that is a tokenizer gap, not a no-owner answer.
    const anyOverlap = scored.some((s) => s.score > 0 || s.weak > 0 || s.topicChars > 0);
    if (!anyOverlap) {
      return { ...noOwnerDecision("no_owner"), router: "rules", reason: "no Barista shares a keyword with this Order" };
    }
    return {
      targets: top.map((s) => s.c.agentId),
      mode: top.length > 1 ? "multicast" : "unicast",
      reason: `no keyword match; asking the ${top.length} most available Baristas`,
      router: "rules",
      candidates: scored.slice(top.length).map((s) => s.c.agentId),
      confidence: 0.3,
      fanout: top.length,
      ...(leftOut.length ? { whyNot: leftOut.map((s) => ({ agentId: s.c.agentId, reason: "not in the top 3 by keyword overlap" })) } : {}),
    };
  }

  /** Each clause must have a unique best match, and those matches must be different. */
  private clauseOwners(parts: string[], candidates: AgentRecord[]): [AgentRecord, AgentRecord] | undefined {
    if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === parts[1]) return;
    const bestOwner = (clause: string): AgentRecord | undefined => {
      const tokens = tokenize(clause);
      let bestScore = 0;
      let owner: AgentRecord | undefined;
      for (const candidate of candidates) {
        const { score } = this.score(candidate, tokens, clause);
        if (score > bestScore) {
          bestScore = score;
          owner = candidate;
        } else if (score === bestScore) {
          owner = undefined;
        }
      }
      return owner;
    };
    const first = bestOwner(parts[0]);
    const second = bestOwner(parts[1]);
    if (first && second && first.agentId !== second.agentId) return [first, second];
  }
}

export type CompleteFn = (system: string, prompt: string, signal?: AbortSignal) => Promise<string>;

/** Hands out at most `limit` slots; waiters are served in order. */
class Gate {
  private active = 0;
  private waiters: Array<() => void> = [];
  private limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++;
      return () => this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = this.waiters.indexOf(wake);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error("llm queue timeout while waiting for a slot"));
      };
      this.waiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    return () => this.release();
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next(); // hand the slot over without dropping the count
    else this.active--;
  }
}

const SYSTEM_PROMPT = `You are the router of "cafe", a network of AI agents.
Given an Order (a question or task) and a list of Baristas (each with a duty, description, tags and scope), choose who should receive it. Do NOT answer the Order; you only route.
Respond with ONLY a JSON object:
{"targets": ["<agentId>", ...], "mode": "unicast" | "multicast" | "abstain", "reason": "<one sentence>", "candidates": ["<fallback agentId>", ...]}
Policy:
- Default to unicast: exactly one Barista whose description clearly owns the work.
- Use multicast for distinct parts (at most 3 targets), or for 2-3 plausible candidates when ownership is uncertain.
- When two Baristas fit about equally well, prefer one whose "available" is yes. Availability never overrides a clearly better owner.
- If none is plausible, return {"mode":"abstain","targets":[]}. Do not include candidates or variants.
- Do not broadcast; explicit broadcasts are handled before this request.
- Prefer the candidate whose scope/description is the most specific. An action word (write/update/rotate/deploy the README) can outweigh a domain word (billing).
- candidates: ordered fallbacks if the unicast target does not acknowledge.
- variants (optional): ONLY for multicast when each target handles a different part. Give each target the exact clause it owns, copied verbatim, e.g. {"variants": {"<agentId A>": "<clause A>", "<agentId B>": "<clause B>"}}. Never paraphrase or merge clauses; omit variants when the target(s) should see the whole Order.
- A "history" line is only a weak hint: use it to choose between Baristas that fit about equally well, never to skip a Barista that clearly fits better.`;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function modelObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const enclosed = /^```(?:json)?[^\S\n]*\r?\n([\s\S]*)\r?\n```$/i.exec(trimmed);
  let value: unknown;
  try {
    value = JSON.parse(enclosed?.[1] ?? trimmed);
  } catch {
    throw new Error("model returned invalid JSON");
  }
  if (!isObject(value)) throw new Error("model did not return a routing object");
  return value;
}

/** Use the whole message unless each selected Agent has its own exact, unambiguous part. */
function exactVariants(body: string, targets: string[], output: unknown): Record<string, string> | undefined {
  if (targets.length !== 2 || !isObject(output)) return;
  const clauses = splitClauses(body);
  if (!clauses || clauses[0] === clauses[1]) return;
  // Round 120 (#333): the same guard the rules path applies to keep a comparison together. Private
  // halves are only safe when each clause is an independent task.
  if (!clauses.every(describesTaskClause)) return;
  const unmatched = new Set<string>(clauses);
  const entries: Array<[string, string]> = [];
  for (const id of targets) {
    const part = Object.hasOwn(output, id) ? output[id] : undefined;
    if (typeof part !== "string" || !unmatched.delete(part)) return;
    entries.push([id, part]);
  }
  return Object.fromEntries(entries);
}

function modelDecision(text: string, candidates: AgentRecord[], body: string): RoutingDecision {
  const json = modelObject(text);
  const declared = json.mode;
  if (!Array.isArray(json.targets)) throw new Error("model targets must be an array");
  if (declared === "abstain") {
    if (json.targets.length || (json.candidates !== undefined && (!Array.isArray(json.candidates) || json.candidates.length)) || json.variants !== undefined) {
      throw new Error("model abstention cannot claim recipients");
    }
    return noOwnerDecision();
  }
  if (declared !== "unicast" && declared !== "multicast" && declared !== "broadcast") throw new Error("model returned an unknown routing mode");
  const valid = new Set(candidates.map((c) => c.agentId));
  const selected = new Set<string>();
  for (const id of json.targets) {
    if (typeof id !== "string" || !valid.has(id)) throw new Error("model named a target outside the candidate set");
    selected.add(id);
  }
  if (selected.size === 0 || (declared === "unicast" && selected.size !== 1)) throw new Error("model returned the wrong number of targets");
  const ordered = candidates.map((c) => c.agentId).filter((id) => selected.has(id));
  const targets = ordered.slice(0, TOP_K);
  const mode = targets.length === 1 ? "unicast" : "multicast";
  const delivered = new Set(targets);
  const fallbacks = new Set<string>();
  if (mode === "unicast" && Array.isArray(json.candidates)) {
    for (const id of json.candidates) {
      if (typeof id === "string" && valid.has(id) && !delivered.has(id)) fallbacks.add(id);
      if (fallbacks.size === TOP_K) break;
    }
  }
  const variants = mode === "multicast" && declared !== "broadcast" && ordered.length === targets.length
    ? exactVariants(body, targets, json.variants) : undefined;
  const notes = [typeof json.reason === "string" ? json.reason.trim() : ""];
  // Round 120 (#331): which kind of cut-down happened, as a structured fact (one value, the most
  // consequential). `reason` still explains it in prose.
  const downgradeReason: RoutingDecision["downgradeReason"] =
    declared === "broadcast" ? "broadcast"
      : ordered.length > targets.length ? "fanout"
        : mode === "multicast" && json.variants !== undefined && !variants ? "variants" : undefined;
  if (declared === "broadcast") notes.push("model broadcast reduced to selected recipients");
  if (ordered.length > targets.length) notes.push("model fan-out limited");
  if (mode === "multicast" && json.variants !== undefined && !variants) notes.push("sending the shared Order instead of model-proposed parts");
  const whyNot = [
    ...ordered.slice(TOP_K, TOP_K * 2).map((agentId) => ({ agentId, reason: "outside the fan-out limit" })),
    ...[...fallbacks].map((agentId) => ({ agentId, reason: "the model listed it as a fallback, not a target" })),
  ];
  return {
    targets, mode, router: "llm", candidates: [...fallbacks], fanout: targets.length,
    reason: notes.filter(Boolean).join("; ") || "model selected recipients",
    confidence: declared === "broadcast" ? 0.45 : mode === "unicast" ? 0.85 : 0.55,
    ...(downgradeReason ? { downgraded: true as const, downgradeReason } : {}),
    ...(whyNot.length ? { whyNot } : {}),
    ...(variants ? { variants } : {}),
  };
}

/** LLM-backed router. `complete` is injected so tests can use a fake model. */
export class LlmRouter implements Router {
  readonly name = "llm" as const;
  private complete: CompleteFn;
  private fallback: Router;
  private timeoutMs: number;
  private queueTimeoutMs: number;
  private gate: Gate;
  /** Same question + same effective prompt should get the same decision, not a re-roll of the dice. */
  private cache = new Map<string, RoutingDecision>();
  private cacheEnabled: boolean;
  private static CACHE_LIMIT = 200;

  constructor(
    complete: CompleteFn,
    fallback: Router = new RulesRouter(),
    opts: { timeoutMs?: number; queueTimeoutMs?: number; concurrency?: number; cache?: boolean } = {},
  ) {
    this.complete = complete;
    this.fallback = fallback;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    // Waiting for a slot is its own bounded phase. Default it to the model budget, so a queued
    // Order never waits forever; the worst case is queueTimeoutMs + timeoutMs. A single shared
    // budget would let queue time consume the model's budget and fail an Order that was admitted
    // on time. The trade-off is a larger total bound (2x the old timeout in the worst case) in
    // exchange for every admitted call getting the full model budget.
    this.queueTimeoutMs = opts.queueTimeoutMs ?? this.timeoutMs;
    this.gate = new Gate(opts.concurrency ?? 2);
    this.cacheEnabled = opts.cache ?? true;
  }

  /**
   * Build the prompt and its cache key from the same inputs, in the same order. Hashing the
   * prompt means the key covers every effective input the model saw: the Order body and sender,
   * all candidate fields, and the weak history lines derived from `hints`. A hand-maintained
   * field list can silently omit one of these (the old key missed hints, address and scope).
   * Candidate order stays in the key because the prompt lists candidates in that order.
   */
  private modelPrompt(order: Order, candidates: AgentRecord[], hints?: Map<string, RoutingHint>): string {
    const body = tokenize(order.body);
    const list = candidates
      .map((c) => {
        const declined = overlappingDeclines(hints?.get(c.agentId), body).slice(0, 5);
        const history = declined.length ? `\n  history (weak hint): recently declined orders about ${declined.join(", ")}` : "";
        return `- agentId: ${c.agentId}\n  address: ${c.address}\n  status: ${c.status}\n  available: ${availabilityLabel(c)}\n  duty: ${c.duty ?? ""}\n  tags: ${c.tags.join(", ")}\n  scope: ${c.scope.join(", ")}\n  description: ${c.description}${history}`;
      })
      .join("\n");
    return `Order from ${order.from.address}:\n"""\n${order.body}\n"""\n\nBaristas:\n${list}`;
  }

  async decide(input: RouteInput): Promise<RoutingDecision> {
    const { order, candidates, hints, broadcast } = input;
    if (broadcast) {
      // The customer explicitly asked everyone; no model call needed.
      return { targets: candidates.map((c) => c.agentId), mode: "broadcast", reason: "customer asked everyone", router: "llm", candidates: [], confidence: 1, fanout: candidates.length };
    }
    if (candidates.length === 0) return this.fallback.decide(input);
    if (candidates.length === 1) {
      return { targets: [candidates[0]!.agentId], mode: "unicast", reason: "only eligible barista (no model call)", router: "llm", candidates: [], confidence: 1, fanout: 1 };
    }
    const prompt = this.modelPrompt(order, candidates, hints);
    // Include the normalization inputs separately: free-form metadata can look like another
    // candidate section, so identical rendered prompts need not have identical delivery rights.
    const cacheKey = this.cacheEnabled ? createHash("sha256")
      .update(JSON.stringify([order.channel ?? "default", order.body, candidates.map(({ agentId }) => agentId)]))
      .update(prompt).digest("hex") : undefined;
    const cached = cacheKey === undefined ? undefined : this.cache.get(cacheKey);
    if (cached && [...cached.targets, ...cached.candidates].every((id) => candidates.some((c) => c.agentId === id))) return { ...cached };

    const queuedUntil = performance.now() + this.queueTimeoutMs;
    const queueCtrl = new AbortController();
    const queueTimer = setTimeout(() => queueCtrl.abort(), this.queueTimeoutMs);
    let release: (() => void) | undefined;
    let modelCtrl: AbortController | undefined;
    let modelTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      release = await this.gate.acquire(queueCtrl.signal);
      clearTimeout(queueTimer);
      // The queue deadline may have fired exactly as a slot was handed over. Do not spend the
      // model budget on an Order that already exceeded its queue budget; `finally` returns the slot.
      if (queueCtrl.signal.aborted || performance.now() >= queuedUntil) {
        queueCtrl.abort();
        throw new Error("llm queue timeout");
      }

      // A separate controller and timer give the admitted call a full, independent model budget.
      modelCtrl = new AbortController();
      modelTimer = setTimeout(() => modelCtrl!.abort(), this.timeoutMs);
      const timeout = new Promise<never>((_, reject) => {
        modelCtrl!.signal.addEventListener("abort", () => reject(new Error(`llm timeout after ${this.timeoutMs}ms`)), { once: true });
      });
      const text = await Promise.race([this.complete(SYSTEM_PROMPT, prompt, modelCtrl.signal), timeout]);
      const decision = modelDecision(text, candidates, order.body);
      if (cacheKey !== undefined) {
        this.cache.set(cacheKey, decision);
        if (this.cache.size > LlmRouter.CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
      }
      return { ...decision };
    } catch (err) {
      const message = queueCtrl.signal.aborted
        ? `llm queue timeout after ${this.queueTimeoutMs}ms waiting for a slot`
        : modelCtrl?.signal.aborted
          ? `llm timeout after ${this.timeoutMs}ms`
          : (err as Error).message;
      const d = await this.fallback.decide(input);
      return { ...d, reason: `${d.reason} (llm failed: ${message})`, llmError: message };
    } finally {
      clearTimeout(queueTimer);
      if (modelTimer !== undefined) clearTimeout(modelTimer);
      release?.();
    }
  }
}

/**
 * Build a CompleteFn on top of the pi SDK (reuses pi's auth.json).
 * `model` is `provider/modelId`, e.g. `anthropic/claude-haiku-4-5`.
 */
export async function piComplete(model: string): Promise<CompleteFn> {
  const [provider, ...rest] = model.split("/");
  const modelId = rest.join("/");
  const pi: any = await import("@earendil-works/pi-coding-agent" as string);
  const runtime = await pi.ModelRuntime.create();
  const m = runtime.getModel(provider, modelId);
  if (!m) throw new Error(`unknown model ${model}`);
  // The loader (skills/context scanning) is the expensive part; keep it for every Order.
  const loader = new pi.DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: pi.getAgentDir(),
    systemPromptOverride: () => SYSTEM_PROMPT,
    appendSystemPromptOverride: () => [],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
  });
  await loader.reload();
  return async (_system, prompt, signal) => {
    const { session } = await pi.createAgentSession({
      model: m,
      modelRuntime: runtime,
      thinkingLevel: "off",
      resourceLoader: loader,
      sessionManager: pi.SessionManager.inMemory(),
      noTools: "all",
    });
    const onAbort = () => void session.abort().catch(() => {});
    signal?.addEventListener("abort", onAbort, { once: true });
    const aborted = new Promise<never>((_, reject) => {
      if (signal?.aborted) reject(new Error("aborted"));
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    try {
      await Promise.race([session.prompt(prompt), aborted]);
      return session.getLastAssistantText() ?? "";
    } finally {
      signal?.removeEventListener("abort", onAbort);
      session.dispose();
    }
  };
}

/** Every `provider/model` the pi runtime knows, for `cafe router models`. */
export async function listRouterModels(search?: string): Promise<string[]> {
  const pi: any = await import("@earendil-works/pi-coding-agent" as string);
  const runtime = await pi.ModelRuntime.create();
  const q = search?.toLowerCase();
  return runtime
    .getModels()
    .map((m: any) => `${m.provider}/${m.id}`)
    .filter((id: string) => !q || id.toLowerCase().includes(q))
    .sort();
}
