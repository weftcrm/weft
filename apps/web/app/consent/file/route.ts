// SPDX-License-Identifier: AGPL-3.0-only
import { consentFile } from "@weft/core";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { requirePerson } from "../../../lib/visitor";
import { privateHeaders } from "../screen";

export async function GET(request: Request) {
  const denied = () => new Response(null, { status: 404, headers: privateHeaders });
  try {
    const pool = businessPool(),
      company = instanceCompanyId(),
      id = new URL(request.url).searchParams.get("id");
    if (!pool || !company || !id || !/^[a-f0-9-]{36}$/.test(id)) return denied();
    const file = await consentFile(pool, company, await requirePerson(request.headers), id);
    return file
      ? new Response(new Uint8Array(file), {
          headers: {
            ...privateHeaders,
            "Content-Type": "application/json",
            "Content-Disposition": 'attachment; filename="consent.json"',
          },
        })
      : denied();
  } catch {
    return denied();
  }
}
