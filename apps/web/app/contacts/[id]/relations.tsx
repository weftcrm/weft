// SPDX-License-Identifier: AGPL-3.0-only
import {
  CONTACT_LIMITS,
  type ContactRelations,
  type RelationDirection,
  type RelationType,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { CONTACT_DONE, CONTACT_ERRORS, contactPath } from "../../../lib/contacts";
import { errorKey } from "../../../lib/forms";
import { FormError, Input, Select } from "../../../ui/input";
import { setRelationAction } from "../actions";

export function typeLabel(t: Translate, type: string, direction: RelationDirection): string {
  const label =
    type === "family" || type === "related" ? t(`contacts.relations.type.${type}`) : type;
  return direction === null ? label : t(`contacts.relations.${direction}`, { type: label });
}

function choices(types: readonly RelationType[]) {
  return types.flatMap(({ key, directed }) => {
    const directions: RelationDirection[] = directed ? ["outgoing", "incoming"] : [null];
    return directions.map((direction) => ({
      type: key,
      direction,
      value: `${key}:${direction ?? ""}`,
    }));
  });
}

export function Relations({
  t,
  contactId,
  view,
  search,
  after,
  done,
  error,
}: {
  t: Translate;
  contactId: string;
  view: ContactRelations;
  search: string;
  after: string | null;
  done: unknown;
  error: unknown;
}) {
  const notice = errorKey(CONTACT_DONE, done) === "relation";
  const problem = errorKey(CONTACT_ERRORS, error);
  const options = view.candidates.flatMap(({ id, name, siteName, types }) =>
    choices(types).map(({ type, direction, value }) => ({
      value: `${id}:${value}`,
      label:
        siteName === null
          ? t("contacts.relations.option", { name, type: typeLabel(t, type, direction) })
          : t("contacts.relations.option.site", {
              name,
              site: siteName,
              type: typeLabel(t, type, direction),
            }),
    })),
  );
  function page(after: string | null) {
    const params = new URLSearchParams();
    if (search !== "") params.set("relatedSearch", search);
    if (after !== null) params.set("relationAfter", after);
    return `${contactPath(contactId)}${params.size === 0 ? "" : `?${params}`}#relations`;
  }

  return (
    <section
      className="room__section"
      id="relations"
      tabIndex={-1}
      aria-labelledby="contact-relations"
    >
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
            const alternatives = choices(relation.types).filter(
              ({ type, direction }) => type !== relation.type || direction !== relation.direction,
            );
            return (
              <li key={relation.id} className="duplicates__item">
                <a href={contactPath(relation.id)}>{relation.name ?? t("contacts.hidden")}</a>
                <span>{typeLabel(t, relation.type, relation.direction)}</span>
                {alternatives.length > 0 ? (
                  <form className="form form--inline" action={setRelationAction}>
                    <input type="hidden" name="contact" value={contactId} />
                    <input type="hidden" name="related" value={relation.id} />
                    <input type="hidden" name="expectedRevision" value={relation.revision} />
                    <Select
                      name="choice"
                      label={t("contacts.relations.changeType")}
                      options={alternatives.map(({ type, value, direction }) => ({
                        value,
                        label: typeLabel(t, type, direction),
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
                    <input type="hidden" name="expectedRevision" value={relation.revision} />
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
      {after !== null || view.next !== null ? (
        <nav className="contacts__pages" aria-label={t("contacts.relations.pages")}>
          {after !== null ? <a href={page(null)}>{t("contacts.first")}</a> : null}
          {view.next === null ? null : <a href={page(view.next)}>{t("contacts.next")}</a>}
        </nav>
      ) : null}
      {view.canAdd ? (
        <>
          <form className="form form--inline" action={`${contactPath(contactId)}#relations`}>
            <Input
              name="relatedSearch"
              type="search"
              label={t("contacts.relations.search")}
              hint={t("contacts.relations.searchHint")}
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
          ) : Array.from(search).length >= 2 ? (
            <p className="room__text">{t("contacts.relations.noCandidates")}</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
