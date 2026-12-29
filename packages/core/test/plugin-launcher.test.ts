// SPDX-License-Identifier: AGPL-3.0-only
import { createConnection, createServer, type Socket } from "node:net";
import { expect, it, vi } from "vitest";
import {
  configuredLimits,
  type LaunchRequest,
  launchRequest,
  requireLease,
} from "../src/plugin-runner/launcher-protocol.ts";
import { brokerPacket, launcherPacket } from "../src/plugin-runner/launcher-transport.ts";
import { DEFAULT_LIMITS, limitsFor } from "../src/plugin-runner/linux.ts";
import { encode, WORK_TIMEOUT_MS } from "../src/plugin-runner/protocol.ts";
import { openSupervisor, type SupervisedWork } from "../src/plugin-runner/supervisor.ts";

const image = `sha256:${"5".repeat(64)}`;
const store = "/fixture-store";
const lease = "1".repeat(64);
const digest = "2".repeat(64);
const installation = "00000000-0000-4000-8000-000000000001";
const run = { type: "run", lease, digest, installation } as const;
const open = { type: "open", image, store, limits: DEFAULT_LIMITS } as const;
const wire = (value: object) => Buffer.from(encode(value));

it("refuses a different image on open", () => {
  const parsed = launchRequest(wire({ ...open, image: `sha256:${digest}` }));
  if (parsed.type !== "open") throw new Error("expected an open request");
  expect(() => configuredLimits(parsed, { image, store })).toThrow("barrier_unavailable");
});

it("refuses a different store on open", () => {
  expect(() => configuredLimits({ ...open, store: "/another-store" }, { image, store })).toThrow(
    "barrier_unavailable",
  );
});

it("keeps a production lease at the measured limits", () => {
  const measured = { ...DEFAULT_LIMITS, tasks: 63 };
  const configured = { image, store, limits: measured };
  expect(configuredLimits({ ...open, limits: measured }, configured)).toEqual(measured);
  for (const tasks of [62, 64]) {
    expect(() => configuredLimits({ ...open, limits: { ...measured, tasks } }, configured)).toThrow(
      "barrier_unavailable",
    );
  }
});

it("refuses each looser limit", () => {
  for (const [key, value] of Object.entries(DEFAULT_LIMITS)) {
    expect(() => limitsFor({ [key]: value + 1 }), key).toThrow("invalid_limits");
    expect(() => launchRequest(wire({ ...open, limits: { [key]: value + 1 } })), key).toThrow(
      "invalid_launch_request",
    );
  }
});

it("refuses an unknown limit key", () => {
  const limits = { extra: 1 };
  expect(() => limitsFor(limits as never)).toThrow("invalid_limits");
  expect(() => launchRequest(wire({ ...open, limits }))).toThrow("invalid_launch_request");
});

it("refuses a prototype limit key", () => {
  const limits = JSON.parse('{"__proto__":{}}');
  expect(() => limitsFor(limits)).toThrow("invalid_limits");
  expect(() => launchRequest(wire({ ...open, limits }))).toThrow("invalid_launch_request");
});

it("refuses a traversal digest alone", () => {
  expect(() => launchRequest(wire({ ...run, digest: "../fixture" }))).toThrow(
    "invalid_launch_request",
  );
});

it("refuses an invalid installation alone", () => {
  expect(() => launchRequest(wire({ ...run, installation: "invalid" }))).toThrow(
    "invalid_launch_request",
  );
});

it("refuses a malformed lease alone", () => {
  expect(() => launchRequest(wire({ ...run, lease: "x" }))).toThrow("invalid_launch_request");
});

it("refuses an extra run key alone", () => {
  expect(() => launchRequest(wire({ ...run, argv: [] }))).toThrow("invalid_launch_request");
});

it("accepts 1024 request bytes and refuses byte 1025", () => {
  const json = JSON.stringify(run);
  expect(launchRequest(Buffer.from(`${json.padEnd(1024)}\n`))).toEqual(run);
  expect(() => launchRequest(Buffer.from(`${json.padEnd(1025)}\n`))).toThrow(
    "invalid_launch_request",
  );
});

