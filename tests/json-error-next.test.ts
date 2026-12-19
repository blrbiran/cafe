import { describe, expect, it } from "vitest";
import { splitNext } from "../packages/cli/src/errors.ts";

// Round 166: under --json an error's next step is its own field; only that line moves.
describe("splitNext", () => {
  it("moves the next line out and keeps lines after it in the message", () => {
    expect(splitNext("Not delivered: x (Thread T, Order O)\nnext: cafe agents\nwarning: channel #new does not exist yet")).toEqual({
      message: "Not delivered: x (Thread T, Order O)\nwarning: channel #new does not exist yet",
      next: "cafe agents",
    });
  });
  it("leaves a message without a next step alone", () => {
    expect(splitNext("bad request")).toEqual({ message: "bad request" });
    expect(splitNext("stopped\nnext: cafe daemon start")).toEqual({ message: "stopped", next: "cafe daemon start" });
  });
});
