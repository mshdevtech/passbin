// Is a text message code? A cheap heuristic decides; highlight.js (loaded on demand, a
// handful of common languages) then colors it.

const CODE_LINE =
  /[;{}]\s*$|^\s*[}\])]|=>|^\s*(import|export|from|const|let|var|function|def|class|return|if|elif|else|for|while|switch|case|try|catch|public|private|protected|static|async|await|package|func|fn|use|#include|#!|SELECT|INSERT|UPDATE|DELETE|CREATE|WITH)\b|^\s*<\/?[a-zA-Z][\w-]*(\s|>|\/>)|^\s*[\w.-]+:\s*\S|^\s*(\$|>)\s+\w|^\s*\/\/|^\s*#\s|^\s{2,}\S/;
const SHELL = /^\s*(\$\s+)?(npm|npx|pnpm|yarn|git|cd|ls|sudo|brew|curl|wget|docker|kubectl|ssh|scp|python3?|pip3?|node|wrangler|make|cargo|go)\s+\S/;

export function looksLikeCode(text: string): boolean {
  const t = text.trim();
  if (!t || /^https?:\/\/\S+$/i.test(t)) return false;
  if (/^[[{]/.test(t)) {
    try {
      JSON.parse(t);
      return true;
    } catch {
      /* not JSON */
    }
  }
  const lines = t.split("\n").filter((l) => l.trim());
  if (lines.length === 1) return SHELL.test(t) || (/^(import|export|const|let|var|function|def|class|SELECT|INSERT|UPDATE|DELETE|CREATE)\b/.test(t) && /[;=(){}]/.test(t)) || (/[;{}()=]/.test(t) && CODE_LINE.test(t) && !/[.!?]$/.test(t) && t.split(" ").length < 16);
  const codeLines = lines.filter((l) => CODE_LINE.test(l)).length;
  const prose = lines.filter((l) => /^[A-Z][^{};=<>]*[.!?]$/.test(l.trim())).length;
  return codeLines / lines.length >= 0.4 && prose / lines.length < 0.5;
}

type Hljs = typeof import("highlight.js/lib/core").default;
let loading: Promise<Hljs> | null = null;

/** highlight.js core with common languages, loaded the first time code is shown. */
export function loadHighlighter(): Promise<Hljs> {
  loading ??= (async () => {
    const [core, ...langs] = await Promise.all([
      import("highlight.js/lib/core"),
      import("highlight.js/lib/languages/javascript"),
      import("highlight.js/lib/languages/typescript"),
      import("highlight.js/lib/languages/json"),
      import("highlight.js/lib/languages/python"),
      import("highlight.js/lib/languages/bash"),
      import("highlight.js/lib/languages/css"),
      import("highlight.js/lib/languages/xml"),
      import("highlight.js/lib/languages/sql"),
      import("highlight.js/lib/languages/yaml"),
      import("highlight.js/lib/languages/java"),
      import("highlight.js/lib/languages/go"),
      import("highlight.js/lib/languages/csharp"),
    ]);
    const names = ["javascript", "typescript", "json", "python", "bash", "css", "xml", "sql", "yaml", "java", "go", "csharp"];
    const hljs = core.default;
    langs.forEach((l, i) => hljs.registerLanguage(names[i]!, l.default));
    return hljs;
  })();
  return loading;
}

/** Highlighted HTML (escaped by highlight.js) for a code text. */
export async function highlight(text: string): Promise<string> {
  const hljs = await loadHighlighter();
  if (/^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return hljs.highlight(text, { language: "json" }).value;
    } catch {
      /* fall through */
    }
  }
  return hljs.highlightAuto(text).value;
}
