// SPDX-License-Identifier: AGPL-3.0-only
// Enrols the code of an authenticator app, from the offer the page showed.
// A plain form POST of the second-factor page; see lib/second-factor.ts.
import type { NextRequest } from "next/server";
import { enrolSecondFactor } from "../../../lib/auth";
import { handleStep } from "../../../lib/second-factor";

export const dynamic = "force-dynamic";

export function POST(request: NextRequest): Promise<Response> {
  return handleStep(request, ["ticket", "code"], enrolSecondFactor);
}
