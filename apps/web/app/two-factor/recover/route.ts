// SPDX-License-Identifier: AGPL-3.0-only
// Passes the second factor with a recovery code, which then never works again.
// A plain form POST of the second-factor page; see lib/second-factor.ts.
import type { NextRequest } from "next/server";
import { recoverSecondFactor } from "../../../lib/auth";
import { handleStep } from "../../../lib/second-factor";

export const dynamic = "force-dynamic";

export function POST(request: NextRequest): Promise<Response> {
  return handleStep(request, ["code"], recoverSecondFactor);
}
