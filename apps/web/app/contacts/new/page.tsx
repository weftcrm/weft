// SPDX-License-Identifier: AGPL-3.0-only
// Adding a contact (slice S14): a person or a company, its name, the site that
// works with it, and, as the person's roles allow, where it came from, an
// email address, a phone number and an address. The new contact is assigned
// to the person who adds it.
//
// The form offers the sites where the person may place a contact and the
// fields a bundle of theirs lets them write, only as a convenience: the form
// is checked again on the server and in the database (actions.ts). A refused
// form comes back here with the reason only, never with what was typed.
//
// Before adding, the form warns of a possible duplicate (slice S16, form.tsx);
// the warning never stops the creation.
import { CONTACT_CREATED_REF, CONTACT_KINDS, CONTACT_LIMITS, CONTACT_SOURCES } from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestTranslator } from "../../../i18n/request";
import { CONTACT_ERRORS, CONTACTS_PATH } from "../../../lib/contacts";
import { errorKey } from "../../../lib/forms";
import { Icon } from "../../../ui/icon";
import { FormError, Input, Select } from "../../../ui/input";
import { command } from "../../../ui/page-commands";
import { Room } from "../../../ui/room";
import {
  checkDuplicatesAction,
  createContactAction,
  offerTakeAction,
  takeContactAction,
} from "../actions";
import { readNewContactFor, viewer } from "../read";
import { NewContactForm } from "./form";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("contacts.new.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

export default async function NewContactPage({
  searchParams,
}: {
  searchParams?: Promise<Query>;
} = {}) {
  const t = await requestTranslator();
  const query = (await searchParams) ?? {};
  const person = await viewer();
  if (person === undefined) notFound();
  const offer = await readNewContactFor(person);
  const error = errorKey(CONTACT_ERRORS, query.error);
  const errorText = error === undefined ? undefined : t(`contacts.error.${error}`, CONTACT_LIMITS);
  const optional = t("contacts.new.optional");
  return (
    <Room
      variant="compose"
      title={t("contacts.new.title")}
      intro={t("contacts.new.intro")}
      before={
        <a className="back" href={CONTACTS_PATH}>
          <Icon name="arrow-left" size={15} />
          {t("contacts.back")}
        </a>
      }
    >
      {offer === undefined || offer.sites.length === 0 ? (
        <section className="room__section">
          <FormError text={errorText} />
          <p className="room__text">{t("contacts.new.cannot")}</p>
        </section>
      ) : (
        <section className="room__section">
          <NewContactForm
            action={createContactAction}
            check={checkDuplicatesAction}
            takeOver={{
              offer: offerTakeAction,
              take: takeContactAction,
              texts: {
                take: t("contacts.take"),
                confirm: t("contacts.take.confirm"),
                failed: t("contacts.take.denied"),
              },
            }}
            texts={{
              submit: t("contacts.new.submit"),
              reference: CONTACT_CREATED_REF,
              confirm: t("contacts.duplicates.confirm"),
              title: t("contacts.duplicates.title"),
              seen: t("contacts.duplicates.seen"),
            }}
          >
            <FormError text={errorText} />
            <fieldset>
              <legend>
                <Icon name="person" />
                {t("contacts.new.identity")}
              </legend>
              <Select
                name="kind"
                label={t("contacts.field.kind")}
                defaultValue="person"
                options={CONTACT_KINDS.map((kind) => ({
                  value: kind,
                  label: t(`contacts.kind.${kind}`),
                }))}
              />
              <Input
                name="name"
                focusCommand={command("name", t("contacts.new.focus"), "N", CONTACT_CREATED_REF)}
                label={t("contacts.field.name")}
                hint={t("contacts.new.name.hint")}
                autoComplete="off"
                maxLength={CONTACT_LIMITS.name}
              />
              <Select
                name="site"
                label={t("contacts.field.site")}
                hint={t("contacts.new.site.hint")}
                options={offer.sites.map((site) => ({ value: site.id, label: site.name }))}
              />
              {offer.fields.has("source") ? (
                <Select
                  name="source"
                  label={t("contacts.field.source")}
                  required={false}
                  defaultValue=""
                  options={[
                    { value: "", label: t("contacts.new.source.none") },
                    ...CONTACT_SOURCES.map((source) => ({
                      value: source,
                      label: t(`contacts.source.${source}`),
                    })),
                  ]}
                />
              ) : null}
            </fieldset>
            {offer.fields.has("email") ||
            offer.fields.has("phone") ||
            offer.fields.has("address") ? (
              <fieldset>
                <legend>
                  <Icon name="phone" />
                  {t("contacts.new.channels")}
                </legend>
                {offer.fields.has("email") ? (
                  // Plain text: a browser's email field refuses or rewrites an
                  // accented domain on its own; the server converts it to ASCII.
                  <Input
                    name="email"
                    label={t("contacts.field.email")}
                    hint={optional}
                    type="text"
                    inputMode="email"
                    autoComplete="off"
                    required={false}
                  />
                ) : null}
                {offer.fields.has("phone") ? (
                  <Input
                    name="phone"
                    label={t("contacts.field.phone")}
                    hint={optional}
                    type="tel"
                    autoComplete="off"
                    maxLength={CONTACT_LIMITS.phone}
                    required={false}
                  />
                ) : null}
                {offer.fields.has("address") ? (
                  <Input
                    name="address"
                    label={t("contacts.field.address")}
                    hint={optional}
                    autoComplete="off"
                    maxLength={CONTACT_LIMITS.address}
                    required={false}
                  />
                ) : null}
              </fieldset>
            ) : null}
          </NewContactForm>
        </section>
      )}
    </Room>
  );
}
