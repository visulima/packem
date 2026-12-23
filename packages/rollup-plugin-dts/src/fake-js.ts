/* eslint-disable @typescript-eslint/no-use-before-define, no-param-reassign, @typescript-eslint/no-shadow, func-style, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/no-non-null-assertion, unicorn/no-null, sonarjs/cognitive-complexity, jsdoc/match-description, @typescript-eslint/prefer-nullish-coalescing, no-plusplus, @typescript-eslint/restrict-template-expressions, sonarjs/function-return-type, sonarjs/different-types-comparison, no-return-assign, consistent-return, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-dynamic-delete, sonarjs/no-empty-collection, no-secrets/no-secrets, no-await-in-loop, default-case -- this file implements a yuku-based AST transform; helper functions are hoisted as expressions to match the data flow, params are mutated for in-place rewriting, and several SonarJS / TS-strict rules clash with the in-place ESTree node rewriting this transform relies on */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import type {
    ExistingRawSourceMap,
    NormalizedOutputOptions,
    Plugin,
    PluginContext,
    RenderedChunk,
    SourceMapInput,
    TransformPluginContext,
    TransformResult,
} from "rollup";
import { b, bindingIdentifiers, is, isIdentifierName, nameOf, walk } from "yuku-ast";
import { generate } from "yuku-codegen";
// eslint-disable-next-line import/no-namespace -- the ESTree/TS-ESTree node types are a large flat namespace; importing them one by one would add ~40 named type imports
import type * as t from "yuku-parser";
import type { ParseResult } from "yuku-parser";
import { parse } from "yuku-parser";

import type { OuterReference, ReferenceSite } from "./capture";
import { chooseCaptureRenames, renameChunkBindings, targetServes } from "./capture";
import type { Meaning } from "./declarations";
import { declaredNames, getIdFromTSEntityName, typeParametersOf, unwrapExport } from "./declarations";
import createDefaultExportRange from "./default-export-mapping";
import { createViewCheck, explicitExportsMeta, explicitViewId, isExplicitViewId, loadExplicitView } from "./explicit-view";
import { filenameDtsTo, filenameJsToDts, filenameToDts, RE_DTS, RE_DTS_MAP, RE_NODE_MODULES, replaceTemplateName, resolveTemplateFunction } from "./filename";
import type { Alias, NamespaceScopes } from "./namespace-scope";
import {
    collectNamespaceScopes,
    createScopeTracker,
    declaredScope,
    lookupMeaning,
    memberMeanings,
    narrowAliasMeanings,
    outwardAlias,
    rewriteNamespaceAliases,
    rootIdentifier,
    setPastAlias,
} from "./namespace-scope";
import { exportImplicitDeclarations, mergeAliasedValueExports, redirectImplicitStarExports } from "./normalize-exports";
import type { OptionsResolved } from "./options";
import type { InlinableScript } from "./reference-directives";
import { appendInlinedScripts, clearPositions, isModuleStatement, loadReferencedScript, REFERENCE_PATH_RE, wrapInGlobal } from "./reference-directives";
import { isRuntimeChunkImport, removeRuntimeImports } from "./rolldown-runtime";

// input:
// export declare function x(xx: X): void

// to:            const x   = [1, () => X  ]
// after compile: const x$1 = [1, () => X$1]

// replace X with X$1
// output:
// export declare function x$1(xx: X$1): void

type Dependency = t.Expression & { replace?: (newNode: t.Node) => void };

const CROSS_CHUNK_PLACEHOLDER = "__rollup_dts_resolve__:";

// Declaration ids are generated and may not exist on disk, so only the directory is resolved.
const realpathOrSelf = (id: string): string => {
    try {
        return path.join(realpathSync(path.dirname(id)), path.basename(id));
    } catch {
        return id;
    }
};
// A declaration's type parameters become the parameters of the arrow function that carries its
// dependencies, so one named like a module-level import would shadow it and the import would be
// dropped as unused. The parameters are prefixed to keep the two apart and the prefix is stripped
// again when the original names are restored in `renderChunk`.
const TYPE_PARAM_PREFIX = "_$tp$";
const stripTypeParamPrefix = (name: string): string => (name.startsWith(TYPE_PARAM_PREFIX) ? name.slice(TYPE_PARAM_PREFIX.length) : name);
const restoreTypeParamName = (node: t.Node): void => {
    if (node.type === "Identifier") node.name = stripTypeParamPrefix(node.name);
};

const RE_FILE_DOC_TAG = /@(?:module|packageDocumentation|fileoverview|file)\b/;
const SOURCE_MAPPING_URL_MARKER = "//# sourceMappingURL=";

/** Rollup appends the comment as the last line, so only a trailing one is removed. */
const stripTrailingSourceMappingUrl = (code: string): string => {
    const index = code.lastIndexOf(SOURCE_MAPPING_URL_MARKER);

    return index !== -1 && !code.slice(index).trimEnd().includes("\n") ? code.slice(0, index).trimEnd() : code;
};

/**
 * `b.Literal` is typed for every literal shape at once, so it returns the whole
 * union. These two build the only literals this transform needs, already narrowed.
 */
const stringLiteral = (value: string): t.StringLiteral => {
    return { end: 0, raw: JSON.stringify(value), start: 0, type: "Literal", value };
};

const numericLiteral = (value: number): t.NumericLiteral => {
    return { end: 0, raw: String(value), start: 0, type: "Literal", value };
};

/** One placeholder per child node, carrying that node's source span for `renderChunk` to restore. */
const childPlaceholders = (children: t.Node[]): t.StringLiteral[] =>
    children.map((node) => {
        const placeholder = stringLiteral("");

        placeholder.start = node.start;
        placeholder.end = node.end;

        return placeholder;
    });

/** `export { ... }` with no declaration and no source, which is all this transform emits. */
const exportNamedDeclaration = (specifiers: t.ExportSpecifier[]): t.ExportNamedDeclaration =>
    b.ExportNamedDeclaration({ attributes: [], declaration: null, source: null, specifiers });

/**
 * A collection of type parameters grouped by parameter name
 */
type TypeParams = {
    name: string;
    typeParams: t.Identifier[];
}[];

/** A use of a namespace alias that stands for an outer entity. */
interface AliasUse {
    /** The alias of the outer entity, which `used` may reach through other aliases. */
    alias: Alias;
    reference: Dependency;
    site: ReferenceSite;
    used: Alias;
}

interface OverloadInfo {
    children: t.Node[];
    childrenOffset: number;
    decl: t.Declaration;
    deps: Dependency[];
    depsOffset: number;
    params: TypeParams;
    paramsOffset: number;
}

interface DeclarationInfo {
    bindings: t.Identifier[];
    children: t.Node[];
    /** The runtime `children` array literal; merged overloads append their placeholders to it. */
    childrenNode?: t.ArrayExpression;
    decl: t.Declaration;
    deps: Dependency[];
    overloads?: OverloadInfo[];
    params: TypeParams;
    /** Number of children belonging to the primary declaration (before merging overloads) */
    primaryChildrenCount?: number;
    /** Number of deps belonging to the primary declaration (before merging overloads) */
    primaryDepsCount?: number;
    /** Number of params belonging to the primary declaration (before merging overloads) */
    primaryParamsCount?: number;
    resolvedModuleId?: string;
}

interface ModuleExports {
    /** Uses of namespace aliases, for the ones that turn out to lack the meaning they are used in. */
    aliasUses: AliasUse[];
    /** The modules imported without binding anything (`import "x"`), by written source and resolved id. */
    bareImports: string[];
    /** Top-level declarations and what they mean. */
    declared: Map<string, Set<Meaning>>;
    exportAlls: ExportAllInfo[];
    /** Exported name → the local binding it exports. */
    exportLocals: Map<string, string>;
    exports: Map<string, boolean>;
    /** The local names of all imports, looked up or not. */
    importedNames: Set<string>;
    /** Local name → what it imports (`*` for the whole module) and from which resolved module. */
    imports: Map<string, { imported: string; source?: string }>;
    /** `export * as name`: the name and the resolved module. */
    namespaceExports: Map<string, string>;
    namespaces: NamespaceScopes;
    reExports: ReExportInfo[];
    /** What a script-style module (no import or export) declares. */
    scriptDeclarations: string[];
    /** The statements of such a module as they were written, when they can be the output of an entry as they are. */
    scriptStatements?: t.ProgramStatement[];
    typeOnlyLocals: Set<string>;
}

interface ReExportInfo {
    exported: string;
    local: string;
    source?: string;
    typeOnly: boolean;
}

interface ExportAllInfo {
    rawSource: string;
    source?: string;
    typeOnly: boolean;
}

interface ChunkExportInfo {
    typeOnlyExportAllSources: Set<string>;
    typeOnlyNames: Set<string>;
}

type NamespaceMap = Map<string, { local: t.Identifier | t.TSQualifiedName; stmt: t.ProgramStatement }>;

/**
 * Where a referenced global script lands in the output: inlined into a chunk every referencing chunk already imports, so the
 * references between them cannot form a cycle, or written to a file of its own when the output holds no such chunk.
 */
type ScriptPlacement = { file: string; kind: "file"; script: InlinableScript } | { kind: "chunk"; owner: string; script: InlinableScript };

