/**
 * Namespaces and type parameters declare names of their own, which the bundler cannot see: their bodies never
 * reach the code it links. This module tells references to those names apart from references to outer bindings,
 * and keeps the bundler from giving an outer binding a name that one of them would hide.
 */
import { b, bindingIdentifiers, nameOf, walk } from "yuku-ast";
import type * as t from "yuku-parser";

/** The declaration space a name lives in, or a reference looks in. */
export type Meaning = "namespace" | "type" | "value";

/** The names one namespace declares, with their meanings. Every block of the same namespace shares it. */
export type Scope = Map<string, Set<Meaning>>;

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
export const declaredNames = (statement: t.ProgramStatement): [string, Meaning[]][] => {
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
            return node.declarations.flatMap((declaration) =>
                bindingIdentifiers(declaration.id as t.BindingPattern).map(({ name }): [string, Meaning[]] => [name, ["value"]]),
            );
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
export const collectNamespaceScopes = (statements: t.ProgramStatement[]): Map<t.Node, Scope[]> => {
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
            path = `${path}.${segment}`;

            const scope = scopeAt(path);

            if (index < segments.length - 1) declare(scope, segments[index + 1], ["namespace", "value"]);

            chain.push(scope);
        }

        if (!isGlobal) byBlock.set(node.body, chain);

        for (const statement of node.body.body) {
            if (!isGlobal) {
                for (const [name, meanings] of declaredNames(statement)) declare(chain.at(-1)!, name, meanings);
            }

            visit(unwrapExport(statement), path);
        }
    };

    for (const statement of statements) visit(unwrapExport(statement), "");

    return byBlock;
};

/** The type parameters a node introduces, if any. */
export const typeParameterNames = (node: t.Node): string[] | undefined => {
    const declaration = "typeParameters" in node ? (node.typeParameters as t.TSTypeParameterDeclaration | null | undefined) : undefined;

    return declaration?.type === "TSTypeParameterDeclaration" ? declaration.params.map(({ name }) => name.name) : undefined;
};

/** The identifier a reference starts from: `a` in `a.b.c`. */
export const rootIdentifier = (node: t.Node): t.IdentifierReference | undefined => {
    if (node.type === "MemberExpression") return rootIdentifier(node.object);

    return node.type === "Identifier" ? (node as t.IdentifierReference) : undefined;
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
            let qualifier: t.Node | null | undefined = node.qualifier;

            while (qualifier?.type === "TSQualifiedName") qualifier = qualifier.left;

            if (qualifier?.type === "Identifier" && inner.has(qualifier.name)) candidates.push({ name: qualifier.name, source: node.source.value });
        },
    });

    const names: string[] = [];

    for (const { name, source } of candidates) {
        if (await isSelf(source)) names.push(name);
    }

    return names;
};

