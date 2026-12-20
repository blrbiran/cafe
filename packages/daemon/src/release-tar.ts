import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

const gzipAsync = promisify(gzip);

/**
 * Round 171 (#27): the tarball a hub serves to its children, written in-process.
 *
 * Not the system `tar`: on macOS it adds AppleDouble `._*` files and extended-attribute headers
 * (`com.apple.provenance`), and its output changes between runs. This writes a plain ustar archive in
 * the npm layout (`package/…`): entries sorted, mtime 0, uid/gid 0, mode 0644 or 0755 (the executable
 * bit kept), nothing else. The same tree always gives the same bytes, on any platform. Anything it
 * cannot encode exactly (a link, a name too long for ustar, a file over 8 GiB) is refused, never
 * truncated. The child unpacks it with `tar -xzf` (`stageUpdate`), which refuses links out of the tree.
 */
export async function tarRelease(root: string, include: (rel: string) => boolean = () => true): Promise<Buffer> {
  const blocks: Buffer[] = [];
  const walk = (rel: string) => {
    const names = readdirSync(join(root, rel)).sort();
    for (const name of names) {
      const child = rel ? `${rel}/${name}` : name;
      if (!include(child)) continue;
      const stat = lstatSync(join(root, child));
      if (stat.isDirectory()) {
        blocks.push(header(`package/${child}/`, 0o755, 0, "5"));
        walk(child);
      } else if (stat.isFile()) {
        const bytes = readFileSync(join(root, child));
        blocks.push(header(`package/${child}`, stat.mode & 0o111 ? 0o755 : 0o644, bytes.length, "0"), bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
      } else {
        throw new Error(`release_unpackable: ${child} is not a plain file or directory`);
      }
    }
  };
  walk("");
  blocks.push(Buffer.alloc(1024));
  // Compressed off the event loop: a hub keeps answering while it packs (code review M3).
  return gzipAsync(Buffer.concat(blocks), { level: 9 });
}

const MAX_SIZE = 0o77777777777; // 11 octal digits: 8 GiB - 1

function header(path: string, mode: number, size: number, type: "0" | "5"): Buffer {
  if (size > MAX_SIZE) throw new Error(`release_unpackable: ${path} is too large for a ustar archive`);
  const { name, prefix } = splitName(path);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  octal(h, 100, 8, mode);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, size);
  octal(h, 136, 12, 0);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return h;
}

function octal(h: Buffer, at: number, width: number, value: number): void {
  h.write(`${value.toString(8).padStart(width - 1, "0")}\0`, at, width, "ascii");
}

/** ustar keeps up to 100 bytes of name and 155 of prefix, split at a `/`. */
function splitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  const body = path.endsWith("/") ? path.slice(0, -1) : path;
  const tail = path.endsWith("/") ? "/" : "";
  for (let i = body.indexOf("/"); i > 0; i = body.indexOf("/", i + 1)) {
    const prefix = body.slice(0, i);
    const name = body.slice(i + 1) + tail;
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new Error(`release_unpackable: ${path} is too long for a ustar archive`);
}