const createFakeJsPlugin = (
    { cjsDefault, sideEffects, sourcemap }: Pick<OptionsResolved, "sourcemap" | "cjsDefault" | "sideEffects">,
    entryChunkNames: ReadonlySet<string> = new Set<string>(),
    /** The declaration entries of a build that also emits JavaScript, by module id. */
    entriesWithJavaScript: ReadonlySet<string> = new Set<string>(),
): Plugin => {
    let declarationIndex = 0;
    const declarationMap = new Map<number /* declaration id */, DeclarationInfo>();
    const commentsMap = new Map<string /* filename */, t.Comment[]>();
    // `/// <reference path>` directives that point at a local global script, mapped to that script (see reference-directives.ts).
    const referencedScriptMap = new WeakMap<t.Comment, InlinableScript>();
    // The global scripts each module references. Kept per module, not per directive, so that any chunk can find
    // which other chunks inline the same script (see `getScriptPlacements`).
    const moduleScriptsMap = new Map<string /* filename */, InlinableScript[]>();
    // Per render: where each script lands in the output, computed once from the chunk graph of that output.
    let scriptPlacements: Map<string /* script file */, ScriptPlacement> | undefined;
    // Script files of their own that this output already holds, so several chunks emit each of them once.
    const emittedScriptFiles = new Set<string>();
    // Leading JSDoc of specifier-based export statements, which — unlike declarations — are
    // handed to rollup verbatim and would otherwise be lost to the `comments: false` print
    // at the end of `transform`. Re-attached by name in `renderChunk`.
    const exportCommentsMap = new Map<string /* filename */, ExportComments>();
    // A file's own doc comment (`@module`, `@packageDocumentation`) sits on its first statement.
    // When that statement is an import or `export … from`, the statement keeps no comments, so
    // the block is saved here and put back on the entry's chunk in `renderChunk`.
    const fileCommentsMap = new Map<string /* filename */, t.AttachedComment[]>();
    const moduleExportsMap = new Map<string /* filename */, ModuleExports>();
    const warnedCjsDtsInputs = new Set<string>();
    // The references of each declaration to outer bindings, to find the ones a name declared around them hides.
    const outerReferences = new WeakMap<Dependency, OuterReference>();
    // `typeof X` operands (plain identifiers) with the name they were written with. Rollup links
    // them to whatever `X` is bound to in the module, which for an import that is the imported
    // declaration — but if that declaration is only a type, `typeof X` can only have meant a
    // global value of the same name. `renderChunk` gives those back their written name.
    const typeofOperands = new WeakMap<Dependency, { moduleId: string; name: string }>();
    // Cross-module type-only propagation depends only on `moduleExportsMap`, not on
    // the chunk, so it is computed once per render and shared across all chunks
    // (reset in `renderStart` to stay correct in watch mode).
    let resolvedExportsByModule: Map<string, Map<string, boolean>> | undefined;
    const needsExplicitView = createViewCheck();

    /** The view of a specifier's explicit exports, when it points at a local declaration file that has implicit ones. */
    const explicitViewOf = async (context: TransformPluginContext, source: t.StringLiteral, importer: string): Promise<string | undefined> => {
        const target = await context.resolve(source.value, importer);

        if (!target || target.external || !RE_DTS.test(target.id)) return undefined;

        return (await needsExplicitView(context, importer, target)) ? explicitViewId(target.id) : undefined;
    };

    return {
        generateBundle(_options, bundle) {
            // Build moduleId → chunk.fileName mapping
            const moduleToChunk = new Map<string, string>();

            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== "chunk") continue;

                for (const moduleId of chunk.moduleIds) {
                    moduleToChunk.set(moduleId, chunk.fileName);
                }
            }

            // Rewrite `declare module` placeholders to output chunk paths
            const placeholderRe = new RegExp(`"${CROSS_CHUNK_PLACEHOLDER}(.+?)"`, "g");
            // Rollup keeps the path an entry was given, but resolves imports to realpaths, so an entry
            // reached through a symlink (macOS `/tmp`) is only found by its realpath. Built on first miss.
            let moduleToChunkByRealpath: Map<string, string> | undefined;
            const findChunk = (moduleId: string): string | undefined => {
                const direct = moduleToChunk.get(moduleId);

                if (direct) return direct;

                moduleToChunkByRealpath ??= new Map(Array.from(moduleToChunk, ([id, fileName]) => [realpathOrSelf(id), fileName]));

                return moduleToChunkByRealpath.get(realpathOrSelf(moduleId));
            };

            for (const chunk of Object.values(bundle)) {
                if (chunk.type !== "chunk" || !RE_DTS.test(chunk.fileName)) continue;

                if (!chunk.code.includes(CROSS_CHUNK_PLACEHOLDER)) continue;

                chunk.code = chunk.code.replaceAll(placeholderRe, (_match, resolvedId: string) => {
                    const targetFileName = findChunk(resolvedId);

                    if (!targetFileName) return _match;

                    let specifier = path.posix.relative(path.posix.dirname(chunk.fileName), targetFileName);

                    if (!specifier.startsWith(".")) specifier = `./${specifier}`;

                    specifier = filenameDtsTo(specifier, "js");

                    return JSON.stringify(specifier);
                });
            }

            // Rollup appends `//# sourceMappingURL=…` to every chunk once output sourcemaps are
            // on, but the `.d.ts.map` assets are deleted below when declaration maps are off —
            // leave no comment pointing at a map that does not exist.
            if (!sourcemap) {
                for (const chunk of Object.values(bundle)) {
                    if (chunk.type !== "chunk" || !RE_DTS.test(chunk.fileName)) continue;

                    chunk.code = stripTrailingSourceMappingUrl(chunk.code);
                    chunk.map = null;
                }
            }

            removeRuntimeImports(bundle);

            for (const chunk of Object.values(bundle)) {
                if (!RE_DTS_MAP.test(chunk.fileName)) continue;

                if (sourcemap) {
                    if (chunk.type === "chunk" || typeof chunk.source !== "string") continue;

                    const map = JSON.parse(chunk.source) as ExistingRawSourceMap;

                    map.sourcesContent = undefined;
                    chunk.source = JSON.stringify(map);
                } else {
                    delete bundle[chunk.fileName];
                }
            }
        },

        async load(id) {
            if (!isExplicitViewId(id)) return undefined;

            const { code, file } = await loadExplicitView(this, id);

            this.addWatchFile(file);

            return { code, map: { mappings: "" } };
        },

        name: "rollup-plugin-dts:fake-js",

        outputOptions(options) {
            const { chunkFileNames, entryFileNames } = options;

            // DTS files always use ESM syntax; override cjs format to avoid invalid output
            if (options.format === "cjs" || options.format === "commonjs") {
                options = { ...options, format: "es" };
            }

            return {
                ...options,
                chunkFileNames(preRenderedChunk) {
                    let chunk = preRenderedChunk;
                    const nameTemplate = resolveTemplateFunction(chunk.isEntry ? entryFileNames || "[name].js" : chunkFileNames || "[name]-[hash].js", chunk);

                    // Rollup does not reserve the names of the declaration entries we emit, so with a
                    // template that has no `[hash]` a shared chunk could claim an entry's file name
                    // first and push the entry to `name2`. Name the shared chunk apart instead.
                    if (!chunk.isEntry && !nameTemplate.includes("[hash]") && entryChunkNames.has(chunk.name)) {
                        chunk = { ...chunk, name: chunk.name.endsWith(".d") ? `${chunk.name.slice(0, -2)}-shared.d` : `${chunk.name}-shared` };
                    }

                    if (chunk.name.endsWith(".d")) {
                        const renderedNameWithoutD = filenameJsToDts(replaceTemplateName(nameTemplate, chunk.name.slice(0, -2)));

                        if (RE_DTS.test(renderedNameWithoutD)) {
                            return renderedNameWithoutD;
                        }

                        const renderedName = filenameJsToDts(replaceTemplateName(nameTemplate, chunk.name));

                        if (RE_DTS.test(renderedName)) {
                            return renderedName;
                        }
                    }

                    return chunk === preRenderedChunk ? nameTemplate : replaceTemplateName(nameTemplate, chunk.name);
                },
                sourcemap: options.sourcemap || sourcemap,
            };
        },
        renderChunk,

        renderStart() {
            // Invalidate the per-render type-only propagation cache so watch-mode
            // rebuilds recompute it from the freshly-populated moduleExportsMap.
            resolvedExportsByModule = undefined;
            resolveAliases();
            scriptPlacements = undefined;
            emittedScriptFiles.clear();
        },

        resolveId: {
            handler(source, importer) {
                // What a view re-exports was resolved for the file that stars it, and must not be decided anew.
                return isExplicitViewId(source) || (importer !== undefined && explicitViewId(source) === importer) ? { id: source } : undefined;
            },
            order: "pre",
        },

        async transform(code: string, id: string) {
            if (!RE_DTS.test(id)) return;

            return transform.call(this, code, id);
        },
    };

    async function transform(this: TransformPluginContext, code: string, id: string): Promise<TransformResult> {
        const identifierMap: Record<string, number> = Object.create(null);

        let file: ParseResult;

        try {
            file = parse(code, {
                attachComments: true,
                lang: "dts",
                sourceType: "module",
            });
        } catch (error) {
            throw new Error(
                `Failed to parse ${id}. This may be caused by a syntax error in the declaration file or a bug in the plugin. Please report this issue to https://github.com/visulima/packem\n${error}`,
                { cause: error },
            );
        }

        const { program } = file;

        // CommonJS `.d.ts` inputs (`export =`, `import x = require()`) cannot be
        // reliably bundled into ESM declarations. Warn once per file so users can
        // mark the offending module as external instead of getting broken output.
        if (!warnedCjsDtsInputs.has(id) && program.body.some((node) => isCjsDtsInputSyntax(node))) {
            warnedCjsDtsInputs.add(id);
            this.warn(
                RE_NODE_MODULES.test(id)
                    ? `${id} uses CommonJS dts syntax. CommonJS dts modules cannot be reliably bundled by @visulima/rollup-plugin-dts. Please mark this module as external in your Rollup config.`
                    : `${id} uses CommonJS dts syntax. @visulima/rollup-plugin-dts does not support reliably bundling CommonJS dts input.`,
            );
        }

        // Both the written source and what it resolves to, as another plugin may give an external its own id.
        const bareImports = await Promise.all(
            program.body.map(async (node) => {
                const isImport = node.type === "ImportDeclaration" || (node.type === "ExportNamedDeclaration" && !node.declaration);

                if (!isImport || !node.source || node.specifiers.length > 0) return [];

                const resolved = await this.resolve(node.source.value, id);

                return resolved ? [node.source.value, resolved.id] : [node.source.value];
            }),
        );
        // `declare global` and `declare module "…"` are kept, so only named declarations count.
        let scriptDeclarations = program.body.some((node) => isModuleStatement(node))
            ? []
            : program.body.flatMap((node) => declaredNames(node).map(([name]) => name));
        const augmentations = program.body.flatMap((node) =>
            node.type === "TSModuleDeclaration" && (node.kind === "global" || is.StringLiteral(node.id)) ? [node] : [],
        );
        let scriptStatements: t.ProgramStatement[] | undefined;
        let isWrappedScript = false;

        // `declare global` and a relative `declare module` are for modules only, so a file with one is meant to be a module.
        const isScript =
            program.body.every((node) => !isModuleStatement(node))
            && augmentations.every((node) => node.kind !== "global" && !(is.StringLiteral(node.id) && node.id.value.startsWith(".")));

        if (isScript) {
            if (!(await importsLocalTypes(this, program, id))) {
                scriptStatements = structuredClone(program.body);
            } else if (augmentations.length === 0) {
                // The types it imports are bundled with it, which takes a module. That can still declare globals.
                program.body = [wrapInGlobal(program.body)];
                scriptDeclarations = [];
                isWrappedScript = true;
            }
        }

        const meta = explicitExportsMeta(program);

        exportImplicitDeclarations(program);
        await redirectImplicitStarExports(program, async (source) => explicitViewOf(this, source, id));
        mergeAliasedValueExports(program);

        // Collect export metadata up-front (before the loop below rewrites
        // `exportKind`/`importKind` to `value`) so renderChunk can later decide
        // which exports must be emitted as `export type`.
        fileCommentsMap.delete(id);
        const fileFacts = { bareImports: bareImports.flat(), scriptDeclarations, scriptStatements };

        const moduleExports = await collectModuleExports(this, program.body, id, collectLookedUpNames(program), fileFacts);

        moduleExportsMap.set(id, moduleExports);

        const directives = collectReferenceDirectives(file.comments);
        const scripts: InlinableScript[] = [];

        // Replaces what an earlier transform of this file left behind, so a removed directive does not survive a rebuild.
        if (directives.length === 0) {
            commentsMap.delete(id);
        } else {
            commentsMap.set(id, directives);

            for (const directive of directives) {
                const script = await loadReferencedScript(directive, id);

                if (script) {
                    referencedScriptMap.set(directive, script);
                    scripts.push(script);
                    // The chunk now contains this file's text, so a change to it must rebuild in watch mode.
                    this.addWatchFile(script.file);
                }
            }
        }

        if (scripts.length > 0) {
            moduleScriptsMap.set(id, scripts);
        } else {
            moduleScriptsMap.delete(id);
        }

        const exportComments = collectExportComments(program.body);

        // a re-transformed file that no longer has documented re-exports must drop its old entry
        if (exportComments.size > 0) {
            exportCommentsMap.set(id, exportComments);
        } else {
            exportCommentsMap.delete(id);
        }

        const appendStatements: t.ProgramStatement[] = [];
        const namespaceStatements: NamespaceMap = new Map();
        // Track binding names to their declaration IDs for function overload merging
        const bindingToDeclarationId = new Map<string, number>();
        // What the declarations export so far, so a merged one only adds what is still missing.
        const namedExports = new Set<string>();
        const defaultExports = new Set<string>();
        const statementsToRemove = new Set<number>();
        // `declare global` and `declare module "…"` augment another declaration. Nothing imports a binding
        // from them, so tree-shaking would drop the module; `moduleSideEffects` is set on the result instead.
        let hasAugmentation = false;
        // Memoize `context.resolve(source, importer)` results for `import("x").T` references
        // across every declaration in THIS module. Module-scoped + same importer, so the same
        // specifier referenced in N declarations is resolved exactly once.
        const preserveImportTypeCache = new Map<string, boolean>();

        // `import A = NS.Inner` (entity-name import-equals, not `= require(...)`) and
        // `export = NS.thing` (non-identifier export-assignment) have no JS equivalent and,
        // left raw, make rollup's parser die with cryptic `Expected ',', got '='` /
        // `Expected '{', got '='`. Normalize them up-front into a type alias / default export
        // so they flow through the normal declaration machinery below.
        for (const [i, statement] of program.body.entries()) {
            if (statement.type === "TSImportEqualsDeclaration" && statement.moduleReference.type !== "TSExternalModuleReference") {
                program.body[i] = importEqualsToTypeAlias(statement);
            } else if (
                statement.type === "ExportNamedDeclaration"
                && statement.declaration?.type === "TSImportEqualsDeclaration"
                && statement.declaration.moduleReference.type !== "TSExternalModuleReference"
            ) {
                statement.declaration = importEqualsToTypeAlias(statement.declaration);
            } else if (statement.type === "TSExportAssignment" && statement.expression.type !== "Identifier") {
                program.body[i] = b.ExportDefaultDeclaration({ declaration: statement.expression });
            }
        }

        // `export import x = require("m")` becomes an import plus a trailing `export { x }`.
        const appendedStatements: t.ProgramStatement[] = [];
        // `import x = require("m")` binds the whole module — unless "m" is written with `export =`,
        // where it binds that exported value, which is the default import in ES terms.
        const requireAsDefault = new WeakSet<t.TSImportEqualsDeclaration>();

        for (const statement of program.body) {
            const importEquals = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;

            if (
                importEquals?.type === "TSImportEqualsDeclaration"
                && importEquals.moduleReference.type === "TSExternalModuleReference"
                && (await usesExportAssignment(this, importEquals.moduleReference.expression, id))
            ) {
                requireAsDefault.add(importEquals);
            }
        }

        const namespaces = collectNamespaceScopes(program.body);
        // Where aliases of outer entities are used.
        const { aliasUses } = moduleExports;

        moduleExports.namespaces = namespaces;

        const defaultExportRange = sourcemap ? createDefaultExportRange(program.body, code, () => this.getCombinedSourcemap().mappings) : undefined;

        for (const [i, statement] of program.body.entries()) {
            const setStatement = (statement_: t.ProgramStatement) => (program.body[i] = statement_);

            // A doc block ahead of an `export … from` documents that export (restored by name via
            // `exportCommentsMap`), so on those only an explicit file tag makes it the file's.
            const fileDocComments =
                i === 0
                    ? statement.comments?.filter(
                          (comment) => isDocumentationComment(comment) && (statement.type === "ImportDeclaration" || RE_FILE_DOC_TAG.test(comment.value)),
                      )
                    : undefined;

            if (rewriteImportExport(statement, setStatement, appendedStatements, requireAsDefault)) {
                if (fileDocComments?.length) fileCommentsMap.set(id, fileDocComments);

                continue;
            }

            // `export as namespace X;` is a TypeScript UMD global declaration with no
            // JS equivalent. Strip it — leaving it in the output makes rollup's parser
            // fail on the unknown `export as` syntax.
            if (statement.type === "TSNamespaceExportDeclaration") {
                statementsToRemove.add(i);

                continue;
            }

            const isSideEffect = statement.type === "TSModuleDeclaration" && statement.kind !== "namespace";

            // Resolve local `declare module './foo'` targets so that specifiers
            // can be rewritten to point to the correct output chunk.
            let resolvedModuleId: string | undefined;

            if (isSideEffect && statement.type === "TSModuleDeclaration" && is.StringLiteral(statement.id)) {
                const resolved = await this.resolve(statement.id.value, id);

                if (resolved && !resolved.external) {
                    resolvedModuleId = RE_DTS.test(resolved.id) ? resolved.id : filenameToDts(resolved.id);
                } else if (statement.id.value[0] === ".") {
                    this.warn(
                        `\`declare module ${JSON.stringify(statement.id.value)}\` will be kept as-is in the output. Relative module declaration may cause unexpected issues. Found in ${id}.`,
                    );
                }
            }

            if (isSideEffect && id.endsWith(".vue.d.ts") && code.slice(statement.start, statement.end).includes("__VLS_")) {
                continue;
            }

            if (statement.type === "TSModuleDeclaration" && (statement.kind === "global" || is.StringLiteral(statement.id))) {
                hasAugmentation = true;
            }

            const isDefaultExport = statement.type === "ExportDefaultDeclaration";
            const isDeclaration = is.oneOf(statement, ["ExportNamedDeclaration", "ExportDefaultDeclaration"]) && !!statement.declaration;

            const declaration: t.Node = isDeclaration ? statement.declaration! : statement;
            const setDeclaration = isDeclaration
                ? (declaration: t.Declaration) => ((statement as t.ExportNamedDeclaration).declaration = declaration)
                : setStatement;

            if (declaration.type !== "TSDeclareFunction" && !is.Declaration(declaration)) {
                continue;
            }

            if (
                is.oneOf(declaration, [
                    "TSEnumDeclaration",
                    "ClassDeclaration",
                    "FunctionDeclaration",
                    "TSDeclareFunction",
                    "TSModuleDeclaration",
                    "VariableDeclaration",
                ])
            ) {
                declaration.declare = true;
            }

            const bindings: t.Identifier[] = [];

            if (declaration.type === "VariableDeclaration") {
                bindings.push(...declaration.declarations.flatMap((declaration) => bindingIdentifiers(declaration.id)));
            } else if ("id" in declaration && declaration.id) {
                let binding: t.Node = declaration.id;

                if (binding.type === "TSQualifiedName") {
                    binding = getIdFromTSEntityName(binding);
                }

                // Augmentations get a binding of their own when the id can't be used as one: `declare module './foo'`
                // has a string literal id, and `global` is a keyword, so bundling several `declare global` blocks
                // must not rename it (`declare global$1`). `declare module Foo { }` keeps its name.
                if (isSideEffect && (binding.type !== "Identifier" || (declaration.type === "TSModuleDeclaration" && declaration.kind === "global"))) {
                    // Never printed, but it must not merge with a declaration of the file.
                    binding = b.Identifier({ name: `_$augmentation${getIdentifierIndex(identifierMap, "")}` });
                }

                if (binding.type !== "Identifier") {
                    throw new Error(`Unexpected ${binding.type} declaration id`);
                }

                bindings.push(binding);
            } else {
                const binding = b.Identifier({ name: "export_default" });

                bindings.push(binding);
                (declaration as { id?: t.Identifier }).id = binding;
            }

            const params: TypeParams = collectParams(declaration);

            const childrenSet = new Set<t.Node>();
            const dependencies = await collectDependencies(
                this,
                declaration,
                id,
                namespaceStatements,
                childrenSet,
                identifierMap,
                preserveImportTypeCache,
                moduleExports,
            );
            const children = [...childrenSet].filter((child) => bindings.every((b) => child !== b));

            if (declaration !== statement) {
                declaration.comments = statement.comments;
            }

            let exportedNames: Set<string> | undefined;

            if (isDefaultExport) exportedNames = defaultExports;
            else if (statement.type === "ExportNamedDeclaration") exportedNames = namedExports;

            const isAlreadyExported = bindings.length === 1 && exportedNames?.has(bindings[0].name);

            if (exportedNames) {
                for (const { name } of bindings) exportedNames.add(name);
            }

            // Handle TypeScript declaration merging: a later declaration with the
            // same bound name (function overloads, function+namespace, class+namespace,
            // interface+const, interface+interface, ...) is attached to the primary as
            // an "overload" so we emit only one `export { X }` at the fake-JS level —
            // rollup's assertUniqueExportName rejects two exports of the same local name.
            // Both declaration bodies are still rendered in renderChunk, and TypeScript's
            // local declaration-merging rules reunite them via the single final export.
            if (bindings.length === 1 && bindingToDeclarationId.has(bindings[0].name)) {
                const existingId = bindingToDeclarationId.get(bindings[0].name)!;
                const existing = getDeclaration(existingId);

                if (!existing.overloads) {
                    existing.overloads = [];
                    existing.primaryDepsCount = existing.deps.length;
                    existing.primaryParamsCount = existing.params.length;
                    existing.primaryChildrenCount = existing.children.length;
                }

                // The overload's own name is the binding the primary already owns, so it is not a
                // child of the primary. It still needs a placeholder of its own so its span is
                // restored from the chunk like the members' spans are.
                const overloadChildren = "id" in declaration && declaration.id?.type === "Identifier" ? [declaration.id, ...children] : children;

                existing.overloads.push({
                    children: overloadChildren,
                    childrenOffset: existing.children.length,
                    decl: declaration,
                    deps: dependencies,
                    depsOffset: existing.deps.length,
                    params,
                    paramsOffset: existing.params.length,
                });
                // Merge deps, params, and children into the primary so they go through
                // Rollup's identifier renaming pipeline
                existing.deps.push(...dependencies);
                existing.params.push(...params);
                existing.children.push(...overloadChildren);
                // The runtime children array was built with the primary's children only, so the
                // overload's placeholders have to be appended for `renderChunk` to find them.
                existing.childrenNode!.elements.push(...childPlaceholders(overloadChildren));
                statementsToRemove.add(i);

                // The statement goes, so an export that only this declaration carries has to stay behind.
                if (exportedNames && !isAlreadyExported) {
                    const { name } = bindings[0];

                    appendStatements.push(
                        exportNamedDeclaration([
                            b.ExportSpecifier({
                                exported: b.Identifier({ name: isDefaultExport ? "default" : name }),
                                local: b.Identifier({ name }),
                            }),
                        ]),
                    );
                }

                continue;
            }

            const declarationId = registerDeclaration({
                bindings,
                children,
                decl: declaration,
                deps: dependencies,
                params,
                resolvedModuleId,
            });

            // Track this binding so a subsequent declaration with the same name can be
            // merged as an overload (see the duplicate-binding branch above).
            if (bindings.length === 1) {
                bindingToDeclarationId.set(bindings[0].name, declarationId);
            }

            const declarationIdNode = numericLiteral(declarationId);
            const dependenciesNode = b.ArrowFunctionExpression({
                async: false,
                body: b.ArrayExpression({ elements: dependencies }),
                expression: true,
                generator: false,
                id: null,
                params: params.map(({ name }) => b.Identifier({ name: `${TYPE_PARAM_PREFIX}${name}` })),
            });
            const childrenNode = b.ArrayExpression({ elements: childPlaceholders(children) });

            getDeclaration(declarationId).childrenNode = childrenNode;

            const sideEffectNode =
                isSideEffect && b.CallExpression({ arguments: [bindings[0]], callee: b.Identifier({ name: "sideEffect" }), optional: false });
            const runtimeArrayNode = runtimeBindingArrayExpression(
                sideEffectNode ? [declarationIdNode, dependenciesNode, childrenNode, sideEffectNode] : [declarationIdNode, dependenciesNode, childrenNode],
            );

            // var ${binding} = [${declarationId}, (param, ...) => [dep, ...], [children], sideEffect()]
            // All bindings go into ONE declarator, destructured through an array pattern:
            //
            //   var [a, b] = [id, deps, children]
            //
            // and not `var a = [...], b`. As of rolldown 1.1.5 only the *first* declarator of a
            // `var` statement is fed through the identifier renamer, so with the multi-declarator
            // form a colliding 2nd+ binding kept its original name while the export referenced the
            // renamed one — emitting a `.d.ts` that both declares a duplicate and points at an
            // identifier that was never declared. See sxzz/rolldown-plugin-dts@30104ca.
            const runtimeAssignment = b.VariableDeclaration({
                declarations: [
                    b.VariableDeclarator({
                        id: b.ArrayPattern({
                            elements: bindings.map((binding) => {
                                return { ...binding, ...defaultExportRange?.(binding), typeAnnotation: null };
                            }),
                        }),
                        init: runtimeArrayNode,
                    }),
                ],
                kind: "var",
            }) as RuntimeBindingVariableDeclration;

            if (isDefaultExport) {
                // export { ${binding} as default }
                appendStatements.push(exportNamedDeclaration([b.ExportSpecifier({ exported: b.Identifier({ name: "default" }), local: bindings[0] })]));
                // replace the whole statement
                setStatement(runtimeAssignment);
            } else {
                // replace declaration, keep `export`
                setDeclaration(runtimeAssignment);
            }
        }

        // The bundler may write an alias's target where the alias is used, so it must not be hidden there either.
        for (const { alias, site } of aliasUses) {
            const target = outerReferences.get(alias.statement.moduleReference as unknown as Dependency);

            if (!target) continue;

            target.aliasUses ??= [];
            target.aliasUses.push(site);
        }

        // Rollup merges the chunk of an entry that renders nothing of its own into another entry's (see generate.ts),
        // and the output option against that would change the JavaScript chunks too. The marker is code of its own.
        if (sideEffects || entriesWithJavaScript.has(id)) {
            // module side effect marker
            appendStatements.push(
                b.ExpressionStatement({
                    expression: b.CallExpression({ arguments: [], callee: b.Identifier({ name: "sideEffect" }), optional: false }),
                }),
            );
        }

        program.body = [
            ...Array.from(namespaceStatements.values(), ({ stmt }) => stmt),
            ...program.body.filter((_, index) => !statementsToRemove.has(index)),
            ...appendStatements,
            ...appendedStatements,
        ];

        const result = generate(program, {
            comments: false,
            ...(sourcemap && {
                sourceMap: { source: code, sourceFileName: id },
            }),
        });

        return {
            code: result.code,
            map: (result.map ?? null) as SourceMapInput | null,
            meta,
            // A script is kept for being an entry, which needs no side effects, and not for being imported.
            ...(hasAugmentation && (!isWrappedScript || sideEffects) && { moduleSideEffects: true }),
            ...(isWrappedScript && !sideEffects && { moduleSideEffects: false }),
        };
    }

    // Where the script each chunk references lands, when several chunks reference it. The other chunks reference that copy
    // instead of declaring it twice (see `referenceOutputFile`). Chunks are ranked in a post-order over the static import
    // graph (roots and imports visited by file name), so a chunk comes after the chunks it imports. The copy goes to the
    // first ranked chunk that every referencing chunk imports — itself when it imports nothing — which is a chunk the others
    // already load, so the references always point the way an import goes and cannot form a cycle. Without such a chunk the
    // script gets a file of its own, so a referencing chunk never loads the other declarations of a sibling.
    function getScriptPlacements(chunks: Record<string, RenderedChunk>): Map<string, ScriptPlacement> {
        if (scriptPlacements) return scriptPlacements;

        const byFileName = new Map(Object.values(chunks).map((chunk) => [chunk.fileName, chunk]));
        const compareNames = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
        const ranked: string[] = [];
        const visited = new Set<string>();

        const visit = (fileName: string): void => {
            if (visited.has(fileName)) return;

            visited.add(fileName);

            for (const imported of byFileName.get(fileName)?.imports.toSorted(compareNames) ?? []) visit(imported);

            ranked.push(fileName);
        };

        for (const fileName of [...byFileName.keys()].toSorted(compareNames)) visit(fileName);

        // The chunk files each chunk can load declarations from, itself included. A chunk that is not in the output (a
        // dangling name) reaches only itself.
        const reachByFileName = new Map<string, Set<string>>();

        const reachOf = (fileName: string): Set<string> => {
            let reach = reachByFileName.get(fileName);

            if (reach) return reach;

            // Registered before the walk, so a cycle in the import graph cannot recurse without end.
            reach = new Set([fileName]);
            reachByFileName.set(fileName, reach);

            for (const imported of byFileName.get(fileName)?.imports ?? []) {
                for (const reached of reachOf(imported)) reach.add(reached);
            }

            return reach;
        };

        // The chunks that reference each script, in rank order, and the script itself.
        const referrers = new Map<string, string[]>();
        const scriptsByFile = new Map<string, InlinableScript>();

        for (const fileName of ranked) {
            // Only declaration chunks inline scripts (see `renderChunk`), so only they can carry one.
            if (!RE_DTS.test(fileName)) continue;

            for (const moduleId of byFileName.get(fileName)?.moduleIds ?? []) {
                for (const script of moduleScriptsMap.get(moduleId) ?? []) {
                    scriptsByFile.set(script.file, script);

                    const referrerList = referrers.get(script.file);

                    if (referrerList) {
                        if (!referrerList.includes(fileName)) referrerList.push(fileName);
                    } else {
                        referrers.set(script.file, [fileName]);
                    }
                }
            }
        }

        const placements = new Map<string, ScriptPlacement>();

        for (const [scriptFile, scriptReferrers] of referrers) {
            const script = scriptsByFile.get(scriptFile)!;
            // A referencing chunk that every other referencing chunk loads takes the copy, which keeps a build that already
            // shared a chunk where it was. Failing that — entries with nothing in common — a chunk all of them load carries
            // it, and only when the output has neither does the script get a file of its own.
            const owner =
                scriptReferrers.find((referrer) => scriptReferrers.every((other) => reachOf(other).has(referrer)))
                ?? ranked.find((fileName) => RE_DTS.test(fileName) && scriptReferrers.every((referrer) => reachOf(referrer).has(fileName)));

            placements.set(
                scriptFile,
                owner === undefined ? { file: scriptOutputFileName(scriptFile), kind: "file", script } : { kind: "chunk", owner, script },
            );
        }

        scriptPlacements = placements;

        return placements;
    }

    function renderChunk(
        this: PluginContext,
        code: string,
        chunk: RenderedChunk,
        options: NormalizedOutputOptions,
        meta: { chunks: Record<string, RenderedChunk> },
    ) {
        if (!RE_DTS.test(chunk.fileName)) {
            return;
        }

        resolvedExportsByModule ??= resolveAllModuleExports(moduleExportsMap);

        const entryId = chunk.isEntry && chunk.facadeModuleId ? chunk.facadeModuleId : undefined;
        const entryFacts = entryId === undefined ? undefined : moduleExportsMap.get(entryId);
        // A script that has its chunk to itself is written as it is: the bundler would drop or rename its globals.
        const isAlone = (): boolean => Object.entries(chunk.modules).every(([id, { code: rendered }]) => id === entryId || !rendered);
        const scriptStatements = entryFacts?.scriptStatements && isAlone() ? entryFacts.scriptStatements : undefined;

        if (entryFacts && !scriptStatements && entryFacts.scriptDeclarations.length > 0) {
            this.warn(
                `${chunk.facadeModuleId!} has no import or export, so it declares globals that this bundled entry cannot carry. `
                    + `These are missing from ${chunk.fileName}: ${entryFacts.scriptDeclarations.join(", ")}. `
                    + "Export what should be public, or reference the file with `/// <reference path>` from a module entry.",
            );
        }

        const exportInfo = collectChunkExportInfo(chunk, moduleExportsMap, resolvedExportsByModule);

        let file: ParseResult;

        try {
            file = parse(code, {
                attachComments: true,
                lang: "ts",
                sourceType: "module",
            });
        } catch (error) {
            throw new Error(
                `Failed to parse generated code for chunk ${chunk.fileName}. This may be caused by a bug in the plugin. Please report this issue to https://github.com/visulima/packem\n${error}`,
                { cause: error },
            );
        }

        const { program } = file;

        program.body = patchTsNamespace(program.body);
        program.body = patchReExport(program.body);

        const renames = collectCaptureRenames(program.body);

        renameChunkBindings(program.body, renames);

        // The bundler leaves a bare import behind when it drops everything imported from an external module.
        const writtenBareImports = new Set(
            [...moduleExportsMap.values()]
                .flatMap(({ bareImports }) => bareImports)
                // Rolldown leaves `paths` out of the options when it is not set.
                .flatMap((source) => [
                    source,
                    typeof options.paths === "function" ? options.paths(source, { attributes: {} }) : (options.paths?.[source] ?? source),
                ]),
        );
        const isLeftoverImport = (node: t.ProgramStatement): boolean =>
            node.type === "ImportDeclaration"
            && node.specifiers.length === 0
            && !node.source.value.startsWith(".")
            && !path.isAbsolute(node.source.value)
            && !writtenBareImports.has(node.source.value);

        if (cjsDefault) program.body = importReexportedDefault(program.body);

        program.body = program.body
            .flatMap((node) => {
                if (isHelperImport(node) || isRuntimeChunkImport(node, chunk, meta.chunks) || isLeftoverImport(node)) return [];

                if (node.type === "ExpressionStatement") return [];

                const newNode = patchImportExport(node, exportInfo, cjsDefault);

                if (newNode === false) return [];

                if (newNode) return [newNode];

                if (node.type !== "VariableDeclaration") return [node];

                if (!isRuntimeBindingVariableDeclaration(node)) {
                    return [];
                }

                const [runtimeDeclarator] = node.declarations;
                const [declarationIdNode, dependenciesFunction, children] = runtimeDeclarator.init.elements;

                const declarationId = declarationIdNode.value;
                const declaration = getDeclaration(declarationId);

                if (sourcemap) {
                    // Drop the stale spans the original declaration carries: they point into
                    // the *input* `.d.ts`, and the chunk's placeholder spans (restored below)
                    // are what the output map must be built from.
                    walk(declaration.decl, {
                        enter(node) {
                            node.start = undefined as never;
                            node.end = undefined as never;
                        },
                    });
                }

                // The bindings now live as elements of the declarator's array pattern (see the
                // `runtimeAssignment` construction above), which is what rolldown has renamed.
                for (const [i, id] of runtimeDeclarator.id.elements.entries()) {
                    const { name } = id as t.Identifier;
                    const transformedBinding = {
                        ...id,
                        name: renames.get(name) ?? name,
                        typeAnnotation: declaration.bindings[i].typeAnnotation,
                    };

                    overwriteNode(declaration.bindings[i], transformedBinding);
                }

                expandRenamedShorthands(declaration.decl);

                const primaryChildrenCount = declaration.primaryChildrenCount ?? declaration.children.length;
                const primaryParamsCount = declaration.primaryParamsCount ?? declaration.params.length;
                const primaryDependenciesCount = declaration.primaryDepsCount ?? declaration.deps.length;

                if (sourcemap) {
                    for (let i = 0; i < primaryChildrenCount; i++) {
                        const child = (children.elements as t.StringLiteral[])[i];

                        Object.assign(declaration.children[i], {
                            end: child.end,
                            start: child.start,
                        });
                    }
                }

                const transformedParams = dependenciesFunction.params as t.Identifier[];

                for (let i = 0; i < primaryParamsCount; i++) {
                    const transformedParameter = transformedParams[i];
                    const transformedName = stripTypeParamPrefix(transformedParameter.name);

                    for (const originalTypeParameter of declaration.params[i].typeParams) {
                        originalTypeParameter.name = transformedName;
                    }
                }

                const transformedDependencies = (dependenciesFunction.body as t.ArrayExpression).elements as t.Expression[];

                for (let i = 0; i < primaryDependenciesCount; i++) {
                    restoreDependency(declaration.deps[i], transformedDependencies[i], renames);
                }

                // Rewrite local `declare module` specifier → placeholder for generateBundle
                if (declaration.decl.type === "TSModuleDeclaration" && declaration.resolvedModuleId) {
                    declaration.decl.id = stringLiteral(CROSS_CHUNK_PLACEHOLDER + declaration.resolvedModuleId);
                }

                // Restore overloaded declarations before the primary declaration
                const overloadDeclarations: t.ProgramStatement[] = [];

                if (declaration.overloads) {
                    for (const overload of declaration.overloads) {
                        if (sourcemap) {
                            walk(overload.decl, {
                                enter(node) {
                                    node.start = undefined as never;
                                    node.end = undefined as never;
                                },
                            });
                        }

                        // Use the transformed binding name from the primary declaration. Only the name: the primary
                        // may be a variable, whose binding carries a type annotation.
                        const overloadId =
                            overload.decl.type === "VariableDeclaration"
                                ? bindingIdentifiers(overload.decl.declarations[0].id)[0]
                                : "id" in overload.decl && overload.decl.id;

                        if (overloadId) {
                            // Only the first name of a dotted id (`namespace A.B`) is the binding.
                            const name = overloadId.type === "TSQualifiedName" ? getIdFromTSEntityName(overloadId) : overloadId;

                            (name as t.Identifier).name = declaration.bindings[0].name;
                        }

                        expandRenamedShorthands(overload.decl);

                        // Patch overload children locations from the merged children array
                        if (sourcemap) {
                            for (const [i, child] of overload.children.entries()) {
                                const mergedChild = (children.elements as t.StringLiteral[])[overload.childrenOffset + i];

                                if (mergedChild) {
                                    Object.assign(child, { end: mergedChild.end, start: mergedChild.start });
                                }
                            }
                        }

                        // Patch overload type params from the merged params array
                        for (const [i, parameter] of overload.params.entries()) {
                            const mergedParameter = transformedParams[overload.paramsOffset + i];

                            if (mergedParameter) {
                                for (const typeParameter of parameter.typeParams) {
                                    typeParameter.name = stripTypeParamPrefix(mergedParameter.name);
                                }
                            }
                        }

                        // Patch overload deps from the merged deps array
                        for (const [i, originalDependency] of overload.deps.entries()) {
                            restoreDependency(originalDependency, transformedDependencies[overload.depsOffset + i], renames);
                        }

                        overloadDeclarations.push(overload.decl);
                    }
                }

                return [inheritNodeComments(node, declaration.decl), ...overloadDeclarations];
            })
            .filter((node) => !!node);

        if (scriptStatements) {
            // Copies, as the output is changed below and may be generated again.
            program.body = scriptStatements.map((statement) => dropDirectives(structuredClone(statement)));

            if (sourcemap) clearPositions(program.body);
        }

        if (program.body.length === 0) {
            return { code: "export { };", map: null };
        }

        // Ensure files with augmentations retain an `export {}` so TypeScript treats them as modules. Without
        // it `declare module '...'` declares a module instead of augmenting one, and `declare global` is an error.
        const hasModuleStatement = program.body.some((node) => isModuleStatement(node));
        const hasAugmentation = program.body.some((node) => node.type === "TSModuleDeclaration" && (node.kind === "global" || is.StringLiteral(node.id)));

        if (!hasModuleStatement && hasAugmentation && !scriptStatements) {
            program.body.push(exportNamedDeclaration([]));
        }

        // recover the JSDoc of re-export statements, which never became declarations
        restoreExportComments(program.body, resolveChunkExportComments(chunk, exportCommentsMap));

        // recover the entry's own file doc comment, but not those of the modules it inlines
        const fileComments = chunk.facadeModuleId && fileCommentsMap.get(chunk.facadeModuleId);

        if (fileComments && program.body.length > 0) {
            program.body[0].comments ||= [];

            const existing = program.body[0].comments;

            program.body[0].comments.unshift(...fileComments.filter((comment) => existing.every((current) => current.value !== comment.value)));
        }

        // recover comments
        const comments = new Set<t.Comment>();
        const commentsValue = new Set<string>(); // deduplicate
        // Referenced global scripts inlined into this chunk, keyed by file so several references dedupe.
        const inlinedScripts = new Map<string, InlinableScript>();

        // Absolute directory the emitted chunk lives in, used to rebase
        // `/// <reference path="..." />` directives (see rebaseReferencePath).
        const outputDirectory = options.dir ?? (options.file ? path.dirname(options.file) : process.cwd());
        const chunkOutputDirectory = path.resolve(outputDirectory, path.dirname(chunk.fileName));

        // A script lands in a chunk the referencing chunks share, or in a file of its own (see `getScriptPlacements`).
        const placements = getScriptPlacements(meta.chunks);

        // The bundler lists no modules for an entry it found nothing to include from.
        for (const id of scriptStatements && entryId !== undefined ? [entryId] : chunk.moduleIds) {
            const preserveComments = commentsMap.get(id);

            if (preserveComments) {
                // `path=` reference directives are relative to the SOURCE module; once hoisted
                // onto the chunk they must be rebased to the chunk's output location, otherwise
                // `path="./foo.d.ts"` points to the wrong place. `types=` directives reference
                // package names and are location-independent, so they pass through untouched.
                const sourceDirectory = path.dirname(id);

                preserveComments.forEach((c) => {
                    const script = referencedScriptMap.get(c);
                    let rebased: t.Comment;

                    if (script) {
                        const placement = placements.get(script.file);

                        if (placement === undefined || (placement.kind === "chunk" && placement.owner === chunk.fileName)) {
                            inlinedScripts.set(script.file, script);

                            return;
                        }

                        if (placement.kind === "file") {
                            // The script has a file of its own; every chunk that needs it references that file.
                            if (!emittedScriptFiles.has(placement.file)) {
                                emittedScriptFiles.add(placement.file);
                                this.emitFile({ fileName: placement.file, source: placement.script.source, type: "asset" });
                            }

                            rebased = referenceOutputFile(c, path.resolve(outputDirectory, placement.file), chunkOutputDirectory);
                        } else {
                            // Another chunk already inlines this script, so reference its copy rather than declare it twice.
                            rebased = referenceOutputFile(c, path.resolve(outputDirectory, placement.owner), chunkOutputDirectory);
                        }
                    } else {
                        rebased = rebaseReferencePath(c, sourceDirectory, chunkOutputDirectory);
                    }

                    const dedupeKey = rebased.type + rebased.value;

                    if (commentsValue.has(dedupeKey)) return;

                    commentsValue.add(dedupeKey);
                    comments.add(rebased);
                });
            }
        }

        // A shared chunk carries a script its own modules never referenced, and the chunks that do reference it point here.
        for (const placement of placements.values()) {
            if (placement.kind === "chunk" && placement.owner === chunk.fileName) {
                inlinedScripts.set(placement.script.file, placement.script);
            }
        }

        if (comments.size > 0) {
            program.body[0].comments ||= [];
            program.body[0].comments.unshift(
                ...Array.from(comments, (c): t.AttachedComment => {
                    return {
                        position: "before",
                        sameLine: false,
                        type: c.type,
                        value: c.value,
                    };
                }),
            );
        }

        for (const id of chunk.moduleIds) {
            for (const { reference, site, used } of moduleExportsMap.get(id)?.aliasUses ?? []) {
                const root = rootIdentifier(reference);

                if (root) setPastAlias(root, !targetServes(used, site.meaning));
            }
        }

        rewriteNamespaceAliases(program);
        appendInlinedScripts(program, [...inlinedScripts.values()], sourcemap);

        const result = generate(program, {
            comments: true,
            ...(sourcemap && {
                sourceMap: { source: code, sourceFileName: chunk.fileName },
            }),
        });

        return {
            code: result.code,
            map: (result.map ?? null) as SourceMapInput | null,
        };
    }

    /** Finds out what aliases of declarations in other files mean, which takes every file to have been transformed. */
    function resolveAliases(): void {
        for (const [id, { namespaces }] of moduleExportsMap) {
            narrowAliasMeanings(namespaces, (target) => resolveLocalMeanings(moduleExportsMap, id, target, new Set()));
        }
    }

    /** Whether an outer binding of the name was only kept in case the alias around the reference lacks its meaning. */
    function isAliasReference({ alias, meaning }: OuterReference, node: t.Node): boolean {
        return alias !== undefined && targetServes(alias, lookupMeaning(node, meaning));
    }

    /** The new names for the chunk bindings that a namespace member or type parameter hides somewhere. */
    function collectCaptureRenames(statements: t.ProgramStatement[]): Map<string, string> {
        const declarations = statements.flatMap((statement) => {
            if (statement.type !== "VariableDeclaration" || !isRuntimeBindingVariableDeclaration(statement)) return [];

            const [declarationId, dependencies] = statement.declarations[0].init.elements;

            return [{ declaration: getDeclaration(declarationId.value), rendered: (dependencies.body as t.ArrayExpression).elements }];
        });
        const isGlobalBlock = (node: t.Declaration): node is t.TSModuleDeclaration => node.type === "TSModuleDeclaration" && node.kind === "global";
        // A member of `declare global` is seen by every such block of the chunk, not only by its own file's.
        const globalMembers = declaredScope(declarations.flatMap(({ declaration: { decl } }) => (isGlobalBlock(decl) ? (decl.body?.body ?? []) : [])));
        const references = declarations.flatMap(({ declaration: { decl, deps }, rendered }) =>
            rendered.flatMap((node, index) => {
                const reference = deps[index] && outerReferences.get(deps[index]);

                if (!reference || !node || isAliasReference(reference, deps[index])) return [];

                return [{ node, reference: isGlobalBlock(decl) ? { ...reference, scopes: [...reference.scopes, globalMembers] } : reference }];
            }),
        );

        return chooseCaptureRenames(references, new Set(statements.flatMap((statement) => declaredNames(statement).map(([name]) => name))));
    }

    /** Puts what the bundler made of a dependency back into the declaration. */
    function restoreDependency(original: Dependency, rendered: t.Expression | null | undefined, renames: Map<string, string>): void {
        const reference = outerReferences.get(original);

        if (!rendered || (reference && isAliasReference(reference, original))) return;

        let dependency = rendered;

        if (dependency.type === "UnaryExpression" && dependency.operator === "void") {
            const undefinedDependency = b.Identifier({ name: "undefined" });

            undefinedDependency.start = dependency.start;
            undefinedDependency.end = dependency.end;
            dependency = undefinedDependency;
        } else if (isInfer(dependency)) {
            dependency.name = "__Infer";
        } else {
            restoreTypeParamName(dependency);
        }

        const isGlobal = restoreGlobalTypeofName(original, dependency);
        const root = !isGlobal && reference ? rootIdentifier(dependency) : undefined;

        if (root) root.name = renames.get(root.name) ?? root.name;

        if (original.replace) {
            original.replace(dependency);
        } else {
            Object.assign(original, dependency);
        }
    }

    function restoreGlobalTypeofName(original: Dependency, transformed: t.Node): boolean {
        const operand = typeofOperands.get(original);

        // Even where the bundler kept the name: the capture renames come after this, and must leave a global alone.
        if (!operand || transformed.type !== "Identifier") return false;

        const imported = moduleExportsMap.get(operand.moduleId)?.imports.get(operand.name);
        const meanings = imported?.source ? resolveExportMeanings(moduleExportsMap, imported.source, [imported.imported], new Set()) : undefined;
        const isGlobal = meanings !== undefined && !meanings.has("value");

        if (isGlobal) transformed.name = operand.name;

        return isGlobal;
    }

    function getIdentifierIndex(identifierMap: Record<string, number>, name: string) {
        const index = identifierMap[name] ?? 0;

        identifierMap[name] = index + 1;

        return index;
    }

    function registerDeclaration(info: DeclarationInfo) {
        const declarationId = declarationIndex++;

        declarationMap.set(declarationId, info);

        return declarationId;
    }

    function getDeclaration(declarationId: number) {
        return declarationMap.get(declarationId)!;
    }

    /**
     * Collects all TSTypeParameter nodes from the given node and groups them by
     * their name. One name can associate with one or more type parameters. These
     * names will be used as the parameter name in the generated JavaScript
     * dependency function.
     *
     * The collected nodes are the type parameters' *name* Identifiers, which are
     * mutated in place in renderChunk so the renamed binding keeps its span.
     */
    function collectParams(node: t.Node): TypeParams {
        const typeParams: t.Identifier[] = [];

        walk(node, {
            leave(node) {
                typeParams.push(...(typeParametersOf(node) ?? []).map(({ name }) => name));
            },
        });

        const parameterMap = new Map<string, t.Identifier[]>();

        for (const typeParameter of typeParams) {
            const { name } = typeParameter;
            const group = parameterMap.get(name);

            if (group) {
                group.push(typeParameter);
            } else {
                parameterMap.set(name, [typeParameter]);
            }
        }

        return Array.from(parameterMap, ([name, typeParams]) => {
            return {
                name,
                typeParams,
            };
        });
    }

    async function collectDependencies(
        context: TransformPluginContext,
        node: t.Node,
        importer: string,
        namespaceStatements: NamespaceMap,
        children: Set<t.Node>,
        identifierMap: Record<string, number>,
        // Module-scoped cache (keyed by import specifier, shared across all declarations of the
        // same module/importer) so `context.resolve` for `import("x").T` runs once per specifier.
        preserveImportTypeCache: Map<string, boolean>,
        { aliasUses, declared, importedNames, namespaces }: ModuleExports,
    ): Promise<Dependency[]> {
        const dependencies = new Set<Dependency>();
        const seen = new Set<t.Node>();

        // yuku's `walk` is synchronous, so every `import("x")` specifier is collected in a
        // first pass, resolved in parallel into `preserveImportTypeCache`, and only then read
        // back — synchronously — by the dependency-collecting walk below.
        const importSources = new Set<string>();

        walk(node, {
            TSImportType(node) {
                if (!preserveImportTypeCache.has(node.source.value)) {
                    importSources.add(node.source.value);
                }
            },
        });

        if (importSources.size > 0) {
            await Promise.all(
                Array.from(importSources, async (source) => {
                    const resolved = await context.resolve(source, importer);

                    preserveImportTypeCache.set(source, !resolved || Boolean(resolved.external));
                }),
            );
        }

        const scopes = createScopeTracker(namespaces);

        walk(node, {
            enter(node, context) {
                scopes.enter(node, context.parent);
            },
            leave(node, context) {
                const { parent } = context;

                if (node.type === "ExportNamedDeclaration") {
                    for (const specifier of node.specifiers) {
                        if (specifier.type !== "ExportSpecifier") continue;

                        // Renaming the local reference must not rename the export, and the two can be one node.
                        if (specifier.exported === specifier.local) specifier.exported = { ...specifier.local };

                        addReference(specifier.local, "any");
                    }
                } else if (node.type === "TSInterfaceDeclaration" && node.extends) {
                    for (const heritage of node.extends || []) {
                        addReference(heritage.expression, "type");
                    }
                } else if (node.type === "ClassDeclaration") {
                    if (node.superClass) addReference(node.superClass, "value");

                    if (node.implements) {
                        for (const implement of node.implements) {
                            addReference(implement.expression, "type");
                        }
                    }
                } else if (
                    is.oneOf(node, [
                        "Property",
                        "PropertyDefinition",
                        "TSAbstractPropertyDefinition",
                        "MethodDefinition",
                        "TSAbstractMethodDefinition",
                        "TSPropertySignature",
                        "TSMethodSignature",
                    ])
                ) {
                    if (node.computed && isReferenceId(node.key)) {
                        addReference(node.key, "value");
                    }

                    // In a binding pattern the value is the name being declared, not a reference.
                    if ("value" in node && parent?.type !== "ObjectPattern" && isReferenceId(node.value)) {
                        addReference(node.value, "value");
                    }
                } else if (node.type === "VariableDeclarator" || node.type === "TSEnumMember") {
                    // An ambient initializer can combine enum members and constants, such as `Color.Red | Flag`.
                    const initializer = node.type === "VariableDeclarator" ? node.init : node.initializer;

                    if (initializer) {
                        walk(initializer, {
                            Identifier(reference) {
                                addReference(reference, "value");
                            },
                            MemberExpression(reference, memberContext) {
                                addReference(reference, "value");
                                memberContext.skip();
                            },
                        });
                    }
                } else {
                    switch (node.type) {
                        case "TSImportEqualsDeclaration": {
                            // `import x = a.b` inside a namespace; the top-level ones became type aliases.
                            if (node.moduleReference.type === "TSExternalModuleReference") break;

                            const reference = TSEntityNameToRuntime(node.moduleReference);

                            addReference(reference, "any");

                            break;
                        }
                        case "TSImportType": {
                            seen.add(node);

                            const { qualifier, source } = node;
                            const dependency = importNamespace(node, qualifier, source, namespaceStatements, identifierMap, preserveImportTypeCache);

                            if (dependency) addDependency(dependency, "any");

                            break;
                        }
                        case "TSTypeQuery": {
                            if (seen.has(node.exprName) || node.exprName.type === "TSImportType") break;

                            const operand = TSEntityNameToRuntime(node.exprName);

                            if (operand.type === "Identifier" && !scopes.declares(operand.name, "value")) {
                                typeofOperands.set(operand, { moduleId: importer, name: operand.name });
                            }

                            addReference(operand, "value");

                            break;
                        }
                        case "TSTypeReference": {
                            const reference = TSEntityNameToRuntime(node.typeName);

                            // Only a bare identifier reference can name a type parameter; as the left
                            // of a qualified name, a `typeof` operand or an import type it resolves
                            // in the namespace/value meaning instead.
                            if (reference.type === "Identifier" && scopes.isTypeParameter(reference.name)) {
                                reference.name = `${TYPE_PARAM_PREFIX}${reference.name}`;
                            }

                            addReference(reference, "type");

                            break;
                        }
                    }
                }

                if (parent && !dependencies.has(node as Dependency) && isChildSymbol(node, parent)) {
                    children.add(node);
                }

                // Last, as the node's own references are looked up in what it binds.
                scopes.leave(node);
            },
        });

        return [...dependencies];

        // Adds a reference to an outer binding. Called directly for one that means the outer module whatever is
        // declared around it, such as an import type.
        function addDependency(node: Dependency, meaning: Meaning | "any", alias?: Alias) {
            if (isThisExpression(node)) return;

            // A type parameter reference stays inside its declaration, so nothing outside can hide it.
            if (!rootIdentifier(node)?.name.startsWith(TYPE_PARAM_PREFIX)) outerReferences.set(node, { alias, meaning, scopes: scopes.around() });

            dependencies.add(node);
        }

        function addReference(node: Dependency, meaning: Meaning | "any") {
            if (isThisExpression(node)) return;

            const root = rootIdentifier(node);
            const wanted = lookupMeaning(node, meaning);

            if (!root || !scopes.declares(root.name, wanted)) {
                addDependency(node, meaning);

                return;
            }

            const used = scopes.aliasFor(root.name, wanted);
            const alias = used && outwardAlias(used, namespaces);

            if (!alias) return;

            // What can hide the target written here is whatever can hide this name: a namespace, for `alias.member`.
            aliasUses.push({ alias, reference: node, site: { meaning: wanted, scopes: scopes.around() }, used });

            // An alias of another file's declaration may turn out to lack this meaning. Then the reference is to the
            // file's own binding of that name, which has to be kept for it (see `resolveAliases`). For an external
            // module that never turns out, and keeping the binding leaves either reading of the name possible.
            const isUndecided = wanted !== "any" && !used.meanings && !scopes.declaresMember(root.name, wanted);

            if (isUndecided && (declared.get(root.name)?.has(wanted) ?? importedNames.has(root.name))) addDependency(node, meaning, used);
        }
    }

    function importNamespace(
        node: t.TSImportType,
        imported: t.TSImportTypeQualifier | null | undefined,
        source: t.StringLiteral,
        namespaceStatements: NamespaceMap,
        identifierMap: Record<string, number>,
        preserveCache: Map<string, boolean>,
    ): Dependency | undefined {
        // Inline `import("pkg").Type` references to external (or unresolvable)
        // modules must be preserved as-is. Converting them into a hoisted
        // `import * as _ from "pkg"` namespace would inline the external types and
        // break declarations that intentionally reference an external package.
        const isPreserve = preserveCache.get(source.value) ?? true;

        if (isPreserve) {
            return undefined;
        }

        const sourceText = source.value.replaceAll(/\W/g, "_");
        const localName = `_$${isIdentifierName(source.value) ? source.value : `${sourceText}${getIdentifierIndex(identifierMap, sourceText)}`}`;
        let local: t.Identifier | t.TSQualifiedName = b.Identifier({ name: localName });

        if (namespaceStatements.has(source.value)) {
            local = namespaceStatements.get(source.value)!.local;
        } else {
            // prepend: import * as ${local} from ${source}
            namespaceStatements.set(source.value, {
                local,
                stmt: b.ImportDeclaration({
                    attributes: [],
                    phase: null,
                    source,
                    specifiers: [b.ImportNamespaceSpecifier({ local })],
                }),
            });
        }

        if (imported) {
            const importedLeft = getIdFromTSEntityName(imported);

            if (importedLeft.type === "ThisExpression") {
                throw new Error("Cannot import `this` from module.");
            }

            overwriteNode(importedLeft, b.TSQualifiedName({ left: local, right: { ...importedLeft } }));
            local = imported;
        }

        let replacement: t.Node = node;

        if (node.typeArguments) {
            overwriteNode(node, b.TSTypeReference({ typeArguments: node.typeArguments, typeName: local }));
            replacement = local;
        } else {
            overwriteNode(node, local);
        }

        const dependency: Dependency = {
            ...TSEntityNameToRuntime(local),
            replace(newNode) {
                overwriteNode(replacement, newNode);
            },
        };

        return dependency;
    }
};

