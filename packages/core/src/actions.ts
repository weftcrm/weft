// SPDX-License-Identifier: AGPL-3.0-only
// Action definitions. Every action Weft can carry out is declared once, as an
// ActionDef with a stable id and a version ("core.system.installed@1"). The
// registry that runs them (audit.ts) checks every definition with
// checkDefinitions() below and keeps the handlers to itself; the package exports
// only the registry of the core (core-actions.ts), bound to its own definitions.
// An action that is not in that registry does not exist: it is denied.
//
// Every ActionDef says how it is undone (design §F.1):
//   { kind: "inverse", action: "<id>@<version>" }  another registered action puts it back;
//   { kind: "none", reason: "..." }                  it cannot be undone, and why.
// A definition without that declaration, or with any property the registry does
// not know, fails registration. The inverse is checked against the state and the
// grants of the moment it runs (S19).

import type pg from "pg";
import type { Credential } from "./credentials.ts";

/** A named component of Weft that acts by itself, such as the installer. */
export interface SystemActor {
  readonly kind: "system";
  /** The component, for example "installer": lowercase letters, digits and underscores. */
  readonly name: string;
}

/**
 * A person who acts in their own name (S10). What they may do comes from the
 * bundles of their roles, which the database checks on every call: the action
 * names the bundle it needs (ActionInfo.allow.grant).
 *
 * The database resolves the credential in each transaction. It rejects a
 * different person, including on follow-up actions. Keep the token secret.
 */
export interface PersonActor {
  readonly kind: "user";
  /** The person's id (weft_auth.users), a uuid. */
  readonly id: string;
  /** Secret presented to the database on each transaction. */
  readonly credential: Credential;
}

export type Actor = SystemActor | PersonActor;

/** What the action log stores as the actor's name: a component's name, or a person's id in lowercase. */
export function actorName(actor: Actor): string {
  return actor.kind === "user" ? String(actor.id).toLowerCase() : actor.name;
}

/** The operations a bundle grants. */
export const GRANT_OPERATIONS = ["read", "create", "update", "delete"] as const;
export type GrantOperation = (typeof GRANT_OPERATIONS)[number];

/** How far a bundle reaches: every row, the rows of the person's sites, or their own. */
export const GRANT_SCOPES = ["all", "site", "own"] as const;
export type GrantScope = (typeof GRANT_SCOPES)[number];

/**
 * The bundle an action needs from a person: one single bundle of the person's
 * roles must grant `operation` on the kind of the target, on every field of
 * `fields`, with a scope that covers the target (design §C.3, D19).
 */
export interface GrantNeed {
  /** The kind of data: the same as the action's target. */
  readonly resource: string;
  readonly operation: GrantOperation;
  /** The fields the action writes or reads: at least one. */
  readonly fields: readonly string[];
}

/** How the call reached Weft: the command line or the web app. */
export const VIAS = ["cli", "web", "mcp"] as const;
export type Via = (typeof VIAS)[number];

/** The record an action applies to. */
export interface Target {
  /** The kind of record, for example "company". */
  readonly kind: string;
  /** Its id. */
  readonly id: string;
}

export type UndoDeclaration =
  | { readonly kind: "inverse"; readonly action: string }
  | { readonly kind: "none"; readonly reason: string };

/** What a registered action is, without the code that carries it out. */
export interface ActionInfo {
  /** "<id>@<version>". */
  readonly ref: string;
  /** Stable id: dot-separated lowercase words, for example "core.system.installed". */
  readonly id: string;
  /** 1 to MAX_ACTION_VERSION. A change in meaning is a new version, registered next to the old one. */
  readonly version: number;
  /** The kind of record the action applies to, for example "company". */
  readonly target: string;
  /**
   * Who may run it. Deny by default: nobody may, except what is listed: the
   * system components by name, and people whose roles hold one bundle that
   * covers `grant` on the target.
   */
  readonly allow: { readonly system: readonly string[]; readonly grant?: GrantNeed };
  /** How the action is undone. Required. */
  readonly undo: UndoDeclaration;
  /** Declared when the action keeps a body with its fact: how many days (1 to 365) it lives. */
  readonly content?: { readonly keepDays: number };
}

/**
 * The data operations an action's handler may use, in the transaction of its call.
 * The registry owns that transaction and its company context. A handler sends no
 * SQL of its own: run() runs one of the statements its definition declares, by
 * name, with `values` bound to its parameters ($1, $2, ...), so an input is only
 * ever a value. Each declared statement is one data statement (see
 * isDataStatement), never transaction control, so a handler cannot commit, roll
 * back or save part of the work. run() refuses an undeclared name, and every
 * statement once the handler has returned; a refused statement fails the call.
 */
