/* eslint-disable no-param-reassign, unicorn/no-null, no-secrets/no-secrets -- like the transform it serves, this rewrites ESTree nodes in place, ESTree spells absence `null`, and node type names look like secrets */

/**
 * Namespaces and type parameters declare names of their own, which the bundler cannot see: their bodies never
 * reach the code it links. This module tells references to those names apart from references to outer bindings,
 * and keeps the bundler from giving an outer binding a name that one of them would hide.
 */
import { b, bindingIdentifiers, nameOf, walk } from "yuku-ast";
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

/** The scopes each namespace block opens (two or more for `namespace A.B`). */
const collectNamespaceScopes = (statements: t.ProgramStatement[]): Map<t.Node, Scope[]> => {
    const byPath = new Map<string, Scope>();
    const byBlock = new Map<t.Node, Scope[]>();

    const scopeAt = (path: string): Scope => {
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

            const scope = scopeAt(path);

            if (index < segments.length - 1) declare(scope, segments[index + 1], ["namespace", "value"]);

            chain.push(scope);
        }

        if (!isGlobal) byBlock.set(node.body, chain);

        const innermost = scopeAt(path);

        for (const statement of node.body.body) {
            if (!isGlobal) {
                for (const [name, meanings] of declaredNames(statement)) declare(innermost, name, meanings);
            }

            visit(unwrapExport(statement), path);
        }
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

/**
 * Follows a walk and tells which names are bound around the current node: by namespaces, type parameter lists,
 * mapped type keys, `infer` types and signature parameters. A reference to one of them is not a reference to an
 * outer declaration.
 */
const createScopeTracker = (
    namespaceScopes: Map<t.Node, Scope[]>,
): {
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
        declares: (name, meaning) =>
            stack.some(({ scope }) => {
                const meanings = scope.get(name);

                return meanings !== undefined && (meaning === "any" || meanings.has(meaning));
            }),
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

/** Every name a namespace member or type parameter declares anywhere inside the statement. */
const collectInnerNames = (statement: t.Node, namespaceScopes: Map<t.Node, Scope[]>): Set<string> => {
    const names = new Set<string>();

    walk(statement, {
        enter(node) {
            for (const scope of namespaceScopes.get(node) ?? []) {
                for (const name of scope.keys()) names.add(name);
            }

            for (const name of typeParameterNames(node) ?? []) names.add(name);
        },
    });

    return names;
};

/** `a` in the entity name `a.b.c`. */
const rootName = (name: t.TSImportTypeQualifier): string => (name.type === "TSQualifiedName" ? rootName(name.left as t.TSImportTypeQualifier) : name.name);

/**
 * The names a `import("./self").name` inside a statement reaches for while a namespace member or type parameter
 * of that name is in scope.
 */
const collectHiddenSelfImports = async (
    statement: t.Node,
    namespaceScopes: Map<t.Node, Scope[]>,
    isSelf: (source: string) => Promise<boolean>,
): Promise<string[]> => {
    const inner = collectInnerNames(statement, namespaceScopes);
    const candidates: { name: string; source: string }[] = [];

    walk(statement, {
        TSImportType(node) {
            const root = node.qualifier && rootName(node.qualifier);

            if (root && inner.has(root)) candidates.push({ name: root, source: node.source.value });
        },
    });

    const isSelfByCandidate = await Promise.all(candidates.map(({ source }) => isSelf(source)));

    return candidates.flatMap(({ name }, index) => (isSelfByCandidate[index] ? [name] : []));
};

/** Renames what a top-level statement declares; reports whether anything changed. */
const renameDeclaration = (node: t.Node, renames: Map<string, string>): boolean => {
    let identifiers: t.Node[] = [];

    if (node.type === "VariableDeclaration") {
        identifiers = node.declarations.flatMap((declaration) => bindingIdentifiers(declaration.id));
    } else if ("id" in node && node.id) {
        identifiers = [node.id];
    }

    let isRenamed = false;

    for (const identifier of identifiers) {
        if (identifier.type !== "Identifier") continue;

        const next = renames.get(identifier.name);

        if (next) {
            identifier.name = next;
            isRenamed = true;
        }
    }

    return isRenamed;
};

/** Picks a free name for each binding of the module that would catch a reserved global reference. */
const chooseRenames = async (
    program: t.Program,
    namespaceScopes: Map<t.Node, Scope[]>,
    isSelf: (source: string) => Promise<boolean>,
): Promise<Map<string, string>> => {
    const inner = new Set(program.body.flatMap((statement) => [...collectInnerNames(statement, namespaceScopes)]));
    const renames = new Map<string, string>();

    if (inner.size === 0) return renames;

    const imports = program.body.flatMap((statement) => (statement.type === "ImportDeclaration" ? statement.specifiers.map(({ local }) => local.name) : []));
    const declarations = new Set(
        program.body.flatMap((statement) => (statement.type === "ImportDeclaration" ? [] : declaredNames(statement).map(([name]) => name))),
    );
    const hidden = await Promise.all(program.body.map((statement) => collectHiddenSelfImports(statement, namespaceScopes, isSelf)));
    const taken = new Set([...inner, ...imports, ...declarations]);
    const colliding = new Set([...imports.filter((local) => inner.has(local)), ...hidden.flat().filter((target) => declarations.has(target))]);

    for (const name of colliding) {
        let index = 1;

        while (taken.has(`${name}$${String(index)}`)) index += 1;

        const next = `${name}$${String(index)}`;

        taken.add(next);
        renames.set(name, next);
    }

    return renames;
};

/** A new reference to take the place of `node`, when it names a renamed binding. */
const renamedReference = (node: t.Node, renames: Map<string, string>): t.IdentifierReference | undefined => {
    const next = node.type === "Identifier" ? renames.get(node.name) : undefined;

    return next === undefined ? undefined : b.Identifier({ name: next });
};

/** Renames the locals an import binds, or an export list refers to. */
const renameSpecifiers = (statement: t.ExportNamedDeclaration | t.ImportDeclaration, renames: Map<string, string>): void => {
    // Another module's names are not this one's bindings.
    if (statement.type === "ExportNamedDeclaration" && statement.source) return;

    for (const specifier of statement.specifiers) {
        // The local may be the very node that names the imported or exported binding, so it is replaced, not edited.
        const next = renames.get(nameOf(specifier.local));

        if (next) specifier.local = b.Identifier({ name: next });
    }
};

/**
 * Renames what one top-level statement declares, imports or exports. Returns the statement to keep in its place
 * and the names it no longer exports inline.
 */
const renameStatement = (statement: t.ProgramStatement, renames: Map<string, string>): { exported: string[]; statement: t.ProgramStatement } => {
    if (statement.type === "ImportDeclaration" || (statement.type === "ExportNamedDeclaration" && !statement.declaration)) {
        renameSpecifiers(statement, renames);
    } else if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
        const { declaration } = statement;
        const names = declaredNames(declaration as t.ProgramStatement).map(([name]) => name);

        if (renameDeclaration(declaration, renames)) {
            // `export declare const x` would export the new name, so the export moves to a specifier.
            declaration.comments = statement.comments;

            return { exported: names, statement: declaration };
        }
    } else if (statement.type === "ExportDefaultDeclaration") {
        const next = renamedReference(statement.declaration, renames);

        if (next) statement.declaration = next;
        else renameDeclaration(statement.declaration, renames);
    } else if (statement.type === "TSExportAssignment") {
        statement.expression = renamedReference(statement.expression, renames) ?? statement.expression;
    } else {
        renameDeclaration(statement, renames);
    }

    return { exported: [], statement };
};

/**
 * A namespace member name is reserved by referencing it as a global (see the plugin's transform). A binding of
 * the same name in this module would catch that reference, so it is renamed here: import aliases always, and
 * declarations when a self-import has to reach them past a member. Exports keep their names.
 *
 * Rewrites the declarations, imports and export statements, and returns the renames for the references.
 */
const renameHiddenBindings = async (
    program: t.Program,
    namespaceScopes: Map<t.Node, Scope[]>,
    isSelf: (source: string) => Promise<boolean>,
): Promise<Map<string, string>> => {
    const renames = await chooseRenames(program, namespaceScopes, isSelf);

    if (renames.size === 0) return renames;

    const results = program.body.map((statement) => renameStatement(statement, renames));
    const specifiers = [...new Set(results.flatMap(({ exported }) => exported))].map((name) =>
        b.ExportSpecifier({ exported: b.Identifier({ name }), local: b.Identifier({ name: renames.get(name) ?? name }) }),
    );

    program.body = results.map(({ statement }) => statement);

    if (specifiers.length > 0) {
        program.body.push(b.ExportNamedDeclaration({ attributes: [], declaration: null, source: null, specifiers }));
    }

    return renames;
};

/**
 * `export import x = y` needs `y` to be a namespace or an import. Bundling can turn it into a plain local
 * declaration, so those aliases become `export { y as x }`, which re-exports whatever `y` is.
 */
const rewriteNamespaceAliases = (program: t.Program): void => {
    const meanings: Scope = new Map();

    for (const statement of program.body) {
        for (const [name, spaces] of declaredNames(statement)) declare(meanings, name, spaces);
    }

    walk(program, {
        TSModuleBlock(block) {
            const body = block.body.map((statement): (typeof block.body)[number] => {
                const alias = statement.type === "ExportNamedDeclaration" ? statement.declaration : undefined;

                if (alias?.type !== "TSImportEqualsDeclaration" || alias.moduleReference.type !== "Identifier") return statement;

                const target = meanings.get(alias.moduleReference.name);

                if (!target || target.has("namespace")) return statement;

                return b.ExportNamedDeclaration({
                    attributes: [],
                    declaration: null,
                    source: null,
                    specifiers: [b.ExportSpecifier({ exported: alias.id, local: alias.moduleReference })],
                });
            });

            if (body.every((statement, index) => statement === block.body[index])) return;

            // An export statement ends the implicit export of the other members, so they need the modifier.
            block.body = body.map((statement) =>
                statement.type === "ExportNamedDeclaration" || statement.type === "TSImportEqualsDeclaration" || statement.type === "ImportDeclaration"
                    ? statement
                    : b.ExportNamedDeclaration({ attributes: [], declaration: statement as t.Declaration, source: null, specifiers: [] }),
            );
        },
    });
};

export type { Meaning, Scope };
export { collectNamespaceScopes, createScopeTracker, declaredNames, renameHiddenBindings, rewriteNamespaceAliases, rootIdentifier, typeParameterNames };