function isChildSymbol(node: t.Node, parent: t.Node): boolean {
    if (node.type === "Identifier") return true;

    if (is.oneOf(parent, ["TSPropertySignature", "TSMethodSignature"]) && parent.key === node) return true;

    return false;
}

// Directives that are hoisted to the top of the chunk. The attribute may follow others, such as `preserve`.
const REFERENCE_RE = /^\/\s*<reference\s(?:[^>]*\s)?(?:path|types|lib)\s*=/;

const collectReferenceDirectives = (comment: t.Comment[], negative = false) => comment.filter((c) => REFERENCE_RE.test(c.value) !== negative);

// `//# sourceMappingURL=` / `//# sourceURL=` pragmas attached to a source node must not be
// carried over onto the rendered chunk — rollup emits its own pragma for the output map.
const SOURCE_MAP_PRAGMA_RE = /^#\s*source(?:Mapping)?URL=/;

const isSourceMapPragma = (comment: { value: string }): boolean => SOURCE_MAP_PRAGMA_RE.test(comment.value);

// Directory of the output that holds the scripts no chunk could take. The name starts with an underscore so it reads as
// generated, and is stable per build.
const SCRIPT_FILE_DIRECTORY = "_dts-scripts";

// The `.d.ts` extension of a referenced script, and anything that is not safe in a file name.
const RE_SCRIPT_EXTENSION = /\.d\.[cm]?ts$/u;
const RE_UNSAFE_FILE_NAME = /[^\w.-]+/gu;

