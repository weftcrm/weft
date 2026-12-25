// SPDX-License-Identifier: AGPL-3.0-only
// The owner of the company switches the address suggestions on: a key of their own, and a yes to
// what leaves Weft. Nobody else sees this section.
import {
  ADDRESS_CONNECTOR,
  type AddressView,
  addressSettings,
  changeConnector,
  type PersonActor,
  readAddressView,
  switchAddresses,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { Locale } from "../../i18n/locale";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { requirePerson } from "../../lib/visitor";
import { Input } from "../../ui/input";

const TERMS = "https://cloud.google.com/maps-platform/terms";
const PRIVACY = "https://policies.google.com/privacy";

function scope(actor: PersonActor) {
  const business = businessPool();
  const companyId = instanceCompanyId();
  if (!business || !companyId) throw new Error("Missing instance");
  return { business, companyId, actor };
}

async function change(form: FormData): Promise<boolean> {
  const context = scope(await requirePerson(await headers()));
  const op = form.get("op");
  if (op === "off") return switchAddresses(context, null);
  const owner = (await readAddressView(context))?.owner;
  if (!owner) return false;
  const vault = (token: string | null) =>
    changeConnector(context, {
      installation: owner.installation,
      connector: ADDRESS_CONNECTOR.id,
      reference: owner.reference,
      origin: ADDRESS_CONNECTOR.origin,
      token,
    });
  if (op === "remove") {
    await switchAddresses(context, null);
    return vault(null);
  }
  if (op !== "on" || form.get("accept") !== "yes") return false;
  const key = String(form.get("key") ?? "").trim();
  if (key === "") return owner.reference !== null && switchAddresses(context, owner.reference);
  if (!(await vault(key))) return false;
  const saved = (await readAddressView(context))?.owner?.reference ?? null;
  return saved !== null && switchAddresses(context, saved);
}

async function save(form: FormData) {
  "use server";
  let done = false;
  try {
    done = await change(form);
  } catch (error) {
    logEvent("connectors.unavailable", error);
  }
  revalidatePath("/settings");
  redirect(`/settings?address=${done ? "saved" : "error"}#address`);
}

export async function Address(actor: PersonActor, locale: Locale, failed: boolean) {
  const view = await readAddressView(scope(actor)).catch(() => null);
  return view?.owner ? renderAddress(view.on, view.owner, locale, failed) : null;
}

export function renderAddress(
  on: boolean,
  owner: NonNullable<AddressView["owner"]>,
  locale: Locale,
  failed: boolean,
) {
  const texts = addressSettings[locale];
  const number = new Intl.NumberFormat(locale);
  const day = new Intl.DateTimeFormat(locale, { dateStyle: "long" });
  const fill = (text: string, values: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? "");
  const at = (value: string | null) => (value === null ? "" : day.format(new Date(value)));
  const limit = number.format(owner.limit);
  const saved = owner.reference !== null;
  return (
    <section id="address" className="room__section" aria-labelledby="settings-address">
      <h2 className="room__heading" id="settings-address">
        {texts.title}
      </h2>
      <p className="room__text">{texts.intro}</p>
      {failed ? (
        <p className="form__error" role="alert">
          {texts.failed}
        </p>
      ) : null}
      <p>
        {on ? fill(texts.isOn, { name: owner.by ?? "", date: at(owner.at) }) : texts.isOff}{" "}
        {fill(texts.used, { used: number.format(owner.used), limit })}
      </p>
      {on && owner.problem !== null ? (
        <p role="alert">{fill(texts[owner.problem], { date: at(owner.problemAt) })}</p>
      ) : null}
      {on && owner.used >= owner.limit ? <p role="alert">{texts.full}</p> : null}
      {on ? null : (
        <>
          <p>{texts.sends}</p>
          <p>{texts.keeps}</p>
          <p>{fill(texts.costs, { limit })}</p>
          <p>
            <a href={TERMS}>{texts.terms}</a> · <a href={PRIVACY}>{texts.privacy}</a>
          </p>
        </>
      )}
      <div className="form">
        <form action={save} className="form">
          {on ? null : (
            <>
              <Input
                name="key"
                type="password"
                label={texts.key}
                hint={saved ? `${texts.keyHint} ${texts.keyKept}` : texts.keyHint}
                autoComplete="new-password"
                required={!saved}
              />
              <label className="choices__option">
                <input type="checkbox" name="accept" value="yes" required />
                {texts.accept}
              </label>
            </>
          )}
          <button
            type="submit"
            className={on ? "button" : "button button--primary"}
            name="op"
            value={on ? "off" : "on"}
          >
            {on ? texts.off : texts.on}
          </button>
        </form>
        {saved ? (
          <form action={save}>
            <button type="submit" className="button" name="op" value="remove">
              {texts.remove}
            </button>
          </form>
        ) : null}
      </div>
    </section>
  );
}
