// SPDX-License-Identifier: AGPL-3.0-only
// The address of a contact in a form: a field, with suggestions when the owner switched them on.
import { addressSettings, CONTACT_LIMITS } from "@weft/core";
import type { Translate } from "../../i18n/translate";
import { Input } from "../../ui/input";
import { AddressField } from "./address-field";

export function AddressInput({
  t,
  suggest,
  contact,
  hint,
  defaultValue,
}: {
  t: Translate;
  suggest: boolean;
  contact: string | null;
  hint?: string;
  defaultValue?: string;
}) {
  const field = {
    label: t("contacts.field.address"),
    hint,
    maxLength: CONTACT_LIMITS.address,
    ...(defaultValue !== undefined && { defaultValue }),
  };
  if (!suggest) return <Input name="address" autoComplete="off" required={false} {...field} />;
  const found = [1, 2, 3, 4, 5].map((count) => t("contacts.address.found", { count }));
  return (
    <AddressField
      {...field}
      contact={contact}
      texts={{
        list: t("contacts.address.list"),
        found,
        source: addressSettings.source,
        sourceColor: addressSettings.sourceColor,
      }}
    />
  );
}
