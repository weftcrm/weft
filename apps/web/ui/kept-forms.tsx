// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Forms that keep what the person typed after a refusal. The answer comes back as state of the
// page and not in the address: it stands in the form that was sent and takes the focus.
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  useActionState,
  useContext,
  useEffect,
  useRef,
} from "react";
import { Input, Select } from "./input";

export interface KeptAnswer {
  readonly attempt: number;
  readonly problem?: string;
  readonly values?: Readonly<Record<string, string>>;
}

const Kept = createContext<{ answer: KeptAnswer; send: (form: FormData) => void }>({
  answer: { attempt: 0 },
  send: () => undefined,
});

export function Refusal({ children }: { children: ReactNode }) {
  const notice = useRef<HTMLParagraphElement>(null);
  useEffect(() => notice.current?.focus(), []);
  return (
    <p ref={notice} tabIndex={-1} className="form__error" role="alert">
      {children}
    </p>
  );
}

/** These actions redirect on success. On refusal keep the original controls
 * in place, without sending their values back to the browser. */
export function DraftForm({
  save,
  summary,
  children,
  ...props
}: {
  save: (previous: string | null, form: FormData) => Promise<string>;
  summary?: ReactNode;
} & Pick<ComponentProps<"form">, "className" | "children" | "onChange">) {
  const [problem, send, pending] = useActionState(save, null);
  // A history navigation must not restore individual controls over the React
  // state of a fresh page (in particular the audience and its confirmation).
  const form = (
    <form
      {...props}
      autoComplete="off"
      action={send}
      data-draft-refused={problem ? "" : undefined}
      inert={pending}
      onReset={(event) => {
        // React resets uncontrolled inputs even when the action returns an error.
        event.preventDefault();
        for (const secret of event.currentTarget.querySelectorAll<HTMLInputElement>(
          'input[type="password"]',
        ))
          secret.value = "";
      }}
    >
      {!pending && problem && <Refusal>{problem}</Refusal>}
      {children}
    </form>
  );
  if (!summary) return form;
  return (
    <details open={problem !== null || undefined}>
      {summary}
      {form}
    </details>
  );
}

/** A closed part of the page with one form, open again when the form was refused. */
export function KeptDetails({
  action,
  open,
  ...props
}: {
  action: (previous: KeptAnswer, form: FormData) => Promise<KeptAnswer>;
} & ComponentProps<"details">) {
  const [answer, send] = useActionState(action, { attempt: 0 });
  return (
    <Kept value={{ answer, send }}>
      <details open={open || answer.problem !== undefined || undefined} {...props} />
    </Kept>
  );
}

export function KeptForm({
  texts,
  children,
  ...props
}: { texts: Readonly<Record<string, string>> } & Omit<ComponentProps<"form">, "action">) {
  const { answer, send } = useContext(Kept);
  return (
    <form action={send} {...props}>
      {answer.problem === undefined ? null : (
        <Refusal key={answer.attempt}>{texts[answer.problem] ?? texts.failed}</Refusal>
      )}
      {children}
    </form>
  );
}

export function KeptInput(props: ComponentProps<typeof Input>) {
  const { values, attempt } = useContext(Kept).answer;
  const kept = values?.[props.name];
  return <Input key={attempt} {...props} {...(kept === undefined ? {} : { defaultValue: kept })} />;
}

export function KeptSelect(props: ComponentProps<typeof Select>) {
  const { values, attempt } = useContext(Kept).answer;
  const kept = values?.[props.name];
  return (
    <Select key={attempt} {...props} {...(kept === undefined ? {} : { defaultValue: kept })} />
  );
}
