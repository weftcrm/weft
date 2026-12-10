// SPDX-License-Identifier: AGPL-3.0-only
import ts from "typescript";
import { parseSource } from "./imports.ts";

const TAG = "SPDX-License-Identifier:";
const JS_LIKE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** One-line comment forms, each capturing the comment body. */
const COMMENT_FORMS = {
  line: /^\s*\/\/(.*?)\s*$/,
  block: /^\s*\/\*(.*?)\*\/\s*$/,
  hash: /^\s*#(.*?)\s*$/,
  dashes: /^\s*--(.*?)\s*$/,
} as const;
type CommentStyle = keyof typeof COMMENT_FORMS;

/**
 * The comment forms that are comments in each non-JavaScript format we check. CSS has block
 * comments only: `//` and `#` lines are not comments there and must not pass as headers.
 * SQL has `--` line comments and block comments.
 */
function commentSyntaxOf(fileName: string): CommentStyle[] {
  if (/\.css$/i.test(fileName)) return ["block"];
  if (/\.s[ac]ss$/i.test(fileName)) return ["block", "line"];
  if (/\.rs$/i.test(fileName)) return ["line", "block"];
  if (/\.(sh|py)$/i.test(fileName)) return ["hash"];
  if (/\.sql$/i.test(fileName)) return ["dashes", "block"];
  return ["line", "block", "hash"];
}

export interface HeaderResult {
  /** The expression of the one leading SPDX comment, if there is one. */
  expression: string | undefined;
  /** Problems: tags outside the leading comment, extra text in it, a disguised tag. */
  problems: string[];
}

/** Text of a comment without its markers, trimmed. */
function commentBody(raw: string): string {
  return raw
    .replace(/^\/\*+|\*+\/$/g, "")
    .replace(/^\/\/+|^#+/, "")
    .trim();
}

function fromBody(body: string): string | undefined {
  if (!body.startsWith(TAG)) return undefined;
  return body.slice(TAG.length).trim();
}

/**
 * Reads the licence header of a source file. Exactly one SPDX tag is accepted, and only as the
 * whole content of the first comment of the file (after an optional shebang). A tag anywhere
 * else in a comment, or a leading statement that imitates one, is a problem.
 * For JavaScript and TypeScript the comments come from the TypeScript scanner, so string
 * literals that mention the tag (for example in tests) are not comments.
 */
export function analyzeHeader(fileName: string, source: string): HeaderResult {
  const problems: string[] = [];
  const start = source.startsWith("#!") ? source.indexOf("\n") + 1 : 0;

  if (JS_LIKE.test(fileName)) {
    const sourceFile = parseSource(fileName, source);
    const comments = new Map<number, string>();
    const collect = (pos: number) => {
      for (const range of ts.getLeadingCommentRanges(source, pos) ?? []) {
        comments.set(range.pos, source.slice(range.pos, range.end));
      }
      for (const range of ts.getTrailingCommentRanges(source, pos) ?? []) {
        comments.set(range.pos, source.slice(range.pos, range.end));
      }
    };
    collect(start);
    const visit = (node: ts.Node) => {
      collect(node.pos);
      collect(node.end);
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    collect(sourceFile.endOfFileToken.pos);
    const ordered = [...comments].sort(([a], [b]) => a - b);
    const first = ordered[0];
    let expression: string | undefined;
    if (first && first[0] === start && /^\s*$/.test(source.slice(start, first[0]))) {
      expression = fromBody(commentBody(first[1]));
      if (expression === undefined && first[1].includes(TAG)) {
        problems.push("the leading comment must contain only the SPDX tag");
      }
    }
    for (const [position, text] of ordered) {
      if (position === first?.[0] && expression !== undefined) continue;
      if (text.includes(TAG)) problems.push("a second or misplaced SPDX tag in a comment");
    }
    const firstLine = source.slice(start).split("\n")[0] ?? "";
    if (expression === undefined && firstLine.includes(TAG)) {
      problems.push("the SPDX tag on the first line is not a comment");
    }
    return { expression, problems };
  }

  const lines = source.slice(start).split("\n");
  const firstLine = lines[0] ?? "";
  const syntax = commentSyntaxOf(fileName);
  let expression: string | undefined;
  for (const style of syntax) {
    const match = COMMENT_FORMS[style].exec(firstLine);
    if (match) {
      expression = fromBody(match[1]?.trim() ?? "");
      break;
    }
  }
  if (expression === undefined && firstLine.includes(TAG)) {
    problems.push("the first line must be a comment that contains only the SPDX tag");
  }
  lines.slice(1).forEach((line) => {
    if (line.includes(TAG)) problems.push("a second or misplaced SPDX tag");
  });
  return { expression, problems };
}