/**
 * The file a referenced global script is written to when no chunk can carry it. Built from the script's path, so it is
 * stable across builds, and hashed, so two scripts with the same basename in different directories stay apart.
 */
const scriptOutputFileName = (scriptFile: string): string => {
    const basename = path.basename(scriptFile).replace(RE_SCRIPT_EXTENSION, "").replaceAll(RE_UNSAFE_FILE_NAME, "-");
    const hash = createHash("sha256").update(scriptFile).digest("hex").slice(0, 8);

    return path.posix.join(SCRIPT_FILE_DIRECTORY, `${basename}-${hash}.d.ts`);
};

// Rebase a `/// <reference path="./foo.d.ts" />` directive so its relative path — originally
// correct relative to `sourceDirectory` — is correct relative to `chunkOutputDirectory` where
// the comment is being hoisted. `types=` directives reference package names (not file paths)
// and are returned untouched. Absolute paths are also left as-is.
// A directive that references another output file, with the path relative to the chunk's own directory.
const referenceOutputFile = (comment: t.Comment, targetFile: string, chunkOutputDirectory: string): t.Comment => {
    let relative = path.relative(chunkOutputDirectory, targetFile).replaceAll("\\", "/");

    if (!relative.startsWith(".")) {
        relative = `./${relative}`;
    }

    return { ...comment, value: `/ <reference path="${relative}" />` };
};

