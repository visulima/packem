import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import type { BuildContext } from "@visulima/packem-share/types";
import { join } from "@visulima/path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InternalBuildOptions } from "../../../src/types";
import cleanDistributionDirectories from "../../../src/utils/clean-distribution-directories";

const { emptyDir } = vi.hoisted(() => {
    return { emptyDir: vi.fn<(directory: string) => Promise<void>>() };
});

vi.mock(import("@visulima/fs"), () => {
    return { emptyDir };
});

interface ContextOverrides {
    input?: string;
    rootDir?: string;
    sourceDir?: string;
    tsconfigPath?: string;
}

const createContext = (outDir: string, entryOutDirectories: string[], { input, rootDir = "/app", sourceDir = "/app/src", tsconfigPath }: ContextOverrides = {}) => {
    const logger = { info: vi.fn<() => void>(), warn: vi.fn<() => void>() };
    const context = {
        logger,
        options: {
            clean: true,
            entries: entryOutDirectories.map((directory) => {
                return { input, outDir: directory };
            }),
            outDir,
            rootDir,
            sourceDir,
        },
        tsconfig: tsconfigPath ? { config: {}, path: tsconfigPath } : undefined,
    } as unknown as BuildContext<InternalBuildOptions>;

    return { context, logger };
};

// The temporary directory is reachable in upper case only where the filesystem ignores case.
const isCaseInsensitiveFilesystem = existsSync(tmpdir().toUpperCase());

describe(cleanDistributionDirectories, () => {
    beforeEach(() => {
        emptyDir.mockReset();
    });

    it("cleans a local output directory", async () => {
        expect.assertions(1);

        const { context } = createContext("dist", ["/app/dist"]);

        await cleanDistributionDirectories(context);

        expect(emptyDir.mock.calls).toStrictEqual([["/app/dist"]]);
    });

    it("cleans a network-share output directory as the share path", async () => {
        expect.assertions(1);

        const { context } = createContext("//server/share/dist", ["//server/share/dist"]);

        await cleanDistributionDirectories(context);

        expect(emptyDir.mock.calls).toStrictEqual([["//server/share/dist"]]);
    });

    it.each(["//server/share/dist", String.raw`\\server\share\dist`])("refuses to clean %s once its share prefix was lost", async (outDirectory) => {
        expect.assertions(2);

        const { context, logger } = createContext(outDirectory, ["/server/share/dist"]);

        await cleanDistributionDirectories(context);

        expect(emptyDir).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("/server/share/dist"));
    });

    it("refuses to clean the directory holding the tsconfig", async () => {
        expect.assertions(2);

        // A nested `config/tsconfig.json` with `outDir: "."` resolves to `config/`.
        const { context, logger } = createContext("config", ["/app/config"], { tsconfigPath: "/app/config/tsconfig.json" });

        await cleanDistributionDirectories(context);

        expect(emptyDir).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("/app/config/tsconfig.json"));
    });

    it.each(["/app", "/app/", "/app/dist/.."])("refuses to clean the project root spelled %s", async (directory) => {
        expect.assertions(2);

        const { context, logger } = createContext(".", [directory]);

        await cleanDistributionDirectories(context);

        expect(emptyDir).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("/app"));
    });

    it("refuses to clean the source directory when sourceDir is relative", async () => {
        expect.assertions(1);

        const { context } = createContext("src", ["/app/src"], { sourceDir: "src" });

        await cleanDistributionDirectories(context);

        expect(emptyDir).not.toHaveBeenCalled();
    });

    it("refuses to clean a directory that holds an entry", async () => {
        expect.assertions(1);

        const { context } = createContext("lib", ["/app/lib"], { input: "/app/lib/index.ts" });

        await cleanDistributionDirectories(context);

        expect(emptyDir).not.toHaveBeenCalled();
    });

    it.each(["//server/share/project/", String.raw`\\server\share\project`, "//server/share/project/dist/.."])(
        "refuses to clean the network-share project root spelled %s",
        async (directory) => {
            expect.assertions(1);

            const { context } = createContext(directory, [directory], { rootDir: "//server/share/project", sourceDir: "src" });

            await cleanDistributionDirectories(context);

            expect(emptyDir).not.toHaveBeenCalled();
        },
    );

    describe("on disk", () => {
        let temporaryDirectory: string;

        beforeEach(() => {
            temporaryDirectory = realpathSync(mkdtempSync(join(tmpdir(), "packem-clean-")));
            mkdirSync(join(temporaryDirectory, "config"));
            writeFileSync(join(temporaryDirectory, "config", "tsconfig.json"), "{}");
        });

        afterEach(() => {
            rmSync(temporaryDirectory, { force: true, recursive: true });
        });

        it("refuses to clean a symlink to the directory holding the tsconfig", async () => {
            expect.assertions(1);

            symlinkSync(join(temporaryDirectory, "config"), join(temporaryDirectory, "out"), "dir");

            const { context } = createContext("out", [join(temporaryDirectory, "out")], {
                rootDir: temporaryDirectory,
                sourceDir: "src",
                tsconfigPath: join(temporaryDirectory, "config", "tsconfig.json"),
            });

            await cleanDistributionDirectories(context);

            expect(emptyDir).not.toHaveBeenCalled();
        });

        it.skipIf(!isCaseInsensitiveFilesystem)("refuses to clean the tsconfig directory spelled in another case", async () => {
            expect.assertions(1);

            const { context } = createContext("CONFIG", [join(temporaryDirectory, "CONFIG")], {
                rootDir: temporaryDirectory,
                sourceDir: "src",
                tsconfigPath: join(temporaryDirectory, "config", "tsconfig.json"),
            });

            await cleanDistributionDirectories(context);

            expect(emptyDir).not.toHaveBeenCalled();
        });
    });
});
