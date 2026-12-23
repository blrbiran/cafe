import { accessSync, constants, mkdirSync, realpathSync, statSync } from "node:fs";
import { RpcError } from "@cafe/protocol/peer";

/** Say what is wrong with a path a person gave, in one wording for the CLI and the daemon; Node's text names a syscall instead. */
function pathProblem(error: unknown, path: string, next: string): unknown {
  const why = {
    ENOENT: `${path} does not exist`,
    ENOTDIR: `${path} is not a directory, or a part of the path is not one`,
    EEXIST: `${path} exists and is not a directory`,
    EACCES: `no permission to use ${path}`,
    EPERM: `no permission to use ${path}`,
    EROFS: `${path} is on a read-only file system`,
    ELOOP: `${path} is a symbolic link loop`,
    ENAMETOOLONG: `${path} is too long`,
    ENOSPC: `no space left to create ${path}`,
  }[(error as NodeJS.ErrnoException).code ?? ""];
  return why ? new RpcError("bad_request", `${why}\nnext: ${next}`) : error;
}

/** The real path of a directory a person named. */
export function existingDirectory(path: string): string {
  const next = "check the directory path, then retry";
  let real: string;
  try { real = realpathSync(path); if (statSync(real).isDirectory()) return real; }
  catch (error) { throw pathProblem(error, path, next); }
  throw pathProblem({ code: "EEXIST" }, path, next);
}

/** Create a directory a person asked for, with its parents, ready to put a file in. */
export function makeDirectory(path: string): void {
  const next = "choose a directory you can write to, then retry";
  try { mkdirSync(path, { recursive: true }); }
  catch (error) {
    // A recursive mkdir reports ENOENT only when a parent cannot be created (macOS, under `/`).
    const e = (error as NodeJS.ErrnoException).code === "ENOENT" ? { code: "EACCES" } : error;
    throw pathProblem(e, path, next);
  }
  // One that already exists may still be closed to us.
  try { accessSync(path, constants.W_OK | constants.X_OK); } catch (error) { throw pathProblem(error, path, next); }
}
