// SPDX-License-Identifier: AGPL-3.0-only
// requirePerson refuses a restricted session by itself, so a route that calls it
// needs no second session read for that.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError, requirePerson } from "../lib/visitor";

const read = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("../lib/auth", () => ({ readSessionFrom: async () => read.session }));

const session = (standing: string) => ({
  standing,
  user: { id: "person-a" },
  session: { token: "fake-token" },
});

describe("requirePerson", () => {
  beforeEach(() => {
    read.session = null;
  });

  it("refuses a restricted session and an anonymous visitor", async () => {
    read.session = session("restricted");
    await expect(requirePerson(new Headers())).rejects.toBeInstanceOf(ForbiddenError);
    read.session = null;
    await expect(requirePerson(new Headers())).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("returns the person of a full session", async () => {
    read.session = session("full");
    expect(await requirePerson(new Headers())).toMatchObject({ id: "person-a" });
  });
});
