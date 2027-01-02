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
