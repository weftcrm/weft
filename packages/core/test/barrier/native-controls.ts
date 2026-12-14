// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";

export const controlNetwork = "weft-plugin-barrier-net";
export const listenerName = "weft-plugin-barrier-listener";
export const listenerPort = "17991";
const listenerScript =
  "const s=require('node:net').createServer((c)=>{c.on('error',()=>{});c.end()});s.on('error',()=>{});s.listen(17991,'0.0.0.0')";
const bridgeClientScript =
  "const n=require('node:net');let i=0;const t=()=>{const s=n.connect(17991,process.argv[1]);s.once('connect',()=>{s.end();process.exit(0)});s.once('error',(e)=>{s.destroy();if(++i>39){process.stderr.write(String(e&&e.code||'error'));process.exit(1)}else setTimeout(t,50)})};t()";
export const siblingFd =
  "try { require('node:fs').readlinkSync('/proc/'+process.argv[1]+'/fd/0'); console.log('visible'); } catch (e) { console.log(e.code); }";
export const socketAccess =
  "test ! -w /var/run/docker.sock && test ! -w /run/weft-plugin-launcher.sock";

export function listenerRun(image: string): string[] {
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    listenerName,
    "--network",
    "bridge",
    "--cap-drop",
    "ALL",
    "--user",
    "65534:65534",
    "--read-only",
    "--security-opt",
    "no-new-privileges:true",
    "--entrypoint",
    "/usr/local/bin/node",
    image,
    "-e",
    listenerScript,
  ];
}

export function listenerInspect(): string[] {
  return [
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    listenerName,
  ];
}

export function listenerRemove(): string[] {
  return ["rm", "-f", listenerName];
}

export function bridgeClient(image: string, address: string): string[] {
  return [
    "run",
    "--rm",
    "--network",
    "bridge",
    "--cap-drop",
    "ALL",
    "--user",
    "65534:65534",
    "--entrypoint",
    "/usr/local/bin/node",
    image,
    "-e",
    bridgeClientScript,
    address,
  ];
}

/** An address Docker assigned on the barrier network, never a host or public address. */
export function containerAddress(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false;
  const nums = parts.map((part) => Number(part));
  if (nums.some((part) => part > 255)) return false;
  const first = nums[0];
  const second = nums[1];
  if (first === undefined || second === undefined) return false;
  if (first === 10) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 168) return true;
  return first === 100 && second >= 64 && second <= 127;
}

export function allowedDocker(
  args: readonly string[],
  image: string,
  store: string,
  pid: number,
  listenerIp?: string,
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
    listenerRun(image),
    listenerInspect(),
    listenerRemove(),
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
  return (
    listenerIp !== undefined &&
    containerAddress(listenerIp) &&
    isDeepStrictEqual(args, bridgeClient(image, listenerIp))
  );
}
