// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import "./flow.css";
import {
  activeFields,
  blockSides,
  type Decisions,
  type FlowBlock,
  type FlowOption,
  type FlowState,
  type FlowValues,
  fieldPersons,
  invalidField,
  printedParts,
  shownValues,
  usesStructure,
  type ViewContent,
  visibleBlocks,
} from "@weft/plugin-ui";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { BlockView, type BlockViewerContext } from "../../ui/blocks";

type Phase = "open" | "calculate" | "confirm" | "internal" | "print" | "check";
type Reply = State & { status: ErrorKey | "ok"; field?: string };
type Listing = { query: string; page: number; items?: FlowOption[]; more: boolean };
type State = FlowState;
type ErrorKey =
  | "plugin_disabled"
  | "plugin_invalid"
  | "plugin_updated"
  | "permission_lost"
  | "consent_missing"
  | "version_changed"
  | "invalid"
  | "too_many_records"
  | "invalid_output"
  | "source_unavailable"
  | "unavailable";
interface Props {
  pluginId: string;
  content: ViewContent;
  generation: string | undefined;
  target: Record<string, unknown>;
  locale: Locale;
  viewerContext?: BlockViewerContext;
}

export function FlowDialog(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="button button--secondary" onClick={() => setOpen(true)}>
        {props.content.title[props.locale]}
      </button>
      {open && (props.content.flow || props.target.slot === "archive")
        ? createPortal(
            <Editor
              {...props}
              flow={props.content.flow ?? { blocks: [] }}
              close={() => setOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function Editor({
  pluginId,
  generation,
  content,
  flow,
  target,
  locale,
  viewerContext,
  close,
}: Props & { flow: Omit<NonNullable<ViewContent["flow"]>, "calculate">; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const key = useRef("");
  const uncertain = useRef(false);
  const lock = useRef(false);
  // A refusal or another choice makes the requests already sent old: their answers, late or
  // failed, never write into the page.
  const era = useRef(0);
  // The last request of proposals that has no answer yet.
  const proposing = useRef<object>(undefined);
  const title = useId();
  const t = translator(locale);
  const label = (k: string) =>
    Object.hasOwn(content.messages[locale], k) ? (content.messages[locale][k] ?? k) : k;
  const [state, setState] = useState<State>();
  const [error, setError] = useState<ErrorKey>();
  const [missing, setMissing] = useState<FlowState["recipients"]>();
  const recipients = state ? state.recipients : missing;
  const [chosen, setChosen] = useState<{ list: string; id: string }>();
  const list = JSON.stringify(recipients ?? []);
  const recipient =
    (chosen?.list === list && recipients?.find((r) => r.id === chosen.id)) || recipients?.[0];
  const [pending, setPending] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [compare, setCompare] = useState(false);
  const [values, setValues] = useState<FlowValues>({});
  const [decisions, setDecisions] = useState<Decisions>({});
  const [step, setStep] = useState(0);
  const [printing, setPrinting] = useState<"internal" | "print">();
  const [sheet, setSheet] = useState<string>();
  const [signed, setSigned] = useState(false);
  const [approved, setApproved] = useState(false);
  const [bad, setBad] = useState("");
  // Proposals are shown beside their field and only become answers when accepted.
  const [proposals, setProposals] = useState<FlowValues>({});
  const [origins, setOrigins] = useState<Record<string, "proposed">>({});
  const [lists, setLists] = useState<Record<string, Listing>>({});
  const [names, setNames] = useState<Record<string, string>>({});
  const manual = state?.mode === "manual";
  const structured = usesStructure(flow);
  // The server decides what is shown and saved; the browser repeats it only to draw.
  const owners = fieldPersons(flow);
  // Fields whose answer is a sheet or a record that the page reads from elsewhere.
  const sources = new Set(
    flow.blocks.flatMap((b) => (b.component === "sheet" || b.component === "pick" ? [b.name] : [])),
  );
  const choices = new Set(
    flow.blocks.flatMap((b) =>
      ["sheet", "pick", "person", "choice"].includes(b.component) ? [b.name] : [],
    ),
  );
  const closed = new Set<string>();
  if (state?.people)
    for (const b of flow.blocks) {
      if (!b.protected || !b.name) continue;
      // A side whose person is not chosen has no owner: never the subject's consent.
      const person = owners.get(b.name);
      const who = person ? values[person] : undefined;
      const consent = !person
        ? state.consent
        : typeof who === "string"
          ? state.people[who]?.consent
          : undefined;
      if (consent !== "yes") closed.add(b.name);
    }
  const blocks = visibleBlocks(
    { blocks: flow.blocks.filter((b) => !manual || (!b.protected && b.component !== "model")) },
    values,
  );
  const fields = activeFields(flow, manual, values, closed);
  const answers = structured ? shownValues(flow, manual, values, closed) : values;
  const pages = blocks.flatMap((b, i) => (b.component === "step" ? [i] : []));
  const results = step === pages.length;
  const controls = blocks.slice((pages[step] ?? 0) + 1, pages[step + 1]);
  const saved = state?.saved;
  const output = signed ? saved?.output : state?.output;
  const canEdit = state?.editable || target.slot === "app.menu";
  const stop = () => {
    if (!pending && (!dirty || window.confirm(t("plugins.flow.discard")))) close();
  };
  function change() {
    key.current = "";
    setApproved(false);
    setDirty(true);
    setBad("");
    if (error !== "version_changed") setError(undefined);
  }
  function update(name: string, v: FlowValues[string], proposed = false) {
    change();
    // Typed text is not a choice: no request reads the text of its own step.
    if (choices.has(name)) era.current++;
    // Another person: the sheets chosen for the previous one, and their pages, go.
    const stale = flow.blocks.flatMap((b) =>
      b.component === "sheet" && b.name && values[name] !== v && owners.get(b.name) === name
        ? [b.name]
        : [],
    );
    const next = { ...values, [name]: v };
    for (const k of stale) delete next[k];
    setValues(next);
    if (stale.length)
      setLists((all) =>
        Object.fromEntries(Object.entries(all).filter(([k]) => !stale.includes(k))),
      );
    setDecisions({});
    const { [name]: _, ...rest } = origins;
    setOrigins(proposed ? { ...rest, [name]: "proposed" } : rest);
    // Proposals still on their way are asked again. A chosen sheet or record asks by itself.
    if (choices.has(name) && !sources.has(name) && proposing.current)
      void propose(step, structured ? shownValues(flow, manual, next, closed) : next);
  }
  // What came from a chosen sheet or record leaves the page with the right to read it.
  // Answers that the person typed stay.
  function forget() {
    key.current = "";
    proposing.current = undefined;
    setValues((all) =>
      Object.fromEntries(Object.entries(all).filter(([k]) => !sources.has(k) && !origins[k])),
    );
    setOrigins({});
    setProposals({});
    setLists({});
    setNames({});
    setDecisions({});
    setApproved(false);
    setStep(0);
    setState((now) => {
      if (!now) return now;
      const { output: _, sources: __, picked: ___, basis: ____, ...rest } = now;
      return rest;
    });
  }
  // One page of choices, or the proposals of one step, without touching the draft.
  async function ask(phase: "list" | "propose", extra: object): Promise<Reply | undefined> {
    const sent = era.current;
    try {
      const response = await fetch("/plugins/" + encodeURIComponent(pluginId) + "/flow", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify({
          generation,
          target: { ...target, sheet: sheet || target.sheet },
          phase,
          mode: state?.mode,
          stamp: state?.stamp,
          values: answers,
          ...extra,
        }),
      });
      const next = (await response.json()) as Reply;
      if (!ref.current || sent !== era.current) return;
      if (next.status === "ok") return next;
      if (next.status === "invalid" && next.field) invalid(next.field);
      else {
        era.current++;
        setError(next.status);
      }
    } catch {
      if (sent === era.current) setError("unavailable");
    }
  }
  async function browse(name: string, query: string, page: number) {
    setLists({ ...lists, [name]: { query, page, more: false, ...lists[name] } });
    const next = await ask("list", { list: { field: name, query, page } });
    if (next?.options) {
      const found = next.options;
      setLists((all) => ({
        ...all,
        [name]: { query, page, items: found.items, more: found.more },
      }));
    }
  }
  async function propose(page: number, current = answers) {
    const begin = pages[page];
    const at = flow.blocks
      .filter((b) => b.component === "step")
      .indexOf(blocks[begin ?? -1] ?? ({} as FlowBlock));
    const own = blocks.slice((begin ?? 0) + 1, pages[page + 1]);
    if (at < 0 || !own.some((b) => b.prefill || (flow.propose && b.name))) return;
    const request = {};
    proposing.current = request;
    const next = await ask("propose", { step: at, values: current });
    if (proposing.current !== request) return;
    proposing.current = undefined;
    if (next?.proposals) setProposals(next.proposals);
  }
  function invalid(name: string) {
    setBad(name);
    setError("invalid");
    // A list not searched yet has no options: its search field takes the focus.
    requestAnimationFrame(() =>
      (
        ref.current?.querySelector<HTMLElement>('[name="' + CSS.escape(name) + '"]') ??
        ref.current?.querySelector<HTMLElement>("#" + CSS.escape(title + name + "-search"))
      )?.focus(),
    );
  }
  async function call(phase: Phase, selected = sheet, keep = false) {
    if (lock.current) return;
    lock.current = true;
    // Resolve a lost response using the original receipt before comparing versions.
    if (uncertain.current) phase = "confirm";
    const check = phase === "check";
    if (!check) {
      setPending(true);
      setError(undefined);
    }
    if (phase === "confirm" && !key.current) key.current = crypto.randomUUID();
    uncertain.current = phase === "confirm";
    let renewing = false;
    const sent = era.current;
    // A receipt is always read, and an opened page is authorized again as a whole.
    const old = () => phase !== "confirm" && phase !== "open" && sent !== era.current;
    try {
      const send = async (phase: Phase) => {
        const response = await fetch("/plugins/" + encodeURIComponent(pluginId) + "/flow", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          body: JSON.stringify({
            generation,
            target: { ...target, sheet: selected || target.sheet },
            phase,
            ...(phase !== "open" && { mode: state?.mode, stamp: state?.stamp }),
            // A check reads again the consent of the people chosen now and the access to
            // the chosen sheets and records. A signed sheet keeps its own copy of those.
            ...(phase === "check" &&
              structured && {
                values: signed
                  ? Object.fromEntries(Object.entries(answers).filter(([k]) => !sources.has(k)))
                  : answers,
              }),
            ...((phase === "confirm" || phase === "calculate") && {
              values: answers,
              decisions: phase === "confirm" ? decisions : {},
            }),
            ...(phase === "confirm" && { request: key.current }),
            // The version of the chosen people, sheets and records this page last read.
            ...(phase === "confirm" &&
              structured && {
                basis: state?.basis,
                origins: Object.fromEntries(
                  Object.keys(origins)
                    .filter((k) => k in answers)
                    .map((k) => [k, "proposed"]),
                ),
              }),
          }),
        });
        return (await response.json()) as Reply;
      };
      let next = await send(phase);
      if (!ref.current || old()) return;
      // Never replay a calculation across consent boundaries. Open a freshly
      // authorized view and carry only an unsigned, unprotected manual draft.
      if (state && next.status === "consent_missing" && phase !== "open") {
        renewing = true;
        era.current++;
        uncertain.current = false;
        setPending(true);
        if (!manual) {
          setState(undefined);
          setValues({});
          setDecisions({});
          setDirty(false);
        }
        next = await send("open");
        if (!ref.current) return;
        if (next.status === "ok") {
          setError(undefined);
          setMissing(undefined);
          setState(next);
          setApproved(false);
          key.current = "";
          setDecisions({});
          const resume = manual && dirty && next.mode === "live" && next.editable;
          setCompare(Boolean(resume && next.saved));
          setSigned(!resume && Boolean(next.saved));
          if (resume) {
            setStep(Math.min(step, Math.max(0, pages.length - 1)));
          } else {
            setValues(next.saved?.values ?? {});
            setDirty(false);
            setStep(next.saved ? pages.length : 0);
          }
          return;
        }
      }
      if (next.status !== "unavailable") uncertain.current = false;
      if (next.status !== "ok") {
        setMissing(next.status === "consent_missing" ? next.recipients : undefined);
        if (next.status === "invalid" && next.field) {
          invalid(next.field);
          return;
        }
        if (
          [
            "permission_lost",
            "consent_missing",
            "plugin_invalid",
            "plugin_disabled",
            "plugin_updated",
          ].includes(next.status)
        ) {
          setState(undefined);
          setValues({});
          setDecisions({});
          setDirty(false);
          setCompare(false);
        }
        if (next.status !== "unavailable") era.current++;
        if (next.status === "source_unavailable") forget();
        if (!check || next.status !== "unavailable") setError(next.status);
        return;
      }
      if (check) {
        if (
          state &&
          (next.consent !== state.consent ||
            JSON.stringify(next.recipients ?? []) !== list ||
            JSON.stringify(next.people ?? null) !== JSON.stringify(state.people ?? null))
        )
          setState({
            ...state,
            consent: next.consent ?? null,
            recipients: next.recipients ?? [],
            ...(next.people && { people: next.people }),
          });
        return;
      }
      if (phase === "internal" || phase === "print") {
        flushSync(() => {
          setPrinting(phase);
        });
        window.addEventListener("afterprint", () => setPrinting(undefined), { once: true });
        window.print();
        return;
      }
      if (keep && next.mode !== state?.mode) {
        setState(undefined);
        setValues({});
        setDecisions({});
        setDirty(false);
        setError("consent_missing");
        return;
      }
      setMissing(undefined);
      setState(next);
      if (phase === "open") {
        setSheet(selected);
        setCompare(keep);
        if (!keep) {
          era.current++;
          setValues(next.saved?.values ?? {});
          setOrigins({});
          setProposals({});
          setDecisions({});
          setDirty(false);
          setSigned(Boolean(next.saved));
          setStep(next.saved ? pages.length : 0);
        }
      } else {
        setSigned(phase === "confirm");
        setStep(pages.length);
        if (phase === "confirm") {
          setDirty(false);
          setValues(next.saved?.values ?? {});
        }
      }
      requestAnimationFrame(() => heading.current?.focus());
    } catch {
      if ((!check && !old()) || renewing) setError("unavailable");
    } finally {
      lock.current = false;
      if (!check || renewing) setPending(false);
    }
  }

  const openDialog = useEffectEvent(() => void call("open"));
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    openDialog();
    return () => dialog?.close();
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (!state && !recipient) return;
    const recheck = () => {
      if (document.visibilityState === "visible") void call(state ? "check" : "open");
    };
    const wake =
      flow.purpose && typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("weft.consent.changed")
        : undefined;
    if (wake) wake.onmessage = recheck;
    window.addEventListener("focus", recheck);
    const timer = setInterval(recheck, flow.purpose && recipient ? 3000 : 15000);
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("online", recheck);
    window.addEventListener("pageshow", recheck);
    return () => {
      wake?.close();
      window.removeEventListener("focus", recheck);
      clearInterval(timer);
      window.removeEventListener("online", recheck);
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("pageshow", recheck);
    };
  });

  function advance() {
    const problem = controls.find((b) => b.name && invalidField(b, values[b.name]));
    if (problem?.name) {
      invalid(problem.name);
      return;
    }
    if (step + 1 < pages.length) {
      setStep(step + 1);
      setError(undefined);
      setProposals({});
      void propose(step + 1);
      requestAnimationFrame(() => heading.current?.focus());
    } else void call("calculate");
  }
  function show(b: FlowBlock, v: FlowValues[string] | undefined, translate: typeof label) {
    const name = String(b.name);
    if (b.component === "sheet") {
      const read = (signed ? saved?.sources : state?.sources)?.[name];
      return read ? t("plugins.flow.signed", { number: read.number }) : (names[String(v)] ?? "");
    }
    if (b.component === "pick")
      return (
        (signed ? saved?.picked : state?.picked)?.[name]?.label ??
        names[String(v)] ??
        String(v ?? "")
      );
    if (b.component === "person") return state?.people?.[String(v)]?.name ?? names[String(v)] ?? "";
    if (b.component === "choice")
      return (Array.isArray(v) ? v : [v]).map((x) => translate(String(x ?? ""))).join(", ");
    return String(v ?? "") + (b.unit ? " " + translate(b.unit) : "");
  }
  function render(b: FlowBlock) {
    const name = b.name ?? "";
    const v = values[name];
    if (b.component === "model") {
      const i = content.blocks.findIndex((m) => m.component === "model" && m.label === b.label);
      const model = content.blocks[i];
      return model ? (
        <BlockView block={model} blockIndex={i} t={label} viewerContext={viewerContext} />
      ) : null;
    }
    if (!name) return null;
    if (closed.has(name))
      return (
        <p className="flow-closed">
          {label(b.label)}: {t("plugins.flow.closed")}
        </p>
      );
    const offered = proposals[name];
    const proposal =
      offered !== undefined && !(b.component === "sheet" || b.component === "pick") ? (
        JSON.stringify(offered) === JSON.stringify(v) && origins[name] ? (
          <p className="flow-proposal">{t("plugins.flow.fromProposal")}</p>
        ) : (
          <p className="flow-proposal">
            {t("plugins.flow.proposed", { value: show(b, offered, label) })}{" "}
            <button
              type="button"
              className="button button--secondary"
              onClick={() => update(name, offered, true)}
            >
              {t("plugins.flow.accept")}
            </button>
          </p>
        )
      ) : null;
    if (b.component === "sheet" || b.component === "person" || b.component === "pick") {
      const listing = lists[name] ?? { query: "", page: 0, more: false };
      const text = label(b.label) + (b.required ? " *" : "");
      return (
        <fieldset className="flow-choose" aria-invalid={bad === name}>
          <legend>{text}</legend>
          {typeof v === "string" && v && (
            <p role="status">{t("plugins.flow.chosen", { value: show(b, v, label) })}</p>
          )}
          <div className="flow-search">
            <label className="field" htmlFor={title + name + "-search"}>
              {t("plugins.flow.search")}
              <input
                id={title + name + "-search"}
                type="search"
                maxLength={64}
                value={listing.query}
                onChange={(e) =>
                  setLists({ ...lists, [name]: { ...listing, query: e.target.value } })
                }
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  void browse(name, listing.query, 0);
                }}
              />
            </label>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => void browse(name, listing.query, 0)}
            >
              {t("plugins.flow.find")}
            </button>
          </div>
          {listing.items &&
            (listing.items.length ? (
              <ul className="flow-options">
                {listing.items.map((o) => (
                  <li key={o.id}>
                    <label>
                      <input
                        type="radio"
                        name={name}
                        checked={v === o.id}
                        onChange={() => {
                          const caption =
                            b.component === "sheet"
                              ? t("plugins.flow.signed", { number: o.number ?? o.label }) +
                                (o.at ? " · " + new Date(o.at).toLocaleDateString(locale) : "")
                              : o.label;
                          setNames({ ...names, [o.id]: caption });
                          const next = { ...values, [name]: o.id };
                          update(name, o.id);
                          if (b.component !== "person")
                            void propose(
                              step,
                              structured ? shownValues(flow, manual, next, closed) : next,
                            );
                        }}
                      />
                      {b.component === "sheet"
                        ? t("plugins.flow.signed", { number: o.number ?? o.label }) +
                          (o.at ? " · " + new Date(o.at).toLocaleDateString(locale) : "")
                        : o.label}
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status">{t("plugins.flow.none")}</p>
            ))}
          {listing.items && (listing.page > 0 || listing.more) && (
            <nav className="flow-pages" aria-label={label(b.label)}>
              {listing.page > 0 && (
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => void browse(name, listing.query, listing.page - 1)}
                >
                  {t("plugins.flow.previous")}
                </button>
              )}
              <span role="status">{t("plugins.flow.page", { page: listing.page + 1 })}</span>
              {listing.more && (
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => void browse(name, listing.query, listing.page + 1)}
                >
                  {t("plugins.flow.more")}
                </button>
              )}
            </nav>
          )}
        </fieldset>
      );
    }
    const props = {
      id: title + name,
      name,
      required: b.required,
      "aria-invalid": bad === name,
      "aria-describedby": bad === name ? title + "-error" : undefined,
    };
    const text =
      label(b.label) + (b.unit ? " (" + label(b.unit) + ")" : "") + (b.required ? " *" : "");
    if (b.multiple)
      return (
        <fieldset className="flow-options">
          {proposal}
          <legend>{text}</legend>
          {b.options?.map((o) => (
            <label key={o}>
              <input
                type="checkbox"
                name={name}
                checked={Array.isArray(v) && v.includes(o)}
                onChange={(event) => {
                  const selected = Array.isArray(v) ? v : [];
                  update(
                    name,
                    event.target.checked ? [...selected, o] : selected.filter((a) => a !== o),
                  );
                }}
              />
              {label(o)}
            </label>
          ))}
        </fieldset>
      );
    return (
      <>
        {proposal}
        <label className="field" htmlFor={title + name}>
          {text}
          {b.component === "choice" ? (
            <select {...props} value={v ?? ""} onChange={(e) => update(name, e.target.value)}>
              <option value="">{t("plugins.flow.choose")}</option>
              {b.options?.map((o) => (
                <option key={o} value={o}>
                  {label(o)}
                </option>
              ))}
            </select>
          ) : b.component === "note" ? (
            <textarea
              {...props}
              rows={3}
              maxLength={b.maxLength}
              value={v ?? ""}
              onChange={(e) => update(name, e.target.value)}
            />
          ) : (
            <input
              {...props}
              type={b.component === "number" ? "number" : "text"}
              inputMode={b.component === "number" ? "decimal" : undefined}
              value={v ?? ""}
              min={b.min}
              max={b.max}
              step={b.step}
              maxLength={b.maxLength}
              onChange={(e) =>
                update(
                  name,
                  b.component === "number" && e.target.value !== ""
                    ? e.target.valueAsNumber
                    : e.target.value,
                )
              }
            />
          )}
        </label>
      </>
    );
  }
  const template = signed ? saved?.template : undefined;
  // A signed sheet shows and prints only the parts its own answers showed.
  const frozen = template ? visibleBlocks(template, saved?.values ?? {}) : blocks;
  const translate = (k: string) => template?.messages[locale][k] ?? label(k);
  function display(data: FlowValues, review?: Decisions, side?: string) {
    return (
      <SheetList
        blocks={frozen}
        data={data}
        review={review}
        side={side}
        revoked={state?.mode === "revoked"}
        gone={(name) =>
          !signed
            ? undefined
            : saved?.removed?.includes(name)
              ? t("plugins.flow.removed")
              : saved?.closed?.includes(name)
                ? t("plugins.flow.closedValue")
                : undefined
        }
        translate={translate}
        show={(b, v) => show(b, v, translate)}
      />
    );
  }
  const reviews = fields.filter((b) => b.review && b.name && String(values[b.name] ?? "").trim());
  const groups: { heading?: FlowBlock; items: FlowBlock[] }[] = [{ items: [] }];
  for (const b of controls)
    if (b.side) groups.push({ heading: b, items: [] });
    else groups.at(-1)?.items.push(b);
  const preview = frozen.find((b) => b.component === "preview");
  const stamp = saved ? (
    <p className="flow-stamp">
      {t("plugins.flow.signed", { number: saved.number })} ·{" "}
      {new Date(saved.at).toLocaleString(locale)}
      {printing !== "print" && <> · {saved.author}</>}
    </p>
  ) : null;
  return (
    <dialog
      ref={ref}
      aria-labelledby={title}
      className="flow"
      data-print={printing}
      onCancel={(e) => {
        e.preventDefault();
        stop();
      }}
    >
      <header>
        <h2 id={title} ref={heading} tabIndex={-1}>
          {template?.title[locale] ?? content.title[locale]}
        </h2>
        <button
          className="button button--secondary"
          type="button"
          onClick={stop}
          disabled={pending}
        >
          {t("plugins.flow.close")}
        </button>
      </header>
      {pending && <p role="status">{t("plugins.flow.loading")}</p>}
      {error && (
        <p id={title + "-error"} role="alert" className="notice notice--error">
          {t(`plugins.flow.${error}`)}
        </p>
      )}
      {recipient && recipients && (
        <div className="flow-alert">
          {recipients.length > 1 ? (
            <label className="field">
              {t("plugins.flow.recipient")}
              <select
                value={recipient.id}
                onChange={(event) => setChosen({ list, id: event.target.value })}
              >
                {recipients.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <p role="status">
            {t("plugins.flow.recipient")} <strong>{recipient.name}</strong>
          </p>
          <a
            href={"/contacts/" + recipient.id + "#consent-" + pluginId + "/" + flow.purpose}
            target="_blank"
            rel="noreferrer"
          >
            {t("plugins.flow.request")}
          </a>
        </div>
      )}
      {!state && !pending && error === "unavailable" && (
        <button type="button" className="button button--primary" onClick={() => void call("open")}>
          {t("plugins.flow.retry")}
        </button>
      )}
      {state && (
        <>
          {state.lineRemoved && <p className="flow-alert">{t("plugins.flow.lineRemoved")}</p>}
          {state.consent === "yes" && <p role="status">{t("plugins.flow.granted")}</p>}
          {state.consent === "no" && <p role="status">{t("plugins.flow.refused")}</p>}
          {state.mode !== "live" && state.mode !== "archive" && (
            <div className="flow-alert">
              <p>
                {manual && flow.manual
                  ? label(flow.manual)
                  : t(state.mode === "revoked" ? "plugins.flow.revoked" : "plugins.flow.declared")}
              </p>
            </div>
          )}
          {target.slot === "app.menu" ? (
            <p>{t("plugins.flow.anonymous")}</p>
          ) : (
            !canEdit && <p>{t("plugins.flow.readonly")}</p>
          )}
          {uncertain.current && !pending && (
            <button
              className="button button--primary"
              type="button"
              onClick={() => void call("confirm")}
            >
              {t("plugins.flow.retry")}
            </button>
          )}
          {error === "version_changed" && (
            <button
              className="button button--primary"
              type="button"
              onClick={() => void call("open", sheet, true)}
            >
              {t("plugins.flow.compare")}
            </button>
          )}
          {compare ? (
            <section>
              <h3>{t("plugins.flow.current")}</h3>
              {display(saved?.values ?? {})}
              <h3>{t("plugins.flow.draft")}</h3>
              {display(values)}
              {canEdit && (
                <button
                  type="button"
                  className="button button--primary"
                  onClick={() => {
                    change();
                    setCompare(false);
                    setDecisions({});
                    setSigned(false);
                    setStep(0);
                  }}
                >
                  {t("plugins.flow.resume")}
                </button>
              )}
            </section>
          ) : (
            <fieldset
              disabled={pending || uncertain.current || error === "version_changed"}
              className="flow-body"
            >
              {signed && saved ? (
                <section>
                  {stamp}
                  {(state.history?.length ?? 0) > 1 && (
                    <label className="field">
                      {t("plugins.flow.current")}
                      <select
                        value={saved.id}
                        onChange={(e) =>
                          void call(
                            "open",
                            e.target.value === state.history?.[0]?.id ? "" : e.target.value,
                          )
                        }
                      >
                        {state.history?.map((h) => (
                          <option key={h.id} value={h.id}>
                            {t("plugins.flow.signed", { number: h.number })}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {display(saved.values)}
                  {preview && (
                    <>
                      <h3>{translate(preview.label)}</h3>
                      {state.mode !== "archive" &&
                        state.mode !== "declared" &&
                        display(saved.values, saved.decisions)}
                      <footer>
                        <button
                          className="button button--secondary"
                          type="button"
                          onClick={() => void call("internal")}
                        >
                          {t("plugins.flow.internal")}
                        </button>
                        {state.mode !== "archive" && state.mode !== "declared" && (
                          <button
                            className="button button--primary"
                            type="button"
                            onClick={() => void call("print")}
                          >
                            {t("plugins.flow.print")}
                          </button>
                        )}
                      </footer>
                    </>
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      className="button button--secondary"
                      onClick={() => {
                        key.current = "";
                        setApproved(false);
                        setDecisions({});
                        setSigned(false);
                        setStep(0);
                      }}
                    >
                      {t("plugins.flow.new")}
                    </button>
                  )}
                </section>
              ) : canEdit && !results ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    advance();
                  }}
                  noValidate
                >
                  <p className="flow-progress" role="status">
                    {t("plugins.flow.progress", { step: step + 1, total: pages.length })} ·{" "}
                    {label(blocks[pages[step] ?? 0]?.label ?? "")}
                  </p>
                  <div className="flow-fields">
                    {groups.map((g) =>
                      g.items.some((b) => b.name || b.component === "model") ? (
                        <fieldset key={g.heading?.side ?? "common"}>
                          {g.heading && <legend>{label(g.heading.label)}</legend>}
                          {g.items.map((b) => (
                            <div key={b.name ?? b.label}>{render(b)}</div>
                          ))}
                        </fieldset>
                      ) : null,
                    )}
                  </div>
                  <footer>
                    {step > 0 && (
                      <button
                        type="button"
                        className="button button--secondary"
                        onClick={() => setStep(step - 1)}
                      >
                        {t("plugins.flow.back")}
                      </button>
                    )}
                    <button className="button button--primary" type="submit">
                      {t(step + 1 < pages.length ? "plugins.flow.next" : "plugins.flow.calculate")}
                    </button>
                  </footer>
                </form>
              ) : null}
              {output && (results || !canEdit) && !(signed && flow.binding) && (
                <>
                  {blocks.map((b) =>
                    b.component === "summary" ? (
                      <section key={b.label}>
                        <h3>{label(b.label)}</h3>
                        {flow.binding ? (
                          display(values)
                        ) : (
                          <dl className="flow-list">
                            {output.summary.map(([k, v]) => (
                              <div key={k}>
                                <dt>{k}</dt>
                                <dd>{v}</dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </section>
                    ) : b.component === "table" ? (
                      <div key={b.label} className="flow-table">
                        <table>
                          <caption>{label(b.label)}</caption>
                          <thead>
                            <tr>
                              {b.columns?.map((k) => (
                                <th key={k} scope="col">
                                  {label(k)}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {output.rows.map((row) => (
                              <tr key={JSON.stringify(row)}>
                                {row.map((v, i) => (
                                  <td key={b.columns?.[i]}>{flow.binding ? label(v) : v}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null,
                  )}
                  {!signed && canEdit && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void call("confirm");
                      }}
                    >
                      {reviews.length > 0 && <h3>{t("plugins.flow.review")}</h3>}
                      {reviews.map((b) => {
                        const k = String(b.name),
                          d = decisions[k];
                        return (
                          <fieldset key={k}>
                            <legend>{label(b.label)}</legend>
                            <p>{String(values[k])}</p>
                            <label className="field">
                              {t("plugins.flow.choose")}
                              <select
                                required
                                name={k}
                                value={d?.action ?? ""}
                                onChange={(e) => {
                                  change();
                                  setDecisions({
                                    ...decisions,
                                    [k]: { action: e.target.value as Decisions[string]["action"] },
                                  });
                                }}
                              >
                                <option value="">—</option>
                                <option value="include">{t("plugins.flow.include")}</option>
                                <option value="correct">{t("plugins.flow.correct")}</option>
                                {b.review === "optional" && (
                                  <option value="exclude">{t("plugins.flow.exclude")}</option>
                                )}
                              </select>
                            </label>
                            {d?.action === "correct" && (
                              <label className="field">
                                {t("plugins.flow.change")}
                                <textarea
                                  required
                                  maxLength={b.maxLength}
                                  value={d.text ?? ""}
                                  onChange={(e) => {
                                    change();
                                    setDecisions({
                                      ...decisions,
                                      [k]: { action: "correct", text: e.target.value },
                                    });
                                  }}
                                />
                              </label>
                            )}
                          </fieldset>
                        );
                      })}
                      {flow.confirm && (
                        <label className="flow-approve">
                          <input
                            type="checkbox"
                            required
                            checked={approved}
                            onChange={(e) => setApproved(e.target.checked)}
                          />
                          {t("plugins.flow.approve")}
                        </label>
                      )}
                      <footer>
                        <button
                          type="button"
                          className="button button--secondary"
                          onClick={() => {
                            setApproved(false);
                            setStep(step - 1);
                            setError(undefined);
                          }}
                        >
                          {t("plugins.flow.back")}
                        </button>
                        {flow.confirm && (
                          <button className="button button--primary" type="submit">
                            {t("plugins.flow.confirm")}
                          </button>
                        )}
                      </footer>
                    </form>
                  )}
                </>
              )}
            </fieldset>
          )}
        </>
      )}
      {printing && saved && (
        <article>
          <PrintParts blocks={frozen} split={printing === "print"}>
            {(part) => (
              <>
                <h2>
                  {template?.title[locale] ?? content.title[locale]} {part && translate(part.label)}
                </h2>
                {stamp}
                {state?.lineRemoved && <p>{t("plugins.flow.lineRemoved")}</p>}
                {display(
                  saved.values,
                  printing === "print" ? saved.decisions : undefined,
                  part?.side,
                )}
                {printing === "internal" && !flow.binding && (
                  <dl className="flow-list">
                    {saved.output.summary.map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </>
            )}
          </PrintParts>
        </article>
      )}
    </dialog>
  );
}

/**
 * The values of a sheet as a list. With a side, only that side and the blocks
 * outside any side: a side ends at the next side or the next step.
 */
export function SheetList(props: {
  blocks: FlowBlock[];
  data: FlowValues;
  review?: Decisions | undefined;
  side?: string | undefined;
  revoked: boolean;
  /** The text shown instead of a removed or closed value, if it is one. */
  gone: (name: string) => string | undefined;
  translate: (key: string) => string;
  show: (b: FlowBlock, v: FlowValues[string] | undefined) => string;
}) {
  const { blocks, data, review, side, translate } = props;
  const sides = blockSides(blocks);
  return (
    <dl className="flow-list">
      {blocks.map((b, i) => {
        const group = sides[i];
        if (
          !b.name ||
          (side && group && side !== group) ||
          (review && b.protected && props.revoked)
        )
          return null;
        const gone = props.gone(b.name);
        if (gone)
          return review ? null : (
            <div key={b.name}>
              <dt>{translate(b.label)}</dt>
              <dd>{gone}</dd>
            </div>
          );
        const v = data[b.name],
          d = review?.[b.name];
        if (v === undefined || v === "" || d?.action === "exclude" || (review && b.review && !d))
          return null;
        return (
          <div key={b.name}>
            <dt>{translate(b.label)}</dt>
            <dd>{d?.action === "correct" ? d.text : props.show(b, v)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** One printed section for each side, each side once even when it returns in later steps. */
export function PrintParts(props: {
  blocks: FlowBlock[];
  split: boolean;
  children: (part: FlowBlock | undefined) => ReactNode;
}) {
  const parts = props.split ? printedParts(props.blocks).map((p) => p.head) : [];
  return (parts.length ? parts : [undefined]).map((part) => (
    <section key={part?.side ?? "all"}>{props.children(part)}</section>
  ));
}
