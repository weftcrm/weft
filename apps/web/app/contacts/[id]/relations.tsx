// SPDX-License-Identifier: AGPL-3.0-only
import { CONTACT_LIMITS, type ContactRelations } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { CONTACT_DONE, CONTACT_ERRORS, contactPath } from "../../../lib/contacts";
import { errorKey } from "../../../lib/forms";
import { FormError, Input, Select } from "../../../ui/input";
import { setRelationAction } from "../actions";

function typeLabel(t: Translate, type: string): string {
  if (type === "family" || type === "related") return t(`contacts.relations.type.${type}`);
  return type;
}

export function Relations({
  t,
  contactId,
  view,
  search,
  done,
  error,
}: {
  t: Translate;
  contactId: string;
  view: ContactRelations;
  search: string;
  done: unknown;
  error: unknown;
}) {
  const notice = errorKey(CONTACT_DONE, done) === "relation";
  const problem = errorKey(CONTACT_ERRORS, error);
  const options = view.candidates.flatMap(({ id, name, siteName, types }) =>
    types.map((type) => ({
      value: `${id}:${type}`,
      label:
        siteName === null
          ? t("contacts.relations.option", { name, type: typeLabel(t, type) })
          : t("contacts.relations.option.site", { name, site: siteName, type: typeLabel(t, type) }),
    })),
  );

  return (
    <section className="room__section" id="relations" aria-labelledby="contact-relations">
      <h2 className="room__heading" id="contact-relations">
        {t("contacts.relations")}
      </h2>
      {notice ? (
        <p className="form__notice" role="status">
          {t("contacts.done.relation")}
        </p>
      ) : null}
      <FormError
        text={problem === undefined ? undefined : t(`contacts.error.${problem}`, CONTACT_LIMITS)}
      />
      {view.relations.length === 0 ? (
        <p className="room__text">{t("contacts.relations.empty")}</p>
      ) : (
        <ul className="duplicates__list" data-testid="contact-relations">
          {view.relations.map((relation) => {
            const alternatives = relation.types.filter((type) => type !== relation.type);
            return (
              <li key={relation.id} className="duplicates__item">
                <a href={contactPath(relation.id)}>{relation.name ?? t("contacts.hidden")}</a>
                <span>{typeLabel(t, relation.type)}</span>
                {alternatives.length > 0 ? (
                  <form className="form form--inline" action={setRelationAction}>
                    <input type="hidden" name="contact" value={contactId} />
                    <input type="hidden" name="related" value={relation.id} />
                    <input type="hidden" name="expectedType" value={relation.type} />
                    <Select
                      name="type"
                      label={t("contacts.relations.changeType")}
                      options={alternatives.map((type) => ({
                        value: type,
                        label: typeLabel(t, type),
                      }))}
                    />
                    <button className="button" type="submit">
                      {t("contacts.relations.change")}
                    </button>
                  </form>
                ) : null}
                {relation.types.length > 0 ? (
                  <form className="form form--inline" action={setRelationAction}>
                    <input type="hidden" name="contact" value={contactId} />
                    <input type="hidden" name="related" value={relation.id} />
                    <input type="hidden" name="expectedType" value={relation.type} />
                    <button className="button" type="submit">
                      {t("contacts.relations.remove")}
                    </button>
                  </form>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {view.canAdd ? (
        <>
          <form className="form form--inline" action={`${contactPath(contactId)}#relations`}>
            <Input
              name="relatedSearch"
              type="search"
              label={t("contacts.relations.search")}
              autoComplete="off"
              defaultValue={search}
              required={false}
            />
            <button type="submit" className="button">
              {t("contacts.relations.find")}
            </button>
          </form>
          {view.moreCandidates ? (
            <p className="room__text">{t("contacts.relations.more")}</p>
          ) : null}
          {options.length > 0 ? (
            <form className="form form--inline" action={setRelationAction}>
              <input type="hidden" name="contact" value={contactId} />
              <Select
                name="pair"
                label={t("contacts.relations.picker")}
                options={[{ value: "", label: t("contacts.relations.choose") }, ...options]}
              />
              <button type="submit" className="button button--primary">
                {t("contacts.relations.add")}
              </button>
            </form>
          ) : (
            <p className="room__text">{t("contacts.relations.noCandidates")}</p>
          )}
        </>
      ) : null}
    </section>
  );
}
