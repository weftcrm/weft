// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Channels: how messages reach Conversations, and what people reuse
// when they answer. Whoever can open Conversations can open it, because
// enrolling a contact in a sequence belongs to them too; each section shows only
// what this person may change, and the database checks every change again.
import {
  bundlesOffer,
  CONVERSATIONS_ID,
  isConnectedLine,
  listConversationChannels,
  listConversationEnrollments,
  listConversationSequences,
  listConversationTemplates,
  mailboxSettings,
  readBundles,
  readConversationWaitRule,
  readSites,
  readTeam,
  webLines,
  webReminders,
  whatsappManage,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { channelNotice, INBOX_PATH } from "../../../lib/conversations";
import { businessPool } from "../../../lib/database";
import { readPluginMenuView } from "../../../lib/plugins-menu";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import {
  ChannelList,
  Mailboxes,
  Sequences,
  Simulator,
  Templates,
  WaitRule,
  WhatsAppBusiness,
  WhatsAppWeb,
} from "./sections";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("channels.title")} · Weft` };
}

export default async function ChannelsPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string | string[]; sequence?: string; saved?: string }>;
}) {
  const person = await viewer();
  const pool = businessPool();
  const company = instanceCompanyId();
  if (!person || !pool || !company) notFound();
  if ((await readPluginMenuView(person, CONVERSATIONS_ID))?.publisher !== "weft") notFound();
  const t = await requestTranslator();
  const query = await searchParams;
  const notice = channelNotice(query.notice);
  const scope = { business: pool, companyId: company, actor: person };
  const [owner, bundles, channels, templates, sequences, enrollments] = await Promise.all([
    isOwner(person),
    readBundles(pool, company, person),
    listConversationChannels(pool, company, person),
    listConversationTemplates(pool, company, person),
    listConversationSequences(pool, company, person),
    listConversationEnrollments(pool, company, person),
  ]);
  const held =
    owner &&
    notice === "sequence_saved" &&
    sequences.find((s) => s.id === query.saved && !s.active);
  const selected = owner && sequences.find((s) => s.id === query.sequence);
  if (selected) {
    const visible = enrollments.filter((e) => e.sequenceId === selected.id);
    const locale = await requestLocale();
    return (
      <Room
        variant="editor"
        title={t("conversations.enrollments.heading")}
        intro={t("automation.sender")}
        before={
          <a className="back" href={`/settings/automation#sequence-${selected.id}`}>
            <Icon name="arrow-left" size={15} />
            {t("automation.title")}
          </a>
        }
      >
        <section id="enrollments" className="room__section">
          <h2 className="room__heading">
            {t("automation.sequence")} · {selected.id.slice(0, 8)} · <bdi>{selected.name}</bdi>
          </h2>
          {!visible.length ? (
            <p className="room__text">{t("conversations.enrollments.empty")}</p>
          ) : (
            <ul className="room__list">
              {visible.map((e) => (
                <li key={e.id}>
                  <a href={`/contacts/${e.contactId}`}>
                    <bdi>{e.contactName || t("automation.contacts")}</bdi>
                  </a>
                  {" · "}
                  {t(`conversations.enrollments.state.${e.state}`)}
                  {" · "}
                  {t("conversations.enrollments.step", {
                    current: e.currentStep,
                    total: e.totalSteps,
                  })}
                  {e.lastSentAt && (
                    <>
                      {" "}
                      · {t("automation.sent")}{" "}
                      <time dateTime={e.lastSentAt}>
                        {new Date(e.lastSentAt).toLocaleString(locale, { timeZone: "UTC" })} UTC
                      </time>
                    </>
                  )}
                  {e.lastError === "channel_missing" && (
                    <p>{t("conversations.notice.channel_missing")}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <a className="back" href="/settings/channels">
          {t("channels.title")}
        </a>
      </Room>
    );
  }
  // Only owners and site managers read the roles of other people. They are also
  // the ones who may save a template or simulate a message.
  const manager = owner || bundlesOffer(bundles, "user", "read", ["roles"]);
  const setup = owner
    ? {
        waitRule: await readConversationWaitRule(pool, company, person),
        mailbox: await mailboxSettings(scope),
        business: await whatsappManage(scope, "settings"),
        web: await webLines(scope),
        reminders: await webReminders(scope),
        team: await readTeam(pool, company, person),
        sites: await readSites(pool, company, person),
      }
    : null;
  const place = { team: setup?.team ?? [], sites: setup?.sites ?? [] };

  return (
    <Room
      variant="editor"
      title={t("channels.title")}
      intro={t("channels.intro")}
      before={
        <a className="back" href="/settings">
          <Icon name="arrow-left" size={15} />
          {t("settings.title")}
        </a>
      }
      actions={
        <a className="button" href={INBOX_PATH}>
          {t("channels.inbox")}
        </a>
      }
    >
      {notice ? (
        <p
          className="form__notice"
          role={notice === "error" || notice === "invalid" ? "alert" : "status"}
          data-testid="conversations-notice"
        >
          {held ? (
            <>
              {t("conversations.notice.sequence_held")}{" "}
              <a
                aria-label={`${t("automation.title")} · ${held.name} · ${held.id.slice(0, 8)}`}
                href={`/settings/automation#sequence-${held.id}`}
              >
                {t("automation.title")}
              </a>
            </>
          ) : (
            t(`conversations.notice.${notice}`)
          )}
        </p>
      ) : null}
      {setup ? (
        <>
          <ChannelList t={t} channels={channels} />
          {setup.mailbox ? <Mailboxes t={t} mailbox={setup.mailbox} {...place} /> : null}
          {setup.business && typeof setup.business !== "string" ? (
            <WhatsAppBusiness t={t} settings={setup.business} {...place} />
          ) : null}
          {setup.web ? (
            <WhatsAppWeb t={t} web={{ lines: setup.web, reminders: setup.reminders }} {...place} />
          ) : null}
          <WaitRule t={t} rule={setup.waitRule} />
        </>
      ) : null}
      <Templates t={t} templates={templates} editable={manager} />
      {/* Keep existing holds and pending enrollments visible even with no connected line. */}
      {channels.some(isConnectedLine) ||
      sequences.some((s) => s.hold) ||
      enrollments.some(({ state }) => state === "active" || state === "paused") ? (
        <Sequences t={t} sequences={sequences} enrollments={enrollments} owner={owner} />
      ) : null}
      {manager ? (
        <Simulator t={t} mail={channels.some((channel) => channel.lineKey.startsWith("mail_"))} />
      ) : null}
    </Room>
  );
}
