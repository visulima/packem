/* eslint-disable no-param-reassign, unicorn/no-null, no-secrets/no-secrets -- like the transform it serves, this rewrites ESTree nodes in place, ESTree spells absence `null`, and node type names look like secrets */

/**
 * Namespaces and type parameters declare names of their own, which the bundler cannot see: their bodies never
 * reach the code it links. This module tells references to those names apart from references to outer bindings,
 * and keeps the bundler from giving an outer binding a name that one of them would hide.
 */
import { b, bindingIdentifiers, walk } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

/** The declaration space a name lives in, or a reference looks in. */
type Meaning = "namespace" | "type" | "value";

/** The names one namespace declares, with their meanings. Every block of the same namespace shares it. */
type Scope = Map<string, Set<Meaning>>;

const ALL_MEANINGS: Meaning[] = ["namespace", "type", "value"];

const unwrapExport = (node: t.ProgramStatement): t.Node => (node.type === "ExportNamedDeclaration" && node.declaration ? node.declaration : node);

/** `A.B.C` as `["A", "B", "C"]`; a string id (`declare module "x"`) is a single segment. */
const idSegments = (id: t.Node): string[] => {
    if (id.type === "TSQualifiedName") return [...idSegments(id.left), ...idSegments(id.right)];

    if (id.type === "Identifier") return [id.name];

    return id.type === "Literal" ? [JSON.stringify(id.value)] : [];
};

/** Whether a namespace also exists as a value, which one holding only types does not. */
const isInstantiated = (node: t.TSModuleDeclaration): boolean =>
    node.body?.type === "TSModuleBlock"
    && node.body.body.some((statement) => {
        const declaration = unwrapExport(statement);

        if (declaration.type === "TSModuleDeclaration") return isInstantiated(declaration);

        return declaration.type !== "TSInterfaceDeclaration" && declaration.type !== "TSTypeAliasDeclaration";
    });

/** The names a statement declares, each with the declaration spaces it occupies. */
const declaredNames = (statement: t.ProgramStatement): [string, Meaning[]][] => {
    const node = unwrapExport(statement);

    switch (node.type) {
        case "ClassDeclaration": {
            return node.id ? [[node.id.name, ["type", "value"]]] : [];
        }
        case "FunctionDeclaration":
        case "TSDeclareFunction": {
            return node.id ? [[node.id.name, ["value"]]] : [];
        }
        case "ImportDeclaration": {
            return node.specifiers.map((specifier) => [specifier.local.name, ALL_MEANINGS]);
        }
        case "TSEnumDeclaration": {
            return [[node.id.name, ALL_MEANINGS]];
        }
        case "TSImportEqualsDeclaration": {
            return [[node.id.name, ALL_MEANINGS]];
        }
        case "TSInterfaceDeclaration":
        case "TSTypeAliasDeclaration": {
            return [[node.id.name, ["type"]]];
        }
        case "TSModuleDeclaration": {
            if (node.kind === "global" || node.id.type === "Literal") return [];

            return [[idSegments(node.id)[0], isInstantiated(node) ? ["namespace", "value"] : ["namespace"]]];
        }
        case "VariableDeclaration": {
            return node.declarations.flatMap((declaration) => bindingIdentifiers(declaration.id).map(({ name }): [string, Meaning[]] => [name, ["value"]]));
        }
        default: {
            return [];
        }
    }
};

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

/** The type parameters a node introduces, if any. */
const typeParameterNames = (node: t.Node): string[] | undefined => {
    const declaration = "typeParameters" in node ? node.typeParameters : undefined;

    return declaration?.type === "TSTypeParameterDeclaration" ? declaration.params.map(({ name }) => name.name) : undefined;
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

    return {
        around: () => stack.map(({ scope }) => scope),
        declares: (name, meaning) =>
            isDeclaredIn(
                stack.map(({ scope }) => scope),
                name,
                meaning,
            ),
        enter(node, parent) {
            for (const scope of namespaceScopes.get(node) ?? []) open(node, scope);

            open(node, scopeOf(typeParameterNames(node) ?? [], "type"), true);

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

/** `export <member>`, with the member's comments moved in front of the `export`. */
const exportMember = (declaration: t.Declaration): t.ExportNamedDeclaration => {
    const wrapper = b.ExportNamedDeclaration({ attributes: [], declaration, source: null, specifiers: [] });

    wrapper.comments = declaration.comments;
    declaration.comments = undefined;

    return wrapper;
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
                          : exportMember(statement as t.Declaration),
                  )
                : body;
        },
    });

    for (const { block, chain } of blocks) {
        const aliases = new Map(chain.flatMap((scope) => [...(aliasesByScope.get(scope) ?? [])]));

        if (aliases.size > 0) replaceAliasReferences(block, aliases, namespaceScopes);
    }
};

export type { Meaning, Scope };
export { collectNamespaceScopes, createScopeTracker, declaredNames, isDeclaredIn, rewriteNamespaceAliases, rootIdentifier };
