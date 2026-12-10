// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The form of the reset page. The token of the link arrives in the fragment of
// the address (#token=...), which the browser sends to no server. The form reads
// it once, keeps it in memory, and removes it from the address bar and the
// history entry at once, so it is not shown, bookmarked or copied with the
// address. The token is added to the form's data when it is sent; it is never
// written into the page.
import Link from "next/link";
import { useActionState, useEffect, useState } from "react";
import { FormError, Input } from "../../ui/input";
import { type ResetPasswordState, resetPassword } from "./actions";

const FRAGMENT = /^#token=(wpr_[A-Za-z0-9_-]{43})$/;

export interface ResetFormTexts {
  password: string;
  passwordHint: string;
  confirm: string;
  submit: string;
  missing: string;
  again: string;
  errors: Record<NonNullable<ResetPasswordState["error"]>, string>;
}

export function ResetPasswordForm({
  texts,
  forgotPath,
}: {
  texts: ResetFormTexts;
  forgotPath: string;
}) {
  // undefined until the fragment is read; "" when the address holds no token.
  const [token, setToken] = useState<string | undefined>(undefined);
  useEffect(() => {
    const match = FRAGMENT.exec(window.location.hash);
    setToken(match?.[1] ?? "");
    if (window.location.hash !== "") {
      window.history.replaceState(window.history.state, "", window.location.pathname);
    }
  }, []);
  const [state, send, pending] = useActionState((previous: ResetPasswordState, form: FormData) => {
    form.set("token", token ?? "");
    return resetPassword(previous, form);
  }, {});

  if (token === undefined) return null;
  if (token === "") {
    return (
      <>
        <FormError text={texts.missing} />
        <p className="room__text">
          <Link href={forgotPath}>{texts.again}</Link>
        </p>
      </>
    );
  }
  return (
    <>
      <form className="form" action={send}>
        <FormError text={state.error === undefined ? undefined : texts.errors[state.error]} />
        <Input
          name="password"
          label={texts.password}
          hint={texts.passwordHint}
          type="password"
          autoComplete="new-password"
        />
        <Input name="confirm" label={texts.confirm} type="password" autoComplete="new-password" />
        <button type="submit" className="button button--primary" disabled={pending}>
          {texts.submit}
        </button>
      </form>
      {state.error === "link" ? (
        <p className="room__text">
          <Link href={forgotPath}>{texts.again}</Link>
        </p>
      ) : null}
    </>
  );
}