const rebaseReferencePath = (comment: t.Comment, sourceDirectory: string, chunkOutputDirectory: string): t.Comment => {
    const match = REFERENCE_PATH_RE.exec(comment.value);

    if (!match) {
        return comment;
    }

    const [, prefix, quote, referencePath] = match;

    if (path.isAbsolute(referencePath)) {
        return comment;
    }

    const absoluteTarget = path.resolve(sourceDirectory, referencePath);
    let rebased = path.relative(chunkOutputDirectory, absoluteTarget).replaceAll("\\", "/");

    if (!rebased.startsWith(".")) {
        rebased = `./${rebased}`;
    }

    if (rebased === referencePath) {
        return comment;
    }

    // Return a fresh comment node so we don't mutate the cached entry shared across renders.
    return { ...comment, value: comment.value.replace(REFERENCE_PATH_RE, `${prefix}${quote}${rebased}${quote}`) };
};

// #region Re-export JSDoc

/**
 * Leading JSDoc recovered for a single exported name, keyed by that name.
 */
type ExportComments = Map<string /* exported name */, t.AttachedComment[]>;

const isDocumentationComment = (comment: t.AttachedComment): boolean =>
    comment.position === "before"
    && comment.type === "Block"
    && comment.value.startsWith("*")
    && !REFERENCE_RE.test(comment.value)
    && !isSourceMapPragma(comment);

