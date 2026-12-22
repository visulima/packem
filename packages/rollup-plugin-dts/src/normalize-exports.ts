/* eslint-disable no-param-reassign, unicorn/no-null, no-secrets/no-secrets -- this rewrites the parsed input in place, ESTree spells absence `null`, and node type names look like secrets */

/**
 * Export forms that are valid in a declaration file but have no JavaScript equivalent. They are rewritten on the
 * parsed input, before anything reads its exports.
 */
import { b, is, nameOf, walk } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";
import { parse } from "yuku-parser";

import { declaredNames } from "./namespace-scope";

const wrapInExport = (declaration: t.ProgramStatement): t.ProgramStatement => {
    const wrapper = b.ExportNamedDeclaration({
        attributes: [],
        declaration: declaration as t.Declaration,
        source: null,
        specifiers: [],
    }) as t.ProgramStatement;

    wrapper.comments = declaration.comments;

    return wrapper;
};

/**
 * A declaration file module without an export statement (`export {}`, `export { a }`, `export * from`,
 * `export default a`) exports every declaration, `export` or not.
 */
const exportImplicitDeclarations = (program: t.Program): void => {
    let isModule = false;

    for (const statement of program.body) {
        if (statement.type === "ExportAllDeclaration" || statement.type === "TSExportAssignment") return;

        if (statement.type === "ExportNamedDeclaration" && !statement.declaration) return;

        // `export default a` is an export statement. A default-exported declaration is not, but generators leave
        // the `export {}` marker out next to one without meaning to publish their private declarations.
        if (statement.type === "ExportDefaultDeclaration") return;

        isModule ||= statement.type === "ImportDeclaration" || statement.type === "ExportNamedDeclaration";
    }

    if (!isModule) return;

    program.body = program.body.map((statement) => {
        // Import aliases stay local, and `declare global` / `declare module "…"` augment rather than declare.
        const isDeclaration = statement.type !== "ImportDeclaration" && statement.type !== "TSImportEqualsDeclaration";

        return isDeclaration && declaredNames(statement).length > 0 && statement.type !== "ExportNamedDeclaration" ? wrapInExport(statement) : statement;
    });
};

/** `declare const name: typeof local`, exported, with every position taken from the specifier it replaces. */
const aliasDeclaration = (name: string, local: string, specifier: t.ExportSpecifier): t.ProgramStatement => {
    const [statement] = parse(`export declare const ${name}: typeof ${local};`, { lang: "dts", sourceType: "module" }).program.body;

    walk(statement, {
        enter(node) {
            node.start = specifier.start;
            node.end = specifier.end;
        },
    });

    return statement;
};

/**
 * `export interface Thing` next to `export { impl as Thing }` puts a type and a value under one name. The bundler
 * allows one binding per export, so the value gets a declaration of that name, which merges with the type.
 */
const mergeAliasedValueExports = (program: t.Program): void => {
    const exportedTypes = new Set<string>();
    const values = new Set<string>();

    for (const statement of program.body) {
        for (const [name, meanings] of declaredNames(statement)) {
            if (meanings.includes("value")) values.add(name);
            else if (statement.type === "ExportNamedDeclaration") exportedTypes.add(name);
        }
    }

    if (exportedTypes.size === 0) return;

    const aliases: t.ProgramStatement[] = [];

    for (const statement of program.body) {
        if (statement.type !== "ExportNamedDeclaration" || statement.declaration || statement.source || statement.exportKind === "type") continue;

        statement.specifiers = statement.specifiers.filter((specifier) => {
            const exported = nameOf(specifier.exported);
            const local = nameOf(specifier.local);

            if (specifier.exportKind === "type" || exported === local || !exportedTypes.has(exported) || values.has(exported)) return true;

            // A string or `default` name cannot be declared.
            if (!is.Identifier(specifier.exported) || exported === "default") return true;

            aliases.push(aliasDeclaration(exported, local, specifier));

            return false;
        });
    }

    program.body.push(...aliases);
};

export { exportImplicitDeclarations, mergeAliasedValueExports };
