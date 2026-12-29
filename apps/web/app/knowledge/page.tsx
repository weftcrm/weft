// SPDX-License-Identifier: AGPL-3.0-only
import { changeKnowledge, knowledgePdf, readRoles, readSites, staffKnowledge } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../i18n/request";
import { type MessageKey, translator } from "../../i18n/translate";
import { isOwner } from "../../lib/auth";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { refuseRestricted, requirePerson } from "../../lib/visitor";
import { Room } from "../../ui/room";
import { Editor } from "./editor";

async function access(write = false) {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool(),
    company = instanceCompanyId();
  if (!pool || !company) notFound();
  const owner = await isOwner(person);
  if (write && !owner) notFound();
  return { pool, company, person, owner };
}
async function extract(data: FormData) {
  "use server";
  await access(true);
  const file = data.get("pdf");
  return file instanceof File ? knowledgePdf.extract(file).catch(() => null) : null;
}
async function save(
  expected: string | null,
  remove: boolean,
  _previous: string | null,
  data: FormData,
) {
  "use server";
  const { pool, company, person } = await access(true);
  const error = (await requestTranslator())("knowledge.error");
  if (!data.has("confirmed")) return error;
  const visibility = data.get("visibility");
  const language = data.get("language");
  if (!remove && language !== "it" && language !== "en") return error;
  const draft = {
    language: language === "it" ? ("it" as const) : ("en" as const),
    expected,
    title: String(data.get("title") ?? ""),
    body: String(data.get("body") ?? ""),
  };
  let revision: string | null = null;
  try {
    if (remove && expected)
      revision = await changeKnowledge(pool, company, person, { op: "remove", expected });
    else if (visibility === "publish")
      revision = await changeKnowledge(pool, company, person, { op: "publish", ...draft });
    else if (visibility === "team" || visibility === "owner")
      revision = await changeKnowledge(pool, company, person, {
        op: "internal",
        ...draft,
        ...(visibility === "team"
          ? { role: String(data.get("role")), site: String(data.get("site")) }
          : { role: null, site: null }),
      });
  } catch {}
  if (!revision) return error;
  redirect("/knowledge?ref=" + (remove ? expected : revision));
}
async function removeSource(expected: string, data: FormData) {
  "use server";
  await save(expected, true, null, data);
  redirect("/knowledge?error=1");
}
export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { pool, company, person, owner } = await access();
  const locale = await requestLocale(),
    t = translator(locale);
  const params = await searchParams;
  const ref = typeof params.ref === "string" ? params.ref : null;
  const q = typeof params.q === "string" ? params.q.slice(0, 200) : "";
  const after = typeof params.after === "string" ? params.after : null;
  const results = await staffKnowledge(
    pool,
    company,
    person,
    ref ? { revision: ref } : q ? { query: q } : { manage: true },
    ref ? null : after,
  );
  const current = ref ? results[0] : undefined;
  const roles = owner
    ? (await readRoles(pool, company, person)).map((r) => ({
        id: r.id,
        name: r.name ?? t(("settings.team.role." + r.readyKey) as MessageKey),
      }))
    : [];
  const sites = owner ? await readSites(pool, company, person) : [];
  const last = results.at(-1);
  return (
    <Room title={t("knowledge.title")} intro={t("knowledge.intro")} variant="editor">
      <form className="form" action="/knowledge" method="get">
        <label className="field">
          {t("knowledge.query")}
          <input name="q" maxLength={200} required defaultValue={q} />
        </label>
        <button type="submit" className="button">
          {t("knowledge.search")}
        </button>
      </form>
      {params.error ? <p role="alert">{t("knowledge.error")}</p> : null}
      {(ref || q) && !results.length ? <p role="status">{t("knowledge.unavailable")}</p> : null}
      {results.map((item) => (
        <article key={item.revision} style={{ overflowWrap: "anywhere" }}>
          <h2>
            <a href={"/knowledge?ref=" + item.revision}>{item.title}</a>
          </h2>
          <p>
            {t("knowledge.revision")} {item.revision} ·{" "}
            {t(
              item.published
                ? "knowledge.public"
                : item.role
                  ? "knowledge.team"
                  : "knowledge.owner",
            )}
          </p>
          <blockquote style={{ whiteSpace: "pre-wrap" }}>{item.body}</blockquote>
        </article>
      ))}
      {results.length === 10 && last ? (
        <a href={"/knowledge?" + new URLSearchParams({ q, after: last.revision })}>
          {t("knowledge.next")}
        </a>
      ) : null}
      {ref || q || after ? (
        <p>
          <a href="/knowledge">{t("knowledge.back")}</a>
        </p>
      ) : null}
      {owner && (!ref || current) ? (
        <Editor
          key={current?.revision ?? "new"}
          locale={locale}
          source={current}
          roles={roles}
          sites={sites}
          available={knowledgePdf.available()}
          extract={extract}
          save={save.bind(null, current?.revision ?? null, false)}
        />
      ) : null}
      {owner && current ? (
        <form className="form" action={removeSource.bind(null, current.revision)}>
          <label>
            <input type="checkbox" name="confirmed" required />
            {t("knowledge.confirmRemove")}
          </label>
          <button className="button" type="submit">
            {t("knowledge.remove")}
          </button>
        </form>
      ) : null}
    </Room>
  );
}
