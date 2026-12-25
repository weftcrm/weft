// SPDX-License-Identifier: AGPL-3.0-only
// The link with which a person opens their own document. The secret is made here, given once to
// the person who asked, and never kept: the database has its SHA-256.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { linkDigest, linkSecret } from "./consent.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { type DrawnDocument, drawDocument } from "./personal-document.ts";
import { UUID } from "./plugin-runner/protocol.ts";

export interface DocumentLink {
  /** When the live link ends, or null without one. */
  readonly expires: Date | null;
  /** Only when this call made a link. */
  readonly token?: string;
}

/**
 * Reads the state of the link, or makes, renews or closes it. Undefined for a person who may not
 * work on the contact, and for a document that is not open.
 */
export async function personalDocumentLink(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
  id: string,
  act?: "make" | "renew" | "close",
): Promise<DocumentLink | undefined> {
  if (!UUID.test(id) || !UUID.test(contact)) return undefined;
  const token = act === "make" || act === "renew" ? linkSecret() : undefined;
  const link = await asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ link: { expires: string | null; done: boolean } | null }>(
      "select weft.personal_document_link($1,$2,$3,$4) as link",
      [id, contact, act, token && linkDigest(token)],
    );
    return rows[0]?.link;
  });
  if (!link) return undefined;
  return {
    expires: link.expires === null ? null : new Date(link.expires),
    ...(token && link.done && { token }),
  };
}

const linked = <Row extends pg.QueryResultRow>(
  pool: pg.Pool,
  company: string,
  token: string,
  columns: string,
) =>
  withCompany(
    pool,
    company,
    async (client) =>
      (
        await client.query<Row>(`select ${columns} from weft.personal_document_linked($1)`, [
          linkDigest(token),
        ])
      ).rows[0],
  );

/** The document of a link. Wrong, expired, closed, replaced and erased are all the same nothing. */
export async function openLinkedDocument(
  pool: pg.Pool,
  company: string,
  token: string,
): Promise<DrawnDocument | undefined> {
  const row = await linked<{ content: string; template: string }>(
    pool,
    company,
    token,
    "content, template",
  );
  return row && drawDocument(row.content, row.template);
}

/** Whether a page that is open may stay open. */
export const linkedDocumentLive = async (
  pool: pg.Pool,
  company: string,
  token: string,
): Promise<boolean> => (await linked(pool, company, token, "true")) !== undefined;
