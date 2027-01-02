// SPDX-License-Identifier: AGPL-3.0-only
// The sections of Settings > Channels, in the order of a set-up: the lines, the
// alert for who waits, what people reuse, and the simulator at the end.
import { randomUUID } from "node:crypto";
import {
  type ConversationChannelRow,
  type ConversationEnrollmentRow,
  type ConversationSequenceRow,
  type ConversationWaitRule,
  DEFAULT_QUICK_REPLIES,
  type listConversationTemplates,
  type MailSettingsView,
  type ReminderSite,
  type WebLine,
  type WhatsAppSettings,
} from "@weft/core";
import type { ReactNode } from "react";
import type { Translate } from "../../../i18n/translate";
import { channelLabelFor } from "../../../lib/conversations";
import { Input, Select, TextArea } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  changeEnrollmentAction,
  enrollSequenceAction,
  mailboxSettingsAction,
  runSequencesAction,
  saveSequenceAction,
  saveTemplateAction,
  saveWaitRuleAction,
  saveWebLineAction,
  saveWebReminderAction,
  simulateInboundAction,
  toggleChannelAction,
  whatsappSettingsAction,
} from "./actions";
import { LineControl } from "./line-control";

export interface Place {
  readonly team: readonly { id: string; name: string | null }[];
  readonly sites: readonly { id: string; name: string | null }[];
}

export interface WebSettings {
  readonly lines: readonly WebLine[];
  readonly reminders: { lines: Record<string, boolean>; sites: ReminderSite[] } | null;
}

function Section({
  id,
  title,
  intro,
  children,
  testid,
}: {
  id: string;
  title: string;
  intro?: string;
  children: ReactNode;
  testid?: string;
}) {
  return (
    <section className="room__section" aria-labelledby={id} data-testid={testid}>
      <h2 className="room__heading" id={id}>
        {title}
      </h2>
      {intro ? <p className="room__text">{intro}</p> : null}
      {children}
    </section>
  );
}

function Check({
  name,
  label,
  checked = false,
  required = false,
}: {
  name: string;
  label: string;
  checked?: boolean | undefined;
  required?: boolean;
}) {
  return (
    <label className="choices__option">
      <input type="checkbox" name={name} defaultChecked={checked} required={required} />
      {label}
    </label>
  );
}

function Operators({
  t,
  team,
  chosen,
}: {
  t: Translate;
  team: Place["team"];
  chosen: readonly string[] | undefined;
}) {
  return (
    <fieldset className="choices">
      <legend className="field__label">{t("mail.operator")}</legend>
      {team.map((person) => (
        <label key={person.id} className="choices__option">
          <input
            type="checkbox"
            name="operator"
            value={person.id}
            defaultChecked={chosen?.includes(person.id)}
          />
          {person.name}
        </label>
      ))}
    </fieldset>
  );
}

/** A line stays in the site it was opened in, so an existing one offers only that site. */
function SiteChoice({ t, sites, site }: { t: Translate; sites: Place["sites"]; site?: string }) {
  return (
    <Select
      name="site"
      label={t("mail.site")}
      {...(site ? { defaultValue: site } : {})}
      options={sites
        .filter((item) => !site || item.id === site)
        .map((item) => ({ value: item.id, label: item.name ?? "" }))}
    />
  );
}

