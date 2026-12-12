// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";

export const controlNetwork = "weft-plugin-barrier-net";
export const inspectGateway = "{{(index .IPAM.Config 0).Gateway}}";
export const siblingFd =
  "try { require('node:fs').readlinkSync('/proc/'+process.argv[1]+'/fd/0'); console.log('visible'); } catch (e) { console.log(e.code); }";
export const socketAccess =
  "test ! -w /var/run/docker.sock && test ! -w /run/weft-plugin-launcher.sock";

export function allowedDocker(
  args: readonly string[],
  image: string,
  store: string,
  pid: number,
  gateway?: string,
): boolean {
  const run = ["run", "--rm", "--network", "none"];
  const policies = [
    "--security-opt",
    "seccomp=unconfined",
    "--security-opt",
    "apparmor=unconfined",
  ];
  const node = ["--entrypoint", "/usr/local/bin/node", image, "-e"];
  const fixed = [
    ["ps", "-aq", "--filter", "name=weft-plugin-00000000-0000-4000-8000-000000000001"],
    ["image", "inspect", "--format", "{{json .Config.Env}}", image],
    ["network", "inspect", "bridge", "--format", inspectGateway],
    [
      ...run,
      "--init",
      "--user",
      "65534:65534",
      "--cap-drop",
      "ALL",
      ...policies,
      ...node,
      "require('node:child_process').execFileSync('/usr/local/bin/kernel-canary', ['ptrace'], {stdio:'inherit'})",
    ],
    ...(
      [
        ["mount", "SYS_ADMIN"],
        ["unshare", "SYS_ADMIN"],
        ["ptrace", "SYS_PTRACE"],
      ] as const
    ).map(([probe, cap]) => [
      ...run,
      "--init",
      "--user",
      "0:0",
      "--cap-add",
      cap,
      ...policies,
      "--entrypoint",
      "/usr/local/bin/kernel-canary",
      image,
      probe,
    ]),
    [
      ...run,
      "--pid",
      "host",
      ...node,
      "process.kill(Number(process.argv[1]),0); console.log('visible');",
      String(pid),
    ],
    [
      ...run,
      "--mount",
      "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock,readonly",
      ...node,
      "const s=require('node:net').connect('/var/run/docker.sock'); s.once('connect',()=>{s.end(); console.log('connected')});",
    ],
    [
      ...run,
      "--user",
      "65534:65534",
      "--mount",
      `type=bind,src=${store},dst=/canary,readonly`,
      "--entrypoint",
      "/bin/cat",
      image,
      "/canary/host-canary",
    ],
  ];
  if (fixed.some((shape) => isDeepStrictEqual(shape, args))) return true;
  const port = args.at(-1);
  return (
    gateway !== undefined &&
    port !== undefined &&
    /^[1-9][0-9]{0,4}$/.test(port) &&
    Number(port) <= 65535 &&
    isDeepStrictEqual(args, [
      "run",
      "--rm",
      "--network",
      "bridge",
      ...node,
      "const s=require('node:net').connect(+process.argv[2],process.argv[1]); s.on('connect',()=>s.end());",
      gateway,
      port,
    ])
  );
}
