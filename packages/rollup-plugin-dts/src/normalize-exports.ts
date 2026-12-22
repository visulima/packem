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
 * The declarations a file exports without saying so: a declaration file module without an export statement
 * (`export {}`, `export { a }`, `export * from`, `export default a`) exports every declaration, `export` or not.
 */
const implicitExports = (program: t.Program): Set<t.ProgramStatement> => {
    let isModule = false;

    for (const statement of program.body) {
        if (statement.type === "ExportAllDeclaration" || statement.type === "TSExportAssignment") return new Set();

        if (statement.type === "ExportNamedDeclaration" && !statement.declaration) return new Set();

        // `export default a` is an export statement. A default-exported declaration is not, but generators leave
        // the `export {}` marker out next to one without meaning to publish their private declarations.
        if (statement.type === "ExportDefaultDeclaration") return new Set();

        isModule ||= statement.type === "ImportDeclaration" || statement.type === "ExportNamedDeclaration";
    }

    if (!isModule) return new Set();

    return new Set(
        program.body.filter(
            (statement) =>
                // Import aliases stay local, and `declare global` / `declare module "…"` augment rather than declare.
                statement.type !== "ImportDeclaration"
                && statement.type !== "TSImportEqualsDeclaration"
                && statement.type !== "ExportNamedDeclaration"
                && declaredNames(statement).length > 0,
        ),
    );
};

const exportImplicitDeclarations = (program: t.Program): void => {
    const implicit = implicitExports(program);

    program.body = program.body.map((statement) => (implicit.has(statement) ? wrapInExport(statement) : statement));
};

/**
 * Implicit exports are there to be imported by name. Passed on by `export * from`, one could collide with a sibling
 * file's explicit export of that name, and the bundler would drop both. So a star of a file that has any lists its
 * explicit exports instead. `readModule` returns the parsed file, when the source is a declaration file on disk.
 */
const narrowImplicitStarExports = async (program: t.Program, readModule: (source: string) => Promise<t.Program | undefined>): Promise<void> => {
    program.body = await Promise.all(
        program.body.map(async (statement) => {
            if (statement.type !== "ExportAllDeclaration" || statement.exported) return statement;

            const target = await readModule(statement.source.value);

            if (!target || implicitExports(target).size === 0) return statement;

            const names = new Set(
                target.body.flatMap((node) => (node.type === "ExportNamedDeclaration" ? declaredNames(node).map(([name]) => name) : [])),
            );

            return b.ExportNamedDeclaration({
                attributes: [],
                declaration: null,
                exportKind: statement.exportKind,
                source: statement.source,
                specifiers: Array.from(names, (name) => b.ExportSpecifier({ exported: b.Identifier({ name }), local: b.Identifier({ name }) })),
            });
        }),
    );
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

export { exportImplicitDeclarations, mergeAliasedValueExports, narrowImplicitStarExports };
