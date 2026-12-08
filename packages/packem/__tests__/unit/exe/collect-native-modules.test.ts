import { describe, expect, it, vi } from "vitest";

import { collectNativeModules } from "../../../src/exe/build";
import type { InternalBuildOptions } from "../../../src/types";

const { findNativeModules } = vi.hoisted(() => {
    return { findNativeModules: vi.fn<(outputDirectory: string, nativesDirectory: string) => Promise<[]>>(() => Promise.resolve([])) };
});

vi.mock(import("../../../src/exe/native-modules"), async (importOriginal) => {
    return { ...(await importOriginal()), findNativeModules };
});

const logger = { info: vi.fn<() => void>(), warn: vi.fn<() => void>() } as unknown as Parameters<typeof collectNativeModules>[2];

describe(collectNativeModules, () => {
    it.each([
        ["/app", "dist", "/app/dist"],
        ["/app", "//server/share/dist", "//server/share/dist"],
        ["//server/share/app", "dist", "//server/share/app/dist"],
    ])("looks for addons of root %s with outDir %s in %s", async (rootDirectory, outDirectory, expected) => {
        expect.assertions(1);

        await collectNativeModules({}, { outDir: outDirectory, rootDir: rootDirectory } as InternalBuildOptions, logger);

        expect(findNativeModules).toHaveBeenLastCalledWith(expected, "natives");
    });
});