export interface ActionData {
  run<Row extends pg.QueryResultRow = pg.QueryResultRow>(
    statement: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<Row>>;
}

/** What the handler receives. */
export interface ActionCall<Input = unknown> {
  /** The id of the call, fixed before the effect runs. The fact uses the same id. */
  readonly callId: string;
  readonly actor: Actor;
  readonly via: Via;
  readonly target: Target;
  readonly input: Input;
}

/**
 * Another registered action the registry runs in the same transaction, on its
 * own attempt, before the call's fact is written. A follow that fails rolls
 * the call back with it.
 */
export interface ActionFollow {
  /** "<id>@<version>" of a registered action. */
  readonly action: string;
  readonly target: Target;
  readonly input?: unknown;
}

/** What the handler returns: the result for the caller, and the body to keep with the fact, if any. */
export interface ActionOutcome<Output = unknown> {
  readonly output?: Output;
  /** Kept in audit_content; allowed only when the definition declares `content`. JSON. */
  readonly content?: unknown;
  /**
   * Actions to run in this same transaction before the call is finished.
   * Each one opens its own attempt. Nested follows stop at three levels.
   * Core only. A plugin action cannot return a follow; opening that to
   * plugins is a later decision.
   */
  readonly follow?: readonly ActionFollow[];
  /**
   * Everything is already as the call asks. A statement of the handler removed the
   * attempt, so the call ends with no fact. Not for a follow, and nothing else may change.
   */
  readonly unchanged?: true;
}

/** An action as its module declares it: what it is, and the handler that carries it out. */
export interface ActionDef<Input = unknown, Output = unknown> extends Omit<ActionInfo, "ref"> {
  /**
   * The statements the handler may run, by name (lowercase letters, digits and
   * underscores): each one data statement, with $1, $2, ... for its values.
   */
  readonly statements?: Readonly<Record<string, string>>;
  /**
   * The effect, inside the transaction that also writes the fact. When it throws,
   * none of its writes is kept and the call's fact says it failed.
   */
  run(data: ActionData, call: ActionCall<Input>): Promise<ActionOutcome<Output>>;
}

/** Definitions refused by the registry. The problems name the actions, never inputs. */
export class ActionRegistrationError extends Error {
  readonly problems: readonly string[];

  constructor(problems: string[]) {
    super(`refused the action definitions: ${problems.join("; ")}`);
    this.name = "ActionRegistrationError";
    this.problems = problems;
  }
}

export const ACTION_ID = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
export const TARGET_KIND = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
export const SYSTEM_NAME = /^[a-z][a-z0-9_]{0,62}$/;
/** The name of a resource or of one of its fields (weft_meta.resource_fields). */
export const GRANT_NAME = /^[a-z][a-z0-9_]{0,59}$/;
/** Longest id and target kind the action log stores. */
export const MAX_NAME_LENGTH = 120;
/** Longest life of a body: 365 days is never more than the 12 months a fact is kept. */
export const MAX_KEEP_DAYS = 365;
/**
 * Highest action version: the largest PostgreSQL integer, the type of the
 * version columns of the action log. Registration, parseActionRef() and the
 * checks of migration 0004 all stop here.
 */
export const MAX_ACTION_VERSION = 2_147_483_647;

// At most 10 digits, the length of MAX_ACTION_VERSION, before the value is compared.
const REF = /^([^@]+)@([1-9][0-9]{0,9})$/;

function isVersion(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_ACTION_VERSION
  );
}

/** Splits "<id>@<version>", or returns undefined when it is not one. */
export function parseActionRef(ref: unknown): { id: string; version: number } | undefined {
  if (typeof ref !== "string") return undefined;
  const match = REF.exec(ref);
  if (!match?.[1] || !match[2]) return undefined;
  const id = match[1];
  const version = Number(match[2]);
  if (!ACTION_ID.test(id) || id.length > MAX_NAME_LENGTH || !isVersion(version)) return undefined;
  return { id, version };
}

export function actionRef(def: Pick<ActionInfo, "id" | "version">): string {
  return `${def.id}@${def.version}`;
}

/** The statements a handler may run: data statements, and nothing that controls the transaction. */
export const DATA_STATEMENTS = Object.freeze([
  "select",
  "insert",
  "update",
  "delete",
  "merge",
  "values",
  "with",
] as const);

