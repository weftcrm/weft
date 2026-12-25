// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { ContactSlot } from "@weft/core";
import type { ViewContent } from "@weft/plugin-ui";
import { usePathname, useSearchParams } from "next/navigation";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { PluginViewBlocks } from "../app/plugins/action-form";
import type { Locale } from "../i18n/locale";
import { translator } from "../i18n/translate";
import type { ModelChoices } from "../lib/model-assets";
import { Slot } from "./slot";

type PluginTab = {
  pluginId: string;
  content: ViewContent;
  busy?: boolean;
  threads?: readonly { id: string; channelLabel: string; lastMessageAt: string }[];
  editors?: readonly { resource: string; recordKey: string }[];
  modelAssets?: ModelChoices;
  generation?: string;
  screens?: readonly { id: string; title: { en: string; it: string } }[];
  saluti?: { status: "plugin_context_contended" } | { name: string | null; phoneDenied: boolean };
};
type SlotRead = "idle" | "loading" | "unavailable" | readonly PluginTab[];
type SlotState = { read: SlotRead; updates: number };

type SalutiRecord = {
  record_key: string;
  label: string;
  value: unknown;
  version: number;
};

// Render a contact record editor only for the verified record bindings.
function ContactRecordEditor({
  contactId,
  locale,
  pluginId,
  resource,
  recordKey,
  greeting,
}: {
  contactId: string;
  locale: Locale;
  pluginId: string;
  resource: string;
  recordKey: string;
  greeting: boolean;
}) {
  const t = translator(locale);
  const inputId = useId();

  const [label, setLabel] = useState("");
  const [version, setVersion] = useState<number | null>(null);
  const [lastUpdateFactId, setLastUpdateFactId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void fetch(
      `/contacts/${encodeURIComponent(contactId)}/plugin-records?plugin=${encodeURIComponent(pluginId)}&resource=${encodeURIComponent(resource)}&key=${encodeURIComponent(recordKey)}`,
      { cache: "no-store", redirect: "error", signal: controller.signal },
    )
      .then(async (reply) =>
        reply.ok ? ((await reply.json()) as { status: string; items?: SalutiRecord[] }) : null,
      )
      .catch(() => null)
      .then((data) => {
        if (!active || !data || data.status !== "ok") return;
        const found = data.items?.find((item) => item.record_key === recordKey);
        if (found) {
          setLabel(found.label);
          setVersion(found.version);
        } else {
          setLabel("");
          setVersion(null);
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [contactId, pluginId, resource, recordKey]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = label.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setNotice(null);
    const isUpdate = version !== null;
    try {
      const response = await fetch(`/contacts/${encodeURIComponent(contactId)}/plugin-records`, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          isUpdate
            ? {
                op: "update",
                pluginId,
                resource,
                recordKey,
                label: trimmed,
                value: trimmed,
                expectedVersion: version,
              }
            : {
                op: "create",
                pluginId,
                resource,
                recordKey,
                label: trimmed,
                value: trimmed,
              },
        ),
      });
      const result = (await response.json().catch(() => null)) as {
        status?: string;
        version?: number;
        currentVersion?: number;
        factId?: string;
      } | null;
      if (result?.status === "saved" && typeof result.version === "number") {
        setVersion(result.version);
        setLabel(trimmed);
        setLastUpdateFactId(isUpdate && typeof result.factId === "string" ? result.factId : null);
        setNotice(
          t(greeting ? "contacts.slot.salutiRecordSaved" : "contacts.slot.recordSaved", {
            version: String(result.version),
          }),
        );
      } else if (
        result?.status === "version_conflict" &&
        typeof result.currentVersion === "number"
      ) {
        setNotice(
          t("contacts.slot.salutiRecordConflict", { version: String(result.currentVersion) }),
        );
      } else if (result?.status === "denied") {
        setNotice(t("contacts.slot.salutiRecordDenied"));
      } else {
        setNotice(t("contacts.slot.salutiTryAgain"));
      }
    } finally {
      setBusy(false);
    }
  }

  async function onUndo() {
    if (!lastUpdateFactId || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const response = await fetch(`/contacts/${encodeURIComponent(contactId)}/plugin-records`, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "undo",
          pluginId,
          resource,
          recordKey,
          factId: lastUpdateFactId,
        }),
      });
      const result = (await response.json().catch(() => null)) as {
        status?: string;
        label?: string;
        version?: number;
        currentVersion?: number;
      } | null;
      if (
        result?.status === "reverted" &&
        typeof result.version === "number" &&
        typeof result.label === "string"
      ) {
        setVersion(result.version);
        setLabel(result.label);
        setLastUpdateFactId(null);
        setNotice(
          t(greeting ? "contacts.slot.salutiRecordReverted" : "contacts.slot.recordReverted", {
            version: String(result.version),
          }),
        );
      } else if (
        result?.status === "version_conflict" &&
        typeof result.currentVersion === "number"
      ) {
        setNotice(
          t("contacts.slot.salutiRecordConflict", { version: String(result.currentVersion) }),
        );
      } else if (result?.status === "denied") {
        setNotice(t("contacts.slot.salutiRecordDenied"));
      } else {
        setNotice(t("contacts.slot.salutiTryAgain"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="slot__record-form" onSubmit={(event) => void onSubmit(event)}>
      <div className="field">
        <label htmlFor={inputId}>
          {t(greeting ? "contacts.slot.salutiRecordLabel" : "contacts.slot.recordLabel")}
        </label>
        <input
          id={inputId}
          name="salutiGreetingLabel"
          type="text"
          maxLength={256}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>
      {version !== null ? (
        <p>{t("contacts.slot.salutiRecordVersion", { version: String(version) })}</p>
      ) : null}
      <div>
        <button className="button" type="submit" disabled={busy || label.trim().length === 0}>
          {t(greeting ? "contacts.slot.salutiRecordSave" : "contacts.slot.recordSave")}
        </button>
        {lastUpdateFactId !== null ? (
          <button className="button" type="button" disabled={busy} onClick={() => void onUndo()}>
            {t("contacts.slot.salutiRecordUndo")}
          </button>
        ) : null}
      </div>
      {notice ? <p role="status">{notice}</p> : null}
    </form>
  );
}

function ContactTabs({
  contactId,
  slot,
  views,
  locale,
  selectedId,
  select,
}: {
  contactId: string;
  slot: ContactSlot;
  views: readonly PluginTab[];
  locale: Locale;
  selectedId: string | undefined;
  select: (id: string | undefined) => void;
}) {
  const id = useId();
  const t = translator(locale);
  const selected = Math.max(
    0,
    views.findIndex(({ pluginId }) => pluginId === selectedId),
  );
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  function onKey(event: KeyboardEvent<HTMLButtonElement>, current: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft":
        next = (current + views.length - 1) % views.length;
        break;
      case "ArrowRight":
        next = (current + 1) % views.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = views.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    select(views[next]?.pluginId);
    buttons.current[next]?.focus();
  }

  return (
    <>
      <div className="slot__tabs" role="tablist" aria-label={t("contacts.slot.heading")}>
        {views.map(({ pluginId, content }, index) => (
          <button
            className="button slot__tab"
            type="button"
            key={pluginId}
            id={`${id}-tab-${index}`}
            ref={(node) => {
              buttons.current[index] = node;
            }}
            role="tab"
            aria-labelledby={`${id}-label-${index}`}
            aria-describedby={`${id}-source-${index}`}
            aria-selected={selected === index}
            aria-controls={`${id}-panel-${index}`}
            tabIndex={selected === index ? 0 : -1}
            onClick={() => select(pluginId)}
            onKeyDown={(event) => onKey(event, index)}
          >
            <bdi id={`${id}-label-${index}`}>{content.title[locale]}</bdi>
            <small id={`${id}-source-${index}`}>
              {t("contacts.slot.attribution", { plugin: content.title[locale] })}
            </small>
          </button>
        ))}
      </div>
      {views.map(
        (
          { pluginId, content, saluti, editors, busy, threads, modelAssets, generation, screens },
          index,
        ) => (
          <div
            className="slot__panel"
            key={pluginId}
            id={`${id}-panel-${index}`}
            role="tabpanel"
            aria-labelledby={`${id}-label-${index}`}
            hidden={selected !== index}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: A passive tab panel needs a keyboard focus stop.
            tabIndex={0}
          >
            <p className="slot__empty">
              {t("contacts.slot.attribution", { plugin: content.title[locale] })}
            </p>
            {selected === index && busy ? (
              <p role="status">{t("contacts.slot.pluginBusy")}</p>
            ) : selected === index ? (
              <div className="slot__blocks">
                {screens?.map((screen) => (
                  // A page of its own, outside the app: a plain link, never fetched ahead.
                  <a
                    className="button"
                    key={screen.id}
                    href={`/contacts/${encodeURIComponent(contactId)}/screens/${encodeURIComponent(pluginId)}/${encodeURIComponent(screen.id)}`}
                  >
                    {t("contacts.slot.screen", { title: screen.title[locale] })}
                  </a>
                ))}
                {threads?.length ? (
                  <ul className="room__list">
                    {threads.map((thread) => (
                      <li key={thread.id}>
                        <a href={`/plugins/${pluginId}?thread=${thread.id}`}>
                          {thread.channelLabel} ·{" "}
                          <time dateTime={thread.lastMessageAt}>
                            {new Date(thread.lastMessageAt).toLocaleString(locale)}
                          </time>
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <PluginViewBlocks
                    pluginId={pluginId}
                    slot={slot}
                    contactId={contactId}
                    content={content}
                    locale={locale}
                    modelAssets={modelAssets}
                    generation={generation}
                  />
                )}
                {editors?.map(({ resource, recordKey }) => (
                  <ContactRecordEditor
                    key={resource + ":" + recordKey}
                    contactId={contactId}
                    locale={locale}
                    pluginId={pluginId}
                    resource={resource}
                    recordKey={recordKey}
                    greeting={!!saluti}
                  />
                ))}
                {saluti && "status" in saluti ? (
                  <p>{t("contacts.slot.salutiTryAgain")}</p>
                ) : saluti ? (
                  <>
                    <p>
                      {saluti.name === null
                        ? t("contacts.slot.salutiNameDenied")
                        : t("contacts.slot.salutiName", { name: saluti.name })}
                    </p>
                    {saluti.phoneDenied ? <p>{t("contacts.slot.salutiPhoneDenied")}</p> : null}
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        ),
      )}
    </>
  );
}

export function ContactPluginTabs({
  contactId,
  slot,
  locale,
}: {
  contactId: string;
  slot: ContactSlot;
  locale: Locale;
}) {
  const path = usePathname();
  const query = useSearchParams()?.toString();
  const t = translator(locale);
  const [{ read, updates }, setSlot] = useState<SlotState>({ read: "idle", updates: 0 });
  const [selectedId, select] = useState<string>();
  const content = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<"tab" | "tabpanel" | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Each contact navigation renews the active-slot lookup.
  useLayoutEffect(() => {
    // Keep declarations out of the cached RSC page and hide the old DOM
    // before taking a history snapshot.
    let request: AbortController | undefined;
    const hide = () => {
      request?.abort();
      if (content.current) {
        const active = document.activeElement;
        if (content.current.contains(active)) {
          restoreFocus.current = active?.getAttribute("role") === "tabpanel" ? "tabpanel" : "tab";
        }
        content.current.hidden = true;
      }
      setSlot({ read: "loading", updates: 0 });
    };
    const load = (refresh = false) => {
      request?.abort();
      if (document.visibilityState === "hidden") return;
      const current = new AbortController();
      request = current;
      void fetch(`/contacts/${encodeURIComponent(contactId)}/plugin-tabs`, {
        cache: "no-store",
        redirect: "error",
        signal: current.signal,
      })
        .then(async (reply) => (reply.ok ? ((await reply.json()) as PluginTab[]) : null))
        .catch(() => null)
        .then((tabs) => {
          if (current.signal.aborted) return;
          const next = tabs ?? "unavailable";
          setSlot((previous) => {
            if (JSON.stringify(previous.read) === JSON.stringify(next)) return previous;
            const updated = refresh && previous.read !== "idle" && previous.read !== "loading";
            return { read: next, updates: updated && tabs !== null ? previous.updates + 1 : 0 };
          });
        });
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        hide();
        load();
      }
    };
    const revalidate = () => load(true);
    hide();
    load();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      request?.abort();
      restoreFocus.current = null;
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [contactId, locale, path, query]);

  useLayoutEffect(() => {
    if (typeof read === "string" || !content.current) return;
    content.current.hidden = false;
    const role = restoreFocus.current;
    restoreFocus.current = null;
    if (!role || document.activeElement !== document.body) return;
    const selector =
      role === "tab" ? '[role="tab"][aria-selected="true"]' : '[role="tabpanel"]:not([hidden])';
    content.current.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, [read]);

  const status = read === "loading" || read === "unavailable" ? t(`contacts.slot.${read}`) : null;
  return (
    <Slot name={slot} heading={t("contacts.slot.heading")}>
      {read === "idle" ? (
        <noscript>
          <p className="slot__empty">{t("contacts.slot.unavailable")}</p>
        </noscript>
      ) : null}
      <p className={status ? "slot__empty" : "visually-hidden"} role="status">
        {status ?? (updates > 0 ? <span key={updates}>{t("contacts.slot.updated")}</span> : null)}
      </p>
      <div ref={content} hidden={typeof read === "string"}>
        {typeof read === "string" ? null : read.length === 0 ? (
          <p className="slot__empty">{t("contacts.slot.empty")}</p>
        ) : (
          <ContactTabs
            contactId={contactId}
            slot={slot}
            views={read}
            locale={locale}
            selectedId={selectedId}
            select={select}
          />
        )}
      </div>
    </Slot>
  );
}
