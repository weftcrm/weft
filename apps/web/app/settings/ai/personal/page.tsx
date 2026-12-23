// SPDX-License-Identifier: AGPL-3.0-only
import {
  listConnectors,
  ORBIO,
  orbioOptions,
  personalAccount,
  personalPrograms,
  personalProviders,
  personalQuestionsEnabled,
  personalReasons,
  SURPLUS,
  surplusOptions,
} from "@weft/core";
import { requestTranslator } from "../../../../i18n/request";
import { isOwner } from "../../../../lib/auth";
import { Room } from "../../../../ui/room";
import { FormPending, Submit } from "../../../../ui/submit";

import { changeAccount, connectAccount } from "./actions";
import { Ask } from "./ask";
import { Connect, type ConnectTexts } from "./connect";
import { personalScope } from "./scope";

const RESULTS = ["verified", "busy", "failed", "connected", "incomplete"] as const;
type Result = (typeof RESULTS)[number];

export default async function PersonalPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; provider?: string }>;
}) {
  const scope = await personalScope(),
    t = await requestTranslator();
  const query = await searchParams;
  const result = RESULTS.find((value) => value === query.result);
  const resultFor = personalProviders.find((value) => value === query.provider);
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
      {result && !resultFor && <Outcome result={result} t={t} />}
      {cards.map(({ provider, state, questions }) => {
        const label = personalPrograms[provider].label;
        const named = (key: Parameters<typeof t>[0]) => t(key, { provider: label });
        const texts: ConnectTexts = {
          offer: named("personal.offer"),
          connect: named("personal.connect"),
          expired: named("personal.expired"),
          reconnect: named("personal.reconnect"),
          stepOpen: named("personal.stepOpen"),
          open: named("personal.open"),
          stepPaste: named("personal.stepPaste"),
          paste: t("personal.paste"),
          pasteHint: t("personal.pasteHint"),
          code: named("personal.code"),
          refused: t("personal.clipboardRefused"),
          invalid: named("personal.clipboardInvalid"),
          yourCode: t("personal.yourCode"),
          copyOpen: named("personal.copyOpen"),
          confirmOpen: named("personal.confirmOpen"),
          copyFailed: t("personal.copyFailed"),
          stepType: named("personal.stepType"),
          stepConfirm: named("personal.stepConfirm"),
          waiting: t("personal.waiting"),
          pending: t("personal.pending"),
          timeout: t("personal.timeout"),
          cancel: t("personal.cancel"),
          cancelFailed: t("personal.cancelFailed"),
          failed: t("personal.result.failed"),
          retrying: t("personal.retrying"),
          sendFailed: t("personal.sendFailed"),
          sessionEnded: t("personal.sessionEnded"),
          signIn: t("personal.signIn"),
          opens: t("personal.opens"),
        };
        const probe = `personal-probe-${provider}`,
          unlink = `personal-disconnect-${provider}`;
        const actions = (
          <>
            {personalQuestionsEnabled(provider) && (
              <Submit label={t("personal.probe")} form={probe} />
            )}
            <Submit ghost label={t("personal.disconnect")} form={unlink} />
          </>
        );
        const outcome = resultFor === provider && result && <Outcome result={result} t={t} />;
        if (state === "available" || state === "expired" || state === "pending")
          return (
            <section className="room__section signin-card" key={provider} aria-label={label}>
              {/* The card's client part owns the heading, so the badge reads
                  "Sign-in in progress" as soon as the steps appear. */}
              <Connect
                provider={provider}
                label={label}
                badge={<Badge state={state} t={t} />}
                signingIn={<Badge state="pending" t={t} />}
                outcome={outcome}
                action={connectAccount.bind(null, provider)}
                texts={texts}
                initial={state}
              />
            </section>
          );
        return (
          <section className="room__section signin-card" key={provider} aria-label={label}>
            <div className="signin-card__heading">
              <h2 className="room__heading">{label}</h2>
              <Badge state={state} t={t} />
            </div>
            {outcome}
            {state === "connected" ? (
              <>
                <form id={probe} action={changeAccount.bind(null, provider, "probe")} hidden>
                  <FormPending />
                </form>
                <form id={unlink} action={changeAccount.bind(null, provider, "disconnect")} hidden>
                  <FormPending />
                </form>
                {questions ? (
                  <Ask
                    provider={provider}
                    label={t("personal.question")}
                    placeholder={t("personal.questionHint")}
                    note={
                      <>
                        {t("personal.note")} <a href="/contacts">{t("personal.noteLink")}</a>
                      </>
                    }
                    send={t("personal.send")}
                    cancel={t("personal.stop")}
                    failed={t("personal.askFailed")}
                    uncertain={t("personal.uncertain")}
                    unanswered={t("personal.unanswered")}
                    reasons={Object.fromEntries(
                      personalReasons.map((reason) => [reason, named(`personal.reason.${reason}`)]),
                    )}
                  >
                    {actions}
                  </Ask>
                ) : (
                  <>
                    <p className="room__text">{t("personal.questionsPending")}</p>
                    <div className="signin__actions">{actions}</div>
                  </>
                )}
              </>
            ) : state === "failed" ? (
              <>
                <p className="room__text">{t("personal.failed")}</p>
                <a className="button" href="/settings/ai/personal">
                  {t("personal.retry")}
                </a>
              </>
            ) : (
              <p className="room__text">{t("personal.unavailable")}</p>
            )}
          </section>
        );
      })}
      <section className="room__section">
        <h2 className="room__heading">{t("personal.key")}</h2>
        <p className="room__text">{t("personal.keyInfo")}</p>
        {(owner || hasConnectors) && (
          <ul className="signin__links">
            {owner && (
              <li>
                <a href="/settings/ai#direct">{t("direct.destination")}</a>
              </li>
            )}
            {hasConnectors && (
              <li>
                <a href="/settings#settings-connectors">{t("vault.title")}</a>
              </li>
            )}
          </ul>
        )}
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

type Translator = Awaited<ReturnType<typeof requestTranslator>>;

/** The outcome of the last action, on the card of the provider it refers to. */
function Outcome({ result, t }: { result: Result; t: Translator }) {
  const good = result === "verified" || result === "connected";
  return (
    <p
      className={
        good ? "signin__notice signin__notice--good" : "signin__notice signin__notice--bad"
      }
      role={good ? "status" : "alert"}
    >
      {t(`personal.result.${result}`)}
    </p>
  );
}

const BADGES = {
  available: ["gray", "personal.state.available"],
  expired: ["amber", "personal.state.expired"],
  pending: ["indigo", "personal.state.pending"],
  connected: ["green", "personal.state.connected"],
  unavailable: ["gray", "personal.state.unavailable"],
  failed: ["red", "personal.state.failed"],
} as const;

function Badge({ state, t }: { state: string; t: Translator }) {
  const [hue, key] = BADGES[state as keyof typeof BADGES] ?? BADGES.failed;
  return <span className={`badge badge--${hue}`}>{t(key)}</span>;
}
