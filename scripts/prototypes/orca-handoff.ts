import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { CafeClient, OrderHandle } from "@cafe/protocol/client";
import { ReportReceipt } from "@cafe/protocol";
import { acquireSidecarLock } from "../../packages/daemon/src/writer-lease.ts";

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/);
const revision = z.number().int().nonnegative();
const nonempty = z.string().refine((text) => text.trim().length > 0);
const idea = nonempty.refine((text) => Buffer.byteLength(text) <= 16_384 && Buffer.from(text).toString() === text);
const pair = z.object({ threadId: nonempty, orderId: nonempty });
const instance = z.strictObject({ epoch: nonempty, socketPath: z.string().refine(isAbsolute) });
const submission = z.strictObject({ action: z.literal("submit"), project: id, idea });
const answer = z.strictObject({ action: z.literal("answer"), groupId: id, revision, roundNo: revision.positive(),
  answers: z.array(z.strictObject({ id, text: nonempty.refine((text) => Buffer.byteLength(text) <= 8192 && Buffer.from(text).toString() === text) })).min(1).max(32),
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const command = z.strictObject({
  route: nonempty, verb: z.enum(["requirement-open", "requirement-answer"]), bytes: nonempty,
  commandId: id, expectedRevision: revision, argumentsHash: hash,
  result: z.union([z.literal("accepted"), z.strictObject({ code: nonempty })]).optional(),
});
const binding = pair.extend({
  version: z.literal(1), agentId: nonempty, instance, project: id, repoId: id, groupId: id,
  request: command, deferredText: nonempty, phase: z.enum(["admitted", "acked", "deferred", "order-closed"]),
  answer: z.strictObject({ input: answer, request: command }).optional(),
  report: z.strictObject({ text: nonempty, eventId: nonempty.optional() }).optional(),
}).strict();
type Pair = z.infer<typeof pair>;
type Command = z.infer<typeof command>;
type Binding = z.infer<typeof binding>;
export type PanelInstance = z.infer<typeof instance>;
export interface PanelReply { status: number; body: unknown }
export interface PanelSession {
  get(route: string): Promise<PanelReply>;
  post(route: string, bytes: string, argumentsHash: string): Promise<PanelReply>;
}
export type PanelConnection = <T>(instance: PanelInstance, run: (panel: PanelSession) => Promise<T>) => Promise<T>;
interface Options {
  stateDir: string;
  instance: PanelInstance;
  project: string;
  repoId: string;
  cafe: Pick<CafeClient, "defer" | "report"> & {
    readonly record?: { agentId: string };
    readonly connected?: boolean;
    /** The trusted local driver reads the original Order, not the Thread's latest turn. */
    readOrder(pair: Pair): Promise<unknown>;
  };
  panel: PanelConnection;
}

// Orca's commandArgumentsHash sorts object keys recursively. These payloads are built only from validated JSON fields.
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

const groupRoute = (groupId: string) => `/api/control/groups/${groupId}`;
const sameOrder = (a: Pair, b: Pair) => a.threadId === b.threadId && a.orderId === b.orderId;

function makeCommand(groupId: string, verb: Command["verb"], expectedRevision: number, payload: object, commandId = `cafe-${randomUUID()}`): Command {
  const target = { kind: "group", groupId };
  const route = verb === "requirement-open" ? "/api/control/requirements" : `${groupRoute(groupId)}/requirement/answer`;
  const argumentsHash = createHash("sha256").update(canonicalJson({ verb, target, payload })).digest("hex");
  return { route, verb, commandId, expectedRevision, argumentsHash, bytes: JSON.stringify({ commandId, expectedRevision, payload }) };
}

function answerPayload(input: z.infer<typeof answer>) {
  return { roundNo: input.roundNo, answers: input.answers.map(({ id: questionId, text }) => ({ id: questionId, kind: "text", text })),
    glossaryDecisions: [], adrDecisions: [] };
}

function assertCommand(actual: Command, expected: Command) {
  if (actual.route !== expected.route || actual.verb !== expected.verb || actual.bytes !== expected.bytes ||
      actual.argumentsHash !== expected.argumentsHash || actual.expectedRevision !== expected.expectedRevision) {
    throw new Error("Handoff command does not match its binding");
  }
}

const deferredResult = pair.extend({ status: nonempty, resultPending: z.literal(true).optional(),
  replies: z.array(z.object({ agentId: nonempty, text: z.string(), late: z.boolean().optional() })),
});
const refusal = z.object({ error: z.object({ code: nonempty, commandRevision: revision.nullable().optional(), retryable: z.boolean().optional() }) });
const lookup = z.object({ schema: z.literal("orca-command-lookup-v1"), originalStatus: revision, argumentsHash: hash, body: z.unknown() });
const success = z.object({ schema: z.literal("orca-command-success-v1"), commandId: id, verb: command.shape.verb,
  target: z.object({ kind: z.literal("group"), groupId: id }), commandRevision: revision, projectionSeq: revision.positive(),
  result: z.object({ kind: nonempty, groupId: id.optional(), roundNo: revision.positive().optional() }),
});
const requirement = z.object({ schema: z.literal("orca-requirement-view-v1"), epoch: nonempty,
  summary: z.object({ groupId: id, repoId: id, commandRevision: revision, requirement: z.object({ roundNo: revision.positive() }) }),
  rounds: z.array(z.object({ roundNo: revision.positive(), state: nonempty, result: z.object({
    questions: z.array(z.object({ id })), glossary: z.array(z.unknown()), adrs: z.array(z.unknown()),
  }).nullable() })),
});
const brief = z.object({ schema: z.literal("orca-group-brief-v1"), groupId: id, repoId: id, state: nonempty,
  storedState: nonempty.optional(), stopState: nonempty.nullable(), commandRevision: revision, projectionSeq: revision.positive(),
  completion: z.object({ done: revision, total: revision }).optional(), delivery: nonempty.optional(),
  branch: nonempty.optional(), projectDeliveryChosen: z.literal(false).optional(),
  acceptance: z.object({ tip: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(), result: nonempty }).optional(),
  requirementReview: z.object({ state: nonempty, rounds: z.array(z.object({ tip: nonempty, result: nonempty })) }).optional(),
});

const finishedGroup = z.object({ schema: z.literal("orca-control-group-v1"), epoch: nonempty,
  summary: brief.pick({ groupId: true, repoId: true, state: true, storedState: true, commandRevision: true, projectionSeq: true }),
  workItems: z.array(z.object({ taskId: id, status: z.literal("completed"), targetVersion: revision.positive(),
    noChangeCompletion: z.object({ runId: id }).optional(),
  })).min(1),
});

function writeState(dir: string, state: Binding) {
  const temporary = join(dir, `handoff-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  let installed = false;
  try {
    try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, join(dir, "handoff.json"));
    installed = true;
    const parent = openSync(dir, "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally {
    if (!installed) unlinkSync(temporary);
  }
}

function readState(dir: string): Binding | undefined {
  const file = join(dir, "handoff.json");
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error("Handoff state must be a private, unshared file");
  }
  const saved = binding.parse(JSON.parse(readFileSync(file, "utf8")));
  const open = saved.request;
  const openIdea = idea.parse(JSON.parse(open.bytes)?.payload?.idea);
  assertCommand(open, makeCommand(saved.groupId, "requirement-open", 0,
    { groupId: saved.groupId, repoId: saved.repoId, idea: openIdea }, open.commandId));
  if (saved.answer) {
    const { input, request } = saved.answer;
    if (input.groupId !== saved.groupId || request.commandId === open.commandId) throw new Error("Handoff answer does not match its binding");
    assertCommand(request, makeCommand(saved.groupId, "requirement-answer", input.revision, answerPayload(input), request.commandId));
  }
  return saved;
}

/** Single-order developer prototype. Only its trusted driver can admit an exact Cafe Order or answer. */
export function openHandoff(options: Options) {
  const { cafe, panel } = options;
  const stateDir = resolve(options.stateDir);
  const target = instance.parse(options.instance);
  const project = id.parse(options.project);
  const repoId = id.parse(options.repoId);
  mkdirSync(stateDir, { mode: 0o700, recursive: true });
  return load();

  function load() {
    const dirStat = lstatSync(stateDir);
    if (!dirStat.isDirectory() || dirStat.uid !== process.getuid?.() || (dirStat.mode & 0o077) !== 0) {
      throw new Error("Handoff state directory must be private");
    }
    const release = acquireSidecarLock(stateDir, "owner.db", "handoff owner lease");
    if (release === undefined) throw new Error("Handoff already has a local owner");
    try {
      const current = readState(stateDir);
      if (current && (current.instance.epoch !== target.epoch || current.instance.socketPath !== target.socketPath ||
          current.project !== project || current.repoId !== repoId)) throw new Error("Handoff target differs from the durable binding");
      return client(current, release);
    } catch (error) { release(); throw error; }
  }

  function client(initial: Binding | undefined, release: () => void) {
    let current = initial;
    let running = false;
    let closed = false;

    function idle() {
      if (closed || running) throw new Error("Handoff owner is closed or busy");
    }
    async function once<T>(work: () => Promise<T>): Promise<T> {
      idle();
      running = true;
      try { return await work(); } finally { running = false; }
    }
    function save(next: Binding) {
      // Release ownership on ambiguous filesystem failure. A fresh owner must read the installed state before issuing effects.
      try { writeState(stateDir, next); } catch (error) { closed = true; release(); throw error; }
      current = next;
    }
    function checkAgent(state: Binding) {
      if (cafe.connected === false || cafe.record?.agentId !== state.agentId) throw new Error("Cafe Agent changed or disconnected");
    }

    async function deliver(sock: PanelSession, state: Binding, req: Command, answerRound?: number) {
      const lookupRoute = `${groupRoute(state.groupId)}/commands/${req.commandId}`;
      let result = await sock.get(lookupRoute);
      if (result.status === 200) {
        const wrapped = lookup.safeParse(result.body);
        if (!wrapped.success || wrapped.data.argumentsHash !== req.argumentsHash) return undefined;
        result = { status: wrapped.data.originalStatus, body: wrapped.data.body };
      } else {
        const missing = refusal.safeParse(result.body);
        if (result.status !== 404 || !missing.success) return undefined;
        const error = missing.data.error;
        if (error.retryable === true) return undefined;
        if (req.verb === "requirement-answer" && error.code === "command-result-not-found" &&
            typeof error.commandRevision === "number" && error.commandRevision !== req.expectedRevision) return { code: "revision-conflict" };
        const mayReplay = req.verb === "requirement-open" ? error.code === "group-not-found"
          : error.code === "command-result-not-found" && error.commandRevision === req.expectedRevision;
        if (!mayReplay) return undefined;
        checkAgent(state);
        result = await sock.post(req.route, req.bytes, req.argumentsHash);
      }
      const opened = req.verb === "requirement-open";
      if (result.status === (opened ? 201 : 200)) {
        const parsed = success.safeParse(result.body);
        if (!parsed.success) return undefined;
        const receipt = parsed.data;
        if (receipt.commandId !== req.commandId || receipt.verb !== req.verb || receipt.target.groupId !== state.groupId ||
            receipt.commandRevision !== req.expectedRevision + 1 || (opened
              ? receipt.result.kind !== "requirement-opened" || receipt.result.groupId !== state.groupId
              : receipt.result.kind !== "requirement-answered" || receipt.result.roundNo !== answerRound)) return undefined;
        return "accepted" as const;
      }
      const rejected = refusal.safeParse(result.body);
      if (result.status >= 400 && result.status < 500 && rejected.success && rejected.data.error.retryable !== true) {
        return { code: rejected.data.error.code };
      }
      return undefined;
    }

    function outcome(result: Command["result"], kind: "opened" | "answered", groupId: string) {
      if (result === "accepted") return { state: kind, groupId };
      if (result) return { state: "orca-refused" as const, code: result.code };
      return { state: "orca-unknown" as const };
    }

    async function advance(handle?: OrderHandle) {
      return once(async () => {
        let state = current;
        if (!state) return { state: "unbound" as const };
        if (handle && !sameOrder(state, handle.order)) return { state: "unbound" as const };
        if (state.phase === "order-closed") return { state: "order-closed" as const };
        checkAgent(state);
        if (state.phase !== "deferred") {
          try {
            if (state.phase === "admitted") {
              if (!handle) return { state: "awaiting-order" as const };
              await handle.ack();
              state = { ...state, phase: "acked" };
              save(state);
            }
            checkAgent(state);
            await cafe.defer({ threadId: state.threadId, orderId: state.orderId, text: state.deferredText });
          } catch (error) {
            if ((error as { code?: unknown }).code !== "order_closed") throw error;
            save({ ...state, phase: "order-closed" });
            return { state: "order-closed" as const };
          }
          const proof = deferredResult.safeParse(await cafe.readOrder(state));
          if (!proof.success || !sameOrder(state, proof.data)) return { state: "defer-unknown" as const };
          if (proof.data.status === "cancelled" || proof.data.status === "failed") {
            save({ ...state, phase: "order-closed" });
            return { state: "order-closed" as const };
          }
          const { agentId, deferredText } = state;
          if (proof.data.status !== "done" || !proof.data.resultPending || !proof.data.replies.some((reply) =>
            reply.agentId === agentId && reply.text === deferredText && reply.late !== true)) {
            return { state: "defer-unknown" as const };
          }
          checkAgent(state);
          state = { ...state, phase: "deferred" };
          save(state);
          handle?.markDispatched?.();
        }
        if (state.request.result !== "accepted") {
          const pending = state;
          const result = pending.request.result ?? await panel(pending.instance, (sock) => deliver(sock, pending, pending.request));
          if (result && !pending.request.result) save({ ...pending, request: { ...pending.request, result } });
          return outcome(result, "opened", pending.groupId);
        }
        if (state.answer) return recoverAnswer(state, state.answer);
        return { state: "opened" as const, groupId: state.groupId };
      });
    }

    async function recoverAnswer(state: Binding, reserved: NonNullable<Binding["answer"]>, sock?: PanelSession) {
      const run = (connection: PanelSession) => deliver(connection, state, reserved.request, reserved.input.roundNo);
      const result = reserved.request.result ?? await (sock ? run(sock) : panel(state.instance, run));
      if (result && !reserved.request.result) save({ ...state, answer: { ...reserved, request: { ...reserved.request, result } } });
      return outcome(result, "answered", state.groupId);
    }

    async function forwardAnswer(link: Pair, input: unknown) {
      return once(async () => {
        const state = current;
        if (!state || !sameOrder(state, link) || state.request.result !== "accepted" || state.report) {
          throw new Error("Clarification requires the active bound Order");
        }
        checkAgent(state);
        const selected = answer.parse(input);
        if (selected.groupId !== state.groupId) throw new Error("Clarification names a different group");
        if (state.answer) {
          if (canonicalJson(state.answer.input) !== canonicalJson(selected)) throw new Error("A clarification is already bound");
          return recoverAnswer(state, state.answer);
        }
        return panel(state.instance, async (sock) => {
          const read = await sock.get(`${groupRoute(state.groupId)}/requirement`);
          const view = read.status === 200 ? requirement.safeParse(read.body) : undefined;
          if (!view?.success || view.data.epoch !== state.instance.epoch || view.data.summary.groupId !== state.groupId ||
              view.data.summary.repoId !== state.repoId) return { state: "orca-unknown" as const };
          const round = view.data.rounds.find(({ roundNo }) => roundNo === selected.roundNo);
          const given = new Set(selected.answers.map(({ id: questionId }) => questionId));
          if (view.data.summary.commandRevision !== selected.revision || view.data.summary.requirement.roundNo !== selected.roundNo ||
              round?.state !== "awaiting-answers" || !round.result || round.result.glossary.length || round.result.adrs.length ||
              given.size !== selected.answers.length || given.size !== round.result.questions.length ||
              round.result.questions.some(({ id: questionId }) => !given.has(questionId))) return { state: "answer-stale" as const };
          const reserved = { input: selected, request: makeCommand(state.groupId, "requirement-answer", selected.revision, answerPayload(selected)) };
          const saved = { ...state, answer: reserved };
          save(saved);
          return recoverAnswer(saved, reserved, sock);
        });
      });
    }

    async function sendReport(state: Binding, report: NonNullable<Binding["report"]>) {
      if (report.eventId) return { state: "reported" as const, eventId: report.eventId };
      checkAgent(state);
      const response = await cafe.report({ threadId: state.threadId, orderId: state.orderId, text: report.text });
      const receipt = ReportReceipt.safeParse(response);
      if (!receipt.success || !sameOrder(state, receipt.data) || receipt.data.sync !== "local") return { state: "report-unknown" as const };
      save({ ...state, report: { ...report, eventId: receipt.data.eventId } });
      return { state: "reported" as const, eventId: receipt.data.eventId };
    }

    async function observe() {
      return once(async () => {
        const state = current;
        if (!state || state.request.result !== "accepted") return { state: "awaiting-open" as const };
        checkAgent(state);
        if (state.report) return sendReport(state, state.report);
        return panel(state.instance, async (sock) => {
          const read = await sock.get(`${groupRoute(state.groupId)}/brief`);
          const parsed = read.status === 200 ? brief.safeParse(read.body) : undefined;
          if (!parsed?.success || parsed.data.groupId !== state.groupId || parsed.data.repoId !== state.repoId) return { state: "orca-unknown" as const };
          const view = parsed.data;
          const progress = { projectionSeq: view.projectionSeq, commandRevision: view.commandRevision };
          if (view.stopState) return { state: view.stopState === "handoff-complete" ? "stopped" as const : "stop-pending" as const, ...progress };
          if (view.requirementReview?.state === "not-passed" || view.acceptance?.result === "failed") return { state: "review-not-passed" as const, ...progress };
          if ((view.storedState ?? view.state) !== "done") return { state: "pending" as const, ...progress };
          if (view.delivery !== "keep" || view.projectDeliveryChosen === false) return { state: "delivery-pending" as const, ...progress };
          const detailReply = await sock.get(groupRoute(state.groupId));
          const detail = detailReply.status === 200 ? finishedGroup.safeParse(detailReply.body) : undefined;
          if (!detail?.success) return { state: "completion-unverified" as const, ...progress };
          const { summary, workItems, epoch } = detail.data;
          if (epoch !== state.instance.epoch || summary.groupId !== view.groupId || summary.repoId !== view.repoId ||
              (summary.storedState ?? summary.state) !== "done" || summary.commandRevision !== view.commandRevision ||
              summary.projectionSeq !== view.projectionSeq || workItems.length !== view.completion?.total ||
              new Set(workItems.map(({ taskId }) => taskId)).size !== workItems.length) {
            return { state: "completion-unverified" as const, ...progress };
          }
          if (!view.completion?.total || view.completion.done !== view.completion.total) return { state: "completion-unverified" as const, ...progress };
          const noChange = workItems.every((item) => item.noChangeCompletion !== undefined);
          const tip = view.acceptance?.tip;
          const lastReview = view.requirementReview?.rounds.at(-1);
          if (!noChange && (!tip || view.branch !== `orca/${state.groupId}` ||
              !["passed", "passed-relative", "not-needed"].includes(view.acceptance!.result) ||
              view.requirementReview?.state !== "passed" || lastReview?.tip !== tip || lastReview.result !== "passed")) {
            return { state: "completion-unverified" as const, ...progress };
          }
          const report = { text: noChange
            ? `Orca completed ${state.groupId} without changes (revision ${view.commandRevision}).`
            : `Orca kept ${tip} on ${view.branch} (revision ${view.commandRevision}).` };
          const next = { ...state, report };
          save(next);
          return sendReport(next, report);
        });
      });
    }

    return {
      admit(order: Pair, input: unknown) {
        idle();
        const link = pair.parse(order);
        const submit = submission.parse(input);
        if (submit.project !== project) throw new Error("Submission project is not configured");
        if (current) {
          const prior = JSON.parse(current.request.bytes) as { payload: { idea: string } };
          if (!sameOrder(current, link) || submit.idea !== prior.payload.idea) throw new Error("A submission is already bound");
          checkAgent(current);
          return;
        }
        const agentId = cafe.record?.agentId;
        if (cafe.connected === false || !agentId) throw new Error("Cafe Agent is not registered");
        const groupId = `cafe-${randomUUID()}`;
        save({ ...link, version: 1, agentId, instance: target, project, repoId, groupId,
          request: makeCommand(groupId, "requirement-open", 0, { groupId, repoId, idea: submit.idea }),
          deferredText: `The handoff to Orca group ${groupId} is pending. I will report its result here.`, phase: "admitted" });
      },
      advance,
      answer: forwardAnswer,
      observe,
      close() {
        if (closed) return;
        idle();
        closed = true;
        release();
      },
    };
  }
}
