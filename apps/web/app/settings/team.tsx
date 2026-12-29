// SPDX-License-Identifier: AGPL-3.0-only
// The team section of the settings (slice S10): the sites, the people, and the
// roles and sites of each person, for the person of a full session.
//
// What it lists comes from the database as that person may see it (readTeam,
// readSites, readRoles of @weft/core): people no bundle of theirs reaches are
// not there, and a field no matching bundle names comes back empty, so the page
// shows it as not visible. The forms it offers follow the person's bundles too,
// but only as a convenience: every form is checked again on the server and in
// the database (actions.ts).
//
// S11 adds, for whoever may see them (the owner): whether each person is
// active and has two-step sign-in, with the buttons to reset it, deactivate and
// reactivate; and whether each role requires two-step sign-in, with a switch.
// No button is offered for oneself; the database refuses it anyway.
import {
  type Bundle,
  bundlesOffer,
  PERSON_CREATED_REF,
  type PersonAccess,
  type PersonActor,
  type Role,
  type RoleRequirement,
  readBundles,
  readRoleRequirements,
  readRoles,
  readRoleTemplates,
  readSiteHours,
  readSiteKeys,
  readSites,
  readTeam,
  readTeamAccess,
  SITE_CREATED_REF,
  type Site,
  type SiteHoursView,
  type SiteKeyView,
  type TeamMember,
} from "@weft/core";
import type { Connection } from "@weft/core/assistants";
import { useId } from "react";
import type { Locale } from "../../i18n/locale";
import type { MessageKey, Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { CONTACTS_PATH, givesContacts } from "../../lib/contacts";
import { businessPool } from "../../lib/database";
import type { TeamDone, TeamError } from "../../lib/forms";
import { PASSWORD_LENGTH } from "../../lib/password";
import { Avatar } from "../../ui/avatar";
import { Icon } from "../../ui/icon";
import { FormError, Input } from "../../ui/input";
import { DraftForm } from "../../ui/kept-forms";
import { command } from "../../ui/page-commands";
import { whenAvailable } from "../contacts/read";
import {
  addPerson,
  addRole,
  addSite,
  deactivateAction,
  reactivateAction,
  resetSecondFactorAction,
  setRequirementAction,
  setRoles,
  setSites,
} from "./actions";
import { Connections } from "./assistants";
import { People } from "./people";
import { SiteHoursPart } from "./site-hours";
import { SiteKeyPart } from "./site-key";

interface Team {
  bundles: Bundle[];
  members: TeamMember[];
  sites: Site[];
  roles: Role[];
  access: PersonAccess[];
  requirements: RoleRequirement[];
  templates: Omit<Bundle, "scope">[];
  /** The opening hours of the sites that the person may change. */
  hours: readonly SiteHoursView[];
  /** The keys of their websites. */
  keys: readonly SiteKeyView[];
}

/**
 * What `person` may see of the team, or undefined when the database is not
 * configured, or when the database refuses the person's session to one of the
 * reads (42501): each read checks the session again, so a session that stops
 * being a full one while the page renders (a role that starts to require
 * two-step sign-in, a deactivation) shows no team rather than an error.
 */
export async function readTeamFor(person: PersonActor): Promise<Team | undefined> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return undefined;
  try {
    const [bundles, members, sites, roles, access, requirements, templates, hours, keys] =
      await Promise.all([
        readBundles(pool, companyId, person),
        readTeam(pool, companyId, person),
        readSites(pool, companyId, person),
        readRoles(pool, companyId, person),
        readTeamAccess(pool, companyId, person),
        readRoleRequirements(pool, companyId, person),
        readRoleTemplates(pool, companyId, person),
        whenAvailable("site_hours_for", () => readSiteHours(pool, companyId, person)),
        whenAvailable("site_keys_for", () => readSiteKeys(pool, companyId, person)),
      ]);
    return {
      bundles,
      members,
      sites,
      roles,
      access,
      requirements,
      templates,
      hours: hours ?? [],
      keys: keys ?? [],
    };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "42501") return undefined;
    throw error;
  }
}

function roleLabel(t: Translate, role: Role): string {
  return role.readyKey === null
    ? (role.name ?? "")
    : t(`settings.team.role.${role.readyKey}` as MessageKey);
}

/** The names of `ids` among `known`, in the order of `known`. */
function namesOf<T extends { id: string }>(
  known: readonly T[],
  ids: readonly string[],
  label: (item: T) => string,
): string[] {
  return known.filter((item) => ids.includes(item.id)).map(label);
}

