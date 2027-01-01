// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { join } from "node:path";
import { FileInputError, type FileMediaType } from "./file-limits.ts";
import { repositoryRoot } from "./repository-root.ts";

// Only stdin/stdout cross the process boundary. Use the same Poppler tools
// and OS limits as the document reader. Never pass a user path or a URL.
function run(bytes: Buffer, command: string, args: string[], maxBuffer: number): Promise<Buffer> {
  const failure = new FileInputError("malformed");
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/prlimit",
      [
        command === process.execPath ? "--as=1610612736" : "--as=402653184",
        "--cpu=6",
        "--core=0",
        "--fsize=0",
        "--",
        command,
        ...args,
      ],
      {
        cwd: "/",
        env: { NODE_ENV: "production", LANG: "C" },
        timeout: 8000,
        killSignal: "SIGKILL",
        maxBuffer,
        encoding: "buffer",
      },
      (error, stdout, stderr) => {
        if (error || stderr.length || !stdout.length) reject(failure);
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => reject(failure));
    child.stdin?.end(bytes);
  });
}

// Wrap a single still image in memory so the same bounded rasterizer
// decodes it. Only the preview is converted, never the signed object.
const wrapImage = `
const PDF = require("node:module").createRequire(process.argv[1])("pdfkit");
const doc = new PDF({autoFirstPage:false});
const image = doc.openImage(require("node:fs").readFileSync(0));
const {width,height}=image;
if (!(width>0 && height>0 && width*height<=40000000)) process.exit(1);
doc.pipe(process.stdout);
const scale=1000/Math.max(width,height);
doc.addPage({size:[width*scale,height*scale], margin:0})
  .image(image,0,0,{width:width*scale,height:height*scale,ignoreOrientation:true});
doc.end();
`;

export async function reviewPageCount(bytes: Buffer, type: FileMediaType) {
  if (type !== "application/pdf") return 1;
  const info = (await run(bytes, "/usr/bin/pdfinfo", ["-"], 65536)).toString();
  const pages = Number([...info.matchAll(/^Pages:[ \t]+(\d+)$/gm)].at(-1)?.[1]);
  if (!(pages >= 1 && pages <= 500) || !/^Encrypted:\s+no\b/m.test(info))
    throw new FileInputError("malformed");
  return pages;
}

export async function reviewPage(bytes: Buffer, type: FileMediaType, page: number) {
  const pdf =
    type === "application/pdf"
      ? bytes
      : await run(
          bytes,
          process.execPath,
          [
            "--max-old-space-size=192",
            "-e",
            wrapImage,
            join(repositoryRoot(), "packages/core/package.json"),
          ],
          16 * 1024 * 1024,
        );
  const jpeg = await run(
    pdf,
    "/usr/bin/pdftocairo",
    ["-jpeg", "-singlefile", "-scale-to", "2000", "-f", String(page), "-l", String(page), "-", "-"],
    6 * 1024 * 1024,
  );
  return "data:image/jpeg;base64," + jpeg.toString("base64");
}
