// SPDX-License-Identifier: AGPL-3.0-only
import {
  type AutomationEntry,
  automationRegister,
  changeAutomation,
  changeSequenceOwner,
} from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import "./register.css";
import { triggerLabel } from "./trigger-label";

export async function generateMetadata() {
  const t = await requestTranslator();
  return { title: `${t("automation.title")} · Weft` };
}

async function access() {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const company = instanceCompanyId();
  const pool = businessPool();
  if (!company || !pool || !(await isOwner(person))) notFound();
  return { pool, company, person };
}

async function change(
  kind: Exclude<AutomationEntry["kind"], "restricted">,
  id: string,
  revision: string,
  op: "pause" | "assign" | "resume" | "service" | "revoke" | "close" | "decline" | "retarget",
  data: FormData,
) {
  "use server";
  const { pool, company, person } = await access();
  const author = String(data.get("author") ?? "");
  const saved =
    kind === "sequence" && (op === "pause" || op === "assign" || op === "resume")
      ? await changeSequenceOwner(pool, company, person, { id, revision, op, author })
      : await changeAutomation(
          pool,
          company,
          person,
          op === "service" || op === "retarget"
            ? { id, revision, op, token: String(data.get("token") ?? "") }
            : op === "revoke"
              ? { id, revision, op, right: String(data.get("right") ?? "") }
              : op === "assign" || op === "resume"
                ? { id, revision, op: "assign", author }
                : { id, revision, op },
        );
  if (!saved) {
    const current = (await automationRegister(pool, company, person)).find(
      (r) => r.kind === kind && r.id === id,
    );
    redirect(
      current && current.kind !== "restricted" && current.revision !== revision
        ? "/settings/automation?refused=stale"
        : "/settings/automation?refused=1",
    );
  }
  // A fragment alone can keep the stale React tree after a successful transfer.
  redirect(`/settings/automation?changed=${revision}#${kind}-${id}`);
}

