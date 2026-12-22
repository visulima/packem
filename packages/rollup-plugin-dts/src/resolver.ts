/* eslint-disable consistent-return, sonarjs/cognitive-complexity, @typescript-eslint/no-use-before-define, unicorn/no-null, func-style -- this resolver uses rollup's handler conventions where falsy returns mean "fall through"; helper functions are intentionally hoisted as expressions for readability */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { ResolverFactory } from "oxc-resolver";
import type { Plugin, ResolvedId } from "rollup";

import { isExplicitViewId } from "./explicit-view";
import { filenameJsToDts, filenameToDts, RE_CSS, RE_DTS, RE_JS, RE_JSON, RE_NODE_MODULES, RE_TS, RE_VUE } from "./filename";
import type { OptionsResolved } from "./options";

// Extensions a relative import may stand for, keyed by the extension written in the specifier.
const MODULE_SUFFIX_EXTENSIONS: Record<string, string[] | undefined> = {
    "": [".ts", ".tsx", ".d.ts"],
    ".cjs": [".cts", ".d.cts"],
    ".js": [".ts", ".tsx", ".d.ts"],
    ".jsx": [".tsx", ".d.ts"],
    ".mjs": [".mts", ".d.mts"],
};

/**
 * Resolve a relative import the way TypeScript does when `compilerOptions.moduleSuffixes` is set:
 * `./d.js` with `[".ios", ""]` is looked up as `d.ios.ts` before `d.ts`. oxc-resolver has no
 * equivalent option, so the suffixed candidates are probed here; an empty suffix hands back to
 * the regular resolver (TypeScript tries the suffixes in order and stops at the first hit).
 */
const resolveModuleSuffix = (id: string, importer: string, moduleSuffixes: string[]): string | null => {
    const written = path.extname(id);
    const extensions = MODULE_SUFFIX_EXTENSIONS[written];
    const stem = extensions ? id.slice(0, id.length - written.length) : id;
    const candidates = extensions ?? [".ts", ".tsx", ".d.ts"];

    for (const suffix of moduleSuffixes) {
        if (suffix === "") return null;

        for (const extension of candidates) {
            const candidate = path.resolve(path.dirname(importer), `${stem}${suffix}${extension}`);

            if (existsSync(candidate)) return candidate;
        }
    }

    return null;
};

const isBuiltinSourceFile = (id: string) => RE_TS.test(id) || RE_VUE.test(id) || RE_JSON.test(id);