/** Renames what a top-level statement declares; reports whether anything changed. */
const renameDeclaration = (node: t.Node, renames: Map<string, string>): boolean => {
    let identifiers: t.Node[] = [];

    if (node.type === "VariableDeclaration") {
        identifiers = node.declarations.flatMap((declaration) => bindingIdentifiers(declaration.id as t.BindingPattern));
    } else if ("id" in node && node.id) {
        identifiers = [node.id as t.Node];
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

/**
 * A namespace member name is reserved by referencing it as a global (see the plugin's transform). A binding of
 * the same name in this module would catch that reference, so it is renamed here: import aliases always, and
 * declarations when a self-import has to reach them past a member. Exports keep their names.
 *
 * Rewrites the declarations, imports and export statements, and returns the renames for the references.
 */
export const renameHiddenBindings = async (
    program: t.Program,
    namespaceScopes: Map<t.Node, Scope[]>,
    isSelf: (source: string) => Promise<boolean>,
): Promise<Map<string, string>> => {
    const renames = new Map<string, string>();
    const inner = new Set<string>();

    for (const statement of program.body) {
        for (const name of collectInnerNames(statement, namespaceScopes)) inner.add(name);
    }

    if (inner.size === 0) return renames;

    const taken = new Set([...inner, ...program.body.flatMap((statement) => declaredNames(statement).map(([name]) => name))]);
    const rename = (name: string): void => {
        if (renames.has(name)) return;

        let index = 1;

        while (taken.has(`${name}$${String(index)}`)) index += 1;

        const next = `${name}$${String(index)}`;

        taken.add(next);
        renames.set(name, next);
    };

    const declarations = new Set<string>();

    for (const statement of program.body) {
        if (statement.type === "ImportDeclaration") {
            for (const specifier of statement.specifiers) {
                if (inner.has(specifier.local.name)) rename(specifier.local.name);
            }
        } else {
            for (const [name] of declaredNames(statement)) declarations.add(name);
        }
    }

    for (const statement of program.body) {
        for (const name of await collectHiddenSelfImports(statement, namespaceScopes, isSelf)) {
            if (declarations.has(name)) rename(name);
        }
    }

    if (renames.size === 0) return renames;

    const renamed = (name: string): t.IdentifierReference => b.Identifier({ name: renames.get(name) ?? name }) as t.IdentifierReference;
    const exportedInline = new Set<string>();

    for (const [index, statement] of program.body.entries()) {
        if (statement.type === "ImportDeclaration") {
            for (const specifier of statement.specifiers) {
                // The local may be the very node that names the imported binding, so it is replaced, not edited.
                if (renames.has(specifier.local.name)) specifier.local = renamed(specifier.local.name) as unknown as t.BindingIdentifier;
            }
        } else if (statement.type === "ExportNamedDeclaration" && statement.declaration) {
            const names = declaredNames(statement.declaration as t.ProgramStatement).map(([name]) => name);

            if (renameDeclaration(statement.declaration, renames)) {
                // `export declare const x` would export the new name, so the export moves to a specifier.
                for (const name of names) exportedInline.add(name);

                statement.declaration.comments = statement.comments;
                program.body[index] = statement.declaration as t.ProgramStatement;
            }
        } else if (statement.type === "ExportNamedDeclaration" && !statement.source) {
            for (const specifier of statement.specifiers) {
                const local = nameOf(specifier.local);

                if (renames.has(local)) specifier.local = renamed(local);
            }
        } else if (statement.type === "ExportDefaultDeclaration" && statement.declaration.type === "Identifier") {
            if (renames.has(statement.declaration.name)) statement.declaration = renamed(statement.declaration.name);
        } else if (statement.type === "ExportDefaultDeclaration") {
            renameDeclaration(statement.declaration, renames);
        } else if (statement.type === "TSExportAssignment" && statement.expression.type === "Identifier") {
            if (renames.has(statement.expression.name)) statement.expression = renamed(statement.expression.name);
        } else {
            renameDeclaration(statement, renames);
        }
    }

    if (exportedInline.size > 0) {
        program.body.push(
            b.ExportNamedDeclaration({
                attributes: [],
                declaration: null,
                source: null,
                specifiers: Array.from(exportedInline, (name) =>
                    b.ExportSpecifier({ exported: b.Identifier({ name }) as t.IdentifierReference, local: renamed(name) }),
                ),
            }),
        );
    }

    return renames;
};

/**
 * `export import x = y` needs `y` to be a namespace or an import. Bundling can turn it into a plain local
 * declaration, so those aliases become `export { y as x }`, which re-exports whatever `y` is.
 */
export const rewriteNamespaceAliases = (program: t.Program): void => {
    const meanings: Scope = new Map();

    for (const statement of program.body) {
        for (const [name, spaces] of declaredNames(statement)) declare(meanings, name, spaces);
    }

    walk(program, {
        TSModuleBlock(block) {
            let isRewritten = false;
            const body = block.body.map((statement): t.ProgramStatement => {
                const alias = statement.type === "ExportNamedDeclaration" ? statement.declaration : undefined;

                if (alias?.type !== "TSImportEqualsDeclaration" || alias.moduleReference.type !== "Identifier") return statement;

                const target = meanings.get(alias.moduleReference.name);

                if (!target || target.has("namespace")) return statement;

                isRewritten = true;

                return b.ExportNamedDeclaration({
                    attributes: [],
                    declaration: null,
                    source: null,
                    specifiers: [b.ExportSpecifier({ exported: alias.id as unknown as t.IdentifierReference, local: alias.moduleReference })],
                });
            });

            if (!isRewritten) return;

            // An export statement ends the implicit export of the other members, so they need the modifier.
            block.body = body.map((statement) =>
                statement.type === "ExportNamedDeclaration" || statement.type === "TSImportEqualsDeclaration" || statement.type === "ImportDeclaration"
                    ? statement
                    : (b.ExportNamedDeclaration({
                          attributes: [],
                          declaration: statement as t.Declaration,
                          source: null,
                          specifiers: [],
                      }) as t.ProgramStatement),
            ) as typeof block.body;
        },
    });
};
