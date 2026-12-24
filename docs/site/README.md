# Weft public documentation

The pages of the public documentation, in English. For now they are content only: no site framework, no build step. The website goes online after the first public release.

## Layout

```text
docs/site/
  content/
    llms.txt          one line per page, for AI assistants
    docs/
      index.mdx       what Weft is, and the page list
      self-hosting/   installing and running Weft
      accounts/       signing in, password reset, two-step sign-in, blocked sign-ins
      team/           sites, roles and permissions, plugins, AI, company knowledge
      crm/            contacts, conversations, SMS, calendar, lead forms, record types
      sales/          products, deals, quotes, numbering, print, price lists, tax
      developers/     plugins: the card, the check command, the SDK
      images/         screenshots from the app with fictional examples
      agents/         connecting an assistant, tool catalogue, confirmations, security
```

Each page is MDX with plain Markdown inside, and starts with a frontmatter `title` and `description`. Links between pages use the site path, such as `/docs/accounts/sign-in`. Pages describe only what is merged on `main`, checked against the code, never against plans. Examples use the invented company Bottega Esempio and its people and products; never real people, customers or addresses.

Run `node packages/core/src/tools/docs.ts` from the repository root to regenerate the assistant catalogue. Assistants connect at `POST /mcp`.

## The rule

- Every pull request that adds or changes something a user, an administrator or a plugin developer can see also adds or updates its page under `docs/site/content/docs/` and its line in `docs/site/content/llms.txt`. English is the source; the Italian translation comes later.
- The folder `docs/site/content/docs/agents/` holds the pages for AI agents and external apps, which use Weft through MCP. Every pull request that adds or changes an action also documents it there for agents (what the tool does, its inputs, the permissions it needs, whether it asks for confirmation) and keeps `llms.txt` current.

The same rule is in `CONTRIBUTING.md`.

## The website

The website build (framework, navigation, search, publishing `llms.txt` at the site root) comes in its own pull request. It is not a prerequisite for the repository being public: the site goes online after the release.
