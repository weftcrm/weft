# Overview

Weft is an open source modular platform with AI at the center, launched as a CRM. In the target architecture, a small core will hold what every company needs, plugins will add to it, and every feature will be an action that people use by clicking and AI uses on their behalf, within the same permissions. It will need only the app and a PostgreSQL database. Password-reset mail and an account-lock notice, as shipped, also need the `work` process and an SMTP server. The worker sends only to an address on the allow-list. The [README](../README.md) has the longer description.

Much of this does not exist yet. Settings can record an assistant policy. It shows each person's connections and can disconnect them. Assistants start disabled. [`packages/mcp`](../packages/mcp) is a separate process. At `POST /mcp` it lists twenty-one core read tools. While the official Sales plugin is enabled for the company, the list also includes ten Sales reads. A connection with editing access also lists twelve ordinary changes and five requests that a person must approve in the app. With a ready plugin barrier report, that connection also lists four Sales changes and eight more requests a person must approve. The four changes create and move a deal, and draft a quote and a priced line with no discount. The eight requests cancel a draft, remove a quote line, set a price, select a tax regime, set document numbering, set the quote calculation rule, create an order and revise an order. While those eight are listed, a person must approve thirteen requests: the five core ones and those eight. On Linux, the verified target launcher exposes four read-only tools for enabled Sales 0.3.0 (`sales_products_list`, `sales_deals_list`, `sales_quotes_list` and `sales_orders_list`). Signed private packages can also expose `plugin_*` lists and contact record changes. The owner enables each read and each write separately in Settings. Writes require editing access. Internal changes apply immediately. Higher-risk changes require confirmation in Weft. Disabling the plugin or losing integrity clears write approvals and invalidates pending confirmations. Uninstalling or changing the package digest also clears read approvals. The test-server edge sends that path, and the protected-resource document, to that process. OAuth, personal keys and confirmation stay on the app. [Status](./status.md) says what has shipped.