/**
 * The JSDoc block TypeScript associates with a node is the *nearest* preceding one — an
 * earlier license banner or `@packageDocumentation` block does not document the statement
 * that happens to follow it. Mirror that rule so only the doc comment a user actually wrote
 * for the export is carried over.
 */
const nearestDocumentationComment = (comments: t.AttachedComment[] | undefined): t.AttachedComment | undefined =>
    comments?.findLast((comment) => isDocumentationComment(comment));

/**
 * Collect the leading JSDoc of specifier-based export statements (`export { x } from "…"`,
 * `export type { T } from "…"`, `export { x }`, `export * as ns from "…"`) keyed by the
 * name each comment documents.
 *
 * These statements are the only ones the transform pass hands to rollup verbatim: they are
 * never rewritten into the sentinel `var [x] = [...]` form, so — unlike declarations, whose
 * nodes are stashed in `declarationMap` and reprinted with `comments: true` in `renderChunk`
 * — their comments would be lost to the `comments: false` print at the end of `transform`.
 * `renderChunk` re-attaches them by name (see `restoreExportComments`).
 */
const collectExportComments = (nodes: t.ProgramStatement[]): ExportComments => {
    const result: ExportComments = new Map();

    const add = (name: string | undefined | null, comment: t.AttachedComment | undefined) => {
        if (!name || !comment) {
            return;
        }

        const existing = result.get(name);

        if (existing) {
            if (existing.every((previous) => previous.value !== comment.value)) {
                existing.push(comment);
            }

            return;
        }

        result.set(name, [comment]);
    };

    for (const node of nodes) {
        // `export * as ns from "…"` documents exactly one name; `export * from "…"` documents
        // none, so there is nothing a comment could be re-attached to.
        if (node.type === "ExportAllDeclaration") {
            add(node.exported && nameOf(node.exported), nearestDocumentationComment(node.comments));

            continue;
        }

        if (node.type !== "ExportNamedDeclaration" || node.declaration) {
            continue;
        }

        const statementComment = nearestDocumentationComment(node.comments);

        for (const specifier of node.specifiers) {
            if (specifier.type !== "ExportSpecifier") {
                continue;
            }

            const name = nameOf(specifier.exported);

            add(name, statementComment);
            add(name, nearestDocumentationComment(specifier.comments));
        }
    }

    return result;
};

const sameComments = (a: t.AttachedComment[], b: t.AttachedComment[]): boolean =>
    a.length === b.length && a.every((comment, index) => comment.value === b[index].value);

/**
 * Merge the per-module maps of every module in `chunk` into one lookup keyed by exported name.
 *
 * The rendered chunk gives us no export → module attribution, so the exported name is the only
 * handle left after rollup has merged, inlined and renamed the original statements. The facade
 * (entry) module owns the chunk's public surface, so its annotations win outright; a name that
 * two non-facade modules document differently is ambiguous and mapped to `undefined` so that
 * `restoreExportComments` leaves it alone rather than guessing.
 */
const resolveChunkExportComments = (chunk: RenderedChunk, exportCommentsMap: Map<string, ExportComments>): Map<string, t.AttachedComment[] | undefined> => {
    const resolved = new Map<string, t.AttachedComment[] | undefined>();
    const { facadeModuleId } = chunk;
    const moduleIds =
        facadeModuleId && chunk.moduleIds.includes(facadeModuleId)
            ? [facadeModuleId, ...chunk.moduleIds.filter((moduleId) => moduleId !== facadeModuleId)]
            : chunk.moduleIds;
    const fromFacade = new Set<string>();

    for (const moduleId of moduleIds) {
        const moduleComments = exportCommentsMap.get(moduleId);

        if (!moduleComments) {
            continue;
        }

        for (const [name, comments] of moduleComments) {
            if (fromFacade.has(name)) {
                continue;
            }

            if (moduleId === facadeModuleId) {
                fromFacade.add(name);
                resolved.set(name, comments);

                continue;
            }

            const existing = resolved.get(name);

            if (!resolved.has(name)) {
                resolved.set(name, comments);
            } else if (!existing || !sameComments(existing, comments)) {
                resolved.set(name, undefined);
            }
        }
    }

    return resolved;
};

/**
 * Re-attach the JSDoc collected by {@link collectExportComments} to the rendered chunk.
 *
 * Comments always land on the *specifier*, never on the statement, even when the original
 * statement had a single member: TypeScript only honours JSDoc written inside the braces of an
 * `export { … } from "…"` — a leading block on the statement itself is ignored — and rollup is
 * free to merge same-source re-exports into one statement, which would smear a statement-level
 * comment across unrelated members.
 */
const restoreExportComments = (nodes: t.ProgramStatement[], commentsByName: Map<string, t.AttachedComment[] | undefined>): void => {
    if (commentsByName.size === 0) {
        return;
    }

    const attach = (target: { comments?: t.AttachedComment[] }, name: string | undefined | null) => {
        if (!name) {
            return;
        }

        const comments = commentsByName.get(name);

        if (!comments) {
            return;
        }

        // A comment the chunk already carries came through rollup untouched and wins.
        if (target.comments?.some((comment) => isDocumentationComment(comment))) {
            return;
        }

        target.comments = [...comments, ...(target.comments ?? [])];
    };

    for (const node of nodes) {
        if (node.type === "ExportAllDeclaration") {
            attach(node, node.exported && nameOf(node.exported));

            continue;
        }

        if (node.type !== "ExportNamedDeclaration" || node.declaration) {
            continue;
        }

        for (const specifier of node.specifiers) {
            if (specifier.type === "ExportSpecifier") {
                attach(specifier, nameOf(specifier.exported));
            }
        }
    }
};

// #endregion

// CommonJS declaration syntax (`export = X`, `import X = require("y")`) cannot be
// represented in a bundled ESM `.d.ts`. Used to emit a one-time warning per input.
const isCjsDtsInputSyntax = (node: t.ProgramStatement): boolean =>
    node.type === "TSExportAssignment" || (node.type === "TSImportEqualsDeclaration" && node.moduleReference.type === "TSExternalModuleReference");

// #region Export metadata

const collectTypeOnlyLocals = (node: t.ProgramStatement, typeOnlyLocals: Set<string>): void => {
    if (node.type !== "ImportDeclaration") {
        return;
    }

    for (const specifier of node.specifiers) {
        if (node.importKind === "type" || ("importKind" in specifier && specifier.importKind === "type")) {
            typeOnlyLocals.add(specifier.local.name);
        }
    }
};

/** A shorthand property (`{ c }`) whose binding was renamed has to spell out the property name again (`{ c: c$1 }`). */
const expandRenamedShorthands = (declaration: t.Declaration): void => {
    if (declaration.type !== "VariableDeclaration") {
        return;
    }

    for (const { id } of declaration.declarations) {
        walk(id, {
            Property(node) {
                if (node.shorthand && node.key.type === "Identifier" && node.value.type === "Identifier" && node.key.name !== node.value.name) {
                    node.shorthand = false;
                }
            },
        });
    }
};

const isTypeOnlyExport = (node: t.ExportNamedDeclaration, specifier: t.ExportSpecifier): boolean =>
    node.exportKind === "type" || specifier.exportKind === "type";

const RE_EXPORT_ASSIGNMENT = /^[\t ]*export[\t ]*=/m;

/** Whether a local module that `source` points at is written with `export =`. */
const usesExportAssignment = async (context: TransformPluginContext, source: t.StringLiteral, importer: string): Promise<boolean> => {
    const target = await resolveExportSource(context, source, importer);

    if (!target) return false;

    try {
        return RE_EXPORT_ASSIGNMENT.test(await readFile(target, "utf8"));
    } catch {
        return false;
    }
};

const resolveExportSource = async (
    context: TransformPluginContext,
    source: t.StringLiteral | null | undefined,
    importer: string,
): Promise<string | undefined> => {
    if (!source) {
        return undefined;
    }

    const resolved = await context.resolve(source.value, importer);

    if (!resolved || resolved.external) {
        return undefined;
    }

    return resolved.id;
};

const collectExportInfo = async (context: TransformPluginContext, node: t.ProgramStatement, id: string, info: ModuleExports): Promise<void> => {
    if (node.type === "ExportNamedDeclaration") {
        if (node.declaration) {
            for (const [name] of declaredNames(node)) {
                info.exports.set(name, false);
            }

            return;
        }

        const source = await resolveExportSource(context, node.source, id);

        for (const specifier of node.specifiers) {
            const isTypeOnly = isTypeOnlyExport(node, specifier);
            const exported = nameOf(specifier.exported);
            const local = nameOf(specifier.local);

            if (source) {
                info.reExports.push({ exported, local, source, typeOnly: isTypeOnly });
            } else {
                info.exports.set(exported, isTypeOnly || info.typeOnlyLocals.has(local));
            }
        }

        return;
    }

    if (node.type === "ExportDefaultDeclaration") {
        // `export default X` of a type-only import exports the type only, like `export { X }` does.
        info.exports.set("default", node.declaration.type === "Identifier" && info.typeOnlyLocals.has(node.declaration.name));

        return;
    }

    if (node.type === "ExportAllDeclaration") {
        // `export * as ns from "..."` is a named export of the namespace object, not a
        // star re-export (babel modelled this as an ExportNamespaceSpecifier instead).
        if (node.exported) {
            const source = await resolveExportSource(context, node.source, id);

            info.exports.set(nameOf(node.exported), node.exportKind === "type");

            if (source) info.namespaceExports.set(nameOf(node.exported), source);

            return;
        }

        info.exportAlls.push({
            rawSource: node.source.value,
            source: await resolveExportSource(context, node.source, id),
            typeOnly: node.exportKind === "type",
        });
    }
};

/** What `export default x` or `export = x` exports. */
const defaultExportOf = (node: t.Node): t.Node | undefined => {
    if (node.type === "ExportDefaultDeclaration") return node.declaration;

    return node.type === "TSExportAssignment" ? node.expression : undefined;
};

/** Records what the top level binds: declarations with their meaning, imports, and local exports. */
const collectBindings = async (
    context: TransformPluginContext,
    node: t.ProgramStatement,
    id: string,
    info: ModuleExports,
    lookedUpNames: Set<string>,
): Promise<void> => {
    if (node.type === "ImportDeclaration") {
        for (const { local } of node.specifiers) info.importedNames.add(local.name);

        // Only some imports are ever looked up again, so only those pay for a resolve.
        if (node.specifiers.every((specifier) => !lookedUpNames.has(specifier.local.name))) return;

        const source = await resolveExportSource(context, node.source, id);

        for (const specifier of node.specifiers) {
            if (specifier.type === "ImportSpecifier") {
                info.imports.set(specifier.local.name, { imported: nameOf(specifier.imported), source });
            } else if (specifier.type === "ImportDefaultSpecifier") {
                info.imports.set(specifier.local.name, { imported: "default", source });
            } else {
                info.imports.set(specifier.local.name, { imported: "*", source });
            }
        }

        return;
    }

    const importEquals = unwrapExport(node);

    if (importEquals.type === "TSImportEqualsDeclaration" && importEquals.moduleReference.type === "TSExternalModuleReference") {
        const { name } = importEquals.id;
        const { expression } = importEquals.moduleReference;

        info.importedNames.add(name);

        if (node.type === "ExportNamedDeclaration") info.exportLocals.set(name, name);
        else if (!lookedUpNames.has(name)) return;

        info.imports.set(name, {
            imported: (await usesExportAssignment(context, expression, id)) ? "default" : "*",
            source: await resolveExportSource(context, expression, id),
        });

        return;
    }

    const defaultExport = defaultExportOf(node);

    if (defaultExport?.type === "Identifier") {
        info.exportLocals.set("default", defaultExport.name);

        return;
    }

    const declaration = node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration" ? node.declaration : node;

    if (declaration) {
        for (const [name, meanings] of declaredNames(declaration)) {
            info.declared.set(name, new Set([...(info.declared.get(name) ?? []), ...meanings]));

            if (node.type === "ExportNamedDeclaration") info.exportLocals.set(name, name);
            else if (node.type === "ExportDefaultDeclaration") info.exportLocals.set("default", name);
        }

        return;
    }

    if (node.type === "ExportNamedDeclaration" && !node.source) {
        for (const specifier of node.specifiers) {
            info.exportLocals.set(nameOf(specifier.exported), nameOf(specifier.local));
        }
    }
};

const MODULE_MEANINGS: Meaning[] = ["namespace", "value"];

/**
 * What a name of a module means at its top level, or a member of it (`["Name", "member"]`). `undefined` when it cannot
 * be told (external module, cycle), which callers must treat as "possibly anything".
 */
const resolveLocalMeanings = (
    moduleExportsMap: Map<string, ModuleExports>,
    moduleId: string,
    path: string[],
    visited: Set<string>,
): Set<Meaning> | undefined => {
    const info = moduleExportsMap.get(moduleId);
    const [name, ...rest] = path;
    const declared = info?.declared.get(name);

    if (!info || declared) return rest.length === 0 ? declared : info && memberMeanings(info.namespaces, path);

    const imported = info.imports.get(name);

    if (!imported?.source) return undefined;

    if (imported.imported !== "*") return resolveExportMeanings(moduleExportsMap, imported.source, [imported.imported, ...rest], visited);

    return rest.length === 0 ? new Set(MODULE_MEANINGS) : resolveExportMeanings(moduleExportsMap, imported.source, rest, visited);
};