function Choices<T extends { id: string }>({
  legend,
  name,
  options,
  chosen,
  label,
}: {
  legend: string;
  name: string;
  options: readonly T[];
  chosen: readonly string[];
  label: (item: T) => string;
}) {
  const id = useId();
  return (
    <fieldset className="choices">
      <legend className="field__label">{legend}</legend>
      {options.map((option) => (
        <label className="choices__option" key={option.id} htmlFor={`${id}${option.id}`}>
          <input
            id={`${id}${option.id}`}
            type="checkbox"
            name={name}
            value={option.id}
            defaultChecked={chosen.includes(option.id)}
          />
          {label(option)}
        </label>
      ))}
    </fieldset>
  );
}

/** One button that sends `person` to `action`. */
function PersonButton({
  action,
  person,
  label,
}: {
  action: (form: FormData) => Promise<void>;
  person: string;
  label: string;
}) {
  return (
    <form className="form form--inline" action={action}>
      <input type="hidden" name="person" value={person} />
      <button type="submit" className="button">
        {label}
      </button>
    </form>
  );
}

/** Whether a person is active and has two-step sign-in, and the owner's buttons for them. */
function PersonAccessPart({
  t,
  access,
  self,
  canReset,
  canActivate,
}: {
  t: Translate;
  access: PersonAccess | undefined;
  self: boolean;
  canReset: boolean;
  canActivate: boolean;
}) {
  if (access === undefined) return null;
  const { id, active, secondFactor, required } = access;
  return (
    <div className="team__access">
      {active === null ? null : (
        <p className="team__detail" data-active={String(active)}>
          {`${t("settings.team.access.status")}: ${t(
            active ? "settings.team.access.active" : "settings.team.access.deactivated",
          )}`}
        </p>
      )}
      {secondFactor === null ? null : (
        <p className="team__detail" data-second-factor={String(secondFactor)}>
          {`${t("settings.team.access.secondFactor")}: ${t(
            secondFactor ? "settings.team.access.on" : "settings.team.access.off",
          )}${required === true ? ` (${t("settings.team.access.required")})` : ""}`}
        </p>
      )}
      {!self && canReset && secondFactor === true ? (
        <PersonButton
          action={resetSecondFactorAction}
          person={id}
          label={t("settings.team.access.reset")}
        />
      ) : null}
      {!self && canActivate && active !== null ? (
        <PersonButton
          action={active ? deactivateAction : reactivateAction}
          person={id}
          label={t(active ? "settings.team.access.deactivate" : "settings.team.access.reactivate")}
        />
      ) : null}
    </div>
  );
}

/** Whether each role requires two-step sign-in, with a switch for each but the owner's. */
function RequirementPart({
  t,
  roles,
  requirements,
  canSet,
  label,
}: {
  t: Translate;
  roles: readonly Role[];
  requirements: readonly RoleRequirement[];
  canSet: boolean;
  label: (role: Role) => string;
}) {
  if (requirements.length === 0) return null;
  const known = new Map(requirements.map((item) => [item.id, item.required]));
  return (
    <>
      <h3 className="team__heading">{t("settings.team.requirement.heading")}</h3>
      <p className="room__text">{t("settings.team.requirement.intro")}</p>
      <ul className="team__list" data-team="requirements">
        {roles
          .filter((role) => known.has(role.id))
          .map((role) => {
            const required = known.get(role.id) === true;
            return (
              <li key={role.id} data-role={role.id} data-required={String(required)}>
                <span>
                  {`${label(role)}: ${t(
                    required ? "settings.team.requirement.on" : "settings.team.requirement.off",
                  )}`}
                </span>
                {canSet && role.readyKey !== "owner" ? (
                  <form className="form form--inline" action={setRequirementAction}>
                    <input type="hidden" name="role" value={role.id} />
                    <input type="hidden" name="required" value={required ? "off" : "on"} />
                    <button type="submit" className="button">
                      {t(
                        required
                          ? "settings.team.requirement.turnOff"
                          : "settings.team.requirement.turnOn",
                      )}
                    </button>
                  </form>
                ) : null}
              </li>
            );
          })}
      </ul>
    </>
  );
}

