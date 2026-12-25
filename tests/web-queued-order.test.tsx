// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { dictFor, setLang } from "../packages/web/src/i18n.ts";
import { ConversationPage } from "../packages/web/src/pages/Conversation.tsx";
import { openThread } from "../packages/web/src/store.ts";
import { stubApi, thread } from "./web-dom.tsx";
import { order } from "./fixtures/envelopes.ts";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// #552: the list said "Queued" while the conversation page, which reads its turns, said "is working".
it.each(["en", "zh"] as const)("says in the conversation that the Order waits in its member's queue (%s)", async (lang) => {
  setLang(lang);
  const t = dictFor(lang);
  const meta = thread({ threadId: "q", orderId: "o", status: "working", summary: "theme", mode: "unicast", targetStates: [{ agentId: "dev", state: "acked" }], targets: ["dev"] });
  const event = (n: number, e: object) => ({ eventId: `e${n}`, threadId: "q", orderId: "o", host: "h", at: n, event: e });
  stubApi({
    "/api/threads/q": { meta, events: [
      event(1, { type: "order.created", order: order({ orderId: "o", threadId: "q", body: "theme" }), decision: { targets: ["dev"], mode: "unicast", reason: "r", router: "explicit", candidates: [] } }),
      event(2, { type: "order.acked", agentId: "dev" }),
      event(3, { type: "order.replied", agentId: "dev", text: "behind the parser", final: false, queued: true }),
    ] },
    "/api/threads": [],
  });
  await act(async () => openThread("q"));
  render(<ConversationPage threadId="q" />);
  expect((await screen.findAllByText((text) => text.startsWith(t.statusQueued))).length).toBeGreaterThan(0);
  expect(screen.getAllByText(t.noRepliesQueued)).toHaveLength(1);
  expect(screen.queryByText(t.noRepliesYet)).toBeNull();
});
