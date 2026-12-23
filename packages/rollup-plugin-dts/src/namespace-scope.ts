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
import { ALL_MEANINGS, declaredNames, idSegments, typeParametersOf, unwrapExport, wrapInExport } from "./declarations";

/** Names bound at one level, by a namespace or a type, with their meanings. */
type Scope = Map<string, Set<Meaning>>;

/** `import x = a.b` in a namespace. */
interface Alias {
    /** The scopes around it, its own block's last. */
    chain: Scope[];
    /** What its target means, once that is known (see `narrowAliasMeanings`). */
    meanings?: Set<Meaning>;
    statement: t.TSImportEqualsDeclaration;
    /** The names of the entity it stands for, as written. */
    target: string[];
}

interface NamespaceScopes {
    /** The aliases each scope declares, by name. */
    aliases: Map<Scope, Map<string, Alias>>;
    /** The scopes around the inside of each namespace block or enum, those of the enclosing ones first. */
    blocks: Map<t.Node, Scope[]>;
    /** What the declarations of each scope mean without its aliases, whose meanings can change between builds. */
    declared: Map<Scope, Scope>;
    /** What the blocks of each top-level or nested namespace share, by its dotted path (`.A.B`). */
    members: Map<string, Scope>;
}

const declare = (scope: Scope, name: string, meanings: Meaning[]): void => {
    scope.set(name, new Set([...(scope.get(name) ?? []), ...meanings]));
};

/** Whether an export list or `export =` ends the implicit export of a block's unmarked members. */
const hasExportStatement = (block: t.TSModuleBlock): boolean =>
    block.body.some((statement) => statement.type === "TSExportAssignment" || (statement.type === "ExportNamedDeclaration" && !statement.declaration));

const declareAlias = ({ aliases }: NamespaceScopes, scope: Scope, name: string, alias: Alias): void => {
    declare(scope, name, ALL_MEANINGS);
    aliases.set(scope, (aliases.get(scope) ?? new Map<string, Alias>()).set(name, alias));
};

/** Declares a name that is not an alias. */
const declareMember = ({ declared }: NamespaceScopes, scope: Scope, name: string, meanings: Meaning[]): void => {
    const members = declared.get(scope) ?? new Map<string, Set<Meaning>>();

    declared.set(scope, members);
    declare(members, name, meanings);
    declare(scope, name, meanings);
};

/** Declares what a block binds in its own scope, and in the shared one what the namespace's other blocks see. */
const blockScopes = (block: t.TSModuleBlock, outer: Scope[], shared: Scope, scopes: NamespaceScopes): Scope => {
    const own: Scope = new Map();
    const chain = [...outer, own];
    const isPrivateByDefault = hasExportStatement(block);

    for (const statement of block.body) {
        const declaration = unwrapExport(statement);
        // An `import =` is never exported implicitly, even where the other members are.
        const isShared = statement.type === "ExportNamedDeclaration" || (!isPrivateByDefault && declaration.type !== "TSImportEqualsDeclaration");

        if (declaration.type === "TSImportEqualsDeclaration" && declaration.moduleReference.type !== "TSExternalModuleReference") {
            const { name } = declaration.id;
            const alias = { chain, statement: declaration, target: idSegments(declaration.moduleReference) };

            declareAlias(scopes, own, name, alias);

            if (isShared) declareAlias(scopes, shared, name, alias);

            continue;
        }

        for (const [name, meanings] of declaredNames(statement)) {
            declareMember(scopes, own, name, meanings);

            if (isShared) declareMember(scopes, shared, name, meanings);
        }
    }

    return own;
};

const isDeclaredIn = (scopes: Scope[], name: string, meaning: Meaning | "any"): boolean =>
    scopes.some((scope) => {
        const meanings = scope.get(name);

        return meanings !== undefined && (meaning === "any" || meanings.has(meaning));
    });

/** The innermost scope around an alias that declares the name its target starts with. */
const declaringScope = ({ chain, target }: Alias, root: string): Scope | undefined =>
    chain.findLast((candidate) => isDeclaredIn([candidate], root, target.length > 1 ? "namespace" : "any"));

