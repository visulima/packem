import { emptyDir } from "@visulima/fs";
import type { BuildContext } from "@visulima/packem-share/types";
import { normalize, relative } from "@visulima/path";

import type { InternalBuildOptions } from "../types";
import { isUncPath } from "./resolve-output-directory";

/**
 * Minimal, precisely-typed view of the `@visulima/pail` logger surface used here.
 *
 * `context.logger` is typed `Pail`, which the published `@visulima/pail` types
 * re-export from a non-existent `./pail.d.ts`, so it resolves to an
 * unresolved/`any`-like type. Modelling only the methods we call keeps the call
 * sites strictly typed without an `any` escape.
 * @internal
 */
interface Logger {
    info: (message: string, ...arguments_: unknown[]) => void;
    warn: (message: string, ...arguments_: unknown[]) => void;
}

const stripTrailingSlash = (path: string): string => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path);

const cleanDistributionDirectories = async (context: BuildContext<InternalBuildOptions>): Promise<void> => {
    if (!context.options.clean) {
        return;
    }

    const logger = context.logger as unknown as Logger;
    const cleanedDirectories: string[] = [];
    const { outDir } = context.options;
    // A network-share outDir that went through a resolve() which dropped its leading
    // `//` now names a local directory; never clean that one.
    const uncOutDirectoryWithoutPrefix = isUncPath(outDir) ? stripTrailingSlash(normalize(outDir).slice(1)) : undefined;

    for (const directory of new Set(
        context.options.entries
            .map((entry) => entry.outDir)
            .filter(Boolean)
            .toSorted((a, b) => a.localeCompare(b)),
    )) {
        if (stripTrailingSlash(directory) === uncOutDirectoryWithoutPrefix) {
            logger.warn(`Not cleaning \`${directory}\`: it is the network-share outDir \`${outDir}\` without its leading "//".`);

            continue;
        }

        if (
            directory === context.options.rootDir
            || directory === context.options.sourceDir
            || context.options.rootDir.startsWith(directory.endsWith("/") ? directory : `${directory}/`)
            || cleanedDirectories.some((c) => directory.startsWith(c))
        ) {
            continue;
        }

        cleanedDirectories.push(directory);

        logger.info(`Cleaning dist directory: \`${isUncPath(directory) ? directory : `./${relative(context.options.rootDir, directory)}`}\``);

        // eslint-disable-next-line no-await-in-loop
        await emptyDir(directory);
    }
};

export default cleanDistributionDirectories;
