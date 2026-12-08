import { dirname, isAbsolute, join, normalize, relative, resolve } from "@visulima/path";
import type { TsConfigResult } from "@visulima/tsconfig";
import type { Plugin } from "rollup";

// Relative ids (`./`, `../`) — the only specifiers this resolver rewrites.
const RELATIVE_ID_RE = /^\./;

const isSameOrInside = (path: string, directory: string): boolean => path === directory || path.startsWith(directory.endsWith("/") ? directory : `${directory}/`);

const getRootDirectories = (cwd: string, tsconfig?: TsConfigResult): string[] | undefined => {
    if (!tsconfig) {
        return undefined;
    }

    const { config, path: tsConfigPath } = tsconfig;

    if (!config.compilerOptions) {
        return undefined;
    }

    const { rootDirs } = config.compilerOptions;

    if (!rootDirs) {
        return undefined;
    }

    // tsconfig `rootDirs` are resolved relative to the tsconfig file's own directory,
    // not the process cwd (which may differ when packem runs from a parent dir).
    // When the tsconfig path is itself relative, anchor it on cwd.
    const tsconfigDirectory = dirname(tsConfigPath);
    const baseDirectory = isAbsolute(tsconfigDirectory) ? tsconfigDirectory : resolve(cwd, tsconfigDirectory);

    const mappedRootDirectories: string[] = [];

    for (const rootDirectory of rootDirs) {
        // Relative values (`./`, `..`, `./lib`, `lib`, `../shared`) resolve against the
        // tsconfig directory; absolute values are used as-is. `tsc --showConfig` (and
        // @visulima/tsconfig) print the tsconfig directory itself as `./`. `normalize` gives an
        // absolute Windows root (`C:\\repo\\src`) the forward slashes the import candidate has.
        mappedRootDirectories.push(isAbsolute(rootDirectory) ? normalize(rootDirectory) : resolve(baseDirectory, rootDirectory));
    }

    return mappedRootDirectories;
};

/**
 * Resolves module paths using the `rootDirs` option from `tsconfig.json`.
 *
 * Consider the following example configuration.
 * @example
 * ```json
 * {
 *    "compilerOptions": {
 *        "rootDirs": ["src", "lib"]
 *    }
 * }
 * ```
 *
 * This lets a module in `src` import its sibling in `lib` as if both sat in one directory.
 *
 * ```typescript
 * import { foo } from "./foo"; -> ./src/foo
 * import { bar } from "./bar"; // -> ./lib/bar
 * ```
 */
const resolveTsconfigRootDirectories = (cwd: string, logger: Console, tsconfig: TsConfigResult): Plugin => {
    const rootDirectories = getRootDirectories(cwd, tsconfig);

    return {
        name: "packem:resolve-tsconfig-root-dirs",
        resolveId: {
            // Only relative ids (`./`, `../`) are rewritten against rootDirs; a native
            // filter skips every bare/absolute/virtual specifier (forwarded by cachePlugin).
            filter: {
                id: RELATIVE_ID_RE,
            },
            async handler(id, importer, options) {
                if (rootDirectories === undefined || rootDirectories.length === 0 || importer === undefined) {
                    return undefined;
                }

                // As TypeScript does: the import is looked up where it is first. Only when that
                // fails is its path inside the longest root that holds it tried under the other roots.
                const candidate = join(dirname(importer), id);
                const matchedRoot = rootDirectories
                    .filter((rootDirectory) => isSameOrInside(candidate, rootDirectory))
                    .toSorted((a, b) => b.length - a.length)[0];

                if (matchedRoot === undefined) {
                    return undefined;
                }

                const resolvedInPlace = await this.resolve(id, importer, { skipSelf: true, ...options });

                if (resolvedInPlace) {
                    return resolvedInPlace;
                }

                const pathInRoot = relative(matchedRoot, candidate);

                for (const rootDirectory of rootDirectories) {
                    if (rootDirectory === matchedRoot) {
                        continue;
                    }

                    // eslint-disable-next-line no-await-in-loop
                    const resolved = await this.resolve(join(rootDirectory, pathInRoot), importer, { skipSelf: true, ...options });

                    if (resolved) {
                        logger.debug({
                            message: `Resolved ${id} to ${resolved.id} using rootDirs from tsconfig.json.`,
                            prefix: "plugin:resolve-tsconfig-root-dirs",
                        });

                        return resolved.id;
                    }
                }

                return undefined;
            },
        },
    };
};

export default resolveTsconfigRootDirectories;
