/* eslint-disable no-secrets/no-secrets */

/**
 * This webpack resolver is largely based on TypeScript's "paths" handling
 * The TypeScript license can be found here:
 * https://github.com/microsoft/TypeScript/blob/214df64e287804577afa1fea0184c18c40f7d1ca/LICENSE.txt
 */

import { dirname, isAbsolute, join, normalize, resolve } from "@visulima/path";
import { isRelative } from "@visulima/path/utils";
import type { TsConfigResult } from "@visulima/tsconfig";
import type { Plugin } from "rollup";

// tsconfig `paths` only match bare specifiers, so relative imports (`./`, `../`)
// and virtual modules (`\0`) are always skipped — excluded via the native hook filter.
const RELATIVE_ID_RE = /^\./;
const VIRTUAL_MODULE_RE = /\0/;

interface Pattern {
    prefix: string;
    suffix: string;
}

const asterisk = 0x2a;

const hasZeroOrOneAsteriskCharacter = (string_: string): boolean => {
    let isSeenAsterisk = false;

    // eslint-disable-next-line no-plusplus
    for (let index = 0; index < string_.length; index++) {
        if (string_.codePointAt(index) !== asterisk) {
            continue;
        }

        if (isSeenAsterisk) {
            // have already seen asterisk
            return false;
        }

        isSeenAsterisk = true;
    }

    return true;
};

const tryParsePattern = (pattern: string): Pattern | undefined => {
    // This should be verified outside of here and a proper error thrown.
    const indexOfStar = pattern.indexOf("*");

    return indexOfStar === -1
        ? undefined
        : {
              prefix: pattern.slice(0, indexOfStar),
              suffix: pattern.slice(indexOfStar + 1),
          };
};

const isPatternMatch = ({ prefix, suffix }: Pattern, candidate: string) =>
    candidate.length >= prefix.length + suffix.length && candidate.startsWith(prefix) && candidate.endsWith(suffix);

/** Return the object corresponding to the best pattern to match `candidate`. */
const findBestPatternMatch = <T>(values: ReadonlyArray<T>, getPattern: (value: T) => Pattern, candidate: string): T | undefined => {
    let matchedValue: T | undefined;
    // use length of prefix as betterness criteria
    let longestMatchPrefixLength = -1;

    for (const v of values) {
        const pattern = getPattern(v);

        if (isPatternMatch(pattern, candidate) && pattern.prefix.length > longestMatchPrefixLength) {
            longestMatchPrefixLength = pattern.prefix.length;
            matchedValue = v;
        }
    }

    return matchedValue;
};

interface ParsedPathPatterns {
    /** Exact (asterisk-free) pattern strings, kept for fast exact-match lookup. */
    exact: Set<string>;
    /** Parsed wildcard patterns. */
    patterns: Pattern[];
}

/**
 * Parse and validate the tsconfig `paths` keys once.
 *
 * `pathsKeys` and their parsed `{prefix,suffix}` forms are invariant for the plugin
 * lifetime, so the parse/validate work is hoisted here instead of being redone on
 * every resolveId call.
 */
const parsePathPatterns = (patternStrings: ReadonlyArray<string>): ParsedPathPatterns => {
    const patterns: Pattern[] = [];
    const exact = new Set<string>();

    for (const patternString of patternStrings) {
        if (!hasZeroOrOneAsteriskCharacter(patternString)) {
            continue;
        }

        const pattern = tryParsePattern(patternString);

        if (pattern) {
            patterns.push(pattern);
        } else {
            exact.add(patternString);
        }
    }

    return { exact, patterns };
};

/**
 * Returns an exact-match pattern string or the best matching `Pattern`.
 *
 * Returns an exact match if possible, or a pattern match, or undefined.
 *
 * These are verified by verifyCompilerOptions to have 0 or 1 "*" characters.
 * @see https://github.com/microsoft/TypeScript/blob/main/src/compiler/program.ts#L4332-L4365
 */
// eslint-disable-next-line sonarjs/function-return-type
const matchPatternOrExact = (parsed: ParsedPathPatterns, candidate: string): Pattern | string | undefined => {
    if (parsed.exact.has(candidate)) {
        // pattern was matched as is - no need to search further
        return candidate;
    }

    return findBestPatternMatch(parsed.patterns, (_) => _, candidate);
};

/**
 * Returns the substring of `candidate` matching the wildcard `*` in `pattern`.
 *
 * Given that candidate matches pattern, returns the text matching the '*'.
 * E.g.: `matchedText(tryParsePattern("foo*baz"), "foobarbaz") === "bar"`.
 */
// eslint-disable-next-line unicorn/prefer-string-slice
const matchedText = (pattern: Pattern, candidate: string): string => candidate.substring(pattern.prefix.length, candidate.length - pattern.suffix.length);

const patternText = ({ prefix, suffix }: Pattern): string => `${prefix}*${suffix}`;

