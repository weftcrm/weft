// SPDX-License-Identifier: AGPL-3.0-only
// This driver is mounted into both images. Choose by the running program's
// shipped manifest, even when the database has moved on during a return.
export function paperProtocol(migrations: readonly { name: string }[]) {
  if (migrations.some(({ name }) => name === "0202_paper_review")) return "review";
  if (migrations.at(-1)?.name === "0201_quote_editions") return "upload";
  throw new Error("Unrecognized paper acceptance protocol");
}

export async function submitPaper(
  protocol: ReturnType<typeof paperProtocol>,
  post: (form: FormData, headers: Record<string, string>) => Promise<Response>,
  acceptedURL: string,
  print: string,
  sheet: Blob,
  digest: string,
) {
  const data = new FormData();
  data.append("file", sheet, "signed.pdf");
  if (protocol === "upload") {
    data.append("print", print);
    data.append("confirmPrint", print);
    const response = await post(data, {});
    await response.body?.cancel();
    if (response.status !== 303 || response.headers.get("location") !== acceptedURL)
      throw new Error(
        `The paper upload did not redirect to the accepted quote (${response.status})`,
      );
    return;
  }

  const send = async (op: "start" | "next" | "accept", turn = "") => {
    const response = await post(op === "start" ? data : new FormData(), {
      "x-weft-review": op,
      "x-weft-print": print,
      "x-weft-turn": turn,
      ...(op === "accept" ? { "x-weft-confirm": turn } : {}),
    });
    if (response.status !== 200)
      throw new Error(`Paper comparison ${op} answered ${response.status}`);
    return (await response.json()) as {
      turn: string;
      pages: number;
      confirmed: number;
      scan: string;
      left?: string;
      right?: string;
      code?: string;
    };
  };
  let pair = await send("start");
  const pages = pair.pages;
  if (!Number.isInteger(pages) || pages < 1 || pages > 500) throw new Error("Missing page count");
  const used = new Set<string>();
  for (let i = 0; i <= pages; i++) {
    if (
      !pair.turn ||
      used.has(pair.turn) ||
      pair.confirmed !== i ||
      pair.pages !== pages ||
      pair.scan !== digest
    )
      throw new Error("Missing or stale paper comparison");
    used.add(pair.turn);
    if (i === pages) break;
    if (
      !pair.left?.startsWith("data:image/jpeg;base64,") ||
      !pair.right?.startsWith("data:image/jpeg;base64,")
    )
      throw new Error("Missing paper page");
    pair = await send("next", pair.turn);
  }
  if ((await send("accept", pair.turn)).code !== "accepted")
    throw new Error("The signed sheet was refused");
  return pages;
}