export function TeamSection({
  t,
  me,
  team,
  connections = [],
  locale = "en",
  audit = false,
  done,
  error,
}: {
  t: Translate;
  /** The id of the person who reads the page. */
  me: string;
  team: Team;
  audit?: boolean;
  connections?: Connection[];
  locale?: Locale;
  done: TeamDone | undefined;
  error: TeamError | undefined;
}) {
  const { bundles, members, sites, roles, access, requirements } = team;
  const offers = (resource: string, operation: "create" | "update", fields: string[]) =>
    bundlesOffer(bundles, resource, operation, fields);
  const canAddSite = offers("site", "create", ["name"]);
  const canAddPerson = offers("user", "create", ["name", "email"]);
  const canSetRoles = offers("user", "update", ["roles"]);
  const canSetSites = offers("user", "update", ["sites"]);
  const canReset = offers("user", "update", ["second_factor"]);
  const canActivate = offers("user", "update", ["active"]);
  // The list bar needs both: it changes the status and gives the contacts.
  const canGive = givesContacts(bundles) && offers("contact", "update", ["status"]);
  const canSetRequirement = offers("role", "update", ["second_factor"]);
  const accessOf = new Map(access.map((item) => [item.id, item]));
  const role = (item: Role) => roleLabel(t, item);
  const site = (item: Site) => item.name;
  const hidden = t("settings.team.hidden");

  return (
    <section className="room__section" aria-labelledby="team">
      <h2 className="room__heading" id="team">
        {t("settings.team.heading")}
      </h2>
      <p className="room__text">{t("settings.team.intro")}</p>
      {done === undefined ? null : (
        <p className="form__notice" role="status">
          {t(`settings.team.done.${done}`)}
        </p>
      )}
      <FormError
        text={error === undefined ? undefined : t(`settings.team.error.${error}`, PASSWORD_LENGTH)}
      />

      <h3 className="team__heading">{t("settings.team.sites")}</h3>
      {sites.length === 0 ? (
        <p className="room__text">{t("settings.team.sites.none")}</p>
      ) : (
        <ul className="team__list" data-team="sites">
          {sites.map((item) => (
            <li key={item.id}>{item.name}</li>
          ))}
        </ul>
      )}
      {canAddSite ? (
        <form
          className="form form--inline team__add-site"
          action={addSite}
          {...command("site", t("settings.team.site.add"), "L", SITE_CREATED_REF)}
        >
          <Input name="name" label={t("settings.team.site.name")} autoComplete="off" />
          <button type="submit" className="button">
            {t("settings.team.site.add")}
          </button>
        </form>
      ) : null}

      <SiteHoursPart
        t={t}
        locale={locale}
        views={team.hours}
        names={new Map(sites.map((item) => [item.id, item.name]))}
      />
      <SiteKeyPart
        locale={locale}
        views={team.keys}
        names={new Map(sites.map((item) => [item.id, item.name]))}
      />

      {team.templates.length > 0 ? (
        <details>
          <summary className="team__heading">{t("settings.team.custom.add")}</summary>
          <DraftForm className="form" save={addRole}>
            <Input name="name" label={t("settings.team.custom.name")} autoComplete="off" />
            <label>
              <input type="checkbox" name="required" />
              {t("settings.team.custom.required")}
            </label>
            <h4>{t("settings.team.custom.permissions")}</h4>
            {team.templates.map((template) => {
              const key = [template.resource, template.operation, ...template.fields].join(".");
              const term = (value: string) => t(("settings.team.term." + value) as MessageKey);
              const label = [
                term(template.resource),
                term(template.operation),
                template.fields.map(term).join(", "),
              ].join(" · ");
              return (
                <fieldset key={key} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                  <legend>{label}</legend>
                  {template.resource === "plugin" ? (
                    // Company records have no site and no assignee: the whole company or nothing.
                    <>
                      <p>{t("settings.team.custom.reserved")}</p>
                      <input type="hidden" name={"scope" + key} value="all" />
                    </>
                  ) : (
                    <select name={"scope" + key} aria-label={label} defaultValue="own">
                      {(["own", "site", "all"] as const).map((scope) => (
                        <option key={scope} value={scope}>
                          {t(`settings.team.custom.${scope}`)}
                        </option>
                      ))}
                    </select>
                  )}
                  {template.fields.map((field) => (
                    <label key={field} style={{ display: "block" }}>
                      <input type="checkbox" name={key} value={field} />
                      {term(field)}
                    </label>
                  ))}
                </fieldset>
              );
            })}
            <button className="button" type="submit">
              {t("settings.team.custom.add")}
            </button>
          </DraftForm>
        </details>
      ) : null}

      <h3 className="team__heading">{t("settings.team.people")}</h3>
      {members.length === 0 ? (
        <p className="room__text">{t("settings.team.people.none")}</p>
      ) : (
        <People
          label={t("settings.team.filter")}
          empty={t("settings.team.noMatches")}
          rows={members.map((member) => ({
            id: member.id,
            text: [member.name, member.email].filter(Boolean).join(" "),
            content: (
              <>
                <div className="team__identity">
                  <Avatar name={member.name} />
                  <div>
                    <p className="team__name">
                      <strong>{member.name ?? hidden}</strong>
                      {member.email === null ? null : <span>{` · ${member.email}`}</span>}
                    </p>
                    <p className="team__detail">
                      {`${t("settings.team.roles")}: ${
                        member.roleIds === null
                          ? hidden
                          : namesOf(roles, member.roleIds, role).join(", ") ||
                            t("settings.team.roles.none")
                      }`}
                    </p>
                    <p className="team__detail">
                      {`${t("settings.team.person.sites")}: ${
                        member.siteIds === null
                          ? hidden
                          : namesOf(sites, member.siteIds, site).join(", ") ||
                            t("settings.team.person.sites.none")
                      }`}
                    </p>
                  </div>
                  {canGive && member.siteIds !== null ? (
                    <a className="team__audit" href={`${CONTACTS_PATH}?person=${member.id}`}>
                      <Icon name="users" size={15} />
                      {t(
                        member.id === me ? "settings.team.contacts.self" : "settings.team.contacts",
                      )}
                    </a>
                  ) : null}
                  {audit ? (
                    <a className="team__audit" href={`/settings/audit?actor=${member.id}`}>
                      <Icon name="history" size={15} />
                      {t("history.audit.heading")}
                    </a>
                  ) : null}
                </div>
                <PersonAccessPart
                  t={t}
                  access={accessOf.get(member.id)}
                  self={member.id === me}
                  canReset={canReset}
                  canActivate={canActivate}
                />
                {canSetRoles && member.roleIds !== null ? (
                  <form className="form" action={setRoles}>
                    <input type="hidden" name="person" value={member.id} />
                    <Choices
                      legend={t("settings.team.roles")}
                      name="role"
                      options={roles}
                      chosen={member.roleIds}
                      label={role}
                    />
                    <button type="submit" className="button">
                      {t("settings.team.roles.save")}
                    </button>
                  </form>
                ) : null}
                {connections.some((c) => c.person === member.id) && (
                  <div className="team__assistants">
                    <h4 className="field__label">{t("assist.heading")}</h4>
                    <Connections
                      t={t}
                      locale={locale}
                      connections={connections.filter((c) => c.person === member.id)}
                    />
                  </div>
                )}
                {canSetSites && member.siteIds !== null && sites.length > 0 ? (
                  <form className="form" action={setSites}>
                    <input type="hidden" name="person" value={member.id} />
                    <Choices
                      legend={t("settings.team.person.sites")}
                      name="site"
                      options={sites}
                      chosen={member.siteIds}
                      label={site}
                    />
                    <button type="submit" className="button">
                      {t("settings.team.person.sites.save")}
                    </button>
                  </form>
                ) : null}
              </>
            ),
          }))}
        />
      )}

      <RequirementPart
        t={t}
        roles={roles}
        requirements={requirements}
        canSet={canSetRequirement}
        label={role}
      />

      {canAddPerson ? (
        <>
          <h3 className="team__heading">{t("settings.team.person.new")}</h3>
          <p className="room__text">{t("settings.team.person.hint")}</p>
          <form
            className="form team__add-person"
            action={addPerson}
            {...command("team", t("settings.team.person.add"), "P", PERSON_CREATED_REF)}
          >
            <Input name="name" label={t("settings.team.person.name")} autoComplete="off" />
            <Input
              name="email"
              label={t("settings.team.person.email")}
              type="email"
              autoComplete="off"
            />
            <Input
              name="password"
              label={t("settings.team.person.password")}
              hint={t("settings.team.person.password.hint", PASSWORD_LENGTH)}
              type="password"
              autoComplete="new-password"
            />
            <Input
              name="confirm"
              label={t("settings.team.person.confirm")}
              type="password"
              autoComplete="new-password"
            />
            <button type="submit" className="button button--primary">
              {t("settings.team.person.add")}
            </button>
          </form>
        </>
      ) : null}
    </section>
  );
}
