// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useRouter } from "next/navigation";
import { type ReactNode, useActionState, useEffect, useId, useRef, useState } from "react";
import { SIGN_IN_PATH } from "../../../../lib/access";
import { Submit } from "../../../../ui/submit";
import {
  type Challenge,
  delay,
  onCard,
  oneAtATime,
  type PollEnd,
  pollStatus,
  readPastedCode,
  statusRequest,
  submitGuard,
  submitOnce,
} from "./signin";

type Steps = {
  address: string;
  next?: string;
  device?: string;
  confirm?: true;
  sendFailed?: true;
};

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
  cancelFailed: string;
  failed: string;
  retrying: string;
  sendFailed: string;
  sessionEnded: string;
  signIn: string;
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

/** Polls the person's own status while a device sign-in or a reloaded attempt is
 * open. Stopping (cancel, unmount, pagehide) aborts the request in flight, and an
 * answer that still arrives afterwards is ignored. */
function useWaiting(
  provider: string,
  active: boolean,
  ended: (end: Extract<PollEnd, "session" | "refused"> | null) => void,
) {
  const router = useRouter();
  const [timedOut, setTimedOut] = useState(false);
  const [trouble, setTrouble] = useState(false);
  const onEnd = useRef(ended);
  onEnd.current = ended;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const stop = () => controller.abort();
    window.addEventListener("pagehide", stop);
    pollStatus({
      provider,
      signal: controller.signal,
      request: statusRequest,
      wait: delay,
      trouble: setTrouble,
    }).then((end) => {
      if (controller.signal.aborted || end === "stopped") return;
      if (end === "timeout") return setTimedOut(true);
      // A refused session or request is final: the code leaves the page and
      // nothing is asked again.
      if (end === "session" || end === "refused") return onEnd.current(end);
      onEnd.current(null);
      router.replace(
        `/settings/ai/personal?result=${end === "connected" ? "connected" : "incomplete"}&provider=${provider}`,
      );
    });
    return () => {
      window.removeEventListener("pagehide", stop);
      controller.abort();
    };
  }, [provider, active, router]);
  return { timedOut, trouble };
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
  const [state, submit, pending] = useActionState(onCard(action), null);
  // Why polling stopped for good, until the next answer.
  const [halt, setHalt] = useState<"session" | "refused" | null>(null);
  // Steps whose polling ended, or whose cancel went through, stay off screen
  // until the next answer.
  const [endedFor, setEndedFor] = useState<Challenge>(null);
  // Polling stops as soon as a cancel is submitted. A cancel that went through
  // redirects and leaves the answer unchanged; one that failed returns a new answer.
  const [cancelling, setCancelling] = useState(false);
  const cancelFrom = useRef<{ state: Challenge; sent: boolean } | null>(null);
  useEffect(() => {
    const from = cancelFrom.current;
    if (!from) return;
    if (pending) {
      from.sent = true;
      return;
    }
    // The render right after the click can come before the request starts.
    if (!from.sent) return;
    if (from.state === state) setEndedFor(state);
    cancelFrom.current = null;
    setCancelling(false);
  }, [pending, state]);
  const live = state && state !== endedFor ? state : null;
  const steps: Steps | null = live?.address ? (live as Steps) : null;
  if (!live && halt === "session")
    return (
      <>
        <div className="signin-card__heading">
          <h2 className="room__heading">{label}</h2>
          {badge}
        </div>
        <p className="signin__notice signin__notice--bad" role="alert">
          {texts.sessionEnded} <a href={SIGN_IN_PATH}>{texts.signIn}</a>
        </p>
      </>
    );
  return (
    <>
      {/* The badge sits beside the heading, so the heading names only the program. */}
      <div className="signin-card__heading">
        <h2 className="room__heading">{label}</h2>
        {steps ? signingIn : badge}
      </div>
      {/* A new attempt replaces the result of the previous one. */}
      {!live && outcome}
      <ConnectBody
        provider={provider}
        state={live ?? (halt === "refused" ? { failed: true } : null)}
        steps={steps}
        submit={submit}
        pending={pending}
        texts={texts}
        initial={!live && endedFor ? "available" : initial}
        ended={(end) => {
          setEndedFor(state);
          setHalt(end);
        }}
        cancelling={cancelling}
        cancel={() => {
          cancelFrom.current = { state, sent: false };
          setCancelling(true);
        }}
      />
    </>
  );
}

function ConnectBody({
  provider,
  state,
  steps,
  submit,
  pending,
  texts,
  initial,
  ended,
  cancelling,
  cancel: startCancel,
}: {
  provider: string;
  state: Challenge;
  steps: Steps | null;
  submit: (form: FormData) => void;
  pending: boolean;
  texts: ConnectTexts;
  initial: "available" | "expired" | "pending";
  ended: (end: "session" | "refused" | null) => void;
  cancelling: boolean;
  cancel: () => void;
}) {
  const reloaded = !steps && !state?.failed && initial === "pending";
  const waiting = (!!steps?.device || reloaded) && !cancelling;
  const { timedOut, trouble } = useWaiting(provider, waiting, ended);
  const cancel = (
    // Polling stops before the cancel request leaves.
    <form
      action={submit}
      className="signin__cancel"
      onSubmit={(event) => {
        if (cancelling) return event.preventDefault();
        startCancel();
      }}
    >
      <input type="hidden" name="cancel" value="1" />
      {state?.cancelFailed && !cancelling && (
        <p className="signin__notice signin__notice--bad" role="alert">
          {texts.cancelFailed}
        </p>
      )}
      <button
        className="button button--ghost"
        type="submit"
        disabled={cancelling}
        aria-busy={cancelling}
      >
        {texts.cancel}
      </button>
    </form>
  );
  if (!steps && !reloaded)
    return (
      <form action={submit} className="signin">
        {state?.failed && (
          <p className="signin__notice signin__notice--bad" role="alert">
            {texts.failed}
          </p>
        )}
        <p className="room__text">{initial === "expired" ? texts.expired : texts.offer}</p>
        <Submit primary label={initial === "expired" ? texts.reconnect : texts.connect} />
      </form>
    );
  if (!steps)
    return (
      <div className="signin">
        <p className="room__text">{texts.pending}</p>
        <Waiting texts={texts} timedOut={timedOut} trouble={trouble} />
        {cancel}
      </div>
    );
  return (
    <div className="signin">
      {steps.next ? (
        <Paste steps={steps} submit={submit} pending={pending} texts={texts} />
      ) : (
        <Device steps={steps} texts={texts} timedOut={timedOut} trouble={trouble} />
      )}
      {cancel}
    </div>
  );
}

