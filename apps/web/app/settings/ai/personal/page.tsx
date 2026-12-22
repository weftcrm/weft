// SPDX-License-Identifier: AGPL-3.0-only
import {
  listConnectors,
  ORBIO,
  orbioOptions,
  personalAccount,
  personalPrograms,
  personalProviders,
  personalQuestionsEnabled,
  SURPLUS,
  surplusOptions,
} from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestTranslator } from "../../../../i18n/request";
import { isOwner } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../../lib/visitor";
import { Room } from "../../../../ui/room";
import { Submit } from "../../../../ui/submit";

import { Ask } from "./ask";
import { Connect } from "./connect";

async function access() {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) notFound();
  return { actor, business, companyId };
}

async function change(
  provider: (typeof personalProviders)[number],
  action: "disconnect" | "probe",
) {
  "use server";
  const result = await personalAccount(await access(), provider, action);

  redirect("/settings/ai/personal?result=" + result.state);
}

async function connect(
  provider: (typeof personalProviders)[number],
  previous: { next?: string } | null,
  form: FormData,
) {
  "use server";
  const scope = await access();
  if (form.get("cancel") === "1") {
    await personalAccount(scope, provider, "disconnect");
    redirect("/settings/ai/personal");
  }
  const login = previous?.next
    ? { attempt: previous.next, code: String(form.get("code") ?? "").trim() }
    : undefined;
  const result = await personalAccount(scope, provider, "connect", undefined, login);
  if (result.challenge) return result.challenge;
  redirect("/settings/ai/personal?result=" + result.state);
}

export default async function PersonalPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string }>;
}) {
  const scope = await access(),
    t = await requestTranslator();
  const { result } = await searchParams;
  const cards = await Promise.all(
    personalProviders.map(async (provider) => ({
      provider,
      ...(await personalAccount(scope, provider, "status")),
    })),
  );
  const owner = await isOwner(scope.actor);
  const extras = await Promise.all(
    [
      ["Orbio", ORBIO],
      ["Surplus", SURPLUS],
    ].map(async ([name, id]) => {
      if (id === ORBIO) {
        const active = owner && (await orbioOptions(scope).catch(() => null));
        return { name, href: active ? "/settings/ai#orbio" : null };
      }
      const active = owner && (await surplusOptions(scope).catch(() => null));
      return { name, href: active ? "/settings/ai#surplus" : null };
    }),
  );
  const hasConnectors =
    owner &&
    (await listConnectors(scope)
      .then((items) => items.some((item) => item.enabled || item.reference))
      .catch(() => false));
  return (
    <Room
      variant="editor"
      title={t("personal.title")}
      intro={t("personal.intro")}
      before={
        <a className="back" href="/settings">
          {t("settings.title")}
        </a>
      }
    >
      {result === "verified" && <p role="status">{t("personal.verified")}</p>}
      {result === "busy" && <p role="alert">{t("personal.busy")}</p>}
      {result === "failed" && <p role="alert">{t("personal.failed")}</p>}
      {cards.map(({ provider, state, questions }) => (
        <section
          className="room__section"
          key={provider}
          aria-label={personalPrograms[provider].label}
        >
          <h2 className="room__heading">{personalPrograms[provider].label}</h2>
          {state === "connected" ? (
            <>
              {personalQuestionsEnabled(provider) && (
                <form action={change.bind(null, provider, "probe")}>
                  <Submit label={t("personal.probe")} />
                </form>
              )}
              {questions ? (
                <Ask
                  provider={provider}
                  label={t("personal.question")}
                  send={t("personal.send")}
                  cancel={t("personal.stop")}
                  failed={t("personal.askFailed")}
                  uncertain={t("personal.uncertain")}
                  unanswered={t("personal.unanswered")}
                />
              ) : (
                <p className="room__text">{t("personal.questionsPending")}</p>
              )}
              <form action={change.bind(null, provider, "disconnect")}>
                <Submit label={t("personal.disconnect")} />
              </form>
            </>
          ) : state === "available" || state === "pending" ? (
            <Connect
              action={connect.bind(null, provider)}
              connect={t("personal.connect")}
              open={t("personal.open")}
              code={t("personal.code")}
              finish={t("personal.finish")}
              cancel={t("personal.cancel")}
              pending={state === "pending" ? t("personal.pending") : undefined}
            />
          ) : (
            <p className="room__text">
              {t(state === "failed" ? "personal.failed" : "personal.unavailable")}
            </p>
          )}
        </section>
      ))}
      <section className="room__section">
        <h2 className="room__heading">{t("personal.key")}</h2>
        <p className="room__text">{t("personal.keyInfo")}</p>
        {owner && <a href="/settings/ai#direct">{t("direct.destination")}</a>}
        {hasConnectors && <a href="/settings#settings-connectors">{t("vault.title")}</a>}
      </section>
      <section className="room__section">
        <h2 className="room__heading">{t("personal.plugins")}</h2>
        {extras.map(({ name, href }) => (
          <p key={name} className="room__text">
            {href ? (
              <a href={href}>{name}</a>
            ) : (
              <>
                {name} · {t("personal.missing")}
              </>
            )}
          </p>
        ))}
      </section>
    </Room>
  );
}