/** The meanings of a member of a namespace declared in the file, as far as they are known. */
const memberMeanings = ({ aliases, members }: NamespaceScopes, path: string[]): Set<Meaning> | undefined => {
    const scope = members.get(`.${path.slice(0, -1).join(".")}`);
    const name = path.at(-1) ?? "";
    const alias = scope && aliases.get(scope)?.get(name);

    return alias && !alias.meanings ? undefined : scope?.get(name);
};

/** The outer entity an alias stands for, following aliases of aliases. `undefined` for one inside a namespace. */
const outwardTarget = (alias: Alias, scopes: NamespaceScopes, seen = new Set<Alias>()): string[] | undefined => {
    if (seen.has(alias)) return undefined;

    seen.add(alias);

    const [root, ...rest] = alias.target;
    const scope = declaringScope(alias, root);

    if (!scope) return alias.target;

    const next = scopes.aliases.get(scope)?.get(root);
    const prefix = next && outwardTarget(next, scopes, seen);

    return prefix && [...prefix, ...rest];
};

/**
 * An alias has the meanings of its target, as far as `meaningsOf` knows them. Without them it counts for every
 * meaning, and would hide an outer declaration of its name from a use it cannot serve.
 */
const narrowAliasMeanings = (scopes: NamespaceScopes, meaningsOf: (target: string[]) => Set<Meaning> | undefined): void => {
    const setMeanings = (scope: Scope, name: string, alias: Alias, meanings?: Set<Meaning>): void => {
        alias.meanings = meanings;
        scope.set(name, new Set([...(meanings ?? ALL_MEANINGS), ...(scopes.declared.get(scope)?.get(name) ?? [])]));
    };
    const aliases = [...scopes.aliases].flatMap(([scope, declared]) =>
        Array.from(declared, ([name, alias]) => {
            return { alias, name, scope };
        }),
    );

    // The files the targets are in may have changed since the last build, while this one did not.
    for (const { alias, name, scope } of aliases) setMeanings(scope, name, alias);

    for (const { alias, name, scope } of aliases) {
        const target = outwardTarget(alias, scopes);

        if (target && target.length > 1) setMeanings(scope, name, alias, meaningsOf(target));
    }
};

/**
 * The scopes of each namespace block: for every level around it, what the blocks of that namespace share and what
 * the block declares itself.
 */
