import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJsonSync } from "@visulima/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import createOrUpdateKeyStorage from "../../../src/utils/create-or-update-key-storage";

describe("createOrUpdateKeyStorage", () => {
    let directory: string;

    const keys = (): string[] => Object.keys(readJsonSync(join(directory, "keystore.json")) as Record<string, string>);

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "packem-key-storage-"));
        vi.useFakeTimers();
    });

    afterEach(async () => {
        vi.useRealTimers();
        await rm(directory, { recursive: true });
    });

    it("should keep the ten keys that were used last", () => {
        expect.assertions(4);

        const logger = { debug: vi.fn() };

        for (let index = 0; index < 10; index += 1) {
            vi.setSystemTime(new Date(2026, 0, 1 + index));
            createOrUpdateKeyStorage(`key-${String(index)}`, directory, logger, true);
        }

        expect(keys()).toHaveLength(10);

        // The oldest key is used again, so the second oldest has to go.
        vi.setSystemTime(new Date(2026, 1, 1));
        createOrUpdateKeyStorage("key-0", directory, logger, true);
        vi.setSystemTime(new Date(2026, 1, 2));
        createOrUpdateKeyStorage("key-new", directory, logger, true);

        expect(keys()).toHaveLength(10);
        expect(keys()).toStrictEqual(expect.arrayContaining(["key-0", "key-2", "key-new"]));
        expect(keys()).not.toContain("key-1");
    });
});
