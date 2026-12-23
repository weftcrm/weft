// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { personalAccount, personalProviders } from "@weft/core";
import { redirect } from "next/navigation";
import { personalScope } from "./scope";

type Provider = (typeof personalProviders)[number];

/** Only the provider and the outcome reach the address, never a code. */
function done(provider: Provider, result: string): never {
  redirect(`/settings/ai/personal?result=${result}&provider=${provider}`);
}

function known(provider: Provider) {
  if (!personalProviders.includes(provider)) throw new Error("personal_provider");
}

export async function changeAccount(provider: Provider, action: "disconnect" | "probe") {
  known(provider);
  if (action !== "disconnect" && action !== "probe") throw new Error("personal_action");
  const result = await personalAccount(await personalScope(), provider, action);
  if (action === "disconnect") redirect("/settings/ai/personal");
  done(provider, result.state === "verified" ? "verified" : "failed");
}

export async function connectAccount(
  provider: Provider,
  previous: { next?: string } | null,
  form: FormData,
) {
  known(provider);
  const scope = await personalScope();
  if (form.get("cancel") === "1") {
    const cancelled = await personalAccount(scope, provider, "disconnect");
    // A failed cancel keeps the steps on screen and says so; the person can retry.
    if (cancelled.state !== "available")
      return { ...(previous ?? {}), cancelFailed: true as const };
    redirect("/settings/ai/personal");
  }
  const login = previous?.next
    ? { attempt: previous.next, code: String(form.get("code") ?? "").trim() }
    : undefined;
  const result = await personalAccount(scope, provider, "connect", undefined, login);
  if (result.challenge) return result.challenge;
  if (result.state === "busy") done(provider, "busy");
  if (result.state === "connected" || (login && result.state === "available"))
    done(provider, "connected");
  // A refused code ended its attempt: the card offers a new sign-in in place.
  if (login) return { failed: true as const };
  done(provider, "failed");
}
