// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useRouter } from "next/navigation";
import { type ReactNode, useActionState, useEffect, useId, useRef, useState } from "react";
import { Submit } from "../../../../ui/submit";
import { delay, pollStatus, readPastedCode, statusRequest, submitOnce } from "./signin";

type Challenge = { address: string; next?: string; device?: string; confirm?: true } | null;

/** Texts of one card, already translated with the provider's name. */
export type ConnectTexts = {
  offer: string;
  connect: string;
  expired: string;
  reconnect: string;
  stepOpen: string;
  open: string;
  stepPaste: string;
  paste: string;
  pasteHint: string;
  code: string;
  refused: string;
  invalid: string;
  yourCode: string;
  copyOpen: string;
  confirmOpen: string;
  copyFailed: string;
  stepType: string;
  stepConfirm: string;
  waiting: string;
  pending: string;
  timeout: string;
  cancel: string;
  opens: string;
};

function Step({ mark, done, children }: { mark: string; done?: boolean; children: ReactNode }) {
  return (
    <li className="signin__step">
      <span
        className={done ? "signin__mark signin__mark--done" : "signin__mark"}
        aria-hidden="true"
      >
        {done ? "✓" : mark}
      </span>
      <div className="signin__body">{children}</div>
    </li>
  );
}

/** Polls the person's own status while a device sign-in or a reloaded attempt is open. */
function useWaiting(provider: string, active: boolean) {
  const router = useRouter();
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const stop = () => controller.abort();
    window.addEventListener("pagehide", stop);
    pollStatus({ provider, signal: controller.signal, request: statusRequest, wait: delay }).then(
      (end) => {
        if (end === "timeout") setTimedOut(true);
        else if (end !== "stopped")
          router.replace(
            `/settings/ai/personal?result=${end === "connected" ? "connected" : "incomplete"}&provider=${provider}`,
          );
      },
    );
    return () => {
      window.removeEventListener("pagehide", stop);
      controller.abort();
    };
  }, [provider, active, router]);
  return timedOut;
}

export function Connect({
  provider,
  label,
  badge,
  signingIn,
  outcome,
  action,
  texts,
  initial,
}: {
  provider: string;
  label: string;
  /** The badge of the state the server read. */
  badge: ReactNode;
  /** The "sign-in in progress" badge, shown while the steps are on screen. */
  signingIn: ReactNode;
  outcome?: ReactNode;
  action: (previous: Challenge, form: FormData) => Promise<Challenge>;
  texts: ConnectTexts;
  initial: "available" | "expired" | "pending";
}) {
  const [details, submit] = useActionState(action, null);
  const heading = (
    <>
      {/* The badge sits beside the heading, so the heading names only the program. */}
      <div className="signin-card__heading">
        <h2 className="room__heading">{label}</h2>
        {details ? signingIn : badge}
      </div>
      {/* A new attempt replaces the result of the previous one. */}
      {!details && outcome}
    </>
  );
  return (
    <>
      {heading}
      <ConnectBody
        provider={provider}
        details={details}
        submit={submit}
        texts={texts}
        initial={initial}
      />
    </>
  );
}

function ConnectBody({
  provider,
  details,
  submit,
  texts,
  initial,
}: {
  provider: string;
  details: Challenge;
  submit: (form: FormData) => void;
  texts: ConnectTexts;
  initial: "available" | "expired" | "pending";
}) {
  const waiting = !!details?.device || (!details && initial === "pending");
  const timedOut = useWaiting(provider, waiting);
  const cancel = (
    <form action={submit} className="signin__cancel">
      <button className="button button--ghost" type="submit" name="cancel" value="1">
        {texts.cancel}
      </button>
    </form>
  );
  if (!details && initial !== "pending")
    return (
      <form action={submit} className="signin">
        <p className="room__text">{initial === "expired" ? texts.expired : texts.offer}</p>
        <Submit primary label={initial === "expired" ? texts.reconnect : texts.connect} />
      </form>
    );
  if (!details)
    return (
      <div className="signin">
        <p className="room__text">{texts.pending}</p>
        <Waiting texts={texts} timedOut={timedOut} />
        {cancel}
      </div>
    );
  return (
    <div className="signin">
      {details.next ? (
        <Paste details={details} submit={submit} texts={texts} />
      ) : (
        <Device details={details} texts={texts} timedOut={timedOut} />
      )}
      {cancel}
    </div>
  );
}

