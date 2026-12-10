// SPDX-License-Identifier: AGPL-3.0-only
// The sign-in, setup and enrolment pages without a database.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SetupPage from "../../app/setup/page";
import SignInPage, { generateMetadata as signInMetadata } from "../../app/sign-in/page";
import TwoFactorPage from "../../app/two-factor/page";
import { resetFakeRequest } from "../fake-request";
import { expectEnds } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const query = (values: Record<string, string> = {}) => ({ searchParams: Promise.resolve(values) });

describe("sign-in page", () => {
  beforeEach(() => resetFakeRequest());

  it("asks for email and password, with no way to sign up", async () => {
    const html = renderToStaticMarkup(await SignInPage(query()));
    expect(html).toContain('<h1 class="room__title">Sign in</h1>');
    expect(html).toMatch(/<input [^>]*type="email"[^>]*name="email"/);
    expect(html).toMatch(
      /<input [^>]*type="password"[^>]*autoComplete="current-password"[^>]*name="password"/,
    );
    expect(html).not.toMatch(/sign.?up|register/i);
    expect(await signInMetadata()).toEqual({ title: "Sign in · Weft" });
  });

  it("says why it was refused, in Italian too, and shows nothing it does not know", async () => {
    resetFakeRequest({ cookie: "it" });
    const html = renderToStaticMarkup(await SignInPage(query({ error: "credentials" })));
    expect(html).toContain('<h1 class="room__title">Accedi</h1>');
    expect(html).toContain(
      'role="alert">L&#x27;email o la password non sono giuste. Dopo troppi tentativi sbagliati, l&#x27;accesso resta bloccato per un po&#x27;.</p>',
    );
    const unknown = renderToStaticMarkup(await SignInPage(query({ error: "<b>hi</b>" })));
    expect(unknown).not.toContain('role="alert"');
    expect(unknown).not.toContain("hi</b>");
  });
});

describe("setup page", () => {
  const saved = { url: process.env.WEFT_DATABASE_URL, company: process.env.WEFT_COMPANY_ID };

  beforeEach(() => {
    resetFakeRequest();
    delete process.env.WEFT_DATABASE_URL;
    delete process.env.WEFT_COMPANY_ID;
  });

  afterEach(() => {
    for (const [name, value] of [
      ["WEFT_DATABASE_URL", saved.url],
      ["WEFT_COMPANY_ID", saved.company],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("does not exist without a database and a company", async () => {
    await expectEnds(SetupPage(query()), { notFound: true });
    process.env.WEFT_COMPANY_ID = "6f1c7a52-35a4-4a43-9d6c-1f0c2a7e7c11";
    await expectEnds(SetupPage(query()), { notFound: true });
  });
});

describe("enrolment page", () => {
  beforeEach(() => resetFakeRequest());

  it("sends a visitor who is not signed in to the sign-in page", async () => {
    await expectEnds(TwoFactorPage({ searchParams: Promise.resolve({}) }), {
      redirect: "/sign-in",
      status: 307,
    });
  });
});
