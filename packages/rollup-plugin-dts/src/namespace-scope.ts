/* eslint-disable no-param-reassign, unicorn/no-null, no-secrets/no-secrets -- like the transform it serves, this rewrites ESTree nodes in place, ESTree spells absence `null`, and node type names look like secrets */

/**
 * Namespaces and types bind names of their own, which the bundler cannot see: their bodies never reach the code it
 * links. This module tracks those names, to tell references to them apart from references to outer bindings, and
 * rewrites the aliases declared inside namespaces.
 */
import { b, bindingIdentifiers, nameOf, walk } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

import type { Meaning } from "./declarations";
import { declaredNames, idSegments, typeParametersOf, unwrapExport, wrapInExport } from "./declarations";

/** Names bound at one level, by a namespace or a type, with their meanings. */
type Scope = Map<string, Set<Meaning>>;

/** `import x = a.b` in a namespace. */
interface Alias {
    /** The scopes around it, its own block's last. */
    chain: Scope[];
    /** The names of the entity it stands for, as written. */
    target: string[];
}

interface NamespaceScopes {
    /** The aliases each scope declares, by name. */
    aliases: Map<Scope, Map<string, Alias>>;
    /** The scopes each namespace block or enum opens. */
    blocks: Map<t.Node, Scope[]>;
}

const declare = (scope: Scope, name: string, meanings: Meaning[]): void => {
    scope.set(name, new Set([...(scope.get(name) ?? []), ...meanings]));
};

/** Whether an export list or `export =` ends the implicit export of a block's unmarked members. */
const hasExportStatement = (block: t.TSModuleBlock): boolean =>
    block.body.some((statement) => statement.type === "TSExportAssignment" || (statement.type === "ExportNamedDeclaration" && !statement.declaration));

/** Declares what a block binds in its own scope, and in the shared one what the namespace's other blocks see. */
const blockScopes = (block: t.TSModuleBlock, outer: Scope[], shared: Scope, { aliases }: NamespaceScopes): Scope => {
    const own: Scope = new Map();
    const chain = [...outer, own];
    const isPrivateByDefault = hasExportStatement(block);

    for (const statement of block.body) {
        const isShared = !isPrivateByDefault || statement.type === "ExportNamedDeclaration";
        const declaration = unwrapExport(statement);

        for (const [name, meanings] of declaredNames(statement)) {
            declare(own, name, meanings);

            if (isShared) declare(shared, name, meanings);
        }

        if (declaration.type === "TSImportEqualsDeclaration" && declaration.moduleReference.type !== "TSExternalModuleReference") {
            const alias = { chain, target: idSegments(declaration.moduleReference) };

            for (const scope of isShared ? [own, shared] : [own]) {
                aliases.set(scope, (aliases.get(scope) ?? new Map<string, Alias>()).set(declaration.id.name, alias));
            }
        }
    }

    return own;
};

/**
 * The scopes each namespace block opens: what the blocks of each namespace on its path share (two or more levels for
 * `namespace A.B`), then what the block declares itself.
 */
const collectNamespaceScopes = (statements: t.ProgramStatement[]): NamespaceScopes => {
    const byPath = new Map<string, Scope>();
    const scopes: NamespaceScopes = { aliases: new Map(), blocks: new Map() };

    const sharedScope = (path: string): Scope => {
        let scope = byPath.get(path);

        if (!scope) {
            scope = new Map();
            byPath.set(path, scope);
        }

        return scope;
    };

    const visit = (node: t.Node, parentPath: string): void => {
        // Members are in scope in the initializers, across merged declarations and a namespace of the same name.
        if (node.type === "TSEnumDeclaration") {
            const members = sharedScope(`${parentPath}.${node.id.name}`);

            for (const { id } of node.body.members) {
                if (id.type !== "TemplateLiteral") declare(members, nameOf(id), ["value"]);
            }

            scopes.blocks.set(node, [members]);
        }

        if (node.type !== "TSModuleDeclaration" || node.body?.type !== "TSModuleBlock") return;

        // The members of `declare global` hide outer names inside its blocks, like those of a namespace.
        const isGlobal = node.kind === "global";
        const segments = isGlobal ? ["global"] : idSegments(node.id);
        const chain: Scope[] = [];
        let path = parentPath;

        for (const [index, segment] of segments.entries()) {
            path += `.${segment}`;

            const scope = sharedScope(path);

            if (index < segments.length - 1) declare(scope, segments[index + 1], ["namespace", "value"]);

            chain.push(scope);
        }

        scopes.blocks.set(node.body, [...chain, blockScopes(node.body, chain, sharedScope(path), scopes)]);

        for (const statement of node.body.body) visit(unwrapExport(statement), path);
    };

    for (const statement of statements) visit(unwrapExport(statement), "");

    return scopes;
};

