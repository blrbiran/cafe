import { useEffect, useRef, useState } from "react";
import { api, type BaristaInfo } from "../api.ts";

/** Reads belong to the visible settings section; a user action supersedes any older read. */
export function useBaristaRows(closing: boolean) {
  const section = useRef<HTMLElement>(null);
  const controls = useRef<{ pause: () => void; resume: () => void }>(null);
  const [rows, setRows] = useState<BaristaInfo[]>();
  const [readFailed, setReadFailed] = useState(false);

  useEffect(() => {
    if (closing || !section.current) return;
    let visible = !globalThis.IntersectionObserver;
    let paused = false;
    let disposed = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    const cancel = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      const old = request;
      request = undefined;
      old?.abort();
    };
    const refresh = async (force = false) => {
      if (disposed || paused || document.hidden || request || (!force && !visible)) return;
      clearTimeout(timer);
      const current = new AbortController();
      request = current;
      deadline = setTimeout(() => current.abort(), 5000);
      let delay = 10_000;
      try {
        const next = await api.baristas(current.signal);
        if (request !== current || current.signal.aborted) return;
        setRows(next);
        setReadFailed(false);
        if (next.some((row) => row.startup?.phase === "checking" || row.startup?.phase === "starting" || row.startup?.phase === "retrying")) delay = 2500;
      } catch {
        if (request === current) setReadFailed(true);
      } finally {
        if (request === current) {
          clearTimeout(deadline);
          request = undefined;
          if (!disposed && !paused && !document.hidden && visible) timer = setTimeout(refresh, delay);
        }
      }
    };
    const visibilityChange = () => {
      if (document.hidden || !visible) cancel();
      else void refresh();
    };
    const observer = visible ? undefined : new IntersectionObserver(([entry]) => {
      if (disposed || !entry) return;
      visible = entry.isIntersecting;
      visibilityChange();
    });
    observer?.observe(section.current);
    document.addEventListener("visibilitychange", visibilityChange);
    controls.current = {
      pause() { paused = true; cancel(); },
      resume() { paused = false; void refresh(true); },
    };
    void refresh();
    return () => {
      disposed = true;
      cancel();
      controls.current = null;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", visibilityChange);
    };
  }, [closing]);

  return { section, rows, setRows, readFailed, pause: () => controls.current?.pause(), resume: () => controls.current?.resume() };
}
