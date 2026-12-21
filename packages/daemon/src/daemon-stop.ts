import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { stoppedMarker } from "./config.ts";

export class DaemonStartStopped extends Error {
  constructor() { super("this Cafe Home was stopped; run cafe daemon start to resume it"); }
}

/** A missing marker permits startup. Other filesystem errors are not absence. */
export function stopRequested(home: string): boolean {
  try { lstatSync(stoppedMarker(home)); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function checkStartAllowed(home: string): void {
  if (stopRequested(home)) throw new DaemonStartStopped();
}

/** Called while holding the Home maintenance lock. */
export function recordDaemonStop(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try { writeFileSync(stoppedMarker(home), `${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

/** Only an intentional launch, serialized against Home stop, clears the fence. */
export function authorizeDaemonStart(home: string): void {
  rmSync(stoppedMarker(home), { force: true });
}