it("refuses trailing bytes after the request newline", () => {
  expect(() => launchRequest(Buffer.concat([wire(run), Buffer.from(" ")]))).toThrow(
    "invalid_launch_request",
  );
});

it("refuses a request without a newline", () => {
  expect(() => launchRequest(Buffer.from(JSON.stringify(run)))).toThrow("invalid_launch_request");
});

it("refuses malformed UTF-8 in an otherwise valid open request", () => {
  const raw = wire(open);
  raw[raw.indexOf(store)] = 0xff;
  expect(() => launchRequest(raw)).toThrow("invalid_launch_request");
});

it("refuses a stale lease and a run before open", () => {
  expect(requireLease(run, { token: lease })).toEqual({ token: lease });
  expect(() => requireLease({ ...run, lease: digest }, { token: lease })).toThrow(
    "invalid_launch_request",
  );
  expect(() => requireLease(run, undefined)).toThrow("invalid_launch_request");
});

const config = { mode: "ci", image, artefactStore: store } as const;
const work: SupervisedWork = {
  installation,
  digest,
  token: lease,
  async current() {
    return true;
  },
  async start(emit) {
    emit({});
  },
  async call() {
    throw new Error("unexpected call");
  },
};

async function fakeLauncher(steps: readonly ((socket: Socket) => void)[]) {
  const pending = [...steps];
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    socket.on("end", () => socket.end());
    socket.resume();
    const reply = pending.shift();
    if (reply) reply(socket);
    else socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fake launcher");
  return {
    connect(_request: LaunchRequest) {
      const socket = createConnection({
        port: address.port,
        host: "127.0.0.1",
        allowHalfOpen: true,
      });
      socket.on("error", () => undefined);
      return socket;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const leased = (socket: Socket) => socket.write(launcherPacket({ type: "lease", token: lease }));
const closed = (socket: Socket) =>
  socket.end(launcherPacket({ type: "closed", outcome: "closed" }));

it("rejects a forged launcher close from broker output without poisoning the supervisor", async () => {
  const fake = await fakeLauncher([
    leased,
    (socket) => {
      // Both lanes arrive on the same connection. The broker supplies only these payload bytes.
      const frame = wire({ type: "closed", outcome: "cleanup_failed" });
      const tagged = brokerPacket(frame);
      socket.write(tagged.subarray(0, 3));
      socket.write(tagged.subarray(3));
      closed(socket);
    },
    closed,
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 1_000);
    try {
      await expect(supervisor.run(work)).resolves.toBe("protocol");
      await expect(supervisor.run(work)).resolves.toBe("broker_failed");
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("takes an answer over 64 KiB only for a document, and no call or answer beyond its limit", async () => {
  const send = (message: object) => (socket: Socket) => {
    const bytes = Buffer.from(`${JSON.stringify(message)}\n`);
    socket.write(brokerPacket(wire({ type: "ready" })));
    for (let at = 0; at < bytes.length; at += 65_536)
      socket.write(brokerPacket(bytes.subarray(at, at + 65_536)));
    closed(socket);
  };
  const end = (length: number) =>
    send({ type: "end", outcome: "complete", result: "x".repeat(length) });
  const large = 256 * 1024;
  const call = {
    id: "1",
    token: lease,
    method: "records.write",
    params: { a: "x".repeat(65_536) },
  };
  const fake = await fakeLauncher([
    leased,
    end(large),
    end(large + 1024),
    end(60_000),
    end(65_536),
    send(call),
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 1_000);
    const run = async (document: boolean) => {
      let length = 0;
      const outcome = await supervisor.run({
        ...work,
        document,
        result: (value) => {
          length = String(value).length;
        },
      });
      return [outcome, length];
    };
    try {
      expect(await run(true)).toEqual(["complete", large]);
      expect(await run(true)).toEqual(["size", 0]);
      expect(await run(false)).toEqual(["complete", 60_000]);
      expect(await run(false)).toEqual(["size", 0]);
      // The larger answer opens nothing for the calls of the plugin.
      expect(await run(true)).toEqual(["protocol", 0]);
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("times out a silent launcher handshake", async () => {
  const fake = await fakeLauncher([() => {}]);
  try {
    await expect(openSupervisor(config, fake.connect, 100)).rejects.toMatchObject({
      code: "not_started",
    });
  } finally {
    await fake.close();
  }
});

it("refuses a partial broker frame at launcher close and at EOF", async () => {
  const partial = brokerPacket(
    Buffer.concat([wire({ type: "end", outcome: "complete" }), Buffer.from('{"id":')]),
  );
  const fake = await fakeLauncher([
    leased,
    (socket) => {
      socket.write(partial);
      closed(socket);
    },
    (socket) => socket.end(partial),
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 1_000);
    try {
      await expect(supervisor.run(work)).resolves.toBe("protocol");
      await expect(supervisor.run(work)).resolves.toBe("protocol");
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it.each(["stopped", "wall_timeout"])(
  "preserves %s with a partial broker frame at launcher close and at EOF",
  async (outcome) => {
    const partial = brokerPacket(Buffer.concat([wire({ type: "ready" }), Buffer.from('{"id":')]));
    const fake = await fakeLauncher([
      leased,
      (socket) => {
        socket.prependOnceListener("end", () => {
          socket.write(launcherPacket({ type: "closed", outcome: "closed" }));
        });
        socket.write(partial);
      },
      (socket) => socket.write(partial),
    ]);
    try {
      const supervisor = await openSupervisor(config, fake.connect, 1_000);
      try {
        for (const boundary of ["launcher close", "EOF"]) {
          const abort = new AbortController();
          const deadline =
            outcome === "wall_timeout"
              ? vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(abort.signal)
              : undefined;
          try {
            const result = await supervisor.run({
              ...work,
              ...(deadline ? {} : { signal: abort.signal }),
              async start(emit) {
                emit({});
                // Let the reader buffer the rest of the packet before interrupting the run.
                setImmediate(() => abort.abort());
              },
            });
            expect(result, boundary).toBe(outcome);
            if (deadline) expect(deadline).toHaveBeenCalledWith(WORK_TIMEOUT_MS);
          } finally {
            deadline?.mockRestore();
          }
        }
      } finally {
        await supervisor.close();
      }
    } finally {
      await fake.close();
    }
  },
);

it("preserves cleanup_failed with a partial broker frame and refuses another run", async () => {
  const fake = await fakeLauncher([
    leased,
    (socket) => {
      socket.write(brokerPacket(Buffer.from('{"id":')));
      socket.end(launcherPacket({ type: "closed", outcome: "cleanup_failed" }));
    },
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 1_000);
    try {
      await expect(supervisor.run(work)).resolves.toBe("cleanup_failed");
      await expect(supervisor.run(work)).resolves.toBe("runner_unavailable");
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("says not_started only when the plugin never got its start frame", async () => {
  const start = (socket: Socket) => socket.write(brokerPacket(wire({ type: "ready" })));
  const close = (outcome: string) => (socket: Socket) =>
    socket.end(launcherPacket({ type: "closed", outcome }));
  const cases = [
    // Docker was too slow before the start: the same work can be asked again.
    ["runtime_timeout", false, "not_started"],
    ["launcher_timeout", false, "not_started"],
    // Docker refused, or the runner is broken: asking again at once does not help.
    ["runtime_failed", false, "runner_unavailable"],
    ["barrier_unavailable", false, "barrier_unavailable"],
    // The plugin had started, so its own end must stay a failure.
    ["runtime_timeout", true, "runtime_failed"],
    ["launcher_timeout", true, "launcher_timeout"],
    ["runtime_failed", true, "runtime_failed"],
    ["plugin_exited", true, "plugin_exited"],
    ["memory_limit", true, "memory_limit"],
  ] as const;
  const fake = await fakeLauncher([
    leased,
    ...cases.map(([outcome, started]) => (socket: Socket) => {
      if (!started) return close(outcome)(socket);
      // The supervisor answers `ready` with the start frame.
      socket.once("data", () => close(outcome)(socket));
      start(socket);
    }),
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 5_000);
    try {
      for (const [outcome, started, answer] of cases) {
        // The first data on the socket would be the request, which this transport does not send.
        const emitted = vi.fn(work.start);
        await expect(supervisor.run({ ...work, start: emitted }), outcome).resolves.toBe(answer);
        expect(emitted.mock.calls.length, outcome).toBe(started ? 1 : 0);
      }
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("says not_started when Docker is too slow to give a lease", async () => {
  const fake = await fakeLauncher([
    (socket) => socket.end(launcherPacket({ type: "closed", outcome: "runtime_timeout" })),
  ]);
  try {
    await expect(openSupervisor(config, fake.connect, 5_000)).rejects.toMatchObject({
      code: "not_started",
    });
  } finally {
    await fake.close();
  }
});

it("believes the launcher, and only it, that a start which was sent never arrived", async () => {
  const answer = (last: Buffer) => (socket: Socket) => {
    // The supervisor answers `ready` with the start frame.
    socket.once("data", () => socket.end(last));
    socket.write(brokerPacket(wire({ type: "ready" })));
  };
  const fake = await fakeLauncher([
    leased,
    answer(launcherPacket({ type: "closed", outcome: "not_started" })),
    answer(
      Buffer.concat([
        brokerPacket(wire({ type: "end", outcome: "not_started" })),
        launcherPacket({ type: "closed", outcome: "closed" }),
      ]),
    ),
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 5_000);
    try {
      const start = vi.fn(work.start);
      await expect(supervisor.run({ ...work, start })).resolves.toBe("not_started");
      await expect(supervisor.run({ ...work, start })).resolves.toBe("runtime_failed");
      expect(start).toHaveBeenCalledTimes(2);
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("times out a missing launcher close and releases the installation slot", async () => {
  const fake = await fakeLauncher([
    leased,
    (socket) => {
      socket.write(brokerPacket(wire({ type: "end", outcome: "complete" })));
    },
    closed,
  ]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 100);
    try {
      await expect(supervisor.run(work)).resolves.toBe("not_started");
      await expect(supervisor.run(work)).resolves.toBe("broker_failed");
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("relays a bounded broker result only to work that accepts results", async () => {
  const result = { references: [] };
  const complete = (socket: Socket) => {
    socket.write(brokerPacket(wire({ type: "ready" })));
    socket.write(brokerPacket(wire({ type: "end", outcome: "complete", result })));
    closed(socket);
  };
  const fake = await fakeLauncher([leased, complete, complete, closed]);
  try {
    const supervisor = await openSupervisor(config, fake.connect, 1_000);
    try {
      const receive = vi.fn();
      await expect(supervisor.run({ ...work, result: receive })).resolves.toBe("complete");
      expect(receive.mock.calls).toEqual([[result]]);
      await expect(supervisor.run(work)).resolves.toBe("protocol");
    } finally {
      await supervisor.close();
    }
  } finally {
    await fake.close();
  }
});

it("sends the managed report digest in the supervisor's open request", async () => {
  const fake = await fakeLauncher([leased]);
  const connect = vi.fn(fake.connect);
  try {
    const supervisor = await openSupervisor({ ...config, managedReport: digest }, connect, 1_000);
    await supervisor.close();
    expect(connect.mock.calls).toEqual([[{ ...open, managedReport: digest }]]);
  } finally {
    await fake.close();
  }
});

it("requires the same managed report on both sides of checks and leases", () => {
  const managed = { ...open, managedReport: digest };
  for (const type of ["check", "open"] as const) {
    const request = launchRequest(wire({ ...managed, type }));
    if (request.type === "run") throw new Error();
    expect(configuredLimits(request, managed)).toEqual(open.limits);
    for (const other of [open, { ...managed, managedReport: lease }]) {
      expect(() => configuredLimits(request, other)).toThrow("barrier_unavailable");
      expect(() => configuredLimits(other, request)).toThrow("barrier_unavailable");
    }
    expect(() => launchRequest(wire({ ...managed, type, managedReport: null }))).toThrow(
      "invalid_launch_request",
    );
  }
});
