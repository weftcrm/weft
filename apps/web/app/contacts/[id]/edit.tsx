// SPDX-License-Identifier: AGPL-3.0-only
// The window that corrects a contact: the parts of the form of a new contact, with the values of
// today. Each field carries the value the person read, so a save never writes over the change of
// a colleague. The database decides again (migration 0159).
import {
  CONTACT_DETAILS_CHANGED_REF,
  CONTACT_KINDS,
  CONTACT_LIMITS,
  CONTACT_SOURCES,
  type ContactDetail,
  type ContactDetailsOpen,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { changeDetailsAction, checkDetailsAction } from "../actions";
import { AddressInput } from "../address-input";
import { NewContactForm } from "../new/form";
import { RecordDialog } from "./record-controls";

export function EditContact({
  t,
  contact,
  open,
  suggest,
  back,
}: {
  t: Translate;
  contact: ContactDetail;
  open: ContactDetailsOpen;
  /** Whether the address field suggests. */
  suggest: boolean;
  back: string;
}) {
  const may = (field: ContactDetailsOpen["fields"][number]) => open.fields.includes(field);
  const was = (name: string, value: string | null) => (
    <input type="hidden" name={`was:${name}`} value={value ?? ""} />
  );
  // One field for each value of today, and an empty one to add another.
  const reach = (kind: "email" | "phone") =>
    [...contact.channels.filter((channel) => channel.kind === kind), null].map((channel) => {
      const name = channel === null ? kind : `${kind}:${channel.id}`;
      return (
        <div key={name}>
          {was(name, channel?.value ?? null)}
          <Input
            name={name}
            label={t(channel === null ? `contacts.edit.add.${kind}` : `contacts.field.${kind}`)}
            hint={channel === null ? undefined : t("contacts.edit.remove")}
            type={kind === "email" ? "text" : "tel"}
            {...(kind === "email" ? { inputMode: "email" } : { maxLength: CONTACT_LIMITS.phone })}
            autoComplete="off"
            defaultValue={channel?.value ?? ""}
            required={false}
          />
        </div>
      );
    });
  return (
    <RecordDialog
      id="edit"
      label={t("contacts.edit.title")}
      close={t("shell.shortcuts.close")}
      trigger={
        <>
          {t("contacts.edit")}
          <span className="keys" aria-hidden="true">
            <kbd>E</kbd>
          </span>
        </>
      }
    >
      <h2 className="room__heading">{t("contacts.edit.title")}</h2>
      <div className="room--compose">
        <NewContactForm
          action={changeDetailsAction}
          check={checkDetailsAction}
          texts={{
            submit: t("contacts.edit.save"),
            reference: CONTACT_DETAILS_CHANGED_REF,
            confirm: t("contacts.edit.confirm"),
            title: t("contacts.edit.duplicate"),
            unchecked: t("contacts.duplicates.unchecked"),
            seen: t("contacts.duplicates.seen"),
          }}
        >
          <input type="hidden" name="contact" value={contact.id} />
          <input type="hidden" name="return" value={back} />
          {may("name") || may("source") ? (
            <fieldset>
              <legend>
                <Icon name="person" />
                {t("contacts.edit.identity")}
              </legend>
              {may("name") ? (
                <>
                  {was("name", contact.name)}
                  <Input
                    name="name"
                    label={t("contacts.field.name")}
                    autoComplete="off"
                    maxLength={CONTACT_LIMITS.name}
                    defaultValue={contact.name ?? ""}
                  />
                  {open.kind ? (
                    <>
                      {was("kind", contact.kind)}
                      <Select
                        name="kind"
                        label={t("contacts.field.kind")}
                        defaultValue={contact.kind}
                        options={CONTACT_KINDS.map((kind) => ({
                          value: kind,
                          label: t(`contacts.kind.${kind}`),
                        }))}
                      />
                    </>
                  ) : (
                    <p className="field__hint">{t("contacts.edit.kind")}</p>
                  )}
                </>
              ) : null}
              {may("source") ? (
                <>
                  {was("source", contact.source)}
                  <Select
                    name="source"
                    label={t("contacts.field.source")}
                    required={false}
                    defaultValue={contact.source ?? ""}
                    options={[
                      { value: "", label: t("contacts.new.source.none") },
                      ...CONTACT_SOURCES.map((source) => ({
                        value: source,
                        label: t(`contacts.source.${source}`),
                      })),
                    ]}
                  />
                </>
              ) : null}
            </fieldset>
          ) : null}
          {may("email") || may("phone") || may("address") ? (
            <fieldset>
              <legend>
                <Icon name="phone" />
                {t("contacts.new.channels")}
              </legend>
              {may("email") ? reach("email") : null}
              {may("phone") ? reach("phone") : null}
              {may("address") ? (
                <>
                  {was("address", contact.address)}
                  <AddressInput
                    t={t}
                    suggest={suggest}
                    contact={contact.id}
                    defaultValue={contact.address ?? ""}
                  />
                </>
              ) : null}
            </fieldset>
          ) : null}
          {may("email") || may("phone") ? (
            <p className="field__hint">{t("contacts.edit.old")}</p>
          ) : null}
        </NewContactForm>
      </div>
    </RecordDialog>
  );
}
