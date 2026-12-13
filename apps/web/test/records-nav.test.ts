// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordCatalogVisible } from "../lib/records-nav";

const viewer = vi.hoisted(() => vi.fn());
const businessPool = vi.hoisted(() => vi.fn());
const instanceCompanyId = vi.hoisted(() => vi.fn());
const readRecordTypes = vi.hoisted(() => vi.fn());

vi.mock("../app/contacts/read", () => ({ viewer }));
vi.mock("../lib/database", () => ({ businessPool }));
vi.mock("../lib/company", () => ({ instanceCompanyId }));
vi.mock("@weft/core", () => ({ readRecordTypes }));

const person = { id: "00000000-0000-4000-8000-000000000001" };
const pool = {};

describe("the records command follows the catalog", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    viewer.mockReset();
    businessPool.mockReset();
    instanceCompanyId.mockReset();
    readRecordTypes.mockReset();
    viewer.mockResolvedValue(person);
    businessPool.mockReturnValue(pool);
    instanceCompanyId.mockReturnValue("00000000-0000-4000-8000-000000000002");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("hides the command when the person cannot read types", async () => {
    readRecordTypes.mockResolvedValue(null);
    await expect(recordCatalogVisible()).resolves.toBe(false);

    readRecordTypes.mockRejectedValue(new Error("refused"));
    await expect(recordCatalogVisible()).resolves.toBe(false);
    expect(console.error).toHaveBeenCalledWith("records.catalog", "Error");
  });

  it("shows the command when the catalog can be read, including an empty one", async () => {
    readRecordTypes.mockResolvedValue({ types: [] });
    await expect(recordCatalogVisible()).resolves.toBe(true);
  });

  it("hides the command when there is no person to read as", async () => {
    viewer.mockResolvedValue(undefined);
    await expect(recordCatalogVisible()).resolves.toBe(false);
    expect(readRecordTypes).not.toHaveBeenCalled();
  });
});