const createDtsResolvePlugin = ({
    cwd,
    emitJs,
    languageContext,
    resolve,
    resolver,
    sideEffects,
    tsconfig,
    tsconfigRaw,
}: Pick<OptionsResolved, "cwd" | "tsconfig" | "tsconfigRaw" | "resolve" | "resolver" | "sideEffects" | "emitJs" | "languageContext">): Plugin => {
    // Files of registered custom languages (for example `.astro`) are source files too.
    const isSourceFile = (id: string): boolean => isBuiltinSourceFile(id) || languageContext.isCustomLanguageFile(id);

    // When `emitJs` is on (JSDoc/`allowJs` declarations), a local `.js` file that a
    // `.d.ts` re-exports from must be redirected to its generated `.d.ts`, exactly
    // like a `.ts` source. Without this, rollup links to the raw `.js` (which the
    // generate plugin stubs to `export { }`), so the re-exported binding goes
    // missing — sxzz/rolldown-plugin-dts "jsdoc in js". node_modules `.js` is
    // excluded: those follow the normal external / sibling-`.d.ts` policy.
    const isRedirectableJs = (id: string): boolean => emitJs && RE_JS.test(id) && !RE_NODE_MODULES.test(id);

    const dtsResolver = new ResolverFactory({
        conditionNames: ["types", "typings", "import", "require"],
        mainFields: ["types", "typings", "module", "main"],
        tsconfig: tsconfig ? { configFile: tsconfig, references: "auto" } : undefined,
    });
    const moduleSideEffects = sideEffects ? true : null;
    const moduleSuffixes = (tsconfigRaw.compilerOptions as { moduleSuffixes?: string[] }).moduleSuffixes?.filter((suffix) => typeof suffix === "string") ?? [];
    const hasModuleSuffixes = moduleSuffixes.some((suffix) => suffix !== "");

    return {
        name: "rollup-plugin-dts:resolver",

        resolveId: {
            async handler(id, importer, options) {
                // Guard: Only operate on imports inside .d.ts files. A view of explicit exports is the plugin's own.
                if (!importer || !RE_DTS.test(importer) || isExplicitViewId(id)) {
                    return;
                }

                const external = {
                    external: true,
                    id,
                    moduleSideEffects: sideEffects,
                };

                // Guard: Externalize non-code imports
                if (RE_CSS.test(id)) {
                    return external;
                }

                // Bare specifier of a user-bundled package (via `resolve` option): resolve the
                // .d.ts directly without going through rollup's resolver chain. Rollup's
                // resolution loop re-enters this handler with the package's absolute `.js` path,
                // where `this.resolve` falls back to `external: "absolute"` — that would
                // short-circuit as external before `resolveDtsPath` gets a chance to pick
                // the actual `.d.ts` through the types condition.
                if (!isFilePath(id) && shouldBundleNodeModule(id)) {
                    const directDtsResolution = await resolveDtsPath(id, importer, null);

                    if (directDtsResolution && RE_DTS.test(directDtsResolution)) {
                        return { id: directDtsResolution, moduleSideEffects };
                    }

                    if (directDtsResolution && isSourceFile(directDtsResolution)) {
                        await this.load({ id: directDtsResolution });

                        return { id: filenameToDts(directDtsResolution, languageContext), moduleSideEffects };
                    }

                    // Couldn't find types despite being on the bundle list — fall through
                    // to the regular path so the normal "unresolvable → external" logic runs.
                    // The user explicitly asked to inline this package's types, so warn instead
                    // of silently externalizing — otherwise they get an unexpected dangling
                    // `import ... from "<pkg>"` with no indication why the inline didn't happen.
                    this.warn(
                        `Could not resolve declaration (.d.ts) types for "${id}" (requested via the \`resolve\` option, imported from ${importer}); it will be left external. Ensure the package ships types or provides a \`types\` condition in its exports.`,
                    );
                }

                // Get Rollup's resolution first for fallback and policy checks
                const rollupResolution = await this.resolve(id, importer, options);

                // If rollup already marked the resolution as external, respect it
                if (rollupResolution?.external) {
                    return external;
                }

                const dtsResolution = await resolveDtsPath(id, importer, rollupResolution);

                // If resolution failed, error or externalize
                if (!dtsResolution) {
                    // Auto-export unresolvable packages. Surface a debug-level diagnostic so an
                    // unexpected externalization of a bare specifier is traceable rather than silent.
                    if (!isFilePath(id)) {
                        this.warn(`Could not resolve declaration (.d.ts) types for bare specifier "${id}" (imported from ${importer}); leaving it external.`);
                    }

                    return isFilePath(id) ? null : external;
                }

                // Externalize non-bundled node_modules dependencies. Relative imports
                // issued from inside a node_modules file we're already bundling (e.g. a
                // package's internal `./types` re-export) must follow the bundle decision
                // of the containing package — otherwise the emitted .d.ts ends up with a
                // dangling `import {...} from './types'` that points nowhere at the
                // consumer's install path.
                if (
                    RE_NODE_MODULES.test(dtsResolution)
                    && !shouldBundleNodeModule(id)
                    && !(isFilePath(id) && RE_NODE_MODULES.test(importer) && shouldBundleImporterPackage(importer))
                ) {
                    return external;
                }

                // The path is either a declaration file or a source file that needs redirection.
                if (RE_DTS.test(dtsResolution)) {
                    // It's already a .d.ts file, we're done
                    return {
                        id: dtsResolution,
                        moduleSideEffects,
                    };
                }

                if (isSourceFile(dtsResolution) || isRedirectableJs(dtsResolution)) {
                    // It's a .ts/.vue source file (or a local .js when emitJs is on), so we
                    // load it to ensure its .d.ts is generated, then redirect the import to
                    // the future .d.ts path.
                    await this.load({ id: dtsResolution });

                    return {
                        id: filenameToDts(dtsResolution, languageContext),
                        moduleSideEffects,
                    };
                }

                return null;
            },
            order: "pre",
        },
    };

    function shouldBundleNodeModule(id: string) {
        if (typeof resolve === "boolean") return resolve;

        return resolve.some((pattern) => {
            if (typeof pattern === "string") {
                return id === pattern;
            }

            return pattern.test(id);
        });
    }

    // Given a node_modules importer path, extract its npm package name and check whether
    // the user asked to bundle it via `resolve`. Used to follow relative imports inside
    // a bundled package (e.g. `./types` from `node_modules/deeks/index.d.ts`). pnpm paths
    // look like `…/node_modules/.pnpm/deeks@X/node_modules/deeks/…` so we match the LAST
    // `node_modules/<pkg>` segment — the first one would return `.pnpm`.
    function shouldBundleImporterPackage(importer: string) {
        const normalized = importer.replaceAll("\\", "/");
        const marker = "/node_modules/";
        const lastIndex = normalized.lastIndexOf(marker);

        if (lastIndex === -1) return false;

        const after = normalized.slice(lastIndex + marker.length);
        const firstSlash = after.indexOf("/");
        let packageName = firstSlash === -1 ? after : after.slice(0, firstSlash);

        if (packageName.startsWith("@")) {
            const scopedRest = after.slice(packageName.length + 1);
            const scopedSlash = scopedRest.indexOf("/");
            const subName = scopedSlash === -1 ? scopedRest : scopedRest.slice(0, scopedSlash);

            packageName += `/${subName}`;
        }

        return shouldBundleNodeModule(packageName);
    }

    async function resolveDtsPath(id: string, importer: string, rollupResolution: ResolvedId | null): Promise<string | null> {
        let dtsPath: string | undefined | null;

        if (hasModuleSuffixes && isFilePath(id) && !path.isAbsolute(id)) {
            dtsPath = resolveModuleSuffix(id, importer, moduleSuffixes);
        }

        if (!dtsPath && resolver === "tsc") {
            const { default: tscResolve } = await import("./tsc/resolver.js");

            dtsPath = tscResolve(
                id,
                importer,
                cwd,
                tsconfig,
                tsconfigRaw,
                // TODO reference
            );
        } else if (!dtsPath) {
            const result = dtsResolver.resolveDtsSync(importer, id);

            dtsPath = result.path;
        }

        if (dtsPath) {
            dtsPath = path.normalize(dtsPath);
        }

        // Packages that ship ESM with `exports: "./index.js"` (a string form, no
        // types condition) and a sibling `index.d.ts` — e.g. `indent-string@5`,
        // `redent`, `strip-indent`: oxc-resolver falls through to the .js file
        // because string-form `exports` doesn't go through conditional resolution.
        // The JS build inlines these, so the emitted .d.ts must too. Try the
        // sibling `.d.ts` before giving up.
        //
        // Narrow this to string-form `exports` specifically: packages with
        // object-form `exports` that omit a `types` condition (e.g. they only list
        // `import`/`require` or `default`) are typically larger libraries that
        // bring their own transitive concerns — pulling their `.d.ts` into the
        // bundle can drag in node-subpath imports (`#utils`) that downstream
        // consumers would not have resolvable. Users who want those inlined can
        // pass an explicit `resolve: [...]` list.
        if (dtsPath && RE_JS.test(dtsPath) && canFallBackToSiblingDts(dtsPath)) {
            const siblingDts = filenameJsToDts(dtsPath);

            if (existsSync(siblingDts)) {
                return siblingDts;
            }
        }

        if (!dtsPath || !(isSourceFile(dtsPath) || isRedirectableJs(dtsPath))) {
            if (
                rollupResolution
                && isFilePath(rollupResolution.id)
                && (isSourceFile(rollupResolution.id) || isRedirectableJs(rollupResolution.id))
                && !rollupResolution.external
            ) {
                return rollupResolution.id;
            }

            return null;
        }

        return dtsPath;
    }
};

