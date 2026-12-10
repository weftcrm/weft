// SPDX-License-Identifier: AGPL-3.0-only

/** A parsed SPDX licence expression. */
export type SpdxNode =
  | { kind: "id"; id: string; exception?: string }
  | { kind: "and" | "or"; left: SpdxNode; right: SpdxNode };

const TOKEN = /\s*(\(|\)|[A-Za-z0-9.+:-]+)\s*/y;

function tokenize(expression: string): string[] {
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < expression.length) {
    const match = TOKEN.exec(expression);
    if (!match?.[1]) throw new Error(`invalid SPDX expression "${expression}"`);
    tokens.push(match[1]);
  }
  return tokens;
}

/** Parses an SPDX expression (ids, WITH, AND, OR, parentheses). Throws when it is not valid. */
export function parseSpdx(expression: string): SpdxNode {
  const tokens = tokenize(expression);
  let position = 0;
  const peek = () => tokens[position];
  const next = () => tokens[position++];

  function primary(): SpdxNode {
    const token = next();
    if (token === undefined) throw new Error(`incomplete SPDX expression "${expression}"`);
    if (token === "(") {
      const inner = orExpr();
      if (next() !== ")") throw new Error(`unbalanced parentheses in "${expression}"`);
      return inner;
    }
    if (token === ")" || /^(AND|OR|WITH)$/i.test(token)) {
      throw new Error(`unexpected "${token}" in SPDX expression "${expression}"`);
    }
    if (peek()?.toUpperCase() === "WITH") {
      next();
      const exception = next();
      if (!exception || /^(AND|OR|WITH|\(|\))$/i.test(exception)) {
        throw new Error(`missing exception after WITH in "${expression}"`);
      }
      return { kind: "id", id: token, exception };
    }
    return { kind: "id", id: token };
  }

  function andExpr(): SpdxNode {
    let left = primary();
    while (peek()?.toUpperCase() === "AND") {
      next();
      left = { kind: "and", left, right: primary() };
    }
    return left;
  }

  function orExpr(): SpdxNode {
    let left = andExpr();
    while (peek()?.toUpperCase() === "OR") {
      next();
      left = { kind: "or", left, right: andExpr() };
    }
    return left;
  }

  const tree = orExpr();
  if (position !== tokens.length) throw new Error(`trailing tokens in "${expression}"`);
  return tree;
}

/** True when the expression can be satisfied using only allowed ids and exceptions. */
export function isSatisfiedBy(
  node: SpdxNode,
  allowedIds: ReadonlySet<string>,
  allowedExceptions: ReadonlySet<string> = new Set(),
): boolean {
  switch (node.kind) {
    case "id":
      return (
        allowedIds.has(node.id) &&
        (node.exception === undefined || allowedExceptions.has(node.exception))
      );
    case "and":
      return (
        isSatisfiedBy(node.left, allowedIds, allowedExceptions) &&
        isSatisfiedBy(node.right, allowedIds, allowedExceptions)
      );
    case "or":
      return (
        isSatisfiedBy(node.left, allowedIds, allowedExceptions) ||
        isSatisfiedBy(node.right, allowedIds, allowedExceptions)
      );
  }
}