function Waiting({ texts, timedOut }: { texts: ConnectTexts; timedOut: boolean }) {
  return timedOut ? (
    <p className="signin__notice signin__notice--bad" role="alert">
      {texts.timeout}
    </p>
  ) : (
    <p className="signin__notice" role="status">
      <span className="signin__spinner" aria-hidden="true" /> {texts.waiting}
    </p>
  );
}

function Opens({ label, texts }: { label: string; texts: ConnectTexts }) {
  return (
    <>
      {label}
      <span className="visually-hidden"> ({texts.opens})</span>
      <span aria-hidden="true"> ↗</span>
    </>
  );
}

function Paste({
  details,
  submit,
  texts,
}: {
  details: NonNullable<Challenge>;
  submit: (form: FormData) => void;
  texts: ConnectTexts;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [opened, setOpened] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const once = useRef(
    submitOnce((code) => {
      if (field.current) field.current.value = code;
      form.current?.requestSubmit();
    }),
  );
  return (
    <ol className="signin__steps">
      <Step mark="1" done={opened}>
        <p className="signin__text">{texts.stepOpen}</p>
        <a
          className="button"
          href={details.address}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => setOpened(true)}
        >
          <Opens label={texts.open} texts={texts} />
        </a>
      </Step>
      <Step mark="2">
        <p className="signin__text">{texts.stepPaste}</p>
        <form ref={form} action={submit} className="signin__paste">
          <button
            className="button button--primary signin__wide"
            type="button"
            onClick={async () => {
              // The only place the clipboard is read: after this click.
              const read = await readPastedCode(navigator.clipboard);
              if ("code" in read) {
                setMessage(null);
                once.current.offer(read.code);
              } else {
                setMessage("refused" in read ? texts.refused : texts.invalid);
                field.current?.focus();
              }
            }}
          >
            {texts.paste}
          </button>
          {message && (
            <p className="signin__notice signin__notice--bad" role="alert">
              {message}
            </p>
          )}
          <p className="signin__hint">{texts.pasteHint}</p>
          <div className="field">
            <label className="field__label" htmlFor={id}>
              {texts.code}
            </label>
            <input
              ref={field}
              id={id}
              className="field__input"
              type="password"
              name="code"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={2048}
              onPaste={(event) => {
                const text = event.clipboardData.getData("text");
                if (once.current.offer(text)) event.preventDefault();
              }}
            />
          </div>
        </form>
      </Step>
    </ol>
  );
}

function Device({
  details,
  texts,
  timedOut,
}: {
  details: NonNullable<Challenge>;
  texts: ConnectTexts;
  timedOut: boolean;
}) {
  const [copyFailed, setCopyFailed] = useState(false);
  const code = details.device ?? "";
  return (
    <ol className="signin__steps">
      <Step mark="1">
        <p className="signin__text">{texts.yourCode}</p>
        <p className="signin__code">
          <code>{code}</code>
        </p>
        <a
          className="button button--primary signin__wide"
          href={details.address}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            // Copy without delaying the link, so the click still opens the provider page.
            const clipboard = navigator.clipboard;
            if (!clipboard?.writeText) setCopyFailed(true);
            else clipboard.writeText(code).catch(() => setCopyFailed(true));
          }}
        >
          <Opens label={details.confirm ? texts.confirmOpen : texts.copyOpen} texts={texts} />
        </a>
        {copyFailed && (
          <p className="signin__notice signin__notice--bad" role="alert">
            {texts.copyFailed}
          </p>
        )}
      </Step>
      <Step mark="2">
        <p className="signin__text">{details.confirm ? texts.stepConfirm : texts.stepType}</p>
        <Waiting texts={texts} timedOut={timedOut} />
      </Step>
    </ol>
  );
}
