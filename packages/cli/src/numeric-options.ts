import { MAX_TIMER_MS, parseUnsignedInteger } from "@cafe/protocol";
import { InvalidArgumentError } from "commander";

export function integerOption(min: number, max = Number.MAX_SAFE_INTEGER): (raw: string) => number {
  return (raw) => {
    const n = parseUnsignedInteger(raw, min, max);
    if (n === undefined) throw new InvalidArgumentError(`expected a whole number between ${min} and ${max}`);
    return n;
  };
}

/** Convert decimal seconds without rounding exact millisecond values through a floating point product. */
export function secondsOption(allowZero: boolean, maxMs = MAX_TIMER_MS): (raw: string) => number {
  return (raw) => {
    const text = raw.trim().replace(/^\+/, "");
    const [whole = "", fraction = ""] = text.split(".", 2);
    const ms = Number(whole) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
    if (!/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(text) || !Number.isSafeInteger(ms) || ms > maxMs ||
      (ms === 0 && (!allowZero || /[1-9]/.test(text)))) {
      throw new InvalidArgumentError(`expected ${allowZero ? "zero or " : ""}0.001 to ${maxMs / 1000} decimal seconds`);
    }
    return ms;
  };
}