/** What an export of a module means, or a member of it, followed through local bindings, imports and re-exports. */
const resolveExportMeanings = (
    moduleExportsMap: Map<string, ModuleExports>,
    moduleId: string,
    path: string[],
    visited: Set<string>,
): Set<Meaning> | undefined => {
    const key = `${moduleId}\0${path.join(".")}`;
    const info = moduleExportsMap.get(moduleId);
    const [name, ...rest] = path;

    if (!info || visited.has(key)) return undefined;

    visited.add(key);

    const local = info.exportLocals.get(name);

    if (local) return resolveLocalMeanings(moduleExportsMap, moduleId, [local, ...rest], visited);

    const namespaceExport = info.namespaceExports.get(name);

    if (namespaceExport) return rest.length === 0 ? new Set(MODULE_MEANINGS) : resolveExportMeanings(moduleExportsMap, namespaceExport, rest, visited);

    const reExport = info.reExports.find((candidate) => candidate.exported === name && candidate.source);

    if (reExport?.source) return resolveExportMeanings(moduleExportsMap, reExport.source, [reExport.local, ...rest], visited);

    if (name !== "default") {
        for (const exportAll of info.exportAlls) {
            const meanings = exportAll.source ? resolveExportMeanings(moduleExportsMap, exportAll.source, path, visited) : undefined;

            if (meanings) return meanings;
        }
    }

    return undefined;
};

/** Whether a file has `import("x")` types of files that are bundled with it. */
const importsLocalTypes = async (context: TransformPluginContext, program: t.Program, importer: string): Promise<boolean> => {
    const sources = new Set<t.StringLiteral>();

    walk(program, {
        TSImportType({ source }) {
            sources.add(source);
        },
    });

    const targets = await Promise.all(Array.from(sources, async (source) => resolveExportSource(context, source, importer)));

    return targets.some((target) => target !== undefined);
};

/** Names whose meaning may be asked for: bare `typeof X` operands, targets of namespace aliases, and exported locals. */
const collectLookedUpNames = (program: t.Program): Set<string> => {
    const names = new Set<string>();

    for (const statement of program.body) {
        const defaultExport = defaultExportOf(statement);

        if (defaultExport?.type === "Identifier") names.add(defaultExport.name);
    }

    walk(program, {
        ExportNamedDeclaration({ source, specifiers }) {
            if (source) return;

            for (const { local } of specifiers) names.add(nameOf(local));
        },
        TSImportEqualsDeclaration({ moduleReference }) {
            if (moduleReference.type === "TSExternalModuleReference") return;

            const root = getIdFromTSEntityName(moduleReference);

            if (root.type === "Identifier") names.add(root.name);
        },
        TSTypeQuery(node) {
            if (node.exprName.type === "Identifier") names.add(node.exprName.name);
        },
    });

    return names;
};

const collectModuleExports = async (
    context: TransformPluginContext,
    nodes: t.ProgramStatement[],
    id: string,
    lookedUpNames: Set<string>,
    fileFacts: Pick<ModuleExports, "bareImports" | "scriptDeclarations" | "scriptStatements">,
): Promise<ModuleExports> => {
    const info: ModuleExports = {
        ...fileFacts,
        aliasUses: [],
        declared: new Map(),
        exportAlls: [],
        exportLocals: new Map(),
        exports: new Map(),
        importedNames: new Set(),
        imports: new Map(),
        namespaceExports: new Map(),
        namespaces: collectNamespaceScopes([]),
        reExports: [],
        typeOnlyLocals: new Set(),
    };

    for (const node of nodes) {
        collectTypeOnlyLocals(node, info.typeOnlyLocals);
        await collectBindings(context, node, id, info, lookedUpNames);
    }

    for (const node of nodes) {
        await collectExportInfo(context, node, id, info);
    }

    return info;
};

// Merge a name's type-only flag into an exports map. A value export (`false`)
// always wins over a type-only one. Returns `true` when the map changed, so the
// fixpoint loop in `resolveAllModuleExports` knows whether to iterate again.
const setExportTypeOnly = (target: Map<string, boolean>, name: string, typeOnly: boolean): boolean => {
    const current = target.get(name);

    if (current === false || current === typeOnly) {
        return false;
    }

    if (current === undefined || !typeOnly) {
        target.set(name, typeOnly);

        return true;
    }

    return false;
};

const exportsEqual = (a: Map<string, boolean>, b: Map<string, boolean>): boolean => {
    if (a.size !== b.size) {
        return false;
    }

    for (const [key, value] of a) {
        if (b.get(key) !== value) {
            return false;
        }
    }

    return true;
};

// Propagate type-only-ness across re-exports (`export { X } from`) and
// `export *` chains until a fixpoint is reached, so a name that is type-only at
// its origin stays type-only through every barrel that re-exports it.
//
// Each pass recomputes a module's exports from scratch (its genuine direct
// exports plus the *current* propagated values of its sources) rather than
// mutating an accumulator in place. The in-place approach was order-dependent:
// a re-export whose source had not been resolved yet would be seeded as a value
// export and then locked there, because `setExportTypeOnly` never upgrades
// `false → true`. Recomputing lets the value settle correctly regardless of the
// order modules are visited, while still letting a genuine value export win.
const resolveAllModuleExports = (moduleExportsMap: Map<string, ModuleExports>): Map<string, Map<string, boolean>> => {
    const exportsByModule = new Map<string, Map<string, boolean>>();

    for (const [id, info] of moduleExportsMap) {
        exportsByModule.set(id, new Map(info.exports));
    }

    let isChanged = true;

    while (isChanged) {
        isChanged = false;

        for (const [id, info] of moduleExportsMap) {
            // Start from the module's genuine direct exports each pass so a
            // re-export's flag can be revised upward as its source resolves.
            const next = new Map(info.exports);

            for (const reExport of info.reExports) {
                const sourceExports = reExport.source ? exportsByModule.get(reExport.source) : undefined;
                const isSourceTypeOnly = sourceExports?.get(reExport.local) ?? false;

                setExportTypeOnly(next, reExport.exported, reExport.typeOnly || isSourceTypeOnly);
            }

            for (const exportAll of info.exportAlls) {
                if (!exportAll.source) {
                    continue;
                }

                const sourceExports = exportsByModule.get(exportAll.source);

                if (!sourceExports) {
                    continue;
                }

                for (const [name, typeOnly] of sourceExports) {
                    if (name === "default") {
                        continue;
                    }

                    setExportTypeOnly(next, name, exportAll.typeOnly || typeOnly);
                }
            }

            if (!exportsEqual(exportsByModule.get(id)!, next)) {
                exportsByModule.set(id, next);
                isChanged = true;
            }
        }
    }

    return exportsByModule;
};

/**
 * The external modules a chunk star-exports for their types only: every `export * from` path leading to them,
 * through any number of local modules, has a `type` somewhere on it.
 */
const collectTypeOnlyExportAllSources = (roots: string[], moduleExportsMap: Map<string, ModuleExports>): Set<string> => {
    const typeOnlyBySource = new Map<string, boolean>();
    const visited = new Set<string>();

    const visit = (moduleId: string, isTypeOnlyPath: boolean): void => {
        const key = `${String(isTypeOnlyPath)}\0${moduleId}`;

        if (visited.has(key)) return;

        visited.add(key);

        for (const { rawSource, source, typeOnly } of moduleExportsMap.get(moduleId)?.exportAlls ?? []) {
            if (source) {
                visit(source, isTypeOnlyPath || typeOnly);
            } else {
                typeOnlyBySource.set(rawSource, (typeOnlyBySource.get(rawSource) ?? true) && (isTypeOnlyPath || typeOnly));
            }
        }
    };

    for (const root of roots) visit(root, false);

    return new Set([...typeOnlyBySource].flatMap(([source, typeOnly]) => (typeOnly ? [source] : [])));
};

const collectChunkExportInfo = (
    chunk: RenderedChunk,
    moduleExportsMap: Map<string, ModuleExports>,
    exportsByModule: Map<string, Map<string, boolean>>,
): ChunkExportInfo => {
    const facade = chunk.facadeModuleId && moduleExportsMap.has(chunk.facadeModuleId) ? chunk.facadeModuleId : undefined;
    const typeOnlyExportAllSources = collectTypeOnlyExportAllSources(facade ? [facade] : chunk.moduleIds, moduleExportsMap);
    // A chunk without a facade is internal: the bundler picks the names it exports, and a short alias of a value
    // can equal the name of a type. The chunks that import from it mark their own exports.
    const facadeExports = (facade ? exportsByModule.get(facade) : undefined) ?? new Map<string, boolean>();
    const typeOnlyNames = new Set([...facadeExports].flatMap(([name, typeOnly]) => (typeOnly ? [name] : [])));

    return { typeOnlyExportAllSources, typeOnlyNames };
};

// Collapse `export { type A, type B }` into `export type { A, B }` when every
// specifier is type-only — the canonical form TypeScript emits.
const normalizeTypeOnlyExport = (node: t.ExportNamedDeclaration): void => {
    if (node.declaration || node.specifiers.length === 0) {
        return;
    }

    for (const specifier of node.specifiers) {
        if (specifier.type !== "ExportSpecifier" || specifier.exportKind !== "type") {
            return;
        }
    }

    node.exportKind = "type";

    for (const specifier of node.specifiers) {
        if (specifier.type === "ExportSpecifier") {
            specifier.exportKind = "value";
        }
    }
};

// #endregion

// #region Runtime binding variable

/**
 * A variable declaration that declares a runtime binding variable. It represents a declaration like:
 *
 * ```js
 * var binding = [declarationId, (param, ...) => [dep, ...], [children], sideEffect()]
 * ```
 *
 * For an more concrete example, the following TypeScript declaration:
 *
 * ```ts
 * interface Bar extends Foo { bar: number }
 * ```
 *
 * Will be transformed to the following JavaScript code:
 *
 * ```js
 * const Bar = [123, () => [Foo], []]
 * ```
 *
 * Which will be represented by this type.
 */
// `var [binding, ...] = [declarationId, deps, children]` — a single declarator whose id is an
// array pattern holding every binding, so all of them pass through rolldown's renamer.
type RuntimeBindingVariableDeclration = t.VariableDeclaration & {
    declarations: [t.VariableDeclarator & { id: t.ArrayPattern & { elements: t.Identifier[] }; init: RuntimeBindingArrayExpression }];
};

/**
 * Check if the given node is a {@link RuntimeBindingVariableDeclration}
 */
const isRuntimeBindingVariableDeclaration = (node: t.Node | null | undefined): node is RuntimeBindingVariableDeclration =>
    node?.type === "VariableDeclaration"
    && node.declarations.length > 0
    && node.declarations[0].type === "VariableDeclarator"
    && node.declarations[0].id.type === "ArrayPattern"
    && isRuntimeBindingArrayExpression(node.declarations[0].init);

/**
 * A array expression that contains {@link RuntimeBindingArrayElements}
 *
 * It can be used to represent the following JavaScript code:
 *
 * ```js
 * [declarationId, (param, ...) => [dep, ...], [children], sideEffect()]
 * ```
 */
type RuntimeBindingArrayExpression = t.ArrayExpression & {
    elements: RuntimeBindingArrayElements;
};

/**
 * Check if the given node is a {@link RuntimeBindingArrayExpression}
 */
const isRuntimeBindingArrayExpression = (node: t.Node | null | undefined): node is RuntimeBindingArrayExpression =>
    node?.type === "ArrayExpression" && isRuntimeBindingArrayElements(node.elements);

const runtimeBindingArrayExpression = (elements: RuntimeBindingArrayElements): RuntimeBindingArrayExpression =>
    b.ArrayExpression({ elements: [...elements] }) as RuntimeBindingArrayExpression;

type RuntimeBindingArrayElementsBase = [declarationId: t.NumericLiteral, deps: t.ArrowFunctionExpression, children: t.ArrayExpression];

/**
 * An array that represents the elements in {@link RuntimeBindingArrayExpression}
 */
type RuntimeBindingArrayElements =
    RuntimeBindingArrayElementsBase | [declarationId: t.NumericLiteral, deps: t.ArrowFunctionExpression, children: t.ArrayExpression, effect: t.CallExpression];

/**
 * Check if the given array is a {@link RuntimeBindingArrayElements}
 */
const isRuntimeBindingArrayElements = (elements: (t.Node | null | undefined)[]): elements is RuntimeBindingArrayElements => {
    const [declarationId, dependencies, children, effect] = elements;

    return (
        is.NumericLiteral(declarationId)
        && dependencies?.type === "ArrowFunctionExpression"
        && children?.type === "ArrayExpression"
        && (!effect || effect.type === "CallExpression")
    );
};

// #endregion

const isInfer = (node: t.Node): node is t.Identifier => is.Identifier(node, "infer");

const isThisExpression = (node: t.Node): boolean =>
    is.Identifier(node, "this") || node.type === "ThisExpression" || (node.type === "MemberExpression" && isThisExpression(node.object));

const TSEntityNameToRuntime = (node: t.TSTypeName): t.Identifier | t.MemberExpression | t.ThisExpression => {
    if (node.type === "Identifier" || node.type === "ThisExpression") {
        return node;
    }

    const left = TSEntityNameToRuntime(node.left);

    // Rewrite the qualified name in place into the equivalent runtime member expression, so
    // every reference already held to this node keeps pointing at it.
    return Object.assign(node, {
        computed: false,
        object: left,
        property: node.right,
        type: "MemberExpression",
    }) as unknown as t.MemberExpression;
};

const isReferenceId = (node?: t.Node | null): node is t.Identifier | t.MemberExpression => is.oneOf(node, ["Identifier", "MemberExpression"]);

// Detects rollup's injected interop-helper imports (`__export` / `__reExport`). These come
// from rollup's synthetic helper facade, but the rendered chunk gives us no module handle to
// key off — only the binding names. RISK: a user declaration that genuinely imports a binding
// named `__export`/`__reExport` would be mis-detected. We match on the IMPORTED name (the
// canonical rollup helper name) rather than the local alias, which is the most robust signal
// available short of tracking the helper facade module — a user renaming a local TO `__export`
// no longer trips this. See also the `_exports` suffix heuristic in patchReExport.
const isHelperImport = (node: t.Node) =>
    node.type === "ImportDeclaration"
    && node.specifiers.length === 1
    && node.specifiers.every(
        (spec) => spec.type === "ImportSpecifier" && spec.imported.type === "Identifier" && ["__export", "__reExport"].includes(spec.imported.name),
    );

