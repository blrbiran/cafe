/**
 * #413: the one clock label of the CLI's text views. Today's times stay short (15:32:11); any other
 * day carries its date (Dec 16 15:32, or 2025-12-16 15:32 in another year), so a list spanning days
 * never reads as today. Local time, 24-hour, the same in every view.
 */
export function clock(at: number, now = Date.now()): string {
  const d = new Date(at);
  const today = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `${hm}:${pad(d.getSeconds())}`;
  if (d.getFullYear() === today.getFullYear()) return `${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()} ${hm}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}
