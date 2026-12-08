import { dirname, isAbsolute, relative } from "@visulima/path";

import resolveOutputDirectory, { isUncPath } from "./resolve-output-directory";

/**
 * Resolves a directory option read from a tsconfig (such as `outDir`).
 *
 * `tsc --showConfig` and `@visulima/tsconfig` report these relative to the tsconfig
 * file's directory, so they are resolved from there, not from the project root.
 * The result is relative to `rootDirectory`, the form packem's own `outDir`
 * option takes; a directory on another drive or a network share stays absolute.
 * @param rootDirectory Absolute path of the project root
 * @param tsconfigPath Path of the tsconfig file the value was read from
 * @param value The directory as the tsconfig reports it
 * @returns The directory, relative to `rootDirectory` when possible
 */
const resolveTsconfigDirectory = (rootDirectory: string, tsconfigPath: string, value: string): string => {
    const tsconfigDirectory = resolveOutputDirectory(rootDirectory, dirname(tsconfigPath));
    const directory = resolveOutputDirectory(tsconfigDirectory, value);

    if (isUncPath(directory)) {
        return directory;
    }

    const relativeDirectory = relative(rootDirectory, directory);

    if (relativeDirectory === "") {
        return ".";
    }

    return isAbsolute(relativeDirectory) ? directory : relativeDirectory;
};

export default resolveTsconfigDirectory;