function Waiting({
  texts,
  timedOut,
  trouble,
}: {
  texts: ConnectTexts;
  timedOut: boolean;
  trouble: boolean;
}) {
  return timedOut ? (
    <p className="signin__notice signin__notice--bad" role="alert">
      {texts.timeout}
    </p>
  ) : (
    <p className="signin__notice" role="status">
      <span className="signin__spinner" aria-hidden="true" />{" "}
      {/* Several unanswered reads in a row: still asking, the code stays above. */}
      {trouble ? texts.retrying : texts.waiting}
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
  steps,
  submit,
  pending,
  texts,
}: {
  steps: Steps;
  submit: (form: FormData) => void;
  pending: boolean;
  texts: ConnectTexts;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [opened, setOpened] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // One guard for every way the form leaves (paste, the button, Enter, a double
  // click), held from the submit until the answer arrives.
  const submitting = useRef(submitGuard());
  const reading = useRef(oneAtATime());
  const [busy, setBusy] = useState(false);
  const once = useRef(
    submitOnce((code) => {
      if (field.current) field.current.value = code;
      form.current?.requestSubmit();
    }),
  );
  useEffect(() => {
    if (pending) return;
    submitting.current.release();
    once.current.reset();
  }, [pending]);
  return (
    <ol className="signin__steps">
      <Step mark="1" done={opened}>
        <p className="signin__text">{texts.stepOpen}</p>
        <a
          className="button"
          href={steps.address}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => setOpened(true)}
        >
          <Opens label={texts.open} texts={texts} />
        </a>
      </Step>
      <Step mark="2">
        <p className="signin__text">{texts.stepPaste}</p>
        <form
          ref={form}
          action={submit}
          className="signin__paste"
          onSubmit={(event) => {
            if (!submitting.current.submit(pending)) event.preventDefault();
          }}
        >
          <button
            className="button button--primary signin__wide"
            type="button"
            disabled={busy || pending}
            aria-busy={busy || pending}
            onClick={() => {
              if (submitting.current.held || pending) return;
              // A read still running is not started twice.
              reading.current(async () => {
                setBusy(true);
                try {
                  // The only place the clipboard is read: after this click.
                  const read = await readPastedCode(navigator.clipboard);
                  if ("code" in read) {
                    setMessage(null);
                    once.current.offer(read.code);
                  } else {
                    setMessage("refused" in read ? texts.refused : texts.invalid);
                    field.current?.focus();
                  }
                } finally {
                  setBusy(false);
                }
              });
            }}
          >
            {texts.paste}
          </button>
          {message ? (
            <p className="signin__notice signin__notice--bad" role="alert">
              {message}
            </p>
          ) : (
            // The code was sent but its request failed: the form works again.
            steps.sendFailed &&
            !pending && (
              <p className="signin__notice signin__notice--bad" role="alert">
                {texts.sendFailed}
              </p>
            )
          )}
          <p className="signin__hint">{texts.pasteHint}</p>
          <div className="field">
            <label className="field__label" htmlFor={id}>
              {texts.code}
            </label>
            {/* Read-only while sending, not disabled, so the code stays in the form data. */}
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
              readOnly={pending}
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
  steps,
  texts,
  timedOut,
  trouble,
}: {
  steps: Steps;
  texts: ConnectTexts;
  timedOut: boolean;
  trouble: boolean;
}) {
  const [copyFailed, setCopyFailed] = useState(false);
  const code = steps.device ?? "";
  return (
    <ol className="signin__steps">
      <Step mark="1">
        <p className="signin__text">{texts.yourCode}</p>
        <p className="signin__code">
          <code>{code}</code>
        </p>
        <a
          className="button button--primary signin__wide"
          href={steps.address}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => {
            // Copy without delaying the link, so the click still opens the provider page.
            const clipboard = navigator.clipboard;
            if (!clipboard?.writeText) setCopyFailed(true);
            else clipboard.writeText(code).catch(() => setCopyFailed(true));
          }}
        >
          <Opens label={steps.confirm ? texts.confirmOpen : texts.copyOpen} texts={texts} />
        </a>
        {copyFailed && (
          <p className="signin__notice signin__notice--bad" role="alert">
            {texts.copyFailed}
          </p>
        )}
      </Step>
      <Step mark="2">
        <p className="signin__text">{steps.confirm ? texts.stepConfirm : texts.stepType}</p>
        <Waiting texts={texts} timedOut={timedOut} trouble={trouble} />
      </Step>
    </ol>
  );
}
