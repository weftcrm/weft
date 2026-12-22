// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useActionState } from "react";
import { Submit } from "../../../../ui/submit";

type Challenge = { address: string; next?: string; device?: string } | null;

export function Connect({
  action,
  connect,
  open,
  code,
  finish,
  cancel,
  pending,
}: {
  action: (previous: Challenge, form: FormData) => Promise<Challenge>;
  connect: string;
  open: string;
  code: string;
  finish: string;
  cancel: string;
  pending: string | undefined;
}) {
  const [details, submit] = useActionState(action, null);
  if (!details && !pending)
    return (
      <form action={submit}>
        <Submit label={connect} />
      </form>
    );
  return (
    <>
      {details ? (
        <p role="status">
          <a href={details.address} target="_blank" rel="noopener noreferrer">
            {open}
          </a>{" "}
          {details.device && <code>{details.device}</code>}
        </p>
      ) : (
        <p role="status">{pending}</p>
      )}
      {details?.next ? (
        <form action={submit}>
          <label>
            {code}
            <input type="password" autoComplete="off" name="code" required maxLength={2048} />
          </label>
          <Submit label={finish} />
        </form>
      ) : (
        <a className="button" href="/settings/ai/personal">
          {finish}
        </a>
      )}
      <form action={submit}>
        <button className="button" type="submit" name="cancel" value="1">
          {cancel}
        </button>
      </form>
    </>
  );
}