/** The first word of `text` after PostgreSQL whitespace and comments, in lowercase; "" when there is none. */
function firstWord(text: string): string {
  let at = 0;
  for (;;) {
    while (at < text.length && " \t\n\r\f\v".includes(text.charAt(at))) at++;
    if (text.startsWith("--", at)) {
      // A line comment ends at a line feed or a carriage return.
      const rest = text.slice(at).search(/[\n\r]/);
      if (rest === -1) return "";
      at += rest + 1;
    } else if (text.startsWith("/*", at)) {
      // Block comments nest.
      let depth = 0;
      do {
        if (text.startsWith("/*", at)) {
          depth++;
          at += 2;
        } else if (text.startsWith("*/", at)) {
          depth--;
          at += 2;
        } else if (at >= text.length) {
          return "";
        } else {
          at++;
        }
      } while (depth > 0);
    } else {
      break;
    }
  }
  return (/^[A-Za-z_]+/.exec(text.slice(at))?.[0] ?? "").toLowerCase();
}

/**
 * Whether `text` starts as a data statement. The registry runs a statement with
 * the extended protocol, which refuses more than one, so a data statement can
 * never be followed by a COMMIT.
 */
export function isDataStatement(text: unknown): boolean {
  return (
    typeof text === "string" && (DATA_STATEMENTS as readonly string[]).includes(firstWord(text))
  );
}

const STATEMENT_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/** A definition the registry accepted: a frozen description, its statements and its handler. */
export interface CheckedAction {
  readonly info: ActionInfo;
  readonly statements: ReadonlyMap<string, string>;
  readonly run: ActionDef["run"];
}

