/* eslint-disable no-param-reassign, unicorn/no-null, no-secrets/no-secrets -- like the transform it serves, this rewrites ESTree nodes in place, ESTree spells absence `null`, and node type names look like secrets */

/**
 * Namespaces and types bind names of their own, which the bundler cannot see: their bodies never reach the code it
 * links. This module tracks those names, to tell references to them apart from references to outer bindings, and
 * rewrites the aliases declared inside namespaces.
 */
import { b, bindingIdentifiers, walk } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

import type { Meaning } from "./declarations";
import { declaredNames, idSegments, typeParametersOf, unwrapExport, wrapInExport } from "./declarations";

/** Names bound at one level, by a namespace or a type, with their meanings. */
type Scope = Map<string, Set<Meaning>>;

const declare = (scope: Scope, name: string, meanings: Meaning[]): void => {
    scope.set(name, new Set([...(scope.get(name) ?? []), ...meanings]));
};

/**
 * Splits what a block declares into all of it and what the other blocks of the namespace see. An export list or
 * `export =` ends the implicit export of the unmarked members.
 */
const blockScopes = (block: t.TSModuleBlock, shared: Scope): Scope => {
    const own: Scope = new Map();
    const isPrivateByDefault = block.body.some(
        (statement) => statement.type === "TSExportAssignment" || (statement.type === "ExportNamedDeclaration" && !statement.declaration),
    );

    for (const statement of block.body) {
        for (const [name, meanings] of declaredNames(statement)) {
            declare(own, name, meanings);

            if (!isPrivateByDefault || statement.type === "ExportNamedDeclaration") declare(shared, name, meanings);
        }
    }

    return own;
};

/**
 * The scopes each namespace block opens: what the blocks of each namespace on its path share (two or more levels for
 * `namespace A.B`), then what the block declares itself.
 */
const collectNamespaceScopes = (statements: t.ProgramStatement[]): Map<t.Node, Scope[]> => {
    const byPath = new Map<string, Scope>();
    const byBlock = new Map<t.Node, Scope[]>();

    const sharedScope = (path: string): Scope => {
        let scope = byPath.get(path);

        if (!scope) {
            scope = new Map();
            byPath.set(path, scope);
        }

        return scope;
    };

    const visit = (node: t.Node, parentPath: string): void => {
        if (node.type !== "TSModuleDeclaration" || node.body?.type !== "TSModuleBlock") return;

        // The members of `declare global` join the global scope, so only what is nested in them counts.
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

        if (!isGlobal) byBlock.set(node.body, [...chain, blockScopes(node.body, sharedScope(path))]);

        for (const statement of node.body.body) visit(unwrapExport(statement), path);
    };

    for (const statement of statements) visit(unwrapExport(statement), "");

    return byBlock;
};

const scopeOf = (names: string[], meaning: Meaning): Scope => new Map(names.map((name) => [name, new Set([meaning])]));

