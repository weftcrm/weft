// SPDX-License-Identifier: AGPL-3.0-only
// Passes the second factor with the code of the app.
// A plain form POST of the second-factor page; see lib/second-factor.ts.
import type { NextRequest } from "next/server";
import { verifySecondFactor } from "../../../lib/auth";
import { handleStep } from "../../../lib/second-factor";

export const dynamic = "force-dynamic";

export function POST(request: NextRequest): Promise<Response> {
  return handleStep(request, ["code"], verifySecondFactor);
}
