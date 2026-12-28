import { z } from "zod";
import { Attachment, CreateOrderParams, MAX_DRAIN_MS } from "@cafe/protocol";
import { SAN_REQUIREMENT, validSanName } from "../tls/certs.ts";

/** Barista kinds `cafe barista start --agent` accepts. */
export const AGENT_NAMES = ["pi", "omp", "codex", "claude"] as const;

const filled = z.string().refine((value) => !!value.trim(), "must not be blank");
const threadId = z.string().regex(/^[\w-]+$/, "bad thread id");
const sanNames = z.array(z.string().refine(validSanName, SAN_REQUIREMENT).transform((name) => name.trim()));
const daemonInstance = z.strictObject({ homeId: z.string(), pid: z.number(), startedAt: z.number() });
const hostNames = { displayName: z.string().optional(), aliases: z.array(z.string()).optional(), removeAliases: z.array(z.string()).optional() };
const invitee = z.strictObject({ name: z.string().optional(), replaceHost: z.string().optional() });

/** One roster of this Host: by `rosterDir`, or by `team` and `channel` (the handler requires exactly one). No `members`: all. */
const rosterTarget = { rosterDir: filled.optional(), team: filled.optional(), channel: filled.optional(), members: z.array(filled).nonempty().optional() };

/**
 * Every JSON body the API accepts, in one place. A field that is not listed is refused, so a misspelt
 * or outdated option is never silently ignored. Rules that need the daemon stay in the handlers.
 * `tests/api-bodies.test.ts` checks that each route refuses an unknown field.
 */
export const Body = {
  router: z.strictObject({ model: z.string().nullable() }),
  routerSettings: z.strictObject({ key: z.string(), value: z.string(), instance: daemonInstance.optional() }),
  tlsRenew: z.strictObject({ sans: sanNames.optional(), extra: sanNames.optional() }),
  joinCommand: invitee,
  hostInvite: invitee,
  tlsChallenge: z.strictObject({ hostId: filled }),
  /** Enrolment and renewal share the route, and it is read before protocols are compared: the handler tells them apart. */
  tlsLeaf: z.strictObject({
    hostId: z.string(), nonce: z.string(), signature: z.string(), publicKey: z.string(), sans: z.array(filled),
    inviteCode: z.string(), requestId: z.string(), host: z.string(), settled: z.boolean(),
  }).partial(),
  host: z.strictObject(hostNames),
  hostRename: z.strictObject({ host: filled, ...hostNames }),
  hostAddress: z.strictObject({ host: filled, url: filled.nullable() }),
  hostAction: z.strictObject({ host: filled }),
  agentRename: z.strictObject({ address: filled, displayName: z.string().optional(), alias: z.string().optional(), removeAlias: z.string().optional() }),
  config: z.strictObject({ advertise: z.string().nullable().optional(), retentionDays: z.number().int().positive().nullable().optional() }),
  artifactPreflight: z.strictObject({ sizes: z.array(z.number().int().nonnegative().safe()), threadId: z.string().optional() }),
  pairCode: z.strictObject({ remote: z.boolean().optional() }),
  pair: z.strictObject({ code: z.string() }),
  prune: z.strictObject({ olderThanDays: z.number().int().min(1), dryRun: z.boolean().default(true) }),
  channelHidden: z.strictObject({ hidden: z.boolean() }),
  abandonCopies: z.strictObject({ host: filled, yes: z.boolean().default(false) }),
  order: CreateOrderParams,
  clarificationAnswer: z.strictObject({ clarificationOrderId: z.string().optional(), text: z.string().optional() }),
  report: z.strictObject({ text: z.string(), as: z.string().optional() }),
  cancel: z.strictObject({ orderId: z.string().optional() }),
  reply: z.strictObject({
    orderId: z.string().optional(), agent: filled, text: z.string(), final: z.boolean().optional(), attachments: z.array(Attachment.strict()).optional(),
  }),
  teamRelocate: z.strictObject({ oldRosterDir: filled, newRosterDir: filled }),
  teamPath: z.strictObject({ rosterDir: filled, member: filled, path: filled }),
  teamSync: z.strictObject({ rosterDir: filled, dryRun: z.boolean().default(false) }),
  teamStart: z.strictObject({ ...rosterTarget, dryRun: z.boolean().optional() }),
  teamStop: z.strictObject(rosterTarget),
  teamsPrune: z.strictObject({ dryRun: z.boolean().default(false) }),
  // Only cafe's own agents (#65): a free-form `bin`/`args` would let any page that reached this API
  // start any local executable.
  barista: z.strictObject({
    dir: filled, agent: z.enum(AGENT_NAMES).optional(), access: z.enum(["read-only", "workspace-write"]).optional(),
    model: z.string().regex(/^[\w./:@-]+$/, "bad model name").optional(), tui: z.boolean().optional(), thread: threadId.optional(),
  }),
  codexSession: z.strictObject({
    event: z.enum(["start", "end"]), thread: threadId,
    dir: z.string().startsWith("/", "must be an absolute path"), at: z.number(),
    parent: z.strictObject({ pid: z.number(), lstart: filled }).optional(),
  }),
  root: z.strictObject({ root: filled }),
  rootSettings: z.strictObject({ root: z.string(), instance: daemonInstance.optional() }),
  reload: z.strictObject({ key: z.string().optional() }),
  updateApply: z.strictObject({ file: filled, sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, "must be 64 hex characters").optional() }),
  /** Milliseconds; an older updater may send a fraction. */
  drain: z.strictObject({ timeoutMs: z.number().min(0).max(MAX_DRAIN_MS).default(30_000) }),
};