const isFilePath = (id: string) => id.startsWith(".") || path.isAbsolute(id);

// Walk up from a resolved JS path to the owning `package.json` and decide
// whether the sibling-`.d.ts` fallback is safe to apply.
//
// NOTE: oxc-resolver cannot do this lookup itself. It implements the Node.js
// module-resolution spec faithfully: string-form `exports` is unconditional
// (no condition can redirect it to types), and post-resolution extension
// substitution only applies to specifier rewriting (`./foo.js` → `./foo.ts`),
// not to results that came from `exports`/`main`. The "find a sibling .d.ts"
// behavior is a TypeScript-compiler convention that lives above the resolver;
// TSC does it internally, but it is not part of the oxc contract. Users who
// want the TSC path can set `resolver: "tsc"`; until oxc exposes a fallback
// option upstream, this helper encodes the same heuristic in ~40 LOC.
//
// Safe when `exports` is missing or a string — both mean no conditional type
// resolution exists, so the sindresorhus-style / old `main`+`types` packages
// where `.d.ts` sits next to the JS entry need this fallback to avoid a
// mismatch with the JS build (which inlines the `.js`).
//
// Unsafe when `exports` is an object. Those packages either route types via
// a `types` condition we already honored, or they deliberately omit types
// from conditional resolution — typically larger libraries whose `.d.ts`
// drags in transitive concerns (node-subpath `#*` imports, declaration
// merges) that trip the fake-js plugin once bundled. Users who want those
// inlined can pass an explicit `resolve: [...]` list.
//
// Cache keyed by the starting directory so deep paths don't re-walk the tree
// on every call, including miss walks for intermediate directories that
// don't own a `package.json`.
const siblingFallbackCache = new Map<string, boolean>();
const canFallBackToSiblingDts = (resolvedJsPath: string): boolean => {
    const start = path.dirname(resolvedJsPath);

    if (siblingFallbackCache.has(start)) {
        return siblingFallbackCache.get(start) as boolean;
    }

    let directory = start;

    while (directory !== path.dirname(directory)) {
        const pkgPath = path.join(directory, "package.json");

        if (existsSync(pkgPath)) {
            let isResult = false;

            try {
                const { exports: exportsField } = JSON.parse(readFileSync(pkgPath, "utf8")) as { exports?: unknown };

                // Apply the fallback when there's no conditional type resolution:
                // exports missing (classic `main`+`types` layout) or string-form shorthand.
                isResult = exportsField === undefined || typeof exportsField === "string";
            } catch {
                /* malformed package.json → don't apply the fallback */
            }

            siblingFallbackCache.set(start, isResult);

            return isResult;
        }

        directory = path.dirname(directory);
    }

    siblingFallbackCache.set(start, false);

    return false;
};

export default createDtsResolvePlugin;
