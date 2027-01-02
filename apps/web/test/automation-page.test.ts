// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import AutomationPage from "../app/settings/automation/page";
import { translator } from "../i18n/translate";

const register = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", () => ({ automationRegister: register, automationTrigger: () => "status" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../lib/auth", () => ({ isOwner: async () => true }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => {},
  requirePerson: async () => ({ id: "owner" }),
}));
vi.mock("../i18n/request", () => ({
  requestTranslator: async () => translator("it"),
  requestLocale: async () => "it",
}));

async function render(entry: object) {
  register.mockResolvedValueOnce([entry]);
  return renderToStaticMarkup(await AutomationPage({ searchParams: Promise.resolve({}) }));
}

it("gives a restricted owner only a neutral row without status, repair advice or commands", async () => {
  const html = await render({ kind: "restricted", id: "abcd1234" });
  expect(html).toContain("Gestita da un titolare con accesso alla sede");
  expect(html).not.toMatch(/<form|<button|<time|<details|Ripristina|Revisione|In pausa|Attiva/);
});

const rule = {
  id: "abcd1234",
  kind: "rule",
  name: "Controllo",
  effect: "plugin",
  authorId: "owner",
  author: "Giulia",
  enabled: true,
  choices: [{ id: "owner", name: "Giulia" }],
  revision: "rev",
  version: 2,
  offer: { site: "Centro", rights: ["plugin"], target: {}, warning: true },
};

it("lets the current person finish earlier work and uses one term for the service and the plugin record", async () => {
  const html = await render(rule);
  expect(html).toContain("lascia che il responsabile attuale lo completi");
  expect(html).toContain("Affida a un responsabile di servizio");
  expect(html).toContain("crea una scheda del plugin");
  expect(html).toContain("Creare la scheda prevista dal plugin");
  expect(html).not.toMatch(/servizio dedicato|assegna la regola a una persona|\brecord\b/i);
});

it("names the changed destination and separates one-event decisions from permission renewal", async () => {
  const html = await render({
    ...rule,
    effect: "task",
    serviceId: "service",
    hold: "backlog",
    paused: true,
    canDecline: true,
    event: { code: "12ab35cd", version: 1, replaceable: true },
    offer: {
      ...rule.offer,
      rights: ["task"],
      target: { recipient: "Giulia" },
      previous: { recipient: "Marco" },
    },
    serviceLog: [
      { op: "access", version: 1, loss: "permissions", outside: true, at: "2027-01-02T10:00:00Z" },
    ],
  });
  for (const label of [
    "Esegui con il destinatario attuale",
    "Rifiuta questo evento",
    "Conferma i permessi e riattiva",
    "12ab35cd",
    "Giulia",
    "Marco",
    "fuori da Weft",
    "Manca un permesso necessario",
  ])
    expect(html).toContain(label);
});

it("offers both decisions after closure and explains why closing does not release work", async () => {
  const entry = {
    ...rule,
    paused: true,
    canDecline: true,
    choices: [],
    event: { code: "12ab35cd", version: 1, replaceable: true },
    offer: { ...rule.offer, target: { recipient: "Giulia" } },
  };
  const open = await render({ ...entry, serviceId: "service", hold: "backlog" });
  expect(open).toContain("Se c’è un evento bloccato, resterà in attesa");
  const closed = await render({ ...entry, serviceId: null, hold: "closed" });
  for (const text of [
    "Esegui con il destinatario attuale",
    "Rifiuta questo evento",
    "La scelta sarà salvata",
    "Giulia",
    "12ab35cd",
  ])
    expect(closed).toContain(text);
  expect(closed).not.toMatch(/<select|responsabile attuale lo completi/);
});

it("offers only closure on the erased handle and explains a merge to a source reader", async () => {
  const erased = await render({ kind: "erased", id: "abcd1234", revision: "fresh" });
  expect(erased).toContain("Contatto cancellato");
  expect(erased).toContain("Conferma chiusura");
  expect(erased.match(/<form/g)).toHaveLength(1);
  expect(erased).not.toMatch(/<time|<select|Revisione|Riattiva|Giulia/);
  const merged = await render({
    ...rule,
    serviceId: "service",
    merged: true,
    paused: true,
    hold: "access",
    offer: null,
    choices: [],
  });
  expect(merged).toContain("Il contatto è stato unito");
  expect(merged).toContain("Conferma chiusura");
  expect(merged).not.toContain("Ripristina i permessi");
});

it("keeps an eligible successor available after closure when the owner can approve only the current revision", async () => {
  const html = await render({
    ...rule,
    serviceId: null,
    hold: "closed",
    paused: true,
    authorId: null,
    choices: [{ id: "successor", name: "Alex" }],
  });
  expect(html).toContain('value="successor"');
  expect(html).not.toContain('value="owner"');
});
