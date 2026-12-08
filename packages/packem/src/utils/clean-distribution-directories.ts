import { realpathSync } from "node:fs";

import { emptyDir } from "@visulima/fs";
import type { BuildContext } from "@visulima/packem-share/types";
import { normalize, relative } from "@visulima/path";

import type { InternalBuildOptions } from "../types";
import resolveOutputDirectory, { isUncPath } from "./resolve-output-directory";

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

// `normalize` turns backslashes into `/`, folds `.`/`..` segments and keeps a UNC
// path's leading `//`, so equal directories compare equal however they are spelled.
const toComparablePath = (path: string): string => stripTrailingSlash(normalize(path));

const isSameOrInside = (path: string, directory: string): boolean => path === directory || path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

// Two spellings can name one directory on disk: `Dist` and `dist` on a case-insensitive
// filesystem, or a symlink and its target. The real path settles it for paths that exist.
const toRealPath = (path: string): string | undefined => {
    try {
        return toComparablePath(realpathSync.native(path));
    } catch {
        return undefined;
    }
};

const cleanDistributionDirectories = async (context: BuildContext<InternalBuildOptions>): Promise<void> => {
    if (!context.options.clean) {
        return;
    }

    const logger = context.logger as unknown as Logger;
    const cleanedDirectories: string[] = [];
    const { outDir, rootDir } = context.options;
    // A network-share outDir that went through a resolve() which dropped its leading
    // `//` now names a local directory; never clean that one.
    const uncOutDirectoryWithoutPrefix = isUncPath(outDir) ? stripTrailingSlash(normalize(outDir).slice(1)) : undefined;

    // Never empty a directory that holds the project root, the sources, an entry or the tsconfig.
    const protectedPaths = [
        rootDir,
        resolveOutputDirectory(rootDir, context.options.sourceDir),
        ...(context.tsconfig ? [resolveOutputDirectory(rootDir, context.tsconfig.path)] : []),
        ...context.options.entries.map((entry) => entry.input).filter(Boolean).map((input) => resolveOutputDirectory(rootDir, input)),
    ].map((path) => toComparablePath(path));
    const protectedRealPaths = protectedPaths.map((path) => toRealPath(path));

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

        const comparableDirectory = toComparablePath(directory);
        const realDirectory = toRealPath(directory);
        const protectedPath = protectedPaths.find(
            (path, index) => isSameOrInside(path, comparableDirectory) || (realDirectory !== undefined && isSameOrInside(protectedRealPaths[index] ?? "", realDirectory)),
        );

        if (protectedPath !== undefined) {
            logger.warn(`Not cleaning \`${directory}\`: it is or contains \`${protectedPath}\`. Point outDir at a directory of its own.`);

            continue;
        }

        if (cleanedDirectories.some((cleaned) => isSameOrInside(comparableDirectory, cleaned))) {
            continue;
        }

        cleanedDirectories.push(comparableDirectory);

        logger.info(`Cleaning dist directory: \`${isUncPath(directory) ? directory : `./${relative(context.options.rootDir, directory)}`}\``);

        // eslint-disable-next-line no-await-in-loop
        await emptyDir(directory);
    }
};

export default cleanDistributionDirectories;