const getTsconfigPaths = (
    rootDirectory: string,
    tsconfig: TsConfigResult,
    logger?: Console,
): {
    paths: Record<string, string[]>;
    resolvedBaseUrl: string;
} => {
    // A relative baseUrl is relative to the tsconfig file's directory (that is how
    // `tsc --showConfig` and @visulima/tsconfig report it), not to the project root.
    // `resolve` drops a network share's leading `//`, so absolute paths only get joined.
    const configDirectory = dirname(tsconfig.path);
    const tsconfigDirectory = isAbsolute(configDirectory) ? configDirectory : resolve(rootDirectory, configDirectory);
    let resolvedBaseUrl: string = tsconfigDirectory;

    // eslint-disable-next-line sonarjs/deprecation
    if (tsconfig.config.compilerOptions?.baseUrl) {
        // eslint-disable-next-line sonarjs/deprecation
        const { baseUrl } = tsconfig.config.compilerOptions;

        resolvedBaseUrl = isAbsolute(baseUrl) ? normalize(baseUrl) : join(tsconfigDirectory, baseUrl);
    }

    logger?.debug({
        message: `Resolved baseUrl to ${resolvedBaseUrl}`,
        prefix: "plugin:resolve-tsconfig-paths",
    });

    const paths = tsconfig.config.compilerOptions?.paths ?? {};
    const pathsKeys = Object.keys(paths);

    if (pathsKeys.length === 0) {
        logger?.debug({
            message: `No paths found in tsconfig.json`,
            prefix: "plugin:resolve-tsconfig-paths",
        });
    }

    return {
        paths,
        resolvedBaseUrl,
    };
};

export type TsconfigPathsPluginOptions = {
    resolveAbsolutePath?: boolean;
};

/**
 * Rollup plugin that resolves module ids using `tsconfig.json`/`jsconfig.json` "paths".
 *
 * Handles tsconfig.json or jsconfig.json "paths" option for rollup, largely based
 * on how the TypeScript compiler handles it.
 * @see https://github.com/microsoft/TypeScript/blob/1a9c8197fffe3dace5f8dca6633d450a88cba66d/src/compiler/moduleNameResolver.ts#L1362
 */
export const resolveTsconfigPathsPlugin = (
    rootDirectory: string,
    tsconfig: TsConfigResult,
    logger: Console,
    pluginOptions: TsconfigPathsPluginOptions,
): Plugin => {
    const { paths, resolvedBaseUrl } = getTsconfigPaths(rootDirectory, tsconfig, logger);
    const pathsKeys = Object.keys(paths);

    // Parse/validate the `paths` keys once for the plugin lifetime instead of on
    // every resolveId call.
    const parsedPathPatterns = parsePathPatterns(pathsKeys);

    return {
        name: "plugin:resolve-tsconfig-paths",
        resolveId: {
            // tsconfig `paths` only ever match bare specifiers, so relative imports
            // and virtual modules are always skipped — exclude them natively
            // (forwarded by cachePlugin) so the hook isn't invoked for them at all.
            filter: {
                id: {
                    exclude: [RELATIVE_ID_RE, VIRTUAL_MODULE_RE],
                },
            },
            // eslint-disable-next-line sonarjs/cognitive-complexity
            async handler(id, importer, options) {
                if (pathsKeys.length === 0) {
                    return undefined;
                }

                if (id.includes("\0")) {
                    logger.debug({
                        message: `Skipping resolution of ${id} as it is a virtual module`,
                        prefix: "plugin:resolve-tsconfig-paths",
                    });

                    return undefined;
                }

                // Exclude node_modules from paths support (speeds up resolving)
                if (id.includes("node_modules")) {
                    logger.debug({
                        message: `Skipping request as it is inside node_modules ${id}`,
                        prefix: "plugin:resolve-tsconfig-paths",
                    });

                    return undefined;
                }

                if (!pluginOptions.resolveAbsolutePath && isAbsolute(id)) {
                    logger.debug({
                        message: `Skipping request as it is an absolute path ${id}`,
                        prefix: "plugin:resolve-tsconfig-paths",
                    });

                    return undefined;
                }

                if (isRelative(id)) {
                    logger.debug({
                        message: `Skipping request as it is a relative path ${id}`,
                        prefix: "plugin:resolve-tsconfig-paths",
                    });

                    return undefined;
                }

                // If the module name does not match any of the patterns in `paths` we hand off resolving to webpack
                const matchedPattern = matchPatternOrExact(parsedPathPatterns, id);

                if (!matchedPattern) {
                    logger.debug({
                        message: `moduleName did not match any paths pattern ${id}`,
                        prefix: "plugin:resolve-tsconfig-paths",
                    });

                    return undefined;
                }

                const matchedStar = typeof matchedPattern === "string" ? undefined : matchedText(matchedPattern, id);
                const matchedPatternText = typeof matchedPattern === "string" ? matchedPattern : patternText(matchedPattern);

                for (const tsPath of paths[matchedPatternText] as string[]) {
                    const currentPath = matchedStar ? tsPath.replace("*", matchedStar) : tsPath;

                    // Ensure .d.ts is not matched
                    if (currentPath.endsWith(".d.ts") || currentPath.endsWith(".d.cts") || currentPath.endsWith(".d.mts")) {
                        continue;
                    }

                    const candidate = join(resolvedBaseUrl, currentPath);

                    try {
                        // Sequentially try each candidate path; return the first successful resolution.
                        // eslint-disable-next-line no-await-in-loop
                        const resolved = await this.resolve(candidate, importer, { skipSelf: true, ...options });

                        if (resolved) {
                            return resolved;
                        }
                    } catch (error) {
                        logger.debug({
                            context: [error],
                            message: `Failed to resolve ${candidate} from ${id}`,
                            prefix: "plugin:resolve-tsconfig-paths",
                        });
                    }
                }

                return undefined;
            },
        },
    };
};
