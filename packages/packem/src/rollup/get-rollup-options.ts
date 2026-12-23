import { existsSync, readFileSync } from "node:fs";
import { versions } from "node:process";

import { cyan } from "@visulima/colorize";
import { cachingPlugin, resolveAliases, resolveFilePlugin, resolveFileUrlPlugin } from "@visulima/packem-plugins";
import type { InternalOXCTransformPluginConfig, OXCResolveOptions } from "@visulima/packem-plugins/oxc";
import { oxcResolvePlugin } from "@visulima/packem-plugins/oxc";
import { externalsPlugin } from "@visulima/packem-plugins/plugin/externals";
import { fixDtsDefaultCjsExportsPlugin } from "@visulima/packem-plugins/plugin/fix-dts-default-cjs-exports";
import { licensePlugin } from "@visulima/packem-plugins/plugin/license";
import resolveImplicitExternalsPlugin from "@visulima/packem-plugins/plugin/resolve-implicit-externals";
import { removeShebangPlugin } from "@visulima/packem-plugins/plugin/shebang";
import {
    patchTypescriptTypesPlugin,
    resolveTsconfigPathsPlugin,
    resolveTsconfigRootDirectoriesPlugin,
    resolveTypescriptMjsCtsPlugin,
} from "@visulima/packem-plugins/typescript";
import type { AliasResolverObject, RollupReplaceOptions } from "@visulima/packem-rollup";
import {
    alias as aliasPlugin,
    browserslistToEsbuild,
    importTrace,
    pureNewExpressionPlugin,
    purePlugin,
    replace as replacePlugin,
} from "@visulima/packem-rollup";
import type { EsbuildPluginConfig } from "@visulima/packem-rollup/esbuild";
import { cjsInteropPlugin } from "@visulima/packem-rollup/plugin/cjs-interop";
import type { SucrasePluginConfig } from "@visulima/packem-rollup/sucrase";
import type { SwcPluginConfig } from "@visulima/packem-rollup/swc";
import type { BuildContext, FileCache } from "@visulima/packem-share";
import { arrayify, memoizeByKey } from "@visulima/packem-share";
import { getChunkFilename, getDtsExtension, getEntryFileNames, getOutputExtension, sortUserPlugins } from "@visulima/packem-share/utils";
import { relative, resolve } from "@visulima/path";
import type { Options as DtsOptions } from "@visulima/rollup-plugin-dts";
import type { OutputOptions, Plugin, PreRenderedAsset, PreRenderedChunk, RollupLog, RollupOptions } from "rollup";
// eslint-disable-next-line e18e/ban-dependencies -- semver resolves user-supplied ranges (`engines.node`, `typeScriptVersion`); verkit is 0.x, so the migration is tracked separately
import { minVersion } from "semver";

import type { InternalBuildOptions } from "../types";
import cloneReplaceOptions from "../utils/clone-replace-options";
import isDeclarationOnlyName from "../utils/is-declaration-only";
import resolveBannerFooter from "../utils/resolve-banner-footer";
import resolveOutputDirectory from "../utils/resolve-output-directory";

/**
 * Structural view of the Pail logger.
 *
 * `@visulima/pail`'s `dist/index.server.d.ts` re-exports `Pail` from a
 * non-existent `./pail.d.ts` (the real file is `./pail.server.d.ts`), so the
 * upstream `Pail` type used by `BuildContext.logger` resolves to an error type
 * and every logger access trips `no-unsafe-*`. The runtime logger
 * is `Console & ...` (Pail extends Console), and every consumer in this module
 * either calls `debug`/`info`/`warn` or passes the logger to a plugin that
 * types its parameter as `Console`. So narrow it to `Console` until the
 * upstream re-export is fixed.
 */
type Logger = Console;

// Exported for the shared JS-build builder in src/bundler/get-build-options.ts.
// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const getLogger = (context: BuildContext<InternalBuildOptions>): Logger => {
    const contextWithLogger: { logger: unknown } = context;

    return contextWithLogger.logger as Logger;
};

const CIRCULAR_NODE_MODULES_REGEX = /Circular dependency:[\s\S]*node_modules/;
const GLOBAL_OR_STICKY_FLAG_REGEX = /[gy]/g;
const MTS_EXTENSION_REGEX = /\.mts$/;

// Exported for the shared JS-build builder in src/bundler/get-build-options.ts.
// eslint-disable-next-line sonarjs/single-character-alternation, import/exports-last -- preserves the original Babel include pattern; consumed by the shared bundler builder
export const BABEL_DEFAULT_INCLUDE_REGEX = /\.(?:m|c)?(?:j|t)sx?$/;
// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const PRESERVE_DIRECTIVE_REGEX = /^['|"](use (\w+))['|"]$/;
// eslint-disable-next-line import/exports-last -- consumed by getRolldownDtsOptions in get-rolldown-options.ts
export const SCRIPT_OR_JSON_EXTENSION_REGEX = /\.(?:[cm]?jsx?|[cm]?tsx?|json)$/;

const regExpOrStringToString = (pattern: RegExp | string): string => {
    if (pattern instanceof RegExp) {
        return pattern.source;
    }

    return pattern;
};

// eslint-disable-next-line import/exports-last -- consumed by getRolldownDtsOptions in get-rolldown-options.ts
export const computeDtsResolveKey = (dtsResolve: boolean | (string | RegExp)[]): string => {
    if (typeof dtsResolve === "boolean") {
        return String(dtsResolve);
    }

    const sources: string[] = Array.from(dtsResolve, (pattern) => regExpOrStringToString(pattern));

    return sources.toSorted((a, b) => a.localeCompare(b)).join(",");
};

/**
 * Creates a chunkFileNames function that skips declaration-only entries.
 * @param getExtension Function to get the output extension
 * @param usePreserveModules Whether preserveModules mode is enabled
 * @returns chunkFileNames function for Rollup
 */
// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const createChunkFileNames = (getExtension: () => string, usePreserveModules: boolean) => {
    if (usePreserveModules) {
        return (chunk: PreRenderedChunk): string | undefined => {
            if (isDeclarationOnlyName(chunk.name)) {
                return undefined;
            }

            return `${chunk.name}.${getExtension()}`;
        };
    }

    return (chunk: PreRenderedChunk): string | undefined => {
        if (isDeclarationOnlyName(chunk.name)) {
            return undefined;
        }

        return getChunkFilename(chunk, getExtension());
    };
};

/**
 * Creates an entryFileNames function that skips declaration-only entries.
 * @param getExtension Function to get the output extension for a given chunk
 * @param usePreserveModules Whether preserveModules mode is enabled
 * @returns entryFileNames function for Rollup
 */
// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const createEntryFileNames = (
    getExtension: (chunk: PreRenderedChunk) => string,
    usePreserveModules: boolean,
): ((chunkInfo: PreRenderedChunk) => string | undefined) => {
    if (usePreserveModules) {
        return (chunkInfo: PreRenderedChunk): string | undefined => {
            const { name } = chunkInfo;

            if (isDeclarationOnlyName(name)) {
                return undefined;
            }

            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- rollup types `name` as non-null but it can be absent at runtime; "[name]" is the rollup placeholder fallback
            return `${name ?? "[name]"}.${getExtension(chunkInfo)}`;
        };
    }

    return (chunkInfo: PreRenderedChunk): string | undefined => {
        const { name } = chunkInfo;

        if (isDeclarationOnlyName(name)) {
            return undefined;
        }

        return getEntryFileNames(chunkInfo as unknown as PreRenderedAsset, getExtension(chunkInfo));
    };
};

// Exported because the rolldown options builder feeds the same node target /
// oxc-shaped config into rolldown's native `transform` input option in place
// of the rollup transformer adapter.
// eslint-disable-next-line import/exports-last -- shared helper for the rolldown options builder; defined where it's wired into the rollup pipeline below
export const resolveNodeTarget = (context: BuildContext<InternalBuildOptions>): string => {
    const defaultTarget = `node${versions.node.split(".", 1)[0]}`;

    if (!context.pkg.engines?.node) {
        return defaultTarget;
    }

    const minNodeVersion = minVersion(context.pkg.engines.node);

    if (minNodeVersion) {
        return `node${String(minNodeVersion.major)}`;
    }

    return defaultTarget;
};

const resolveTransformerTarget = (context: BuildContext<InternalBuildOptions>, currentTarget: string | string[] | undefined, nodeTarget: string): string[] => {
    // For per-group browser builds the global `browserTargets` may have been
    // cleared (when the global runtime is node), so prefer the preserved
    // `resolvedBrowserTargets`, falling back to `browserTargets`.
    const browserTargets =
        context.options.browserTargets && context.options.browserTargets.length > 0
            ? context.options.browserTargets
            : (context.options.resolvedBrowserTargets ?? context.options.browserTargets ?? []);

    if (currentTarget) {
        const targets = arrayify(currentTarget);

        if (context.options.runtime === "node") {
            return [...new Set([nodeTarget, ...targets])];
        }

        if (context.options.runtime === "browser") {
            return [...new Set([...browserslistToEsbuild(browserTargets), ...targets])];
        }

        return targets;
    }

    return context.options.runtime === "node" ? [nodeTarget] : browserslistToEsbuild(browserTargets);
};

const getEsbuildTransformerConfig = (context: BuildContext<InternalBuildOptions>, nodeTarget: string): EsbuildPluginConfig => {
    if (!context.options.rollup.esbuild) {
        throw new Error("No esbuild options found in your configuration.");
    }

    // Treat the shared transformer config as read-only input: the JS build
    // groups run concurrently and share the same `context.options.rollup.esbuild`
    // reference, so mutating it in place lets one group clobber another's
    // resolved target/keepNames. Compute the resolved values into locals and
    // merge them into a fresh returned object instead.
    const isEs3 = context.tsconfig?.config.compilerOptions?.target?.toLowerCase() === "es3";

    if (isEs3) {
        getLogger(context).warn(
            [
                "ES3 target is not supported by esbuild, so ES5 will be used instead..",
                "Please set 'target' option in tsconfig to at least ES5 to disable this error",
            ].join(" "),
        );
    }

    // Add targets to esbuild target
    const resolvedTarget = isEs3 ? "es5" : resolveTransformerTarget(context, context.options.rollup.esbuild.target, nodeTarget);

    let resolvedKeepNames = context.options.rollup.esbuild.keepNames;

    // keepNames is not needed when minify is disabled.
    // Also transforming multiple times with keepNames enabled breaks tree-shaking.
    if (!context.options.minify) {
        resolvedKeepNames = false;

        getLogger(context).debug("Disabling keepNames because minify is disabled");
    }

    if (isEs3 || context.tsconfig?.config.compilerOptions?.target === "es5") {
        resolvedKeepNames = false;

        getLogger(context).debug("Disabling keepNames because target is set to es5");
    }

    return {
        logger: getLogger(context),
        minify: context.options.minify,

        /* eslint-disable no-secrets/no-secrets -- public reference URL in the attribution comment below, not a secret */
        /*
         * Smaller output for cache and marginal performance improvement:
         * https://twitter.com/evanwallace/status/1396336348366180359?s=20
         *
         * minifyIdentifiers is disabled because debuggers don't use the
         * `names` property from the source map
         *
         * minifySyntax is disabled because it does some tree-shaking
         * eg. unused try-catch error variable
         */
        /* eslint-enable no-secrets/no-secrets -- re-enable after the attribution comment */
        minifyWhitespace: context.options.minify,
        sourceMap: context.options.sourcemap,
        ...context.options.rollup.esbuild,
        // Resolved values override the spread input without mutating the shared object.
        keepNames: resolvedKeepNames,
        target: resolvedTarget,
    } satisfies EsbuildPluginConfig;
};

const getSwcTransformerConfig = (context: BuildContext<InternalBuildOptions>): SwcPluginConfig => {
    if (!context.options.rollup.swc) {
        throw new Error("No swc options found in your configuration.");
    }

    return {
        minify: context.options.minify,
        ...context.options.rollup.swc,
        jsc: {
            minify: {
                compress: {
                    directives: false,
                    passes: 2,
                },
                format: {
                    comments: "some",
                },
                mangle: {
                    topLevel: true,
                },
                sourceMap: context.options.sourcemap,
                toplevel: context.options.emitCJS ?? context.options.emitESM,
            },
            ...context.options.rollup.swc.jsc,
        },
        sourceMaps: context.options.sourcemap,
    } satisfies SwcPluginConfig;
};