const scopeOf = (names: string[], meaning: Meaning): Scope => new Map(names.map((name) => [name, new Set([meaning])]));

const inferredNames = (node: t.Node): string[] => {
    const names: string[] = [];

    walk(node, {
        enter(child, context) {
            // The `extends` clause of a conditional type nested in this one infers for its own true branch.
            if (context.parent?.type === "TSConditionalType" && context.parent.extendsType === child) context.skip();
            else if (child.type === "TSInferType") names.push(child.typeParameter.name.name);
        },
    });

    return names;
};

const parameterNames = (node: t.Node): string[] => {
    if (!("params" in node) || !Array.isArray(node.params)) return [];

    return (node.params as t.Node[]).flatMap((parameter) =>
        bindingIdentifiers((parameter.type === "TSParameterProperty" ? parameter.parameter : parameter) as t.BindingPattern).map(({ name }) => name),
    );
};

const isDeclaredIn = (scopes: Scope[], name: string, meaning: Meaning | "any"): boolean =>
    scopes.some((scope) => {
        const meanings = scope.get(name);

        return meanings !== undefined && (meaning === "any" || meanings.has(meaning));
    });

/** Everything the statements declare, exported or not. */
const declaredScope = (statements: t.ProgramStatement[]): Scope => {
    const scope: Scope = new Map();

    for (const statement of statements) {
        for (const [name, meanings] of declaredNames(statement)) declare(scope, name, meanings);
    }

    return scope;
};

/**
 * The entity outside every namespace that an alias stands for, following aliases of aliases. `undefined` when it
 * stands for something declared inside one, which the bundler neither links nor renames.
 */
const outwardTarget = (alias: Alias, scopes: NamespaceScopes, seen = new Set<Alias>()): string[] | undefined => {
    if (seen.has(alias)) return undefined;

    seen.add(alias);

    const [root, ...rest] = alias.target;
    const scope = alias.chain.findLast((candidate) => isDeclaredIn([candidate], root, rest.length > 0 ? "namespace" : "any"));

    if (!scope) return alias.target;

    const next = scopes.aliases.get(scope)?.get(root);
    const target = next && outwardTarget(next, scopes, seen);

    return target && [...target, ...rest];
};

/**
 * Removes the private aliases of outer entities: each use of one is linked as a reference to the entity itself. Those
 * an export list names stay.
 */
const removePrivateAliases = (scopes: NamespaceScopes): void => {
    for (const [block, chain] of scopes.blocks) {
        if (block.type !== "TSModuleBlock") continue;

        const listed = new Set(
            block.body.flatMap((statement) =>
                statement.type === "ExportNamedDeclaration" && !statement.declaration ? statement.specifiers.map((specifier) => nameOf(specifier.local)) : [],
            ),
        );
        const innermost = chain.at(-1);
        const own = innermost && scopes.aliases.get(innermost);

        block.body = block.body.filter((statement) => {
            const alias = statement.type === "TSImportEqualsDeclaration" && !listed.has(statement.id.name) ? own?.get(statement.id.name) : undefined;

            return !alias || !outwardTarget(alias, scopes);
        });
    }
};

/**
 * Follows a walk and tells which names are bound around the current node: by namespaces, type parameter lists,
 * mapped type keys, `infer` types and signature parameters. A reference to one of them is not a reference to an
 * outer declaration.
 */
const createScopeTracker = (
    namespaceScopes: NamespaceScopes,
): {
    /** The scopes around the current node. */
    around: () => Scope[];
    declares: (name: string, meaning: Meaning | "any") => boolean;
    enter: (node: t.Node, parent: t.Node | null | undefined) => void;
    isTypeParameter: (name: string) => boolean;
    leave: (node: t.Node) => void;
    /** The outer entity `name` stands for here, when the declaration it finds is an alias of one. */
    outwardAlias: (name: string, meaning: Meaning | "any") => string[] | undefined;
} => {
    const stack: { isTypeParameterList: boolean; node: t.Node; scope: Scope }[] = [];

    const open = (node: t.Node, scope: Scope, isTypeParameterList = false): void => {
        if (scope.size > 0) stack.push({ isTypeParameterList, node, scope });
    };
    const around = (): Scope[] => stack.map(({ scope }) => scope);

    return {
        around,
        declares: (name, meaning) => isDeclaredIn(around(), name, meaning),
        enter(node, parent) {
            for (const scope of namespaceScopes.blocks.get(node) ?? []) open(node, scope);

            const typeParameters = (typeParametersOf(node) ?? []).map(({ name }) => name.name);

            open(node, scopeOf(typeParameters, "type"), true);

            if (node.type === "TSMappedType") open(node, scopeOf([node.key.name], "type"));

            // The names an `extends` clause infers are bound in the true branch only.
            if (parent?.type === "TSConditionalType" && parent.trueType === node) open(node, scopeOf(inferredNames(parent.extendsType), "type"));

            open(node, scopeOf(parameterNames(node), "value"));
        },
        isTypeParameter: (name) => stack.findLast(({ scope }) => scope.get(name)?.has("type"))?.isTypeParameterList ?? false,
        leave(node) {
            while (stack.at(-1)?.node === node) stack.pop();
        },
        outwardAlias(name, meaning) {
            const scope = around().findLast((candidate) => isDeclaredIn([candidate], name, meaning));
            const alias = scope && namespaceScopes.aliases.get(scope)?.get(name);

            return alias && outwardTarget(alias, namespaceScopes);
        },
    };
};