[Personal AI](./status.md#personal-ai-subscriptions) is available in Settings for full web sessions. Connecting an account requires the [optional isolated executor](../deploy/personal-ai/README.md). Only Claude supports the fixed connection test. A signed-in person can ask a private question through that subscription. Claude accepts questions on an updated executor. ChatGPT and Grok accept questions after the [installation check](../deploy/personal-ai/README.md#qualify-a-program). Gemini remains connection-only. The web question POST is excluded from MCP.

## Wiki pages

- [Status](./status.md): which slices of the plan are on `main`
- [Testing](./testing.md): how to run the checks, locally and in CI
- [Decisions](./decisions.md): technical decisions and their reasons
- [Lessons](./lessons.md): what went wrong or nearly did, and the rule that came out of it

## Monorepo layout

A pnpm workspace in TypeScript.

- [`apps/web`](../apps/web/README.md): the core app (Next.js 16)
- [`apps/desktop`](../apps/desktop/README.md): desktop app, placeholder
- [`packages/core`](../packages/core/README.md): framework-independent core with database, roles and tenancy
- [`packages/mcp`](../packages/mcp): MCP HTTP service for core reads and writes, and, while the official Sales plugin is enabled, for Sales reads, deal changes, discount-free quote drafts, and Sales confirmation requests including order revisions. It connects as `weft_assistant` and listens on port 3000 inside the Compose network
- [`packages/theme`](../packages/theme/README.md): company theme presets, CSS variables and contrast validation
- [`packages/plugin-sdk`](../packages/plugin-sdk/README.md): RPC client and in-process test harness for plugin authors
- [`packages/plugin-ui`](../packages/plugin-ui/README.md): declarative building blocks for plugin views
- [`packages/plugin-manifest`](../packages/plugin-manifest/README.md): JSON Schema and checker for plugin manifest format 2
- [`plugins`](../plugins/README.md): official plugins. The optional official `plugins/sms` plugin (`com.weft.sms`) sends [transactional service notices and timed verification codes](../docs/site/content/docs/crm/sms.mdx) through seven.io. The vault seals the credentials. Signed delivery receipts arrive at `/api/connectors/sms`. The plugin exposes no MCP tools to assistants. The optional official `plugins/whatsapp-business` plugin (`com.weft.whatsapp-business`) adds [WhatsApp Business](../docs/site/content/docs/crm/conversations.mdx#whatsapp-business) to Conversations. Each line has a shared queue. Signed events carry incoming messages and delivery receipts. The optional official `plugins/meta` plugin (`com.weft.meta`, [Meta Lead Ads](../docs/site/content/docs/crm/meta-leads.mdx)) accepts signed Page events. The worker fetches leads from Graph and runs recovery every 15 minutes or on demand. It exposes no assistant MCP tools. The optional official `plugins/google-calendar` plugin (`com.weft.google-calendar`) syncs assigned appointments with each person’s Google Calendar every 15 minutes through `work`. It exposes no assistant MCP tools. The optional `plugins/active-customers` plugin provides the **Calls today** list. The optional `plugins/after-sales` plugin manages deliveries and support tickets. The official `plugins/conversations` plugin (`com.weft.conversations`) provides `conversations.channel@1`. The official `plugins/email` plugin (Conversation email, `com.weft.email`) uses that capability for threaded email and delegated replies. The optional official `plugins/orbio` plugin (`com.weft.orbio`) provides Orbio Incognito encrypted inference using the owner's connector vault key (`orbio_key`). The optional official `plugins/surplus` plugin (`com.weft.surplus`) uses a buyer key for one approved provider family and model. [`vendite`](../plugins/vendite/README.md) (Sales) declares the Sales capabilities. `sales.quotes.list@1` lists readable quotes. `sales.orders.list@1` lists readable orders. Sales 0.3.0 also lists readable products with `sales.products.list@1` and readable deals with `sales.deals.list@1`. Products, variants, price lists and the selected tax regime are core records. [`tax-it`](../plugins/tax-it/README.md) and [`tax-sm`](../plugins/tax-sm/README.md) are data-only providers of `tax.regime@1`. Sales requires that capability before install. Deals and quotes are core records. Each [accepted quote](../docs/site/content/docs/sales/quotes.mdx#accepting-a-quote) keeps the original signed file and its SHA-256 hash. Each accepted revision can become one [order](../docs/site/content/docs/sales/quotes.mdx#orders). Its [`content`](../plugins/vendite/content/README.md) folder holds texts. The only text file there, besides the licence and the readme, is `texts/menu.json`. [`saluti`](../plugins/saluti/README.md) is the fictional example used by the plugin lifecycle demo
- [`tooling/license-check`](../tooling/license-check/README.md): CI check of the licence boundary and SPDX headers
- [`tooling/test-guards`](../tooling/test-guards/README.md): tests of the scripts that guard the test suites
- [`deploy/test-server`](../deploy/test-server/README.md): installs one Linux server with Docker Compose: PostgreSQL, the app, the Caddy edge and the disk measurement
- `docs`: developer documentation. [`docs/site`](../docs/site/README.md) holds the public documentation: English MDX pages under `docs/site/content/docs` and `docs/site/content/llms.txt`. It is content only; there is no site build yet

## Licences

- **AGPL-3.0-only:** everything not listed below, including the core and official plugins.
- **MIT:** `packages/plugin-sdk`, `packages/plugin-ui` and `packages/plugin-manifest`.
- **OFL-1.1:** the bundled font files in `apps/web/app/fonts`.
- **MIT AND Unicode-3.0:** `packages/plugin-ui/src/view-characters.ts`, the generated character table.
- **Unicode-3.0:** `packages/plugin-ui/tools/ucd-17.0.0.txt`, the Unicode data extract. See the [Unicode notice](../packages/plugin-ui/UNICODE-LICENSE.txt).
- **CC0-1.0:** `plugins/*/content`, the templates and texts of official plugins.

Using the MIT packages does not by itself make a plugin free of the AGPL. Read [Licences and plugins](../docs/licensing.md) before relying on this list. The plugin exception in [PLUGIN-EXCEPTION.md](../PLUGIN-EXCEPTION.md) is a draft and is not in force.

Working on the code: [CONTRIBUTING](../CONTRIBUTING.md). Reporting a vulnerability: [SECURITY](../SECURITY.md).
