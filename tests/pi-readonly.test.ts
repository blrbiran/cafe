import { expect, it } from "vitest";
import { enforceReadonly } from "../packages/pi-extension/src/readonly.ts";

function fakePi(active: string[]) {
  const handlers = new Map<string, Array<(e: any) => any>>();
  const pi = {
    active,
    on: (name: string, fn: (e: any) => any) => void handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    getActiveTools: () => [...pi.active],
    setActiveTools: async (names: string[]) => { pi.active = names; },
    emit: async (name: string, event: any = {}) => { let r; for (const fn of handlers.get(name) ?? []) r = await fn(event) ?? r; return r; },
    handlers,
  };
  return pi;
}

it("blocks every tool that is not listed and hides it, also one that connects late", async () => {
  const pi = fakePi(["read", "write", "cafe_reply"]);
  enforceReadonly(pi as any, "read,cafe_reply");
  await pi.emit("session_start");
  expect(pi.active).toEqual(["read", "cafe_reply"]);
  expect(await pi.emit("tool_call", { toolName: "read" })).toBeUndefined();
  expect(await pi.emit("tool_call", { toolName: "write" })).toMatchObject({ block: true, reason: expect.stringMatching(/write is not available.*read-only.*read, cafe_reply/) });
  pi.active.push("mcp__late");
  expect(await pi.emit("tool_call", { toolName: "mcp__late" })).toMatchObject({ block: true });
  await pi.emit("before_agent_start");
  expect(pi.active).toEqual(["read", "cafe_reply"]);
});

it("still blocks when tools cannot be hidden, and allows nothing for an empty list", async () => {
  const pi = fakePi(["read"]);
  pi.setActiveTools = async () => { throw new Error("not here"); };
  const readonly = enforceReadonly(pi as any, "");
  await readonly!.hide();
  expect(await pi.emit("tool_call", { toolName: "read" })).toMatchObject({ block: true });
});

it("leaves a session without the list alone", () => {
  const pi = fakePi(["write"]);
  expect(enforceReadonly(pi as any, undefined)).toBeUndefined();
  expect(pi.handlers.size).toBe(0);
});