const collectNamespaceScopes = (statements: t.ProgramStatement[]): NamespaceScopes => {
    const byPath = new Map<string, Scope>();
    const scopes: NamespaceScopes = { aliases: new Map(), blocks: new Map(), declared: new Map(), members: byPath };

    const sharedScope = (path: string): Scope => {
        let scope = byPath.get(path);

        if (!scope) {
            scope = new Map();
            byPath.set(path, scope);
        }

        return scope;
    };

    const visit = (node: t.Node, parentPath: string, outer: Scope[]): void => {
        // Members are in scope in the initializers, across merged declarations and a namespace of the same name.
        if (node.type === "TSEnumDeclaration") {
            const members = sharedScope(`${parentPath}.${node.id.name}`);

            for (const { id } of node.body.members) {
                if (id.type !== "TemplateLiteral") declareMember(scopes, members, nameOf(id), ["value"]);
            }

            scopes.blocks.set(node, [...outer, members]);
        }

        if (node.type !== "TSModuleDeclaration" || node.body?.type !== "TSModuleBlock") return;

        // The members of `declare global` hide outer names inside its blocks, like those of a namespace.
        const isGlobal = node.kind === "global";
        const segments = isGlobal ? ["global"] : idSegments(node.id);
        const chain = [...outer];
        let path = parentPath;

        for (const [index, segment] of segments.entries()) {
            path += `.${segment}`;

            const scope = sharedScope(path);

            if (index < segments.length - 1) declareMember(scopes, scope, segments[index + 1], ["namespace", "value"]);

            chain.push(scope);
        }

        const inside = [...chain, blockScopes(node.body, chain, sharedScope(path), scopes)];

        scopes.blocks.set(node.body, inside);

        for (const statement of node.body.body) visit(unwrapExport(statement), path, inside);
    };

    for (const statement of statements) visit(unwrapExport(statement), "", []);

    narrowAliasMeanings(scopes, (target) => memberMeanings(scopes, target));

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

/** Everything the statements declare, exported or not. */
const declaredScope = (statements: t.ProgramStatement[]): Scope => {
    const scope: Scope = new Map();

    for (const statement of statements) {
        for (const [name, meanings] of declaredNames(statement)) declare(scope, name, meanings);
    }

    return scope;
};

/**
 * The alias naming an outer entity that `alias` stands for, following aliases of aliases. `undefined` when it stands
 * for something declared inside a namespace, which the bundler neither links nor renames.
 */
const outwardAlias = (alias: Alias, scopes: NamespaceScopes, seen = new Set<Alias>()): Alias | undefined => {
    if (seen.has(alias)) return undefined;

    seen.add(alias);

    const [root] = alias.target;
    const scope = declaringScope(alias, root);

    if (!scope) return alias;

    const next = scopes.aliases.get(scope)?.get(root);

    return next && outwardAlias(next, scopes, seen);
};

/**
 * Follows a walk and tells which names are bound around the current node: by namespaces, type parameter lists,
 * mapped type keys, `infer` types and signature parameters. A reference to one of them is not a reference to an
 * outer declaration.
 */
const createScopeTracker = (
    namespaceScopes: NamespaceScopes,
): {
    /** The alias `name` refers to here, when the declaration it finds is one. */
    aliasFor: (name: string, meaning: Meaning | "any") => Alias | undefined;
    /** The scopes around the current node. */
    around: () => Scope[];
    declares: (name: string, meaning: Meaning | "any") => boolean;
    /** Whether a namespace around the current node declares the name itself, and not only through an alias. */
    declaresMember: (name: string, meaning: Meaning | "any") => boolean;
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
        aliasFor(name, meaning) {
            const scope = around().findLast((candidate) => isDeclaredIn([candidate], name, meaning));

            return scope && namespaceScopes.aliases.get(scope)?.get(name);
        },
        around,
        declares: (name, meaning) => isDeclaredIn(around(), name, meaning),
        declaresMember: (name, meaning) =>
            isDeclaredIn(
                around().flatMap((scope) => namespaceScopes.declared.get(scope) ?? []),
                name,
                meaning,
            ),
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

/** The children of a node where an identifier refers to a binding, rather than declaring or naming a member. */
const referringChildren = (node: t.Node): unknown[] => {
    switch (node.type) {
        case "BinaryExpression":
        case "LogicalExpression": {
            return [node.left, node.right];
        }
        case "ClassDeclaration": {
            return [node.superClass];
        }
        case "MemberExpression": {
            return node.computed ? [node.object, node.property] : [node.object];
        }
        case "ParenthesizedExpression":
        case "TSClassImplements":
        case "TSInterfaceHeritage": {
            return [node.expression];
        }
        case "TemplateLiteral": {
            return node.expressions;
        }
        case "TSEnumMember": {
            return [node.initializer];
        }
        case "TSImportEqualsDeclaration": {
            return [node.moduleReference];
        }
        case "TSQualifiedName": {
            return [node.left];
        }
        case "TSTypeQuery": {
            return [node.exprName];
        }
        case "TSTypeReference": {
            return [node.typeName];
        }
        case "UnaryExpression": {
            return [node.argument];
        }
        case "VariableDeclarator": {
            return [node.init];
        }
        default: {
            return "computed" in node && node.computed && "key" in node ? [node.key] : [];
        }
    }
};

/** A reference whose name an alias around it has, in a meaning that alias lacks. A property, so that copies keep it. */
type PastAlias = t.Node & { isPastAlias?: boolean };

const isPastAlias = (node: PastAlias): boolean => node.isPastAlias === true;

const setPastAlias = (node: PastAlias, value: boolean): void => {
    node.isPastAlias = value;
};

/**
 * The plain declaration or import each alias ends up naming, through other aliases, which `import x = y` may not
 * express.
 */
const unbindableTargets = (program: t.Program, scopes: NamespaceScopes): Map<Alias, t.IdentifierReference> => {
    const meanings: Scope = new Map();

    for (const statement of program.body) {
        // What an import brings cannot be told from here, and only re-exporting works for all of it.
        for (const [name, spaces] of declaredNames(statement)) declare(meanings, name, statement.type === "ImportDeclaration" ? [] : spaces);
    }

    const targetOf = (alias: Alias, seen: Set<Alias>): t.IdentifierReference | undefined => {
        const reference = alias.statement.moduleReference;

        if (reference.type !== "Identifier" || seen.has(alias)) return undefined;

        seen.add(alias);

        const scope = alias.chain.findLast((candidate) => candidate.has(reference.name));

        if (!scope) return meanings.get(reference.name)?.has("namespace") === false ? reference : undefined;

        const next = scopes.aliases.get(scope)?.get(reference.name);

        return next && targetOf(next, seen);
    };
    const targets = new Map<Alias, t.IdentifierReference>();

    for (const declared of scopes.aliases.values()) {
        for (const alias of declared.values()) {
            const target = targetOf(alias, new Set());

            if (target) targets.set(alias, target);
        }
    }

    return targets;
};

/**
 * `import x = y` needs `y` to be a namespace. Bundling can turn the target into a plain declaration or an import:
 * references to such an alias then name the target, an exported one becomes `export { y as x }`, and a private one
 * is removed.
 */
const rewriteNamespaceAliases = (program: t.Program): void => {
    // The declarations are kept for the next generation, where the names may differ, so copies are rewritten.
    program.body = program.body.map((statement) => (statement.type === "TSModuleDeclaration" ? structuredClone(statement) : statement));

    const scopes = collectNamespaceScopes(program.body);
    const targets = unbindableTargets(program, scopes);

    if (targets.size === 0) return;

    const byStatement = new Map<t.Node, t.IdentifierReference>(Array.from(targets, ([alias, target]) => [alias.statement, target]));
    const tracker = createScopeTracker(scopes);

    walk(program, {
        enter(node, context) {
            tracker.enter(node, context.parent);
        },
        leave(node, context) {
            if (node.type === "Identifier" && context.parent && !isPastAlias(node) && referringChildren(context.parent).includes(node)) {
                const alias = tracker.aliasFor(node.name, "any");

                node.name = (alias && targets.get(alias)?.name) ?? node.name;
            } else if (node.type === "ExportNamedDeclaration" && !node.declaration && !node.source) {
                // A list naming a private alias, which is going away, names its target instead.
                for (const specifier of node.specifiers) {
                    const alias = tracker.aliasFor(nameOf(specifier.local), "any");
                    const target = alias && targets.get(alias);

                    if (target) specifier.local = b.Identifier({ name: target.name });
                }
            }

            tracker.leave(node);
        },
    });

    walk(program, {
        TSModuleBlock(block) {
            // A block that gets its first export list has to spell out the exports it had implicitly.
            const isFirstExportList =
                !hasExportStatement(block)
                && block.body.some(
                    (statement) => statement.type === "ExportNamedDeclaration" && statement.declaration !== null && byStatement.has(statement.declaration),
                );
            const body = block.body.flatMap((statement): typeof block.body => {
                const isExported = statement.type === "ExportNamedDeclaration";
                const alias = isExported ? statement.declaration : statement;
                const target = alias && byStatement.get(alias);

                if (!target || alias.type !== "TSImportEqualsDeclaration") return [statement];

                if (!isExported) return [];

                return [
                    b.ExportNamedDeclaration({
                        attributes: [],
                        declaration: null,
                        source: null,
                        specifiers: [b.ExportSpecifier({ exported: alias.id, local: b.Identifier({ name: target.name }) })],
                    }),
                ];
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

export type { Alias, NamespaceScopes, Scope };
export {
    collectNamespaceScopes,
    createScopeTracker,
    declaredScope,
    isDeclaredIn,
    lookupMeaning,
    memberMeanings,
    narrowAliasMeanings,
    outwardAlias,
    rewriteNamespaceAliases,
    rootIdentifier,
    setPastAlias,
};