// Exported for the rolldown options builder — see resolveNodeTarget above.
// eslint-disable-next-line import/exports-last -- shared helper for the rolldown options builder
export const getOxcTransformerConfig = (context: BuildContext<InternalBuildOptions>, nodeTarget: string): InternalOXCTransformPluginConfig => {
    if (!context.options.rollup.oxc) {
        throw new Error("No oxc options found in your configuration.");
    }

    const { jsx: oxcJsx } = context.options.rollup.oxc;

    let resolvedOxcJsx: typeof oxcJsx;

    if (typeof oxcJsx === "string") {
        resolvedOxcJsx = oxcJsx;
    } else if (oxcJsx) {
        resolvedOxcJsx = {
            ...oxcJsx,
            // This is not needed in a library.
            refresh: false,
        };
    } else {
        resolvedOxcJsx = undefined;
    }

    context.options.rollup.oxc = {
        ...context.options.rollup.oxc,
        cwd: context.options.rootDir,
        jsx: resolvedOxcJsx,
        sourcemap: context.options.sourcemap,
        typescript: context.tsconfig?.config
            ? {
                  allowDeclareFields: true,
                  allowNamespaces: true,
                  declaration: undefined,
                  jsxPragma: context.tsconfig.config.compilerOptions?.jsxFactory,
                  // jsxFragmentFactory is missing from type-fest@0.20.2 transitively
                  // resolved by @visulima/tsconfig — access through a string index.
                  jsxPragmaFrag: context.tsconfig.config.compilerOptions?.["jsxFragmentFactory"],
                  onlyRemoveTypeImports: true,
                  // Declaration generation is handled by @visulima/rollup-plugin-dts
                  rewriteImportExtensions: false,
              }
            : undefined,
    } satisfies InternalOXCTransformPluginConfig;

    // Add targets to oxc target
    context.options.rollup.oxc.target = resolveTransformerTarget(context, context.options.rollup.oxc.target, nodeTarget);

    return context.options.rollup.oxc satisfies InternalOXCTransformPluginConfig;
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const resolveEsmEntryExtension = (context: BuildContext<InternalBuildOptions>, chunk: PreRenderedChunk, usePreserveModules: boolean): string => {
    // In unbundle/preserveModules mode, use plain .js for all preserved
    // module files. Each source file retains its own output, so format
    // disambiguation via .mjs is not needed at the individual file level.
    // NOTE: In unbundle mode, inferEntries is skipped so emitCJS may be
    // undefined even when the package declares a .cjs main field; the
    // unbundle check must come first to prevent misdetection as ESM-only.
    if (usePreserveModules) {
        return "js";
    }

    if (chunk.facadeModuleId?.endsWith(".mts")) {
        const ctsPath = chunk.facadeModuleId.replace(MTS_EXTENSION_REGEX, ".cts");

        if (existsSync(ctsPath)) {
            return "mjs";
        }
    }

    // For ESM-only sub-contexts in dual-format packages (where the overall
    // package also emits CJS), use .mjs to disambiguate from CJS .js files.
    // This handles environment-specific entries (browser/server/development)
    // that are ESM-only but belong to a package that also has CJS output.
    if (!context.options.emitCJS && context.options.emitESM) {
        const pkgMain = (context.pkg as { main?: string }).main;

        if (pkgMain?.endsWith(".cjs")) {
            return "mjs";
        }
    }

    return getOutputExtension(context, "esm");
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const getTransformerConfig = (
    name: InternalBuildOptions["transformerName"],
    context: BuildContext<InternalBuildOptions>,
): EsbuildPluginConfig | InternalOXCTransformPluginConfig | SucrasePluginConfig | SwcPluginConfig => {
    const nodeTarget = resolveNodeTarget(context);

    if (name === "esbuild") {
        return getEsbuildTransformerConfig(context, nodeTarget);
    }

    if (name === "swc") {
        return getSwcTransformerConfig(context);
    }

    if (name === "sucrase") {
        if (!context.options.rollup.sucrase) {
            throw new Error("No sucrase options found in your configuration.");
        }

        return context.options.rollup.sucrase satisfies SucrasePluginConfig;
    }

    if (name === "oxc") {
        return getOxcTransformerConfig(context, nodeTarget);
    }

    throw new Error(`A Unknown transformer was provided`);
};

// `rollup.resolve` carries the native oxc-resolver options plus a few legacy
// `@rollup/plugin-node-resolve` keys (`exportConditions`, `browser`,
// `preferBuiltins`, `allowExportsFolderMapping`) kept for back-compat — the
// svelte/solid presets, existing user configs, and the runtime fixups below
// (e.g. `preferBuiltins`/`browser` set from the build runtime) still use them.
// Fold the meaningful ones onto their oxc equivalents and strip every non-oxc key
// so the result is safe to hand to `ResolverFactory`.
const mergeNodeResolveIntoOxc = (resolveOptions: Exclude<InternalBuildOptions["rollup"]["resolve"], false | undefined>): OXCResolveOptions => {
    const { browser, exportConditions } = resolveOptions;
    const base = { ...resolveOptions } as Record<string, unknown>;

    // Strip the legacy node-resolve-only keys before the object reaches
    // `ResolverFactory`. The folder-mapping and prefer-builtins flags have no oxc
    // equivalent (node builtins are externalized by the externals plugin), and the
    // unresolved-import behavior is consumed by `sharedOnWarn`, not the resolver.
    // `browser` and `exportConditions` are folded onto their oxc equivalents below.
    delete base.allowExportsFolderMapping;
    delete base.browser;
    delete base.exportConditions;
    delete base.preferBuiltins;
    delete base.unresolvedImportBehavior;

    const conditionNames = new Set<string>(Array.isArray(base.conditionNames) ? (base.conditionNames as string[]) : []);

    // `exportConditions` (node-resolve) → `conditionNames` (oxc): preset-supplied
    // conditions (e.g. "svelte", "solid") must take precedence, so prepend them.
    if (Array.isArray(exportConditions)) {
        base.conditionNames = [...new Set([...exportConditions, ...conditionNames])];
    }

    // `browser: true` (node-resolve) → ensure the "browser" condition is active
    // and the browser alias field is consulted.
    if (browser) {
        base.conditionNames = [...new Set(["browser", ...((base.conditionNames as string[] | undefined) ?? [])])];
        base.aliasFields = [["browser"], ...((base.aliasFields as unknown[] | undefined) ?? [])];
    }

    return base;
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const createNodeResolver = (context: BuildContext<InternalBuildOptions>): Plugin | undefined => {
    const { resolve: resolveOptions } = context.options.rollup;

    // `rollup.resolve === false` explicitly disables module resolution.
    if (!resolveOptions) {
        return undefined;
    }

    return oxcResolvePlugin(mergeNodeResolveIntoOxc(resolveOptions), context.options.rootDir, getLogger(context), context.tsconfig?.path);
};

// eslint-disable-next-line import/exports-last -- consumed by getRolldownDtsOptions in get-rolldown-options.ts
export const sharedOnWarn = (warning: RollupLog, context: BuildContext<InternalBuildOptions>): boolean => {
    // If the circular dependency warning is from node_modules, ignore it
    if (warning.code === "CIRCULAR_DEPENDENCY" && CIRCULAR_NODE_MODULES_REGEX.test(warning.message)) {
        return true;
    }

    // eslint-disable-next-line no-secrets/no-secrets
    // @see https:// github.com/rollup/rollup/blob/5abe71bd5bae3423b4e2ee80207c871efde20253/cli/run/batchWarnings.ts#L236
    if (warning.code === "UNRESOLVED_IMPORT") {
        const { resolve: resolveOptions } = context.options.rollup;

        // `unresolvedImportBehavior: "warn"` keeps the build alive and lets the
        // warning surface normally instead of failing. Default is "error".
        if (resolveOptions && resolveOptions.unresolvedImportBehavior === "warn") {
            return false;
        }

        const error: Error & { id?: string } = new Error(
            `Failed to resolve the module "${warning.exporter ?? ""}" imported by "${cyan(relative(resolve(), warning.id ?? ""))}"`
                + `\nIs the module installed? Note:`
                + `\n ↳ to inline a module into your bundle, install it to "devDependencies".`
                + `\n ↳ to depend on a module via import/require, install it to "dependencies".`,
        );

        // Preserve the file id so rollup-plugin-import-trace can build the import chain
        error.id = warning.id;

        throw error;
    }

    if (warning.code === "MODULE_LEVEL_DIRECTIVE") {
        return true;
    }

    return warning.code === "MIXED_EXPORTS" && (context.options.cjsInterop ?? false);
};

// eslint-disable-next-line import/exports-last -- consumed by the rolldown DTS options builder
export const buildInputMap = (context: BuildContext<InternalBuildOptions>): Record<string, string> => {
    const input: Record<string, string> = {};

    for (const entry of context.options.entries) {
        if (entry.name === undefined) {
            continue;
        }

        const { name } = entry;
        const resolved = resolve(context.options.rootDir, entry.input);

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Record index type lies without noUncheckedIndexedAccess; input[name] is undefined at runtime for not-yet-seen names
        if (input[name] !== undefined && input[name] !== resolved) {
            throw new Error(
                `Duplicate rollup input name "${name}" — one maps to "${input[name]}", another to "${resolved}". Each entry must have a unique name.`,
            );
        }

        input[name] = resolved;
    }

    return input;
};

const formatRollupLog = (log: RollupLog): string => {
    if (log.stack) {
        return `${log.message}\n${log.stack}`;
    }

    return log.message;
};

// Advisory log codes rollup/rolldown emit through the input `onLog` hook (independently of
// `onwarn`) that packem suppresses in every configuration — including under `--debug`, which the
// integration suite asserts stays clean. Shared by the rollup `handleRollupLog` and the rolldown
// `onLog` handler so the two bundler lanes cannot drift:
//   • EMPTY_BUNDLE   — DTS builds run emitDtsOnly (every JS chunk empty by design) and JS builds
//                      legitimately produce empty chunks for CSS-/asset-only entries.
//   • MIXED_EXPORTS  — the cjs-interop plugin *requires* output.exports:"auto" (its renderChunk
//                      bails unless `options.exports === "auto"`; it rewrites the named-style CJS
//                      auto mode emits into a `module.exports` default), and "auto" + an entry with
//                      both default and named exports always warns. The warning is therefore
//                      intrinsic to the interop, not a user mistake, and cannot be configured away
//                      without breaking CJS interop. Suppressing it conditionally (on cjsInterop) or
//                      surfacing it under `--debug` were both tried and rejected by the suite, which
//                      asserts clean stderr for cjsInterop-disabled and `--debug` builds alike.
//   • PLUGIN_TIMINGS — a rolldown-only performance advisory ("your build spent significant time in
//                      plugin X"). It fires non-deterministically based on wall-clock time, so it
//                      only appears when the machine is under load (e.g. a busy CI runner) and is
//                      absent on the rollup lane entirely. Because pail routes warnings to stderr,
//                      it randomly broke the integration suite's `stderr === ""` assertions. It is a
//                      timing hint, not an actionable defect (dts generation is inherently slow), so
//                      it is dropped to keep stderr deterministic.
// eslint-disable-next-line import/exports-last -- consumed by the rolldown options builder's onLog
export const isSuppressedBundlerLogCode = (code: string | undefined): boolean =>
    code === "EMPTY_BUNDLE" || code === "MIXED_EXPORTS" || code === "PLUGIN_TIMINGS";

const handleRollupLog = (context: BuildContext<InternalBuildOptions>, type: "build" | "dts", level: "debug" | "info" | "warn", log: RollupLog): void => {
    if (isSuppressedBundlerLogCode(log.code)) {
        return;
    }

    const format = formatRollupLog(log);

    const prefix = type + (log.plugin ? `:plugin:${log.plugin}` : "");

    // eslint-disable-next-line default-case
    switch (level) {
        case "info": {
            getLogger(context).info({ message: format, prefix });

            return;
        }
        case "warn": {
            getLogger(context).warn({ message: format, prefix });

            return;
        }
        case "debug": {
            getLogger(context).debug({ message: format, prefix });
        }
    }
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const baseRollupOptions = (context: BuildContext<InternalBuildOptions>, type: "build" | "dts"): RollupOptions => {
    const userTreeshake = typeof context.options.rollup.treeshake === "object" ? context.options.rollup.treeshake : undefined;

    return {
        input: buildInputMap(context),

        logLevel: context.options.debug ? "debug" : "info",

        onLog: (level, log) => {
            handleRollupLog(context, type, level, log);
        },

        onwarn(warning: RollupLog, rollupWarn) {
            if (sharedOnWarn(warning, context)) {
                return;
            }

            if (!warning.code) {
                rollupWarn(warning);
            }
        },

        preserveEntrySignatures: "strict",

        treeshake: {
            // preserve side-effect-only imports:
            moduleSideEffects: true,
            // use Rollup's most optimal tree-shaking: (drops unused getter reads)
            preset: "smallest",
            // `rollup.treeshake` is a documented option and the rolldown path already honours it;
            // without this spread the rollup path accepted it and silently ignored it.
            ...userTreeshake,
        },

        watch: context.mode === "watch" ? context.options.rollup.watch : false,
    };
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const buildAliasPlugin = (
    context: BuildContext<InternalBuildOptions>,
    resolvedAliases: ReturnType<typeof resolveAliases>,
    isRolldown: boolean,
    nodeResolver: Plugin | undefined,
): Plugin => {
    const aliasOptions = {
        ...context.options.rollup.alias,
        entries: resolvedAliases,
    } as Record<string, unknown>;

    if (!isRolldown && nodeResolver) {
        (aliasOptions as { customResolver: AliasResolverObject }).customResolver = nodeResolver as AliasResolverObject;
    }

    return aliasPlugin(aliasOptions);
};

// eslint-disable-next-line import/exports-last -- consumed by the shared bundler builder
export const buildPurePlugins = (
    context: BuildContext<InternalBuildOptions>,
): { pureNewExpressionPluginInstance: Plugin | undefined; purePluginInstance: Plugin | undefined; rolldownPurePluginInstance: Plugin | undefined } => {
    if (!context.options.rollup.pure) {
        return { pureNewExpressionPluginInstance: undefined, purePluginInstance: undefined, rolldownPurePluginInstance: undefined };
    }

    // `PureAnnotationsOptions.functions` is declared required `(string|RegExp)[]`,
    // but packem's default `pure: {}` (see generateOptions) supplies no `functions`
    // key, so this is `undefined` at runtime for the common (unconfigured) case —
    // the type lies, the `?? []` is load-bearing. Resolved once and reused for both
    // the function list and the dotless-string constructor list below.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- default `pure: {}` has no `functions` prop; value is genuinely undefined at runtime despite the required type
    const userPureFunctions: (RegExp | string)[] = context.options.rollup.pure.functions ?? [];

    const pureFunctions: (RegExp | string)[] = [
        // Common utility functions
        "Object.defineProperty",
        "Object.assign",
        "Object.create",
        "Object.freeze",
        "Object.seal",
        "Object.setPrototypeOf",
        "Object.getOwnPropertyDescriptor",
        "Object.getOwnPropertyDescriptors",
        "Object.getPrototypeOf",
        "Object.hasOwnProperty",
        "Object.isExtensible",
        "Object.isFrozen",
        "Object.isSealed",

        // Symbol functions - commonly used in libraries but safe to tree-shake when unused
        "Symbol",
        "Symbol.for",
        "Symbol.keyFor",
        "Symbol.iterator",
        "Symbol.asyncIterator",
        "Symbol.hasInstance",
        "Symbol.isConcatSpreadable",
        "Symbol.species",
        "Symbol.toPrimitive",
        "Symbol.toStringTag",

        // Proxy constructor - safe when unused
        "Proxy",

        // Reflect methods - typically pure
        "Reflect.apply",
        "Reflect.construct",
        "Reflect.defineProperty",
        "Reflect.deleteProperty",
        "Reflect.get",
        "Reflect.getOwnPropertyDescriptor",
        "Reflect.getPrototypeOf",
        "Reflect.has",
        "Reflect.isExtensible",
        "Reflect.ownKeys",
        "Reflect.preventExtensions",
        "Reflect.set",
        "Reflect.setPrototypeOf",

        // WeakMap/WeakSet constructors - safe when unused
        "WeakMap",
        "WeakSet",
        "WeakRef",

        // Array methods that don't mutate
        "Array.from",
        "Array.of",
        "Array.isArray",

        // Number methods
        "Number.isFinite",
        "Number.isInteger",
        "Number.isNaN",
        "Number.isSafeInteger",
        "Number.parseFloat",
        "Number.parseInt",

        // String methods
        "String.fromCharCode",
        "String.fromCodePoint",
        "String.raw",

        // Date constructor when used for static methods
        "Date.now",
        "Date.parse",
        "Date.UTC",

        // Math methods (all are pure)
        "Math.abs",
        "Math.acos",
        "Math.acosh",
        "Math.asin",
        "Math.asinh",
        "Math.atan",
        "Math.atan2",
        "Math.atanh",
        "Math.cbrt",
        "Math.ceil",
        "Math.clz32",
        "Math.cos",
        "Math.cosh",
        "Math.exp",
        "Math.expm1",
        "Math.floor",
        "Math.fround",
        "Math.hypot",
        "Math.imul",
        "Math.log",
        "Math.log10",
        "Math.log1p",
        "Math.log2",
        "Math.max",
        "Math.min",
        "Math.pow",
        "Math.random",
        "Math.round",
        "Math.sign",
        "Math.sin",
        "Math.sinh",
        "Math.sqrt",
        "Math.tan",
        "Math.tanh",
        "Math.trunc",

        // JSON methods
        "JSON.parse",
        "JSON.stringify",

        // Common library patterns
        "require.resolve",
        "Buffer.from",
        "Buffer.alloc",
        "Buffer.allocUnsafe",
        "Buffer.isBuffer",

        ...userPureFunctions,
    ];

    // Constructors annotated as pure on `new X()`. rollup-plugin-pure only handles
    // CallExpression, so packem's own plugin covers NewExpression. Any dotless
    // string the user added to `functions` is also a valid constructor name.
    const pureConstructors: string[] = [
        "Proxy",
        "WeakMap",
        "WeakSet",
        "WeakRef",

        ...(userPureFunctions.filter((f) => typeof f === "string" && !f.includes(".")) as string[]),
    ];

    const purePluginInstance = purePlugin({
        ...context.options.rollup.pure,
        functions: pureFunctions,
        sourcemap: context.options.sourcemap,
    });

    // @ts-expect-error Hacking into the plugin ignoring types, we just fixed the order
    purePluginInstance.transform.order = "pre";

    // Companion plugin for annotating `new Constructor()` expressions (NewExpression nodes),
    // which rollup-plugin-pure does not handle (it only covers CallExpression nodes).
    const pureNewExpressionPluginInstance = pureNewExpressionPlugin({
        constructors: pureConstructors,
        sourcemap: context.options.sourcemap,
    });

    // Rolldown variant: rollup-plugin-pure is transform-only and can't run under
    // rolldown (native transform runs after plugin transforms), so a single
    // renderChunk pass annotates both constructors AND functions on the final
    // transpiled chunk. Used in place of the two transform-based plugins above.
    const rolldownPurePluginInstance = pureNewExpressionPlugin({
        constructors: pureConstructors,
        functions: pureFunctions,
        mode: "renderChunk",
        sourcemap: context.options.sourcemap,
    });

    return { pureNewExpressionPluginInstance, purePluginInstance, rolldownPurePluginInstance };
};

// The rollup-specific entry point (getRollupOptions) lives in
// src/bundler/get-build-options.ts so it can statically call the shared
// builder without re-entering this file. The shared builder consumes the
// helpers exported from this file, and a static back-edge from here would
// form a circular import that breaks esbuild's whole-program analysis
// (observed: cross-module constant folding of the `backend` argument
// collapsed the rollup branch). Keeping the cycle off the static module
// graph is what makes the split safe.

/*
 * Compute the effective `resolve` list for the DTS build.
 *
 * Automatically includes:
 * - `optionalDependencies` — consumers may not install these
 * - Peer dependencies marked as optional in `peerDependenciesMeta` — consumers
 *   only install the ones they need (e.g. multi-framework libraries like unplugin)
 * - `devDependencies` that are not also a dependency or peerDependency — the JS
 *   build inlines devDeps by default (`resolveExternals.devDeps: false`), so the
 *   emitted .d.ts must follow suit. Without this, value-and-type re-exports like
 *   `export { type X, default as y } from "some-devdep"` stay external in the
 *   .d.ts while the .js inlines `y` into the bundle, leaving consumers' builds
 *   to chase transitive specifiers that aren't runtime deps of the package — and
 *   a types-only devDep (`import type { … } from "type-fest"`) leaves an import
 *   no consumer can resolve, since they never install it.
 *
 * The user can extend or override via `rollup.dts.resolve`:
 * - `false` -> disable auto-resolution, keep all deps external in .d.ts
 * - `true`  -> inline ALL node_modules types
 * - `(string | RegExp)[]` -> merged with the auto-detected list
 * - `"!name"` -> drop `name` from the auto-detected list (e.g. `"!typescript"` to
 *   keep a heavyweight devDep's types external when consumers are known to have it)
 *
 * To keep a devDep out of both the bundled code and the emitted types, name it in the
 * top-level `externals` option — auto-detection skips anything listed there.
 */
const collectOptionalPeerDependencies = (
    context: BuildContext<InternalBuildOptions>,
    peerDependencies: Partial<Record<string, string>>,
    autoResolve: string[],
): void => {
    if (!context.pkg.peerDependenciesMeta) {
        return;
    }

    for (const [name, meta] of Object.entries(context.pkg.peerDependenciesMeta)) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard for malformed package.json: peerDependenciesMeta values come from untyped parsed JSON
        if (meta && typeof meta === "object" && "optional" in meta && meta.optional && name in peerDependencies) {
            autoResolve.push(name);
        }
    }
};

/**
 * A package that ships declarations and no runtime entry — `type-fest`, `@types/*`.
 *
 * These are the devDeps the `usedDependencies` gate below structurally cannot see: with
 * no JS to import, they are only ever imported in type position, so the TS transform
 * erases them before the JS build constructs a module graph.
 *
 * Reading the manifest is the only way to tell before the DTS build runs, but it costs
 * one `existsSync` + one small read per devDep the JS build did not already reach, and
 * only for a package that resolved at all.
 */
const isTypesOnlyPackage = (rootDirectory: string, name: string): boolean => {
    const manifestPath = resolve(rootDirectory, "node_modules", name, "package.json");

    if (!existsSync(manifestPath)) {
        return false;
    }

    let manifest: { exports?: unknown; main?: unknown; module?: unknown; types?: unknown; typings?: unknown };

    try {
        manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as typeof manifest;
    } catch {
        // A manifest we cannot parse is not one we should silently start inlining.
        return false;
    }

    if (manifest.main !== undefined || manifest.module !== undefined) {
        return false;
    }

    // `exports` may name a runtime entry through any condition other than `types`.
    // A string form (`exports: "./index.js"`) is a runtime entry by definition.
    const hasRuntimeExport = (node: unknown): boolean => {
        if (typeof node === "string") {
            return true;
        }

        if (node === null || typeof node !== "object") {
            return false;
        }

        return Object.entries(node as Record<string, unknown>).some(([condition, child]) => condition !== "types" && hasRuntimeExport(child));
    };

    if (manifest.exports !== undefined) {
        return !hasRuntimeExport(manifest.exports);
    }

    // No `exports` map at all. Most `@types/*` packages are this shape — a top-level
    // `types`/`typings` and nothing else — so requiring `exports` would miss the very
    // packages this check exists for. With no `main`/`module` either, a declared types
    // entry is the whole package.
    return manifest.types !== undefined || manifest.typings !== undefined;
};

const collectInlinableDevDependencies = (
    context: BuildContext<InternalBuildOptions>,
    peerDependencies: Partial<Record<string, string>>,
    autoResolve: string[],
): void => {
    // A devDependency is one the consumer never installs, so a devDep left external in
    // the emitted .d.ts is an import that resolves only where the package manager
    // happens to hoist it, and fails for everyone else. Two disjoint cases reach the
    // declarations, and each needs its own detection:
    //
    // 1. The JS build bundled it — `usedDependencies`, populated by the externals plugin
    //    during the JS build (which runs before DTS). Matching it keeps the .d.ts
    //    consistent with what the .js actually inlined.
    //
    // 2. It ships no runtime entry at all. A types-only package is imported purely in
    //    type position, so the TS transform erases it before rollup builds a module
    //    graph and it never lands in `usedDependencies` — the one leak the gate above
    //    structurally cannot see, and always broken for consumers.
    //
    // Deliberately NOT "every devDependency": that pulls a package's full declaration
    // set in whenever it is reachable from an exported type, and build tooling with
    // large declarations (`typescript` above all) is a devDep of nearly every project.
    // Measured on this repo's own fixtures, inlining unconditionally cost 2-5x DTS build
    // time. A devDep with a real runtime entry that a consumer genuinely needs belongs
    // in `dependencies`/`peerDependencies`, or in `rollup.dts.resolve` explicitly.
    //
    // Packages the consumer *does* install stay external: peerDependencies (the
    // consumer provides them) and dependencies (installed transitively), either of
    // which a package may also list in devDependencies for local development. Optional
    // peer deps are still inlined above to cover the multi-framework case.
    //
    // `externals` is the user's own opt-out: naming a devDep there is how you keep it
    // out of both the bundled code and the emitted types. It has to be honoured here
    // rather than downstream, because the externals plugin folds this list into its
    // `exclude` set — so auto-detecting a package the user externalized would defeat
    // the very entry they added to externalize it.
    if (context.options.rollup.resolveExternals?.devDeps) {
        return;
    }

    const dependencies = context.pkg.dependencies ?? {};
    const { externals: userExternals, rootDir } = context.options;
    const isUserExternal = (name: string): boolean =>
        userExternals.some((pattern) => {
            if (typeof pattern === "string") {
                return pattern === name;
            }

            // `test` advances `lastIndex` on a global or sticky regex and resumes from
            // there on the next call, so a user-supplied /g pattern would match the
            // first devDep it is tried against and then miss later ones — silently
            // auto-inlining packages the user externalized. Match against a stateless
            // copy rather than mutating a regex the caller also passes to rollup.
            if (pattern.global || pattern.sticky) {
                return new RegExp(pattern.source, pattern.flags.replaceAll(GLOBAL_OR_STICKY_FLAG_REGEX, "")).test(name);
            }

            return pattern.test(name);
        });

    for (const name of Object.keys(context.pkg.devDependencies ?? {})) {
        if (name in peerDependencies || name in dependencies || isUserExternal(name)) {
            continue;
        }

        if (context.usedDependencies.has(name) || isTypesOnlyPackage(rootDir, name)) {
            autoResolve.push(name);
        }
    }
};

const dedupeResolvePatterns = (merged: (string | RegExp)[]): (string | RegExp)[] => {
    const seen = new Set<string>();
    const deduped: (string | RegExp)[] = [];

    for (const entry of merged) {
        if (typeof entry === "string") {
            if (!seen.has(entry)) {
                seen.add(entry);
                deduped.push(entry);
            }
        } else {
            deduped.push(entry);
        }
    }

    return deduped;
};

/**
 * Drops the packages a `!name` pattern excludes from the merged list.
 * @remarks
 * Auto-detection adds every optional peer dependency, on the theory that a
 * consumer may not have it installed. That is the wrong call for a package
 * whose own declarations re-export through a private subpath import — inlining
 * it emits that specifier (`#node-utils`), which resolves nowhere outside the
 * package that owns it. Without a way to subtract, the only alternative is
 * `resolve: false`, which also gives up inlining the packages that genuinely
 * need it.
 * @param merged Patterns from auto-detection and the user, already deduplicated.
 * @returns The patterns to inline, minus every excluded package name.
 */
const applyResolveExclusions = (merged: (string | RegExp)[]): (string | RegExp)[] => {
    const excluded = new Set(merged.filter((entry): entry is string => typeof entry === "string" && entry.startsWith("!")).map((entry) => entry.slice(1)));

    if (excluded.size === 0) {
        return merged;
    }

    return merged.filter((entry) => typeof entry !== "string" || (!entry.startsWith("!") && !excluded.has(entry)));
};

// eslint-disable-next-line import/exports-last, sonarjs/function-return-type -- exports-last: consumed by getRolldownDtsOptions in get-rolldown-options.ts. function-return-type: the tri-state return is the deliberate dts-plugin `resolve` contract (false = disable, true = inline all, array = specific patterns).
export const computeDtsResolve = (context: BuildContext<InternalBuildOptions>): boolean | (string | RegExp)[] => {
    const userResolve = context.options.rollup.dts?.resolve;

    // User explicitly disabled → respect it
    if (userResolve === false) {
        return false;
    }

    // User wants everything → no need to compute
    if (userResolve === true) {
        return true;
    }

    // Auto-detect packages whose types should be inlined
    const autoResolve: string[] = Object.keys(context.pkg.optionalDependencies ?? {});

    // Include peer deps that are marked as optional in peerDependenciesMeta
    // (only if they're actually listed in peerDependencies)
    const peerDependencies = context.pkg.peerDependencies ?? {};

    collectOptionalPeerDependencies(context, peerDependencies, autoResolve);
    collectInlinableDevDependencies(context, peerDependencies, autoResolve);

    if (autoResolve.length === 0 && !userResolve) {
        return false;
    }

    // Merge and deduplicate auto-detected with user-provided patterns, then honour
    // any `!name` exclusions the user added.
    return applyResolveExclusions(dedupeResolvePatterns([...autoResolve, ...(userResolve ?? [])]));
};

const createDtsPlugin = async (context: BuildContext<InternalBuildOptions>, dtsResolve: boolean | (string | RegExp)[]): Promise<Plugin[]> => {
    const { dts } = await import("@visulima/rollup-plugin-dts");

    const userDtsOptions: DtsOptions = context.options.rollup.dts ?? {};

    // First-class declaration banner/footer. `@visulima/rollup-plugin-dts`
    // emits declarations as assets, so rollup's `output.banner` can't reach
    // them — the plugin prepends/appends via its own renderChunk instead.
    // Only the `dts` branch of the option applies; a bare value targets JS.
    const dtsBanner = resolveBannerFooter(context.options.banner, "dts");
    const dtsFooter = resolveBannerFooter(context.options.footer, "dts");

    // @visulima/rollup-plugin-dts re-bundles its own copy of rollup's `Plugin`
    // type whose `SourceDescription.ast` (`ProgramNode`) differs structurally
    // from rollup 4's; the runtime objects are interchangeable but TS rejects
    // the assignment without a cast to bridge the two declarations.

    return dts({
        // Top-level banner/footer; an explicit `rollup.dts.banner`/`footer` in
        // the spread below takes precedence.
        banner: dtsBanner,
        footer: dtsFooter,
        logger: context.logger,
        ...userDtsOptions,
        compilerOptions: {
            ...userDtsOptions.compilerOptions,
            incremental: undefined,
            inlineSources: undefined,
            lib: undefined,
            sourceMap: undefined,
            tsBuildInfoFile: undefined,
        },
        // Only emit DTS files — prevents rollup from following non-TS imports
        // (e.g. raw data imports like `import txt from './file.txt'`) during the DTS build.
        // The generate plugin also handles direct .d.ts entries (without .ts sources)
        // by adding them to dtsMap and emitting them as chunks in emitDtsOnly mode.
        emitDtsOnly: true,
        // Use pre-computed resolve that auto-includes optional peer/optional deps.
        // This overrides any userDtsOptions.resolve from the spread above.
        resolve: dtsResolve,
        tsconfig: context.tsconfig?.path,
    });
};

// Avoid create multiple dts plugins instance and parsing the same tsconfig multi times,
// This will avoid memory leak and performance issue.

export const memoizeDtsPluginByKey = memoizeByKey<typeof createDtsPlugin>(createDtsPlugin);

export const getRollupDtsOptions = async (context: BuildContext<InternalBuildOptions>, fileCache: FileCache): Promise<RollupOptions> => {
    const resolvedAliases = resolveAliases(context.pkg, context.options);
    const dtsResolve = computeDtsResolve(context);
    const nodeResolver = createNodeResolver(context);

    // Each process should be unique
    // Each package build should be unique
    // Composing above factors into a unique cache key to retrieve the memoized dts plugin with tsconfigs
    //
    // Include `dtsResolve` in the key: sibling builds (e.g. browser + node runtimes) share
    // the same process.pid + tsconfig path but can see different `usedDependencies` snapshots
    // when `computeDtsResolve` runs. Without this, the first build's stale list is cached and
    // re-used for later builds, which breaks direct-bypass inlining for devDeps that only
    // showed up after the first build finished.
    const resolveKey = computeDtsResolveKey(dtsResolve);

    // Include the build's entry set in the key. The per-environment/runtime DTS
    // builds run in parallel (Promise.all), and `rollup-plugin-dts` is stateful
    // (it holds a TS program and tracks emitted declarations). Environment
    // siblings that share a runtime (e.g. the default vs development vs
    // production groups, all `node`) would otherwise resolve to the same
    // `resolveKey` and share a single plugin instance across concurrent builds —
    // contaminating each other so the default entry's declaration collapses to an
    // empty facade and its `.d.ts`/`.d.mts`/`.d.cts` never get written. Keying on
    // the entry names gives each distinct build its own instance.
    const entriesKey = context.options.entries
        .map((entry) => entry.name ?? "")
        .filter((name) => name !== "")
        .toSorted((a, b) => a.localeCompare(b))
        .join(",");
    const uniqueProcessId = `dts-plugin:${String(process.pid)}${context.tsconfig?.path ?? ""}:${resolveKey}:${entriesKey}`;

    const [prePlugins, normalPlugins, postPlugins] = sortUserPlugins(context.options.rollup.plugins, "dts");

    return {
        ...baseRollupOptions(context, "dts"),

        onwarn(warning, rollupWarn) {
            if (sharedOnWarn(warning, context)) {
                return;
            }

            if (warning.code === "EMPTY_BUNDLE") {
                return;
            }

            // Circular type references (`Node ↔ Alias`, `Document ↔ Schema`, …)
            // are standard in richly-typed packages like yaml. TypeScript resolves
            // these natively; rollup only flags them because its default bundler
            // heuristic is JS-focused. Skip them in the DTS build specifically —
            // the JS build still surfaces real circular-runtime issues.
            if (warning.code === "CIRCULAR_DEPENDENCY") {
                return;
            }

            rollupWarn(warning);
        },

        output: [
            context.options.emitCJS
                && <OutputOptions>{
                    chunkFileNames: (chunk: PreRenderedChunk) => getChunkFilename(chunk, getDtsExtension(context, "cjs")),
                    compact: context.options.minify,
                    dir: resolveOutputDirectory(context.options.rootDir, context.options.outDir),
                    entryFileNames: `[name].${getDtsExtension(context, "cjs")}`,
                    format: "cjs",
                    sourcemap: context.options.sourcemap,
                    ...context.options.rollup.output,
                },
            context.options.emitESM
                && <OutputOptions>{
                    chunkFileNames: (chunk: PreRenderedChunk) => getChunkFilename(chunk, getDtsExtension(context, "esm")),
                    compact: context.options.minify,
                    dir: resolveOutputDirectory(context.options.rootDir, context.options.outDir),
                    entryFileNames: `[name].${getDtsExtension(context, "esm")}`,
                    format: "esm",
                    sourcemap: context.options.sourcemap,
                    ...context.options.rollup.output,
                },
            // .d.ts for node10 compatibility (TypeScript version < 4.7)
            context.options.declaration === "compatible"
                && <OutputOptions>{
                    chunkFileNames: (chunk: PreRenderedChunk) => getChunkFilename(chunk, "d.ts"),
                    compact: context.options.minify,
                    dir: resolveOutputDirectory(context.options.rootDir, context.options.outDir),
                    entryFileNames: "[name].d.ts",
                    format: "cjs",
                    sourcemap: context.options.sourcemap,
                    ...context.options.rollup.output,
                },
        ].filter(Boolean),

        plugins: [
            importTrace(),

            cachingPlugin(resolveFileUrlPlugin(), fileCache),
            cachingPlugin(resolveTypescriptMjsCtsPlugin(), fileCache),

            externalsPlugin(context, {
                dtsResolve,
                forTypes: true,
                skipUnlistedWarnings: true,
            }),

            // JSON handling is delegated to @visulima/rollup-plugin-dts: its transform returns
            // "{}" for JSON files and its load hook patches the generated .d.ts with the correct
            // exports shape (see generate.ts). Running @rollup/plugin-json here would duplicate
            // work that gets discarded in emitDtsOnly mode.

            // Prevent rollup from loading non-source files (e.g. raw data, images, styles)
            // imported from TS during the DTS build — the DTS plugin short-circuits everything
            // through its transform hook, but load runs first and needs a stub for other ids.
            <Plugin>{
                load(id) {
                    if (!SCRIPT_OR_JSON_EXTENSION_REGEX.test(id)) {
                        return "";
                    }

                    return undefined;
                },
                name: "packem:ignore-files",
            },

            context.tsconfig && cachingPlugin(resolveTsconfigRootDirectoriesPlugin(context.options.rootDir, getLogger(context), context.tsconfig), fileCache),
            context.tsconfig
                && context.options.rollup.tsconfigPaths
                && cachingPlugin(
                    resolveTsconfigPathsPlugin(context.options.rootDir, context.tsconfig, getLogger(context), context.options.rollup.tsconfigPaths),
                    fileCache,
                ),

            resolveImplicitExternalsPlugin(context),

            context.options.rollup.replace
                // cloneReplaceOptions returns `any` by design (its RollupReplaceOptions index
                // signature can't be safely spread without a cast — see the helper's doc); the
                // produced object is structurally RollupReplaceOptions, so type it back here.
                && replacePlugin(cloneReplaceOptions(context.options.rollup.replace, { sourcemap: context.options.sourcemap }) as RollupReplaceOptions),

            context.options.rollup.alias
                && aliasPlugin({
                    // https://github.com/rollup/plugins/tree/master/packages/alias#custom-resolvers
                    customResolver: nodeResolver as AliasResolverObject,
                    ...context.options.rollup.alias,
                    entries: resolvedAliases,
                }),

            ...prePlugins,

            nodeResolver,

            ...normalPlugins,

            ...(await memoizeDtsPluginByKey(uniqueProcessId)(context, dtsResolve)),

            context.options.emitCJS && fixDtsDefaultCjsExportsPlugin(),

            context.options.cjsInterop
                && context.options.emitCJS
                && cjsInteropPlugin({
                    ...context.options.rollup.cjsInterop,
                    logger: getLogger(context),
                }),

            context.options.rollup.patchTypes && cachingPlugin(patchTypescriptTypesPlugin(context.options.rollup.patchTypes, getLogger(context)), fileCache),

            removeShebangPlugin(),

            ...postPlugins,

            // The last plugin that resolves, in front of rollup's own file lookup only.
            resolveFilePlugin(),

            // See the dependencies-license block above: `license` is
            // `LicenseOptions | false`, so narrow off `false` before the
            // optional chain to keep the property reads well-typed.
            context.options.rollup.license !== false
                && context.options.rollup.license?.path
                && typeof context.options.rollup.license.dtsTemplate === "function"
                && (await licensePlugin({
                    licenseFilePath: context.options.rollup.license.path,
                    licenseTemplate: context.options.rollup.license.dtsTemplate,
                    logger: getLogger(context),
                    marker: context.options.rollup.license.dtsMarker ?? "TYPE_DEPENDENCIES",
                    mode: "types",
                    packageName: context.pkg.name,
                })),
        ].filter(Boolean),
    };
};