export function ChannelList({
  t,
  channels,
}: {
  t: Translate;
  channels: readonly ConversationChannelRow[];
}) {
  return (
    <Section
      id="channels-list"
      title={t("conversations.channels.heading")}
      intro={t("conversations.channels.intro")}
      testid="conversations-channels-list"
    >
      {channels.length === 0 ? <p>{t("conversations.channels.empty")}</p> : null}
      <ul className="room__list">
        {channels.map((channel) => {
          const label = channelLabelFor(t, channel.kind, channel.lineKey, channel.label);
          return (
            <li key={channel.id}>
              <form action={toggleChannelAction} className="form form--inline">
                <span>
                  <strong>
                    <bdi>{label}</bdi>
                  </strong>{" "}
                  ·{" "}
                  {channel.active
                    ? t("conversations.channels.active")
                    : t("conversations.channels.inactive")}
                </span>
                <input
                  type="hidden"
                  name="channelLine"
                  value={`${channel.kind}:${channel.lineKey}`}
                />
                <input type="hidden" name="active" value={channel.active ? "false" : "true"} />
                <Submit
                  label={`${t(channel.active ? "conversations.channels.disable" : "conversations.channels.enable")}: ${label}`}
                  shortLabel={t(
                    channel.active
                      ? "conversations.channels.disable"
                      : "conversations.channels.enable",
                  )}
                />
              </form>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

export function Mailboxes({
  t,
  mailbox,
  team,
  sites,
}: Place & { t: Translate; mailbox: MailSettingsView }) {
  return (
    <Section id="channels-email" title={t("conversations.channel.email")}>
      {mailbox.pending ? (
        <p role="alert" className="form__notice">
          {t("mail.pending", { count: String(mailbox.pending) })}
        </p>
      ) : null}
      {mailbox.failed ? (
        <p role="alert" className="form__notice">
          {t("mail.failed", { count: String(mailbox.failed) })}
        </p>
      ) : null}
      {[...mailbox.boxes, null].map((box) => (
        <details key={box?.id ?? "new"}>
          <summary>{box ? <bdi>{box.address}</bdi> : t("mail.configure")}</summary>
          <form
            action={mailboxSettingsAction}
            className="form"
            data-testid={box ? "mail-existing" : "mail-config"}
          >
            <input type="hidden" name="operation" value="configure" />
            <Input
              name="address"
              type="email"
              label={t("mail.address")}
              autoComplete="off"
              readOnly={box !== null}
              {...(box ? { defaultValue: box.address } : {})}
            />
            <div className="field">
              <label className="field__label" htmlFor={`operator-${box?.id ?? "new"}`}>
                {t("mail.operator")}
              </label>
              <select
                className="field__input"
                id={`operator-${box?.id ?? "new"}`}
                name="operator"
                defaultValue={box?.operator}
                required
              >
                {box && !team.some((person) => person.id === box.operator) ? (
                  <option disabled value={box.operator}>
                    {t("mail.inactive")}
                  </option>
                ) : null}
                {team.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name}
                  </option>
                ))}
              </select>
            </div>
            <SiteChoice t={t} sites={sites} {...(box ? { site: box.site } : {})} />
            <Check name="delegated" label={t("mail.delegate")} checked={box?.delegated} />
            <Input
              name="purpose"
              label={t("mail.purpose")}
              autoComplete="off"
              required={false}
              pattern="[a-z][a-z0-9_.\-]{0,63}"
              defaultValue={box?.consentPurpose ?? ""}
            />
            <Input
              name="days"
              type="number"
              label={t("mail.days")}
              autoComplete="off"
              min={1}
              max={3650}
              defaultValue={String(box?.days ?? 30)}
            />
            <Submit label={t("mail.save")} />
          </form>
          {box?.delegated ? (
            <form action={mailboxSettingsAction} className="form">
              <input type="hidden" name="operation" value="revoke" />
              <input type="hidden" name="box" value={box.id} />
              <Submit label={`${t("mail.revoke")} ${box.address}`} />
            </form>
          ) : null}
        </details>
      ))}
      <details>
        <summary>{t("mail.oppose")}</summary>
        <form action={mailboxSettingsAction} className="form">
          <input type="hidden" name="operation" value="oppose" />
          <Input name="sender" type="email" label={t("mail.opposition")} autoComplete="off" />
          <Submit label={t("mail.oppose")} />
        </form>
      </details>
    </Section>
  );
}

export function WhatsAppBusiness({
  t,
  settings,
  team,
  sites,
}: Place & { t: Translate; settings: WhatsAppSettings }) {
  return (
    <Section id="channels-whatsapp-business" title="WhatsApp Business">
      <ul className="room__text">
        <li>{t("wa.pending", { count: String(settings.pending) })}</li>
        <li>{t("wa.ignored", { count: String(settings.ignored) })}</li>
        <li>{t("wa.oversize", { count: String(settings.oversize) })}</li>
      </ul>
      {settings.unprocessed ? (
        <p className="room__text">
          <a href="/plugins/conversations/unprocessed" download>
            {t("wa.export", { count: String(settings.unprocessed) })}
          </a>
        </p>
      ) : null}
      {[...settings.lines, null].map((line) => (
        <details key={line?.line ?? "new"} data-testid={line ? "wa-line" : "wa-new"}>
          <summary>{line ? <bdi>{`WhatsApp ${line.line}`}</bdi> : t("webLine.add")}</summary>
          <form className="form" action={whatsappSettingsAction}>
            <Input
              name="account"
              label="WhatsApp Business Account ID"
              autoComplete="off"
              readOnly={line !== null}
              {...(line ? { defaultValue: line.account } : {})}
            />
            <Input
              name="line"
              label="Phone Number ID"
              autoComplete="off"
              readOnly={line !== null}
              {...(line ? { defaultValue: line.line } : {})}
            />
            <SiteChoice t={t} sites={sites} {...(line ? { site: line.site } : {})} />
            <Operators t={t} team={team} chosen={line?.operators} />
            <Check name="delegated" label={t("wa.delegate")} checked={line?.delegated} />
            <Input
              name="purpose"
              label={t("mail.purpose")}
              autoComplete="off"
              required={false}
              defaultValue={line?.purpose ?? ""}
            />
            <Input
              name="days"
              type="number"
              label={t("mail.days")}
              autoComplete="off"
              required={false}
              min={1}
              max={3650}
              defaultValue={String(line?.days ?? 30)}
            />
            {(
              [
                ["app", "App secret"],
                ["verify", "Verify token"],
                ["token", "Access token"],
              ] as const
            ).map(([name, label]) => (
              <Input
                key={name}
                name={name}
                label={label}
                type="password"
                autoComplete="new-password"
                required={false}
              />
            ))}
            <div className="form form--inline">
              <button type="submit" className="button" name="operation" value="save">
                {t("mail.save")}
              </button>
              {line?.delegated ? (
                <button type="submit" className="button" name="operation" value="revoke">
                  {t("wa.revoke")}
                </button>
              ) : null}
            </div>
          </form>
        </details>
      ))}
    </Section>
  );
}

export function WhatsAppWeb({ t, web, team, sites }: Place & { t: Translate; web: WebSettings }) {
  const { reminders } = web;
  return (
    <Section id="channels-whatsapp-web" title="WhatsApp Web" testid="web-lines">
      {[...web.lines, null].map((line) => (
        <details key={line?.session ?? "new-line"}>
          <summary>{line ? <bdi>{line.label}</bdi> : t("webLine.add")}</summary>
          {line?.ignored ? (
            <p role="alert" className="form__notice">
              {t("webLine.clock")} {line.ignored}
            </p>
          ) : null}
          {line?.conflict ? (
            <p role="alert" className="form__notice">
              {t("webLine.conflict")}
            </p>
          ) : null}
          {line ? (
            <LineControl
              session={line.session}
              labels={{
                status: t("webLine.status"),
                start: t("webLine.start"),
                qr: t("webLine.qr"),
                logout: t("webLine.logout"),
                expired: t("webLine.expired"),
              }}
              states={{
                created: t("webLine.state.disconnected"),
                initializing: t("webLine.state.connecting"),
                authenticating: t("webLine.state.connecting"),
                qr_ready: t("webLine.state.qr_ready"),
                ready: t("webLine.state.ready"),
                disconnected: t("webLine.state.disconnected"),
                action_required: t("webLine.state.action_required"),
                failed: t("webLine.state.failed"),
              }}
            />
          ) : null}
          <form className="form" action={saveWebLineAction}>
            <Input
              name="label"
              label={t("webLine.label")}
              autoComplete="off"
              readOnly={line !== null}
              {...(line ? { defaultValue: line.label } : {})}
            />
            <Input
              name="session"
              label={t("webLine.session")}
              autoComplete="off"
              readOnly={line !== null}
              {...(line ? { defaultValue: line.session } : {})}
            />
            <Input
              name="phone"
              label={t("wa.phone")}
              autoComplete="off"
              readOnly={line !== null}
              {...(line ? { defaultValue: line.phone } : {})}
            />
            <SiteChoice t={t} sites={sites} {...(line ? { site: line.site } : {})} />
            <Operators t={t} team={team} chosen={line?.operators} />
            <Check name="delegated" label={t("wa.delegate")} checked={line?.delegated} />
            <Input
              name="purpose"
              label={t("mail.purpose")}
              autoComplete="off"
              required={false}
              defaultValue={line?.purpose ?? ""}
            />
            <Input
              name="minute"
              type="number"
              label={t("webLine.minute")}
              autoComplete="off"
              min={1}
              defaultValue={String(line?.minute ?? 5)}
            />
            <Input
              name="daily"
              type="number"
              label={t("webLine.daily")}
              autoComplete="off"
              required={false}
              min={1}
              defaultValue={line?.daily ? String(line.daily) : ""}
            />
            <Check name="risk" label={t("webLine.risk")} />
            <Input
              name="apiKey"
              type="password"
              label={t("webLine.apiKey")}
              autoComplete="new-password"
              required={line === null}
            />
            <Input
              name="secret"
              type="password"
              label={t("webLine.secret")}
              autoComplete="new-password"
              required={line === null}
            />
            {line === null ? <Check name="ack" label={t("webLine.warning")} required /> : null}
            {line && reminders ? (
              <>
                <input type="hidden" name="remindersShown" value="1" />
                <Check
                  name="reminders"
                  label={t("webLine.reminders")}
                  checked={reminders.lines[line.session] === true}
                />
              </>
            ) : null}
            <Submit label={t("webLine.save")} />
          </form>
        </details>
      ))}
      {reminders
        ? sites.map((site) => {
            const saved = reminders.sites.find((item) => item.site === site.id);
            return (
              <details key={`reminder-${site.id}`} data-testid="web-reminder-site">
                <summary>
                  {t("reminder.settings")} · {site.name}
                </summary>
                <form className="form" action={saveWebReminderAction}>
                  <input type="hidden" name="site" value={site.id} />
                  <Select
                    name="line"
                    label={t("reminder.line")}
                    required={false}
                    defaultValue={saved?.line ?? ""}
                    options={[
                      { value: "", label: t("reminder.anyLine") },
                      ...web.lines
                        .filter((line) => line.site === site.id)
                        .map((line) => ({ value: line.session, label: line.label })),
                    ]}
                  />
                  <Input
                    name="hours"
                    type="number"
                    label={t("reminder.hours")}
                    autoComplete="off"
                    min={2}
                    max={168}
                    defaultValue={String((saved?.offset ?? 1440) / 60)}
                  />
                  <Input
                    name="from"
                    type="time"
                    label={t("reminder.from")}
                    autoComplete="off"
                    defaultValue={saved?.from ?? "09:00"}
                  />
                  <Input
                    name="until"
                    type="time"
                    label={t("reminder.until")}
                    autoComplete="off"
                    defaultValue={saved?.until ?? "19:00"}
                  />
                  <Select
                    name="locale"
                    label={t("reminder.locale")}
                    defaultValue={saved?.locale ?? "it"}
                    options={[
                      { value: "it", label: "Italiano" },
                      { value: "en", label: "English" },
                    ]}
                  />
                  <Input
                    name="purpose"
                    label={t("reminder.purpose")}
                    hint={t("reminder.purposeHelp")}
                    autoComplete="off"
                    required={false}
                    defaultValue={saved?.purpose ?? ""}
                  />
                  <Submit label={t("reminder.save")} />
                </form>
              </details>
            );
          })
        : null}
    </Section>
  );
}

export function WaitRule({ t, rule }: { t: Translate; rule: ConversationWaitRule }) {
  return (
    <Section id="channels-wait" title={t("conversations.waitRule.heading")}>
      <form className="form" action={saveWaitRuleAction} data-testid="conversations-wait-rule-form">
        <Input
          name="unansweredMinutes"
          type="number"
          label={t("conversations.waitRule.minutes")}
          autoComplete="off"
          min={1}
          max={10080}
          defaultValue={String(rule.unansweredMinutes)}
        />
        <Select
          name="enabled"
          label={t("conversations.waitRule.status")}
          defaultValue={rule.enabled ? "true" : "false"}
          options={[
            { value: "true", label: t("conversations.channels.active") },
            { value: "false", label: t("conversations.channels.inactive") },
          ]}
        />
        <Submit label={t("conversations.waitRule.submit")} />
      </form>
    </Section>
  );
}

export function Templates({
  t,
  templates,
  editable,
}: {
  t: Translate;
  templates: Awaited<ReturnType<typeof listConversationTemplates>>;
  editable: boolean;
}) {
  return (
    <Section id="channels-templates" title={t("conversations.templates.heading")}>
      <ul className="room__list" data-testid="conversations-templates-list">
        {(templates.length ? templates : DEFAULT_QUICK_REPLIES).map((item) => (
          <li key={`${item.kind}:${item.slug}`}>
            <strong>
              <bdi>{item.title}</bdi>
            </strong>{" "}
            (<code>{item.slug}</code>)
            <p className="room__text">
              <bdi>{item.body}</bdi>
            </p>
          </li>
        ))}
      </ul>
      {editable ? (
        <details>
          <summary>{t("conversations.templates.add")}</summary>
          <form
            className="form"
            action={saveTemplateAction}
            data-testid="conversations-template-form"
          >
            <Select
              name="kind"
              label={t("conversations.templates.kind")}
              defaultValue="quick_reply"
              options={[
                { value: "quick_reply", label: t("conversations.templates.quickReply") },
                { value: "template", label: t("conversations.templates.template") },
              ]}
            />
            <Input name="slug" label={t("conversations.templates.slug")} autoComplete="off" />
            <Input name="title" label={t("conversations.templates.title")} autoComplete="off" />
            <TextArea name="body" label={t("conversations.templates.body")} rows={2} />
            <Submit label={t("conversations.templates.submit")} />
          </form>
        </details>
      ) : null}
    </Section>
  );
}

export function Sequences({
  t,
  sequences,
  enrollments,
  owner,
}: {
  t: Translate;
  sequences: readonly ConversationSequenceRow[];
  enrollments: readonly ConversationEnrollmentRow[];
  owner: boolean;
}) {
  const available = sequences.filter((item) => item.active && item.triggerKind === "manual");
  return (
    <Section
      id="channels-sequences"
      title={t("conversations.sequences.heading")}
      testid="conversations-sequences"
    >
      {sequences.length === 0 ? (
        <p className="room__text">{t("conversations.sequences.empty")}</p>
      ) : (
        <ul className="room__list" data-testid="conversations-sequences-list">
          {sequences.map((item) => (
            <li key={item.id}>
              <strong>
                <bdi>{item.name}</bdi>
              </strong>{" "}
              (<code>{item.slug}</code> · <code>{item.id.slice(0, 8)}</code> ·{" "}
              {channelLabelFor(
                t,
                item.channelKind,
                item.lineKey,
                `${item.channelKind}:${item.lineKey}`,
              )}{" "}
              ·{" "}
              {item.stepCount === 1
                ? t("conversations.sequences.oneStep")
                : t("conversations.sequences.stepsCount", { count: item.stepCount })}
              )
              {item.hold && (
                <>
                  {" · "}
                  <strong>
                    {t(
                      owner && item.hold === "access"
                        ? "conversations.sequences.access"
                        : owner && item.hold === "resuming"
                          ? "automation.starting"
                          : "automation.paused",
                    )}
                  </strong>
                  {owner && (
                    <>
                      {" · "}
                      <a
                        aria-label={`${t("automation.title")} · ${item.name} · ${item.id.slice(0, 8)}`}
                        href={`/settings/automation#sequence-${item.id}`}
                      >
                        {t("automation.title")}
                      </a>
                    </>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {owner ? (
        <details>
          <summary>{t("conversations.sequences.add")}</summary>
          <form
            className="form"
            action={saveSequenceAction}
            data-testid="conversations-sequence-form"
          >
            <Input name="slug" label={t("conversations.sequences.slug")} autoComplete="off" />
            <Input name="name" label={t("conversations.sequences.name")} autoComplete="off" />
            <Select
              name="channelLine"
              label={t("conversations.simulate.channel")}
              defaultValue="simulated:sales"
              options={[
                { value: "simulated:sales", label: t("conversations.channel.sales") },
                { value: "simulated:support", label: t("conversations.channel.support") },
                { value: "email:default", label: t("conversations.channel.email") },
                { value: "whatsapp_web:sales", label: "WhatsApp Web · sales" },
              ]}
            />
            <TextArea name="step1Body" label={t("conversations.sequences.step1Body")} rows={2} />
            <Input
              name="step1Delay"
              type="number"
              label={t("conversations.sequences.step1Delay")}
              autoComplete="off"
              required={false}
              min={0}
              defaultValue="0"
            />
            <TextArea
              name="step2Body"
              label={t("conversations.sequences.step2Body")}
              rows={2}
              required={false}
            />
            <Input
              name="step2Delay"
              type="number"
              label={t("conversations.sequences.step2Delay")}
              autoComplete="off"
              required={false}
              min={0}
              defaultValue="30"
            />
            <Submit label={t("conversations.sequences.submit")} />
          </form>
        </details>
      ) : null}

      <h3 className="room__heading">{t("conversations.enrollments.heading")}</h3>
      {enrollments.length === 0 ? (
        <p className="room__text">{t("conversations.enrollments.empty")}</p>
      ) : (
        <ul className="room__list" data-testid="conversations-enrollments-list">
          {enrollments.map((item) => {
            const op =
              item.state === "active"
                ? "pause"
                : item.state === "paused" || item.state === "stopped_channel"
                  ? "resume"
                  : null;
            return (
              <li key={item.id} data-testid={`enrollment-${item.id}`}>
                <p className="room__text">
                  <strong>
                    <bdi>{item.sequenceName}</bdi>
                  </strong>{" "}
                  · <bdi>{item.contactName}</bdi> ·{" "}
                  {t(`conversations.enrollments.state.${item.state}`)} ·{" "}
                  {t("conversations.enrollments.step", {
                    current: String(item.currentStep),
                    total: String(item.totalSteps),
                  })}
                </p>
                {item.lastError === "channel_missing" ? (
                  <p
                    className="form__notice"
                    role="status"
                    data-testid="enrollment-channel-missing"
                  >
                    {t("conversations.notice.channel_missing")}
                  </p>
                ) : null}
                {op ? (
                  <form action={changeEnrollmentAction}>
                    <input type="hidden" name="enrollmentId" value={item.id} />
                    <input type="hidden" name="expectedRevision" value={item.revision} />
                    <input type="hidden" name="op" value={op} />
                    <Submit label={t(`conversations.enrollments.${op}`)} />
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {available.length > 0 ? (
        <form
          className="form"
          action={enrollSequenceAction}
          data-testid="conversations-enroll-form"
        >
          <input type="hidden" name="intentId" value={randomUUID()} />
          <Select
            name="sequenceId"
            label={t("conversations.enrollments.sequence")}
            options={available.map((item) => ({
              value: item.id,
              label: `${item.name} · ${item.id.slice(0, 8)}`,
            }))}
          />
          <Input
            name="contactId"
            label={t("conversations.enrollments.contactId")}
            hint={t("conversations.enrollments.contactId.hint")}
            autoComplete="off"
          />
          <Submit label={t("conversations.enrollments.submit")} />
        </form>
      ) : null}
      {owner ? (
        <form
          className="form"
          action={runSequencesAction}
          data-testid="conversations-run-sequences"
        >
          <Submit label={t("conversations.sequences.runDue")} />
        </form>
      ) : null}
    </Section>
  );
}

export function Simulator({ t, mail }: { t: Translate; mail: boolean }) {
  return (
    <Section
      id="channels-simulator"
      title={t("conversations.simulate.section")}
      intro={t("conversations.simulate.intro")}
    >
      <details>
        <summary>{t("conversations.simulate.heading")}</summary>
        <form
          className="form"
          action={simulateInboundAction}
          data-testid="conversations-simulate-form"
        >
          <Select
            name="channelLine"
            label={t("conversations.simulate.channel")}
            defaultValue="email:default"
            options={[
              { value: "email:default", label: t("conversations.channel.email") },
              { value: "simulated:sales", label: t("conversations.channel.sales") },
              { value: "simulated:support", label: t("conversations.channel.support") },
            ]}
          />
          <Input
            name="contactId"
            label={t("conversations.simulate.contactId")}
            autoComplete="off"
            required={false}
          />
          <Input
            name="peerName"
            label={t("conversations.simulate.peerName")}
            autoComplete="off"
            required={false}
          />
          <Input
            name="peerAddress"
            type="email"
            label={t("conversations.simulate.peerAddress")}
            autoComplete="off"
            required={false}
          />
          <Input
            name="subject"
            label={t("conversations.simulate.subject")}
            autoComplete="off"
            required={false}
          />
          <TextArea name="body" label={t("conversations.simulate.body")} rows={2} />
          <Submit label={t("conversations.simulate.submit")} />
        </form>
      </details>
      {mail ? (
        <details>
          <summary>{t("mail.simulate")}</summary>
          <form className="form" data-testid="mail-simulate" action={mailboxSettingsAction}>
            <input type="hidden" name="operation" value="simulate" />
            <Check name="authenticated" label={t("mail.authenticated")} />
            <Input name="address" type="email" label={t("mail.address")} autoComplete="off" />
            <Input
              name="sender"
              type="email"
              label={t("conversations.simulate.peerAddress")}
              autoComplete="off"
            />
            <Input name="messageId" label="Message-ID" autoComplete="off" />
            <Input name="parent" label="In-Reply-To" autoComplete="off" required={false} />
            <Input
              name="subject"
              label={t("conversations.simulate.subject")}
              autoComplete="off"
              required={false}
            />
            <TextArea name="body" label={t("conversations.simulate.body")} />
            <Submit label={t("mail.simulate")} />
          </form>
        </details>
      ) : null}
    </Section>
  );
}
