import type { Attachment } from "@cafe/protocol";
import { uploadAttachment as upload } from "@cafe/protocol/artifacts";
import type { DaemonRequest } from "./daemon-http.ts";

/** Upload one file to a daemon; the returned metadata goes on an Order or reply. */
export function uploadAttachment(base: string, file: string, token?: string, request: DaemonRequest = (path, init) => fetch(`${base}${path}`, { ...init, redirect: "error" })): Promise<Attachment> {
  return upload(request, file, { token });
}

/**
 * A Barista's stdout / final text can carry files with lines like
 * `CAFE_ATTACH: /abs/path.log`. They are removed from the text and uploaded; the
 * reply carries metadata only (v4-1 phase 2).
 */
export function parseAttachMarkers(text: string): { text: string; files: string[] } {
  const files: string[] = [];
  const kept = text.split("\n").filter((line) => {
    const m = /^\s*CAFE_ATTACH:\s*(.+?)\s*$/.exec(line);
    if (!m) return true;
    files.push(m[1]!);
    return false;
  });
  return { text: kept.join("\n").trim(), files };
}

export async function extractAttachments(base: string, text: string, token?: string): Promise<{ text: string; attachments: Attachment[] }> {
  const parsed = parseAttachMarkers(text);
  const attachments: Attachment[] = [];
  for (const f of parsed.files) attachments.push(await uploadAttachment(base, f, token));
  return { text: parsed.text, attachments };
}