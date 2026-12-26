import { createHash } from "node:crypto";
import { Command, Option } from "commander";
import { checkAskJsonSize, readAskBodyFile } from "../ask-body.ts";
import { DEFAULT_CHANNEL, MAX_TIMER_MS, orderDeliveryFailure, type ReportReceipt, type RoutingDecision, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { channelWithoutHash } from "@cafe/protocol/names";
import { integerOption, secondsOption } from "../numeric-options.ts";
import { rosterSuggestionKey } from "@cafe/protocol/cafe-file";

import { api, ensureDaemon, follow, isLocalDaemon, jsonOut, localOperatorKey, lockHolder, orderOf, orderOwnerKey, out, preflightAttachments, requireProtocol, stoppedAgents, uploadAttachment } from "../context.ts";
import { displayNameNext, startAgentNext } from "../start-next.ts";
import { DependentOption, usageError } from "../usage.ts";
import { AskSubmittedError, CliError, PlainCliError, type AskReceipt } from "../errors.ts";
import { cafeHome, homeId } from "../../../daemon/src/config.ts";
import { discoverTeamRoster } from "../team-roster.ts";
import { callerDefaults } from "../caller.ts";

/** Round 92 (#319 v9 E2): the `orders` commands, registered by main.ts in their original order. */
export function registerOrders(program: Command): void {

program
  .command("ask")
  .description("send an Order and wait for replies")
  .argument("[body...]", "the question or task (or use --body-file)")
  .option("--body-file <path>", "read a UTF-8 Markdown brief without shell expansion (- for stdin)")
  .option("--to <address>", "explicit Address (name, name@host, name#n@host); skips routing")
  .addOption(new Option("--broadcast", "ask every eligible Barista (skips routing; only when you mean it)").conflicts("to"))
  .option("--thread <threadId>", "follow-up in an existing thread (goes to whoever answered there)")
  .option("--parent <orderId>", "parent Order reference (links work you own when used with --parent-thread)")
  .option("--parent-thread <threadId>", "link to the Thread holding your original --parent Order")
  .addOption(new DependentOption("--delegate", "assign linked work under --parent-thread's current Order: a new piece for --to, or with --thread the next round of the piece in that linked Thread").conflicts("broadcast").needs("parentThread"))
  .option("--channel <name>", "message scope (default: this agent's home channel; from a person, the channel --to works in, else default)")
  .option("--collect <mode>", "any (first answer wins) or all (wait for every target)", "any")
  .addOption(new DependentOption("--replace", "with --thread: put this question in the place of the thread's still-open one, which is cancelled even if it has started; its files stay unless you attach others").needs("thread"))
  .option("--async", "return the thread id immediately")
  .option("--notice", "send a Notice (no reply expected)")
  .option("--deadline <ms>", "broadcast collection deadline", integerOption(1, MAX_TIMER_MS))
  .option("--timeout <s>", "stop waiting after this many seconds and cancel the question (0 = no limit); if a member is waiting for your answer, stop without cancelling", secondsOption(true), 0)
  .option("--wait-timeout <s>", "stop waiting after this many seconds but leave the question running", secondsOption(false))
  .option("--no-wait-report", "return when the answering Agent closes the question, without waiting for delegated work and its result report")
  .addOption(new Option("--report-wait <s>", "after delegated work has finished, how long to wait for the result report").argParser(secondsOption(true)).default(120_000, "120"))
  .option("--as <name>", "customer name shown to others (default: cli, or the agent whose shell runs this: codex, omp, pi, claude-code)")
  .option("--origin <kind>", "human or agent: who actually asked (default: agent inside an agent's shell, else human)")
  .option("--via <address>", "with --origin agent: the Agent relaying the request")
  .option("--attach <file>", "attach a file (repeatable; uploaded before the Order)", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .action(async (words: string[], o, command: Command) => {
    if (o.delegate && !o.to && !o.thread) throw usageError(command, "--delegate needs --to <address>, or --thread <threadId> for the next round of a piece", "missing_option");
    const bodyFile = o.bodyFile as string | undefined;
    if (bodyFile !== undefined && words.length) {
      command.error("error: choose either --body-file or a positional body, not both", { exitCode: 2, code: "commander.conflictingArgument" });
    }
    if (bodyFile === undefined && !words.length) {
      // Walkthrough P3-4: the question is optional in the usage line because it may come from a file or stdin.
      throw new PlainCliError("missing_body", "no question to send: write it after the command (cafe ask \"what does this repo do?\"), or pass --body-file <file> (- reads it from stdin)\nnext: cafe ask --help");
    }
    if (o.timeout > 0 && o.waitTimeout !== undefined) throw usageError(command, "choose either --timeout (cancel on timeout) or --wait-timeout (leave the Order running)", "conflicting_options");
    // Round 160: an agent host's shell asks as that agent and hands back before the host's timeout.
    const caller = callerDefaults();
    o.origin ??= caller.origin;
    o.as ??= caller.as;
    if (o.origin !== "human" && o.origin !== "agent") throw usageError(command, "--origin must be human or agent");
    const waitTimeoutMs = o.waitTimeout ?? (o.timeout > 0 ? undefined : caller.waitTimeoutMs);
    const body = bodyFile === undefined ? words.join(" ") : await readAskBodyFile(bodyFile);
    if (!body.trim()) throw new PlainCliError("empty_body", "the message is empty; provide text as an argument or with --body-file\nnext: cafe ask --help");
    const collect = command.getOptionValueSource("collect") === "cli" ? o.collect : undefined;
    const request = {
      body,
      to: o.to,
      broadcast: o.broadcast || undefined,
      threadId: o.thread,
      ...(o.channel ? { channel: o.channel } : {}),
      collect,
      kind: o.notice ? "notice" : "order",
      deadlineMs: o.deadline,
      as: o.as,
      origin: o.origin,
      ...(o.via ? { via: { address: o.via } } : {}),
    };
    const basePayload = JSON.stringify(request);
    checkAskJsonSize(basePayload);
    await ensureDaemon();
    // Protocol 2 (#319 v10 B1): refuse a daemon on another protocol before the Order exists.
    const health = await requireProtocol();
    let replaceOrderId: string | undefined;
    const warnings: string[] = [];
    if (o.replace) {
      // Replacing needs exact Order authorization, which only the daemon holding the Thread has.
      if (!isLocalDaemon()) throw new PlainCliError("wrong_host", "replacing an Order works only on the machine that holds its Thread\nnext: run cafe ask --replace there");
      replaceOrderId = (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(o.thread)}`)).meta.orderId;
    }
    // #199: --delegate turns this Order into a linked child of the parent Thread's current Order,
    // so the front door does not have to copy two ULIDs. With --thread it is that child's next round.
    let parentOrderId = o.parent as string | undefined;
    let parentThreadId = o.parentThread as string | undefined;
    // #119: `--channel` names a scope; a brand-new one used to be created silently, so a typo left a
    // junk channel behind. Say plainly that this creates it unless it already exists.
    const channel = o.channel ? channelWithoutHash(o.channel) : undefined;
    if (channel && channel !== DEFAULT_CHANNEL && !o.thread && !o.notice) {
      // v4-23: `all=1` so a hidden channel (which exists) is not reported as new.
      const existing = await api<Array<{ name: string }>>("/api/channels?all=1").catch(() => undefined);
      if (Array.isArray(existing) && !existing.some((ch) => ch.name === channel)) {
        warnings.push(`channel #${channel} does not exist yet; this Order creates it.`);
      }
    }
    if (o.delegate) {
      parentOrderId ??= await orderOf(parentThreadId!);
    } else if (parentOrderId && !parentThreadId) {
      // #198: a --parent without --parent-thread is provenance-only and links nothing; never silent.
      warnings.push(`--parent without --parent-thread records provenance only: this Order will not appear as a linked task. Use --delegate, or pass --parent-thread.`);
    }
    const attachments = [];
    await preflightAttachments(o.attach as string[], o.thread);
    for (const file of o.attach as string[]) attachments.push(await uploadAttachment(file));
    const headers: Record<string, string> = { "x-cafe-order-owner": orderOwnerKey() };
    // Lets this Home's own daemon name the agent whose shell runs this command. A PID means nothing to another machine.
    if (o.origin === "agent" && !o.via && isLocalDaemon() && health.homeId === homeId(cafeHome()) && health.pid === lockHolder(cafeHome())) {
      headers["x-cafe-caller-pid"] = String(process.pid);
    }
    // The hint is diagnostic only. Never send a local directory, or a hint about a different Home.
    if (!o.to && !o.thread && !parentOrderId && !o.notice && isLocalDaemon() && health.homeId === homeId(cafeHome())) {
      try {
        const { team, rosterDir } = discoverTeamRoster(process.cwd());
        const hint = rosterDir && team?.name && team.channel ? rosterSuggestionKey(rosterDir, team.name, team.channel) : undefined;
        if (hint) headers["x-cafe-roster-hint"] = hint;
      } catch { /* An unreadable roster must not prevent asking. */ }
    }
    const deferred = {
      ...(parentOrderId ? { parentOrderId } : {}),
      ...(parentThreadId ? { parentThreadId } : {}),
      ...(replaceOrderId ? { replaceOrderId } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    let payload = basePayload;
    if (Object.keys(deferred).length) {
      payload = JSON.stringify({ ...request, ...deferred });
      checkAskJsonSize(payload);
    }
    const res = await api<{ threadId: string; orderId: string; decision?: RoutingDecision }>("/api/orders", {
      method: "POST", headers, redirect: "error", body: payload,
    });
    if (replaceOrderId && !attachments.length) {
      // The new Order's creation is the newest turn, so the ordinary page holds it.
      const events = await api<{ events: ThreadEnvelope[] }>(`/api/threads/${encodeURIComponent(o.thread)}`).then((t) => t.events, () => []);
      const files = events.flatMap(({ event: e }) => (e.type === "order.replaced" && e.order.orderId === res.orderId ? e.order.attachments ?? [] : []));
      if (files.length) warnings.push(`the files of the replaced question stay with the new one: ${files.map((a) => a.name).join(", ")}`);
    }
    const receipt: AskReceipt | undefined = jsonOut() && res.threadId && res.orderId ? {
      threadId: res.threadId, orderId: res.orderId,
      bodyBytes: Buffer.byteLength(body), bodySha256: createHash("sha256").update(body).digest("hex"),
    } : undefined;
    try {
      const failure = orderDeliveryFailure(res);
      if (failure) {
        const alternatives = res.decision?.alternatives;
        // #458/#461: an agent that is only stopped, or this directory's own `.cafe`, gives a step that works
        // here (never `cafe init --yes` where a `.cafe` exists); the generic step stays the fallback.
        // A Root that is down is the cause (its own step); otherwise look here.
        const local = !res.decision?.hubOffline && (failure.code === "no_online_barista" || failure.code === "unknown_team")
          ? await startAgentNext(stoppedAgents, { target: o.to }) : undefined;
        // A name nobody knows keeps "did you mean" and the generic step, unless it is a stopped agent's.
        const shown = failure.code === "no_online_barista" ? await displayNameNext(o.to) : undefined;
        const usable = shown ?? (local && (failure.code === "no_online_barista" || local.stopped) ? local.next : undefined);
        const next = alternatives?.length ? `\nnext: choose a channel with \`cafe ask${o.broadcast ? " --broadcast" : ""} --channel <name>\``
          : usable ?? failure.next ? `\nnext: ${usable ?? failure.next}` : "";
        throw new PlainCliError(failure.code, `${failure.message}${next}${warnings.map((w) => `\nwarning: ${w}`).join("")}`,
          alternatives === undefined ? undefined : { alternatives });
      }
      if (o.async || o.notice) return out(`thread ${res.threadId} (order ${res.orderId}) → ${res.decision?.mode ?? "?"}: ${res.decision?.reason ?? ""}${warnings.map((w) => `\nwarning: ${w}`).join("")}`, { ...res, ...receipt, ...(warnings.length ? { warnings } : {}) });
      if (!jsonOut()) console.log(`thread ${res.threadId} (order ${res.orderId})`);
      const status = await follow(res.threadId, {
        orderId: res.orderId,
        receipt,
        stdinConsumed: bodyFile === "-",
        ...(res.decision?.downgraded ? { decision: { downgraded: res.decision.downgraded, downgradeReason: res.decision.downgradeReason } } : {}),
        ...(o.timeout > 0 ? { timeoutMs: o.timeout } : {}),
        ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
        ...(caller.handBackOnQuestion ? { handBackOnQuestion: true } : {}),
        askedHere: true,
        ...(warnings.length ? { warnings } : {}),
        waitReport: o.waitReport !== false,
        reportGraceMs: o.reportWait,
      });
      process.exitCode = status === "done" || status === "working" ? 0 : 1;
    } catch (error) {
      throw receipt ? new AskSubmittedError(error, receipt) : error;
    }
  });

program
  .command("answer")
  .description("answer a clarification from the original conversation")
  .argument("<threadId>")
  .argument("<clarificationThreadId>")
  .argument("<text...>")
  .action(async (parent: string, child: string, words: string[]) => {
    const { meta } = await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(child)}?limit=1`);
    const question = meta.clarification;
    if (meta.parentThreadId !== parent || !question) throw new CliError("not_found", "clarification not found in that conversation");
    const result = await api<{ orderId: string }>(`/api/threads/${encodeURIComponent(parent)}/clarifications/${encodeURIComponent(child)}/answer`, {
      method: "POST",
      headers: { "x-cafe-order-owner": orderOwnerKey() },
      body: JSON.stringify({ clarificationOrderId: question.orderId, text: words.join(" ") }),
    });
    out(`Answer accepted. Check delivery with cafe thread ${parent} --children.`, result);
  });

program
  .command("wait")
  .description("follow an Order and wait for its report when applicable (exit 0 for an Order closed as done, even if a report is pending)")
  .argument("<threadId>")
  .option("--order <orderId>", "a specific Order in the Thread (default: the latest one)")
  .option("--wait-timeout <s>", "stop waiting without cancelling the Order or its delegated work", secondsOption(false))
  .option("--no-wait-report", "return when the Order closes, without waiting for delegated work and its result report")
  .addOption(new Option("--report-wait <s>", "after delegated work has finished, how long to wait for the result report").argParser(secondsOption(true)).default(120_000, "120"))
  .action(async (id: string, o) => {
    const caller = callerDefaults();
    const waitTimeoutMs = o.waitTimeout ?? caller.waitTimeoutMs;
    const status = await follow(id, {
      orderId: o.order, waitReport: o.waitReport !== false, reportGraceMs: o.reportWait,
      ...(caller.handBackOnQuestion ? { handBackOnQuestion: true } : {}),
      ...(waitTimeoutMs !== undefined ? { waitTimeoutMs, resumedWait: true } : {}),
    });
    process.exitCode = status === "done" ? 0 : 1;
  });

program
  .command("reply")
  .description("submit an operator override on an open Order, attributed to one of its target Baristas")
  .argument("<threadId>")
  .argument("<text...>", "the reply text")
  .requiredOption("--agent <address>", "the target Barista's address (name@host)")
  .option("--order <orderId>", "a specific Order in the Thread (default: the open one)")
  .option("--interim", "send a non-final reply; the Order stays open")
  .option("--attach <file>", "attach a file (repeatable; uploaded before the reply)", (v: string, acc: string[]) => [...acc, v], [] as string[])
  .action(async (id: string, words: string[], o) => {
    await ensureDaemon();
    const operatorKey = localOperatorKey();
    const thread = encodeURIComponent(id);
    const orderId = await orderOf(id, o.order);
    const attachments = [];
    await preflightAttachments(o.attach as string[], id);
    for (const file of o.attach as string[]) attachments.push(await uploadAttachment(file));
    const res = await api<{ threadId?: unknown; orderId?: unknown; eventId?: unknown; targetAgentId?: unknown; final?: unknown } | null>(`/api/threads/${thread}/orders/${encodeURIComponent(orderId)}/reply`, {
      method: "POST",
      headers: { "x-cafe-operator-key": operatorKey },
      redirect: "error",
      body: JSON.stringify({
        agent: o.agent,
        orderId,
        text: words.join(" "),
        final: !o.interim,
        ...(attachments.length ? { attachments } : {}),
      }),
    });
    if (!res || res.threadId !== id || res.orderId !== orderId || typeof res.eventId !== "string" || !res.eventId ||
        typeof res.targetAgentId !== "string" || !res.targetAgentId || res.final !== !o.interim) {
      throw new CliError("invalid_receipt", `the daemon accepted the request but did not return an exact reply response for Order ${orderId}; check the Order before retrying\nnext: cafe thread ${id} --order ${orderId}`);
    }
    out(`operator override recorded for Order ${res.orderId}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""}`, res);
  });

program
  .command("report")
  .description("write the result of a closed human Order back to its Thread (the counterpart of the front door's final reply)")
  .argument("<threadId>")
  .argument("<text...>", "the result text")
  .option("--order <orderId>", "a specific Order in the Thread (default: the Thread's latest Order)")
  .option("--as <member>", "label the report with a registered Barista's name; still an operator report, run only on the Order's Host")
  .action(async (id: string, words: string[], o) => {
    await ensureDaemon();
    const thread = encodeURIComponent(id);
    const orderId = await orderOf(id, o.order);
    // Owner key by default; --as needs the local operator credential and must run on the Order's Host.
    const headers: Record<string, string> = o.as ? { "x-cafe-operator-key": localOperatorKey() } : { "x-cafe-order-owner": orderOwnerKey() };
    const res = await api<ReportReceipt>(`/api/threads/${thread}/orders/${encodeURIComponent(orderId)}/report`, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({ text: words.join(" "), ...(o.as ? { as: o.as } : {}) }),
    });
    out(`result reported for Order ${orderId}${res.reported === false ? " (already recorded)" : ""}${res.sync === "pending" ? "; saved locally, waiting to sync" : ""}`, res);
  });
}