const KNOWN = new Set(["id", "version", "target", "allow", "undo", "content", "statements", "run"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBlank(value: unknown): boolean {
  return typeof value !== "string" || value.trim() === "";
}

/** Own keys of `value` that are not in `known`, symbols included. */
function unknownKeys(value: object, known: readonly string[]): string[] {
  return Reflect.ownKeys(value)
    .filter((key) => typeof key !== "string" || !known.includes(key))
    .map((key) => String(key));
}

/**
 * Reads every property of a definition once into a plain frozen copy, so a getter
 * or a later change to the object cannot alter what the registry checked, and
 * returns the problems of the copy. Inverse references are checked as a set.
 */
function snapshot(def: unknown, label: string): { checked?: CheckedAction; problems: string[] } {
  if (!isRecord(def)) return { problems: [`${label} is not an object`] };
  const problems = unknownKeys(def, [...KNOWN]).map(
    (key) => `${label} has an unknown property ${key}`,
  );
  const { id, version, target, allow, undo, content, statements, run } = def;

  if (typeof id !== "string" || !ACTION_ID.test(id) || id.length > MAX_NAME_LENGTH) {
    problems.push(
      `${label} needs an id of dot-separated lowercase words, such as "core.thing.done"`,
    );
  }
  if (!isVersion(version)) {
    problems.push(
      `${label} needs a version that is a whole number from 1 to ${MAX_ACTION_VERSION}`,
    );
  }
  if (typeof target !== "string" || !TARGET_KIND.test(target) || target.length > MAX_NAME_LENGTH) {
    problems.push(`${label} needs the kind of record it applies to, such as "company"`);
  }

  let system: string[] = [];
  let grant: GrantNeed | undefined;
  const allowed = isRecord(allow) ? allow.system : undefined;
  if (!isRecord(allow) || !Array.isArray(allowed)) {
    problems.push(`${label} must say who may run it: allow: { system: [...] }`);
  } else {
    for (const key of unknownKeys(allow, ["system", "grant"])) {
      problems.push(`${label} allows an unknown kind of actor ${key}`);
    }
    system = Array.from(allowed as unknown[], (name) => name as string);
    if (system.some((name) => typeof name !== "string" || !SYSTEM_NAME.test(name))) {
      problems.push(`${label} allows a system component with an invalid name`);
    }
    if (allow.grant !== undefined) {
      const need = allow.grant;
      const fields = isRecord(need) ? need.fields : undefined;
      const names = Array.isArray(fields) ? Array.from(fields as unknown[], (f) => f) : [];
      if (
        !isRecord(need) ||
        unknownKeys(need, ["resource", "operation", "fields"]).length > 0 ||
        typeof need.resource !== "string" ||
        !GRANT_NAME.test(need.resource) ||
        !(GRANT_OPERATIONS as readonly unknown[]).includes(need.operation) ||
        !Array.isArray(fields) ||
        names.length === 0 ||
        names.some((f) => typeof f !== "string" || !GRANT_NAME.test(f)) ||
        new Set(names).size !== names.length
      ) {
        problems.push(
          `${label} names the bundle people need as { resource, operation, fields: [...] }: a resource, one of ${GRANT_OPERATIONS.join(", ")}, and one or more fields, each once`,
        );
      } else if (need.resource !== target) {
        problems.push(`${label} needs a bundle on "${need.resource}", which is not its target`);
      } else {
        grant = Object.freeze({
          resource: need.resource,
          operation: need.operation as GrantOperation,
          fields: Object.freeze(names as string[]),
        });
      }
    }
  }

  let undone: UndoDeclaration | undefined;
  if (undo === undefined) {
    problems.push(
      `${label} declares no undo: every action says how it is undone, { kind: "inverse", action: "<id>@<version>" } or { kind: "none", reason: "..." }`,
    );
  } else if (!isRecord(undo)) {
    problems.push(`${label} has an undo declaration that is not an object`);
  } else {
    const { kind, action, reason } = undo;
    if (kind === "inverse") {
      if (unknownKeys(undo, ["kind", "action"]).length > 0) {
        problems.push(`${label} has an inverse undo with properties other than kind and action`);
      }
      if (parseActionRef(action) === undefined) {
        problems.push(`${label} names its inverse action as "<id>@<version>"`);
      } else {
        undone = { kind, action: action as string };
      }
    } else if (kind === "none") {
      if (unknownKeys(undo, ["kind", "reason"]).length > 0) {
        problems.push(`${label} has a "none" undo with properties other than kind and reason`);
      }
      if (isBlank(reason)) problems.push(`${label} cannot be undone but gives no reason`);
      else undone = { kind, reason: reason as string };
    } else {
      problems.push(`${label} has an undo of unknown kind: use "inverse" or "none"`);
    }
  }

  let kept: { keepDays: number } | undefined;
  if (content !== undefined) {
    const keepDays = isRecord(content) ? content.keepDays : undefined;
    if (
      !isRecord(content) ||
      unknownKeys(content, ["keepDays"]).length > 0 ||
      typeof keepDays !== "number" ||
      !Number.isSafeInteger(keepDays) ||
      keepDays < 1 ||
      keepDays > MAX_KEEP_DAYS
    ) {
      problems.push(`${label} keeps content for a whole number of days from 1 to ${MAX_KEEP_DAYS}`);
    } else {
      kept = Object.freeze({ keepDays });
    }
  }
  const declared = new Map<string, string>();
  if (statements !== undefined) {
    if (!isRecord(statements)) {
      problems.push(`${label} declares its statements as { name: "select ..." }`);
    } else {
      for (const key of Reflect.ownKeys(statements)) {
        const name = String(key);
        const text = typeof key === "string" ? statements[key] : undefined;
        if (typeof key !== "string" || !STATEMENT_NAME.test(key)) {
          problems.push(`${label} declares a statement with an invalid name ${name}`);
        } else if (!isDataStatement(text)) {
          problems.push(
            `${label} declares a statement ${name} that is not a data statement (${DATA_STATEMENTS.join(", ")})`,
          );
        } else {
          declared.set(name, text as string);
        }
      }
    }
  }
  if (typeof run !== "function") problems.push(`${label} has no run function`);

  if (problems.length > 0 || undone === undefined) return { problems };
  const info: ActionInfo = Object.freeze({
    ref: actionRef({ id: id as string, version: version as number }),
    id: id as string,
    version: version as number,
    target: target as string,
    allow: Object.freeze({
      system: Object.freeze(system),
      ...(grant === undefined ? {} : { grant }),
    }),
    undo: Object.freeze(undone),
    ...(kept === undefined ? {} : { content: kept }),
  });
  return {
    problems,
    checked: Object.freeze({ info, statements: declared, run: run as ActionDef["run"] }),
  };
}

/**
 * Checks `definitions` as a set and returns them by "<id>@<version>", or throws
 * ActionRegistrationError with every problem found: a definition that is
 * malformed or declares no undo, two definitions with the same id and version,
 * or an inverse that is not in the set. Only the registry (audit.ts) calls it;
 * the package does not export it.
 */
export function checkDefinitions(
  definitions: readonly ActionDef[],
): ReadonlyMap<string, CheckedAction> {
  const problems: string[] = [];
  const byRef = new Map<string, CheckedAction>();
  Array.from(definitions, (def) => def).forEach((def, index) => {
    const id = isRecord(def) ? def.id : undefined;
    const label = `action ${typeof id === "string" ? `"${id}"` : `#${index + 1}`}`;
    const { checked, problems: found } = snapshot(def, label);
    problems.push(...found);
    if (checked === undefined) return;
    if (byRef.has(checked.info.ref)) problems.push(`${checked.info.ref} is registered twice`);
    else byRef.set(checked.info.ref, checked);
  });
  for (const [ref, { info }] of byRef) {
    if (info.undo.kind === "inverse" && !byRef.has(info.undo.action)) {
      problems.push(`${ref} names the inverse ${info.undo.action}, which is not registered`);
    }
  }
  if (problems.length > 0) throw new ActionRegistrationError(problems);
  return byRef;
}
