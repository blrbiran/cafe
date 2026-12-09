// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile, optimize } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pill } from "../packages/web/src/ui/bits.tsx";

// #33: the "in progress" dot pulsed by animating box-shadow, which repaints every frame. Measured on an idle
// Feed with one active Thread: ~170 ms of main-thread work per second (2.7 ms/s without the pulse). An
// infinite animation must use compositor-only properties (transform, opacity).
//
// happy-dom runs no animations, so the test checks the stylesheet the browser actually receives:
// index.css compiled by Tailwind with the candidates of the Web sources (what `vite build` does),
// loaded into the page's CSSOM, and matched against the rendered in-progress status dot.
const web = resolve(import.meta.dirname, "../packages/web/src");
let sheet: CSSStyleSheet;

beforeAll(async () => {
  const compiler = await compile(readFileSync(resolve(web, "index.css"), "utf8"), { base: web, onDependency: () => {} });
  const candidates = new Scanner({ sources: [{ base: web, pattern: "**/*", negated: false }] }).scan();
  // Lightning CSS flattens nesting the same way the production build does.
  const css = optimize(compiler.build(candidates), { minify: false }).code;
  const style = document.createElement("style");
  style.textContent = withoutLayers(css);
  document.head.append(style);
  sheet = style.sheet!;
});

afterEach(cleanup);

/**
 * happy-dom's CSSOM drops `@layer` blocks, and Tailwind puts everything in layers. Layers only
 * order the cascade; lifting their rules out keeps every rule this test reads.
 */
function withoutLayers(css: string): string {
  let out = css.replace(/@layer[^{;]*;/g, "");
  for (let m = /@layer[^{;]*\{/.exec(out); m; m = /@layer[^{;]*\{/.exec(out)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = open;
    for (; close < out.length; close++) {
      if (out[close] === "{") depth++;
      else if (out[close] === "}" && --depth === 0) break;
    }
    out = out.slice(0, m.index) + out.slice(open + 1, close) + out.slice(close + 1);
  }
  return out;
}

function allRules(rules: CSSRuleList): CSSRule[] {
  return [...rules].flatMap((r) => ("cssRules" in r && !(r instanceof CSSKeyframesRule) ? [r, ...allRules((r as CSSGroupingRule).cssRules)] : [r]));
}

function keyframeNames(): Set<string> {
  return new Set(allRules(sheet.cssRules).filter((r): r is CSSKeyframesRule => r instanceof CSSKeyframesRule).map((r) => r.name));
}

/** Style rules that run an animation forever, with the @keyframes they run. */
function infiniteAnimations(): { selector: string; names: string[] }[] {
  const known = keyframeNames();
  return allRules(sheet.cssRules)
    .filter((r): r is CSSStyleRule => r instanceof CSSStyleRule)
    .map((r) => ({ rule: r, animation: r.style.getPropertyValue("animation"), count: r.style.getPropertyValue("animation-iteration-count"), name: r.style.getPropertyValue("animation-name") }))
    .filter((x) => /\binfinite\b/.test(x.animation) || /\binfinite\b/.test(x.count))
    .map((x) => {
      // The shorthand's name is whichever word names a @keyframes rule; an unknown name fails below.
      const names = (x.name || x.animation).split(",").map((one) => one.trim().split(/\s+/).find((w) => known.has(w)) ?? one.trim());
      return { selector: x.rule.selectorText, names };
    });
}

function propertiesOf(style: CSSStyleDeclaration): string[] {
  return Array.from({ length: style.length }, (_, i) => style.item(i));
}

function keyframeProperties(name: string): string[] {
  const frames = allRules(sheet.cssRules).filter((r): r is CSSKeyframesRule => r instanceof CSSKeyframesRule && r.name === name);
  expect(frames.length, `@keyframes ${name}`).toBeGreaterThan(0);
  return frames.flatMap((k) => [...k.cssRules].flatMap((f) => propertiesOf((f as CSSKeyframeRule).style)));
}

describe("infinite animations stay on the compositor", () => {
  it("animates only transform and opacity in every infinite animation", () => {
    const infinite = infiniteAnimations();
    expect(infinite.length).toBeGreaterThan(0);
    for (const { selector, names } of infinite) {
      for (const name of names) {
        const props = keyframeProperties(name);
        expect(props.length, name).toBeGreaterThan(0);
        expect(props.filter((p) => p !== "transform" && p !== "opacity"), `${selector} → ${name}`).toEqual([]);
      }
    }
  });

  it("covers the pulsing dot of an in-progress status", () => {
    render(<Pill tone="info">Working</Pill>);
    const dot = screen.getByText("Working").querySelector(".dot")!;
    // The rule that pulses is one of those checked above, and it applies to this dot.
    const pulsing = infiniteAnimations().filter(({ selector }) =>
      selector.split(",").some((s) => /::?after\b/.test(s) && dot.matches(s.replace(/::?after\b/, "").trim())),
    );
    expect(pulsing.length).toBeGreaterThan(0);
  });
});
