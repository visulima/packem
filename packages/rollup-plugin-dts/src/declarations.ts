/* eslint-disable unicorn/no-null, no-secrets/no-secrets -- ESTree spells absence `null`, and node type names look like secrets */

/** What a statement declares, for everything that has to tell names and their meanings apart. */
import { b, bindingIdentifiers } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

/** The declaration space a name lives in, or a reference looks in. */
type Meaning = "namespace" | "type" | "value";

/** Whether a top-level name is a type, a value, or both (class, enum, merged). */
type DeclarationMeaning = "both" | "type" | "value";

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

        // An import alias makes a value only when it is exported, and `export {}` makes none.
        if (statement.type === "TSImportEqualsDeclaration") return false;

        if (statement.type === "ExportNamedDeclaration" && !statement.declaration && statement.specifiers.length === 0) return false;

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
        case "TSEnumDeclaration":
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

const declarationMeaning = (meanings: Meaning[]): DeclarationMeaning => {
    if (!meanings.includes("value")) return "type";

    return meanings.length === 1 ? "value" : "both";
};

/** The `a` of the entity name `a.b.c`. */
const getIdFromTSEntityName = (node: t.TSTypeName): t.Identifier | t.ThisExpression => {
    if (node.type === "Identifier" || node.type === "ThisExpression") {
        return node;
    }

    return getIdFromTSEntityName(node.left);
};

/** The type parameters a node introduces, if any. */
const typeParametersOf = (node: t.Node): t.TSTypeParameter[] | undefined => {
    const declaration = "typeParameters" in node ? node.typeParameters : undefined;

    return declaration?.type === "TSTypeParameterDeclaration" ? declaration.params : undefined;
};

/** `export <declaration>`, with the declaration's comments moved in front of the `export`. */
const wrapInExport = (declaration: t.ProgramStatement): t.ProgramStatement => {
    const wrapper = b.ExportNamedDeclaration({
        attributes: [],
        declaration: declaration as t.Declaration,
        source: null,
        specifiers: [],
    }) as t.ProgramStatement;

    wrapper.comments = declaration.comments;
    // eslint-disable-next-line no-param-reassign -- moved, or the printer repeats them after the `export`
    declaration.comments = undefined;

    return wrapper;
};

export type { DeclarationMeaning, Meaning };
export { declarationMeaning, declaredNames, getIdFromTSEntityName, idSegments, typeParametersOf, unwrapExport, wrapInExport };