const inferredNames = (node: t.Node): string[] => {
    const names: string[] = [];

    walk(node, {
        TSInferType(inferType) {
            names.push(inferType.typeParameter.name.name);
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

/**
 * Follows a walk and tells which names are bound around the current node: by namespaces, type parameter lists,
 * mapped type keys, `infer` types and signature parameters. A reference to one of them is not a reference to an
 * outer declaration.
 */
const createScopeTracker = (
    namespaceScopes: Map<t.Node, Scope[]>,
): {
    /** The scopes around the current node. */
    around: () => Scope[];
    declares: (name: string, meaning: Meaning | "any") => boolean;
    enter: (node: t.Node, parent: t.Node | null | undefined) => void;
    isTypeParameter: (name: string) => boolean;
    leave: (node: t.Node) => void;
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
            for (const scope of namespaceScopes.get(node) ?? []) open(node, scope);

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

/** The child of a node that refers to a binding, rather than declaring or naming a member. */
const referringChild = (node: t.Node): t.Node | null | undefined => {
    switch (node.type) {
        case "ClassDeclaration": {
            return node.superClass;
        }
        case "MemberExpression": {
            return node.object;
        }
        case "TSClassImplements":
        case "TSInterfaceHeritage": {
            return node.expression;
        }
        case "TSImportEqualsDeclaration": {
            return node.moduleReference;
        }
        case "TSQualifiedName": {
            return node.left;
        }
        case "TSTypeQuery": {
            return node.exprName;
        }
        case "TSTypeReference": {
            return node.typeName;
        }
        case "VariableDeclarator": {
            return node.init;
        }
        default: {
            return undefined;
        }
    }
};

/** Points the references of a block at what each alias stands for, unless something nested declares the name. */
const replaceAliasReferences = (block: t.TSModuleBlock, aliases: Map<string, string>, namespaceScopes: Map<t.Node, Scope[]>): void => {
    for (const statement of block.body) {
        const scopes = createScopeTracker(namespaceScopes);

        walk(statement, {
            enter(node, context) {
                scopes.enter(node, context.parent);
            },
            leave(node, context) {
                if (node.type === "Identifier" && context.parent && referringChild(context.parent) === node && !scopes.declares(node.name, "any")) {
                    node.name = aliases.get(node.name) ?? node.name;
                }

                scopes.leave(node);
            },
        });
    }
};

/**
 * `import x = y` needs `y` to be a namespace or an import. Bundling can turn it into a plain local declaration, so
 * such an alias is dropped, its references name `y`, and an exported one becomes `export { y as x }`.
 */
const rewriteNamespaceAliases = (program: t.Program): void => {
    const meanings: Scope = new Map();

    for (const statement of program.body) {
        for (const [name, spaces] of declaredNames(statement)) declare(meanings, name, spaces);
    }

    const namespaceScopes = collectNamespaceScopes(program.body);
    // Exported aliases are seen by every block of the namespace, which share a scope; the others by their block.
    const aliasesByScope = new Map<Scope, Map<string, string>>();
    const blocks: { block: t.TSModuleBlock; chain: Scope[] }[] = [];

    const addAlias = (scope: Scope, alias: t.TSImportEqualsDeclaration, target: string): void => {
        aliasesByScope.set(scope, (aliasesByScope.get(scope) ?? new Map<string, string>()).set(alias.id.name, target));
    };

    walk(program, {
        TSModuleBlock(block) {
            const chain = namespaceScopes.get(block);

            if (!chain) return;

            blocks.push({ block, chain });

            const body = block.body.flatMap((statement): typeof block.body => {
                const isExported = statement.type === "ExportNamedDeclaration";
                const alias = isExported ? statement.declaration : statement;

                if (alias?.type !== "TSImportEqualsDeclaration" || alias.moduleReference.type !== "Identifier") return [statement];

                const target = alias.moduleReference.name;

                if (meanings.get(target)?.has("namespace") !== false) return [statement];

                const scope = chain.at(isExported ? -2 : -1);

                if (scope) addAlias(scope, alias, target);

                if (!isExported) return [];

                return [
                    b.ExportNamedDeclaration({
                        attributes: [],
                        declaration: null,
                        source: null,
                        specifiers: [b.ExportSpecifier({ exported: alias.id, local: alias.moduleReference })],
                    }),
                ];
            });

            // An export statement ends the implicit export of the other members, so they need the modifier.
            const hasNewExportList = block.body.some((statement) => statement.type === "ExportNamedDeclaration" && !body.includes(statement));

            block.body = hasNewExportList
                ? body.map((statement) =>
                      statement.type === "ExportNamedDeclaration" || statement.type === "TSImportEqualsDeclaration" || statement.type === "ImportDeclaration"
                          ? statement
                          : wrapInExport(statement),
                  )
                : body;
        },
    });

    for (const { block, chain } of blocks) {
        const aliases = new Map(chain.flatMap((scope) => [...(aliasesByScope.get(scope) ?? [])]));

        if (aliases.size > 0) replaceAliasReferences(block, aliases, namespaceScopes);
    }
};

export type { Scope };
export { collectNamespaceScopes, createScopeTracker, isDeclaredIn, lookupMeaning, rewriteNamespaceAliases, rootIdentifier };