/** The identifier a reference starts from: `a` in `a.b.c`. */
const rootIdentifier = (node: t.Node): t.IdentifierReference | undefined => {
    if (node.type === "MemberExpression") return rootIdentifier(node.object);

    return node.type === "Identifier" ? node : undefined;
};

/**
 * The meaning the root of a reference is looked up in, from the meaning of the place it is written in. The left of a
 * qualified name is a namespace, or for `typeof a.b` a value. The bundler may shorten `a.b` to `b`, so this has to be
 * asked about the name as written and again about the name as rendered.
 */
const lookupMeaning = (node: t.Node, meaning: Meaning | "any"): Meaning | "any" =>
    node.type !== "MemberExpression" || meaning === "value" ? meaning : "namespace";

interface UnbindableAlias {
    exported: boolean;
    name: t.BindingIdentifier;
    target: t.IdentifierReference;
}

/** The aliases of a block whose target is a plain declaration or an import, which `import x = y` may not express. */
const unbindableAliases = (block: t.TSModuleBlock, meanings: Scope): Map<t.Node, UnbindableAlias> => {
    const aliases = new Map<t.Node, UnbindableAlias>();

    for (const statement of block.body) {
        const declaration = unwrapExport(statement);

        if (declaration.type !== "TSImportEqualsDeclaration" || declaration.moduleReference.type !== "Identifier") continue;

        if (meanings.get(declaration.moduleReference.name)?.has("namespace") !== false) continue;

        aliases.set(statement, {
            exported: statement.type === "ExportNamedDeclaration",
            name: declaration.id,
            target: declaration.moduleReference,
        });
    }

    return aliases;
};

/**
 * `import x = y` needs `y` to be a namespace. Bundling can turn the target into a plain declaration or an import: an
 * exported alias of one becomes `export { y as x }`, and a private one, which only an export list still names,
 * gives way to `y` there.
 */
const rewriteNamespaceAliases = (program: t.Program): void => {
    const meanings: Scope = new Map();

    for (const statement of program.body) {
        // What an import brings cannot be told from here, and only re-exporting works for all of it.
        for (const [name, spaces] of declaredNames(statement)) declare(meanings, name, statement.type === "ImportDeclaration" ? [] : spaces);
    }

    // The declarations are kept for the next generation, where the names may differ, so copies are rewritten.
    program.body = program.body.map((statement) => (statement.type === "TSModuleDeclaration" ? structuredClone(statement) : statement));

    walk(program, {
        TSModuleBlock(block) {
            const aliases = unbindableAliases(block, meanings);

            if (aliases.size === 0) return;

            // A block that gets its first export list has to spell out the exports it had implicitly.
            const isFirstExportList = !hasExportStatement(block) && [...aliases.values()].some(({ exported }) => exported);

            const privateTargets = new Map([...aliases.values()].flatMap(({ exported, name, target }) => (exported ? [] : [[name.name, target] as const])));
            const body = block.body.flatMap((statement): typeof block.body => {
                const alias = aliases.get(statement);

                if (alias?.exported) {
                    return [
                        b.ExportNamedDeclaration({
                            attributes: [],
                            declaration: null,
                            source: null,
                            specifiers: [b.ExportSpecifier({ exported: alias.name, local: alias.target })],
                        }),
                    ];
                }

                if (statement.type === "ExportNamedDeclaration" && !statement.declaration) {
                    for (const specifier of statement.specifiers) specifier.local = privateTargets.get(nameOf(specifier.local)) ?? specifier.local;
                }

                return alias ? [] : [statement];
            });

            block.body = isFirstExportList
                ? body.map((statement) =>
                      statement.type === "ExportNamedDeclaration" || statement.type === "TSImportEqualsDeclaration" || statement.type === "ImportDeclaration"
                          ? statement
                          : wrapInExport(statement),
                  )
                : body;
        },
    });
};

export type { NamespaceScopes, Scope };
export {
    collectNamespaceScopes,
    createScopeTracker,
    declaredScope,
    isDeclaredIn,
    lookupMeaning,
    removePrivateAliases,
    rewriteNamespaceAliases,
    rootIdentifier,
};
