# Interface languages

Every text of the core's interface is a translation key. English is the source language and Italian the first translation.

- `messages/en.json` defines the keys and their English text. Add a key here first.
- `messages/it.json` translates every key of `en.json`, and holds no other key. A missing key fails the typecheck; an extra key fails `test/i18n/catalogs.test.ts`.
- Code uses keys through a `Translate` function (`t("nav.contacts")`), typed with `MessageKey`, so a key that does not exist does not compile.

Keys are dotted, by section: `nav.*`, `contacts.*`, `settings.language.*`. Domain values (statuses, types) are stable English keys, never translated words.

## Which language a request gets

`resolveLocale` in `locale.ts` decides, in this order:

1. the language picked in Settings, kept in the `weft_locale` cookie of that browser;
2. the browser's best supported language, from the `Accept-Language` header;
3. English.

The Settings form calls the `setLocale` server action (`actions.ts`), which accepts only a supported language. It works without JavaScript too.