export default async function AutomationPage({
  searchParams,
}: {
  searchParams: Promise<{ refused?: string }>;
}) {
  const { pool, company, person } = await access();
  const t = await requestTranslator();
  const locale = await requestLocale();
  const { refused } = await searchParams;
  const entries = await automationRegister(pool, company, person);
  return (
    <Room
      variant="editor"
      title={t("automation.title")}
      intro={t("automation.intro")}
      actions={
        <a className="button button--primary" href="/settings/automation/compose">
          <Icon name="plus" size={16} />
          {t("composer.new")}
        </a>
      }
      before={
        <a className="back" href="/settings">
          <Icon name="arrow-left" size={15} />
          {t("settings.title")}
        </a>
      }
    >
      {refused && (
        <p role="alert" className="form__notice">
          <Icon name="alert" size={16} />{" "}
          {t(refused === "stale" ? "automation.stale" : "automation.refused")}
        </p>
      )}
      {!entries.length && <p className="room__text">{t("automation.empty")}</p>}
      {entries.map((entry) => {
        if (entry.kind === "restricted")
          return (
            <section key={entry.id} id={`rule-${entry.id}`} className="room__section">
              <h2 className="eyebrow">
                {t("automation.rule")} · {entry.id.slice(0, 8)}
              </h2>
              <p className="room__text">{t("automation.restricted")}</p>
            </section>
          );
        if (entry.kind === "erased") {
          const code = entry.id.slice(0, 8);
          return (
            <section key={entry.id} id={`erased-${entry.id}`} className="room__section">
              <h2 className="eyebrow">
                {t("automation.rule")} · {code}
              </h2>
              <p className="room__text">{t("automation.erased")}</p>
              <details className="register__service">
                <summary>{t("automation.close")}</summary>
                <form action={change.bind(null, "erased", entry.id, entry.revision, "close")}>
                  <Submit
                    label={`${t("automation.endConfirm")} · ${code}`}
                    shortLabel={t("automation.endConfirm")}
                  />
                </form>
              </details>
            </section>
          );
        }
        const { id, kind, authorId, author, enabled, choices, revision, paused } = entry;
        const key = `${kind}-${id}`;
        const code = id.slice(0, 8);
        const command = (label: string) => [label, entry.name, code].filter(Boolean).join(" · ");
        const assignLabel = t(paused && enabled ? "automation.resume" : "automation.assign");
        const pauseLabel = t(kind === "sequence" ? "automation.pauseSequence" : "automation.pause");
        const eligible = choices.some((c) => c.id === authorId);
        const resuming = entry.kind === "sequence" && entry.hold === "resuming";
        const service = entry.kind === "rule" ? entry.serviceId : null;
        const blocked = !service && authorId !== null && !eligible;
        const canTransfer =
          entry.kind === "sequence" ||
          (!service && entry.hold !== "closed") ||
          (!entry.canDecline && (!!entry.offer || choices.some((c) => c.id === person.id)));
        const available =
          !resuming && canTransfer && choices.length > 0 && (enabled || kind === "sequence");
        const action = (op: Parameters<typeof change>[3]) =>
          change.bind(null, kind, id, revision, op);
        const event = entry.kind === "rule" ? entry.event : null;
        const offer = entry.kind === "rule" ? entry.offer : null;
        const retarget = event?.replaceable && offer?.target.recipient;
        const problem = (() => {
          if (entry.kind === "rule" && entry.merged) return service ? "merged" : "mergedClosed";
          if (!enabled) return "disabled";
          if (entry.kind === "rule") {
            if (entry.canDecline) return retarget ? "departed" : "noSuccessor";
            if (entry.hold) return `hold.${entry.hold}` as const;
          }
          if (!choices.length || !canTransfer)
            return entry.trigger === "core.record.saved@1" ? "recordUnavailable" : "ineligible";
          if (resuming) return "restarting";
          if (blocked) return "lost";
          return entry.kind === "sequence" && entry.hold === "access" ? "restored" : null;
        })();
        const status = resuming
          ? "starting"
          : paused
            ? "paused"
            : blocked || !enabled
              ? "blocked"
              : "active";
        return (
          <section
            className="room__section register"
            id={key}
            key={key}
            aria-labelledby={`${key}-title`}
          >
            <div className="register__definition">
              <h2 className="room__heading register__title" id={`${key}-title`}>
                <span className="eyebrow">
                  <Icon name={kind === "sequence" ? "message" : "refresh"} size={16} />
                  {t(`automation.${kind}`)} · {code}
                </span>
                {entry.name && <bdi>{entry.name}</bdi>}
              </h2>
              <p className="register__sentence">
                {entry.kind === "sequence" ? (
                  t(`automation.${entry.trigger}`)
                ) : (
                  <>
                    {triggerLabel(entry.trigger, t)},{" "}
                    <strong>{t(`automation.effect.${entry.effect}`)}</strong>.
                  </>
                )}
              </p>
              {problem && (
                <p className="register__notice">
                  <Icon name={resuming ? "clock" : "alert"} size={16} />{" "}
                  {t(`automation.${problem}`)}
                </p>
              )}
              <div className="register__tools">
                {kind === "rule" && (
                  <a
                    className="button"
                    aria-label={[t("composer.open"), entry.name].filter(Boolean).join(" · ")}
                    href={`/settings/automation/compose?id=${id}`}
                  >
                    <Icon name="pencil" size={16} />
                    {t("composer.open")}
                  </a>
                )}
                {available && (
                  <form
                    className="register__tools"
                    action={action(paused && enabled ? "resume" : "assign")}
                  >
                    <label className="field">
                      <span className="field__label">{t("automation.author")}</span>
                      <select
                        key={revision}
                        className="field__input"
                        name="author"
                        aria-label={command(t("automation.author"))}
                        required
                        defaultValue={eligible && authorId ? authorId : ""}
                      >
                        <option disabled value="">
                          {t("automation.choose")}
                        </option>
                        {choices.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {kind === "sequence" && paused && enabled && (
                      <button
                        className="button"
                        type="submit"
                        aria-label={command(t("automation.assignOnly"))}
                        formAction={action("assign")}
                      >
                        {t("automation.assignOnly")}
                      </button>
                    )}
                    <Submit
                      primary={paused && enabled && !service}
                      label={command(assignLabel)}
                      shortLabel={assignLabel}
                    />
                  </form>
                )}
                {(!paused || resuming) && (
                  <form action={action("pause")}>
                    <Submit ghost label={command(pauseLabel)} shortLabel={pauseLabel} />
                  </form>
                )}
              </div>
              {entry.kind === "rule" && (
                <>
                  {event && (
                    <p className="register__sentence">
                      <strong>{t("automation.event", { code: event.code })}</strong> ·{" "}
                      {t("automation.version", { version: event.version })}
                      {event.at && (
                        <>
                          {" "}
                          ·{" "}
                          <time dateTime={event.at}>
                            {new Date(event.at).toLocaleString(locale, { timeZone: "UTC" })} UTC
                          </time>
                        </>
                      )}
                    </p>
                  )}
                  {retarget && offer && (
                    <details key={`retarget-${revision}`} className="register__service">
                      <summary>{t("automation.retarget")}</summary>
                      <p>{t("automation.retargetText", { name: retarget })}</p>
                      {(!service || (entry.hold && entry.hold !== "backlog")) && (
                        <p>{t("automation.deferred")}</p>
                      )}
                      <form action={action("retarget")}>
                        <input type="hidden" name="token" value={offer.token} />
                        <Submit
                          label={command(t("automation.runOnce"))}
                          shortLabel={t("automation.runOnce")}
                        />
                      </form>
                    </details>
                  )}
                  {event && entry.canDecline && (
                    <details className="register__service">
                      <summary>{t("automation.decline")}</summary>
                      <p>{t("automation.declineText", { code: event.code })}</p>
                      <form action={action("decline")}>
                        <Submit
                          label={command(t("automation.refuseConfirm"))}
                          shortLabel={t("automation.refuseConfirm")}
                        />
                      </form>
                    </details>
                  )}
                  {(entry.offer || service) && (
                    <details key={revision} className="register__service">
                      <summary>{t(service ? "automation.manage" : "automation.delegate")}</summary>
                      {offer && (
                        <>
                          <p>{t("automation.scope", { site: offer.site })}</p>
                          {offer.siteChanged && <strong>{t("automation.newSite")}</strong>}
                          {(["recipient", "type", "field"] as const).map((key) => {
                            const current = offer.target[key];
                            const prior = offer.previous?.[key];
                            return (
                              current && (
                                <p key={key}>
                                  {t(`automation.target.${key}`)} ·{" "}
                                  <strong>
                                    <bdi>{current}</bdi>
                                  </strong>
                                  {prior && prior !== current && (
                                    <>
                                      <br />
                                      {t("automation.previous")} · <bdi>{prior}</bdi>
                                    </>
                                  )}
                                </p>
                              )
                            );
                          })}
                          <ul>
                            {offer.rights.map((right) => (
                              <li key={right}>
                                {t(`automation.right.${right}`)}
                                {service &&
                                  !(entry.rights ?? offer.priorRights)?.includes(right) && (
                                    <>
                                      {" "}
                                      · <strong>{t("automation.required")}</strong>
                                    </>
                                  )}
                              </li>
                            ))}
                            {offer.priorRights
                              ?.filter((right) => !offer.rights.includes(right))
                              .map((right) => (
                                <li key={right}>
                                  {t(`automation.right.${right}`)} · {t("automation.removed")}
                                </li>
                              ))}
                          </ul>
                          {offer.warning && (
                            <p className="register__notice">
                              <Icon name="alert" size={16} />
                              {t(
                                service || entry.hold === "closed"
                                  ? "automation.warning"
                                  : "automation.warningPerson",
                              )}
                            </p>
                          )}
                          {(!service || paused) && (
                            <form action={action("service")}>
                              <input type="hidden" name="token" value={offer.token} />
                              <Submit
                                primary={!!service || !paused}
                                label={command(
                                  t(paused ? "automation.renew" : "automation.confirm"),
                                )}
                                shortLabel={t(paused ? "automation.renew" : "automation.confirm")}
                              />
                            </form>
                          )}
                        </>
                      )}
                      {service && !!entry.rights?.length && (
                        <form className="register__tools" action={action("revoke")}>
                          <label className="field">
                            <span className="field__label">{t("automation.pickRight")}</span>
                            <select
                              className="field__input"
                              name="right"
                              required
                              defaultValue=""
                              aria-label={command(t("automation.pickRight"))}
                            >
                              <option value="" disabled>
                                —
                              </option>
                              {entry.rights.map((right) => (
                                <option key={right} value={right}>
                                  {t(`automation.right.${right}`)}
                                </option>
                              ))}
                            </select>
                          </label>
                          <Submit
                            label={command(t("automation.withdraw"))}
                            shortLabel={t("automation.withdraw")}
                          />
                        </form>
                      )}
                      {service && (
                        <details className="register__service">
                          <summary>{t("automation.close")}</summary>
                          <p>{t("automation.end")}</p>
                          <form action={action("close")}>
                            <Submit
                              label={command(t("automation.endConfirm"))}
                              shortLabel={t("automation.endConfirm")}
                            />
                          </form>
                        </details>
                      )}
                    </details>
                  )}
                </>
              )}
            </div>
            <div className="register__proof">
              <div className="register__state">
                <span className={`badge badge--${status === "active" ? "green" : "amber"}`}>
                  {t(`automation.${status}`)}
                </span>
                <span>{t("automation.version", { version: entry.version })}</span>
              </div>
              <p>
                {entry.kind === "rule" && service ? (
                  <>
                    <strong>
                      {t("automation.service")} · {service.slice(0, 8)}
                    </strong>
                    {entry.sponsor && (
                      <>
                        <br />
                        {t("automation.sponsor", { name: entry.sponsor })}
                      </>
                    )}
                  </>
                ) : author ? (
                  <>
                    {t("automation.author")} ·{" "}
                    <strong>
                      <bdi>{author}</bdi>
                    </strong>
                  </>
                ) : (
                  t("automation.unassigned")
                )}
              </p>
              <div className="register__result">
                {entry.kind === "sequence" ? (
                  <>
                    {enabled && (
                      <a
                        aria-label={command(t("automation.enrollments"))}
                        href={`/settings/channels?sequence=${id}#enrollments`}
                      >
                        {t("automation.enrollments")} <Icon name="arrow-right" size={14} />
                      </a>
                    )}
                    <p>
                      {t("automation.sender")}{" "}
                      <a href="/contacts" aria-label={command(t("automation.contacts"))}>
                        {t("automation.contacts")}
                      </a>
                    </p>
                  </>
                ) : entry.result && entry.at ? (
                  <>
                    <strong>
                      {entry.serviceRun && entry.result === "access"
                        ? t("automation.insufficient")
                        : t(`automation.result.${entry.result}`)}
                    </strong>
                    <time dateTime={entry.at}>
                      {new Date(entry.at).toLocaleString(locale, { timeZone: "UTC" })} UTC
                    </time>
                    {entry.serviceRun && (
                      <span>
                        {entry.result === "saved" ? (
                          t("automation.ran", { code: entry.serviceRun.id.slice(0, 8) })
                        ) : (
                          <>
                            {t("automation.service")} · {entry.serviceRun.id.slice(0, 8)}
                          </>
                        )}
                        {entry.serviceRun.by && (
                          <> · {t("automation.sponsor", { name: entry.serviceRun.by })}</>
                        )}
                      </span>
                    )}
                    {entry.resultVersion && (
                      <span>
                        {t(
                          entry.serviceRun && entry.result !== "saved"
                            ? "automation.version"
                            : "automation.resultVersion",
                          { version: entry.resultVersion },
                        )}
                      </span>
                    )}
                  </>
                ) : (
                  t("automation.waiting")
                )}
              </div>
              {entry.kind === "rule" && !!entry.serviceLog?.length && (
                <details className="register__service">
                  <summary>{t("automation.log")}</summary>
                  <ol>
                    {entry.serviceLog.map((item) => (
                      <li key={`${item.version}-${item.at}-${item.op}`}>
                        <strong>{t(`automation.log.${item.op}`)}</strong>
                        {item.loss && <> · {t(`automation.loss.${item.loss}`)}</>}
                        {item.outside && <> · {t("automation.outside")}</>}
                        {item.event && <> · {t("automation.event", { code: item.event.code })}</>}
                        {item.recipient && (
                          <>
                            {" "}
                            · {t("automation.target.recipient")} · <bdi>{item.recipient}</bdi>
                          </>
                        )}
                        {item.right && <> · {t(`automation.right.${item.right}`)}</>}
                        {item.by && <> · {t("automation.decidedBy", { name: item.by })}</>}
                        <br />
                        {t("automation.version", { version: item.version })} ·{" "}
                        <time dateTime={item.at}>
                          {new Date(item.at).toLocaleString(locale, { timeZone: "UTC" })} UTC
                        </time>
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </div>
          </section>
        );
      })}
    </Room>
  );
}