/** A chunk whose only export is another chunk's default imports it instead, as `export =` needs a local name. */
const importReexportedDefault = (nodes: t.ProgramStatement[]): t.ProgramStatement[] => {
    const exports = nodes.filter((node) => node.type.startsWith("Export"));
    const [node] = exports;

    if (exports.length !== 1 || node.type !== "ExportNamedDeclaration" || !node.source?.value.startsWith(".") || node.specifiers.length !== 1) return nodes;

    const [{ exported, local }] = node.specifiers;

    if (nameOf(exported) !== "default") return nodes;

    const binding = b.Identifier({ name: "_default" });

    return nodes.flatMap((current) =>
        current === node
            ? [
                  b.ImportDeclaration({
                      attributes: [],
                      phase: null,
                      source: node.source!,
                      specifiers: [b.ImportSpecifier({ imported: local, local: binding })],
                  }),
                  exportNamedDeclaration([b.ExportSpecifier({ exported, local: binding })]),
              ]
            : [current],
    );
};

/**
 * patch `.d.ts` suffix in import source to `.js`
 */
const patchImportExport = (node: t.ProgramStatement, exportInfo: ChunkExportInfo, cjsDefault: boolean): t.ProgramStatement | false | undefined => {
    if (node.type === "ExportNamedDeclaration" && !node.declaration && !node.source && node.specifiers.length === 0 && !node.attributes?.length) {
        return false;
    }

    if (node.type === "ImportDeclaration" && node.specifiers.length > 0) {
        for (const specifier of node.specifiers) {
            if (isInfer(specifier.local)) {
                specifier.local.name = "__Infer";
            }
        }
    }

    if (is.oneOf(node, ["ImportDeclaration", "ExportAllDeclaration", "ExportNamedDeclaration"])) {
        if (node.type === "ExportAllDeclaration" && node.source && exportInfo.typeOnlyExportAllSources.has(node.source.value)) {
            node.exportKind = "type";
        }

        // `export * as ns from "..."` is an ExportAllDeclaration with an `exported` name in
        // ESTree (babel modelled it as an ExportNamespaceSpecifier), so the namespace name has
        // to be checked against the type-only set here rather than in the specifier loop below.
        if (node.type === "ExportAllDeclaration" && node.exported && exportInfo.typeOnlyNames.has(nameOf(node.exported))) {
            node.exportKind = "type";
        }

        if (node.type === "ExportNamedDeclaration" && exportInfo.typeOnlyNames.size > 0) {
            for (const spec of node.specifiers) {
                const name = nameOf(spec.exported);

                if (exportInfo.typeOnlyNames.has(name)) {
                    spec.exportKind = "type";
                }
            }

            normalizeTypeOnlyExport(node);
        }

        if (node.source?.value && RE_DTS.test(node.source.value)) {
            node.source.value = filenameDtsTo(node.source.value, "js");
            // yuku's codegen takes the quote style of a string literal from its `raw` text.
            // Re-sync `raw` so a rewritten specifier is emitted double-quoted (what TypeScript
            // and the previous @babel/generator output both produce) instead of inheriting the
            // source's quote style, which would only apply to the literals we touched.
            node.source.raw = JSON.stringify(node.source.value);

            return node;
        }

        if (
            cjsDefault
            && node.type === "ExportNamedDeclaration"
            && !node.source
            && node.specifiers.length === 1
            && node.specifiers[0].type === "ExportSpecifier"
            && nameOf(node.specifiers[0].exported) === "default"
        ) {
            const defaultExport = node.specifiers[0];

            return b.TSExportAssignment({ expression: defaultExport.local });
        }
    }

    return undefined;
};

/**
 * Handle namespace objects: rolldown's `__export(ns, { a: () => a })` call and rollup's
 * `var ns = /*#__PURE__*\/Object.freeze({ __proto__: null, a: a })`. Both become
 * `declare namespace ns { export { a } }`.
 */
const patchTsNamespace = (nodes: t.ProgramStatement[]) => {
    const removed = new Set<t.Node>();

    for (const [i, node] of nodes.entries()) {
        const result = handleExport(node);

        if (!result) continue;

        const [binding, specifiers] = result;

        if (specifiers.length === 0) continue;

        nodes[i] = b.TSModuleDeclaration({
            body: b.TSModuleBlock({ body: [exportNamedDeclaration(specifiers)] }),
            declare: true,
            global: false,
            id: binding,
            kind: "namespace",
        });
    }

    return nodes.filter((node) => !removed.has(node));

    function handleExport(node: t.ProgramStatement): false | [t.Identifier, t.ExportSpecifier[]] {
        if (node.type !== "VariableDeclaration" || node.declarations.length !== 1 || node.declarations[0].id.type !== "Identifier") {
            return false;
        }

        const binding = node.declarations[0].id;
        const { init } = node.declarations[0];

        if (!init) return false;

        // rolldown: `__export({ a: () => a })` (`__exportAll` since 1.2)
        if (
            init.type === "CallExpression"
            && init.callee.type === "Identifier"
            && (init.callee.name === "__export" || init.callee.name === "__exportAll")
            // Newer rolldown versions add a flags argument for a module with an external `export *`.
            && init.arguments.length > 0
            && init.arguments[0].type === "ObjectExpression"
        ) {
            return [
                binding,
                init.arguments[0].properties
                    .filter((property): property is t.ObjectProperty => property.type === "Property")
                    .map((property) =>
                        b.ExportSpecifier({
                            exported: property.key as t.Identifier,
                            local: (property.value as t.ArrowFunctionExpression).body as t.Identifier,
                        }),
                    ),
            ];
        }

        // rollup: the namespace object, however `freeze` / `generatedCode.symbols` render it —
        // `{ __proto__: null, a }`, `Object.freeze({ … })` or `Object.defineProperty({ … }, Symbol.toStringTag, …)`.
        const namespaceObject = unwrapNamespaceObject(init);

        if (!namespaceObject) return false;

        const members = namespaceObject.properties.filter(
            (property): property is t.ObjectProperty =>
                property.type === "Property" && !property.computed && !(property.key.type === "Identifier" && property.key.name === "__proto__"),
        );

        if (members.some((property) => property.value.type !== "Identifier" || (property.key.type !== "Identifier" && property.key.type !== "Literal"))) {
            return false;
        }

        return [
            binding,
            members.map((property) =>
                b.ExportSpecifier({
                    exported: property.key.type === "Identifier" ? property.key : b.Identifier({ name: (property.key as t.StringLiteral).value }),
                    local: property.value as t.Identifier,
                }),
            ),
        ];
    }

    function unwrapNamespaceObject(init: t.Expression): t.ObjectExpression | undefined {
        let candidate: t.Expression | undefined = init;

        // `Object.defineProperty(Object.freeze({ … }), Symbol.toStringTag, …)` nests the wrappers
        while (
            candidate?.type === "CallExpression"
            && candidate.callee.type === "MemberExpression"
            && candidate.callee.object.type === "Identifier"
            && candidate.callee.object.name === "Object"
            && candidate.callee.property.type === "Identifier"
            && (candidate.callee.property.name === "freeze" || candidate.callee.property.name === "defineProperty")
        ) {
            [candidate] = candidate.arguments as t.Expression[];
        }

        if (candidate?.type !== "ObjectExpression") return undefined;

        // `__proto__: null` is what marks rollup's namespace objects apart from any other object
        const isNamespace = candidate.properties.some(
            (property) => property.type === "Property" && !property.computed && property.key.type === "Identifier" && property.key.name === "__proto__",
        );

        return isNamespace ? candidate : undefined;
    }
};

/**
 * Handle `__reExport` call
 */
const patchReExport = (nodes: t.ProgramStatement[]) => {
    const exportsNames = new Map<string, string>();

    for (const [i, node] of nodes.entries()) {
        if (
            node.type === "ImportDeclaration"
            && node.specifiers.length === 1
            && node.specifiers[0].type === "ImportSpecifier"
            && node.specifiers[0].local.type === "Identifier"
            // RISK: matches rollup's namespace-reexport facade binding by its `_exports` suffix
            // convention. There is no module handle in the rendered chunk to key off, so a user
            // declaration whose local binding genuinely ends in `_exports` could be mis-handled.
            // The recorded name is only acted on later if a `__reExport`/namespace member usage
            // references it, which limits (but does not eliminate) the blast radius.
            && node.specifiers[0].local.name.endsWith("_exports")
        ) {
            // record: import { t as a_exports } from "..."
            exportsNames.set(node.specifiers[0].local.name, node.specifiers[0].local.name);
        } else if (node.type === "ExpressionStatement" && node.expression.type === "CallExpression" && is.Identifier(node.expression.callee, "__reExport")) {
            // record: __reExport(a_exports, import_lib)

            const args = node.expression.arguments;

            exportsNames.set((args[0] as t.Identifier).name, (args[1] as t.Identifier).name);
        } else if (
            node.type === "VariableDeclaration"
            && node.declarations.length === 1
            && node.declarations[0].init?.type === "MemberExpression"
            && node.declarations[0].init.object.type === "Identifier"
            && exportsNames.has(node.declarations[0].init.object.name)
        ) {
            // var B = a_exports.A
            // to
            // type B = [mapping].A
            // TODO how to support value import? currently only type import is supported

            nodes[i] = b.TSTypeAliasDeclaration({
                declare: false,
                id: b.Identifier({ name: (node.declarations[0].id as t.Identifier).name }),
                typeAnnotation: b.TSTypeReference({
                    typeArguments: null,
                    typeName: b.TSQualifiedName({
                        left: b.Identifier({ name: exportsNames.get(node.declarations[0].init.object.name)! }),
                        right: b.Identifier({ name: (node.declarations[0].init.property as t.Identifier).name }),
                    }),
                }),
                typeParameters: null,
            });
        } else if (
            node.type === "ExportNamedDeclaration"
            && node.specifiers.length === 1
            && node.specifiers[0].type === "ExportSpecifier"
            && node.specifiers[0].local.type === "Identifier"
            && exportsNames.has(node.specifiers[0].local.name)
        ) {
            // export { a_exports as t }
            // to
            // export { [mapping] as t }
            node.specifiers[0].local.name = exportsNames.get(node.specifiers[0].local.name)!;
        }
    }

    return nodes;
};

// fix:
// - import type { ... } from '...'
// - import { type ... } from '...'
// - export type { ... }
// - export { type ... }
// - export type * as x '...'
// - import Foo = require("./bar")
// - export = Foo
// - export default x
const rewriteImportExport = (
    node: t.Node,
    set: (node: t.ProgramStatement) => void,
    appended: t.ProgramStatement[],
    requireAsDefault: WeakSet<t.TSImportEqualsDeclaration>,
): node is t.ImportDeclaration | t.ExportAllDeclaration | t.TSImportEqualsDeclaration => {
    if (node.type === "ImportDeclaration" || (node.type === "ExportNamedDeclaration" && !node.declaration)) {
        for (const specifier of node.specifiers) {
            if (specifier.type === "ImportSpecifier") {
                specifier.importKind = "value";
            } else if (specifier.type === "ExportSpecifier") {
                specifier.exportKind = "value";
            }
        }

        if (node.type === "ImportDeclaration") {
            node.importKind = "value";
        } else if (node.type === "ExportNamedDeclaration") {
            node.exportKind = "value";
        }

        return true;
    }

    if (node.type === "ExportAllDeclaration") {
        node.exportKind = "value";

        return true;
    }

    const importEquals = node.type === "ExportNamedDeclaration" && node.declaration?.type === "TSImportEqualsDeclaration" ? node.declaration : node;

    if (importEquals.type === "TSImportEqualsDeclaration") {
        if (importEquals.moduleReference.type === "TSExternalModuleReference") {
            // `import x = require("m")` binds the whole module, so it is a namespace import —
            // a default import would demand a `default` export the target may not have. Only a
            // target written with `export =` binds that single value, i.e. its default.
            set(
                b.ImportDeclaration({
                    attributes: [],
                    phase: null,
                    source: importEquals.moduleReference.expression,
                    specifiers: [
                        requireAsDefault.has(importEquals)
                            ? b.ImportDefaultSpecifier({ local: importEquals.id })
                            : b.ImportNamespaceSpecifier({ local: importEquals.id }),
                    ],
                }),
            );

            if (importEquals !== node) {
                appended.push(exportNamedDeclaration([b.ExportSpecifier({ exported: importEquals.id, local: importEquals.id })]));
            }

            return true;
        }

        // `import A = NS.Inner` (entity-name reference) is handled earlier in the transform
        // loop by rewriting it to a type alias so it flows through the normal declaration
        // machinery. It should never reach here, but guard against falling through to raw TS.
        return false;
    }

    if (node.type === "TSExportAssignment" && node.expression.type === "Identifier") {
        set(exportNamedDeclaration([b.ExportSpecifier({ exported: b.Identifier({ name: "default" }), local: node.expression })]));

        return true;
    }

    if (node.type === "ExportDefaultDeclaration" && node.declaration.type === "Identifier") {
        set(exportNamedDeclaration([b.ExportSpecifier({ exported: b.Identifier({ name: "default" }), local: node.declaration })]));

        return true;
    }

    return false;
};

const importEqualsToTypeAlias = (node: t.TSImportEqualsDeclaration): t.TSTypeAliasDeclaration =>
    b.TSTypeAliasDeclaration({
        declare: false,
        id: node.id,
        typeAnnotation: b.TSTypeReference({ typeArguments: null, typeName: node.moduleReference as t.TSTypeName }),
        typeParameters: null,
    });

const overwriteNode = <T>(node: t.Node, newNode: T): T => {
    // clear object keys
    for (const key of Object.keys(node)) {
        Reflect.deleteProperty(node, key);
    }

    Object.assign(node, newNode);

    return node as T;
};

/** Removes the comments that are written for the chunk as a whole: reference directives and source map pragmas. */
const dropDirectives = <T extends t.Node>(node: T): T => {
    node.comments = node.comments?.filter((comment) => !REFERENCE_RE.test(comment.value) && !isSourceMapPragma(comment));

    return node;
};

const inheritNodeComments = <T extends t.Node>(oldNode: t.Node, newNode: T): T => {
    newNode.comments ||= [];

    const pragmas = oldNode.comments?.filter((comment) => comment.position === "before" && comment.value.startsWith("#") && !isSourceMapPragma(comment));

    if (pragmas) {
        newNode.comments.unshift(...pragmas);
    }

    return dropDirectives(newNode);
};

export default createFakeJsPlugin;
