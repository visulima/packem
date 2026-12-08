import type { BuildContext } from "@visulima/packem-share/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { InternalBuildOptions } from "../../../src/types";
import cleanDistributionDirectories from "../../../src/utils/clean-distribution-directories";

const { emptyDir } = vi.hoisted(() => {
    return { emptyDir: vi.fn<(directory: string) => Promise<void>>() };
});

vi.mock(import("@visulima/fs"), () => {
    return { emptyDir };
});

const createContext = (outDir: string, entryOutDirectories: string[]) => {
    const logger = { info: vi.fn<() => void>(), warn: vi.fn<() => void>() };
    const context = {
        logger,
        options: {
            clean: true,
            entries: entryOutDirectories.map((directory) => {
                return { outDir: directory };
            }),
            outDir,
            rootDir: "/app",
            sourceDir: "/app/src",
        },
    } as unknown as BuildContext<InternalBuildOptions>;

    return { context, logger };
};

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
});
