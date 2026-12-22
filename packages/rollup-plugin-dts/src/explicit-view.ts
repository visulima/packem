/**
 * Implicit exports of a declaration file are there to be imported by name. Passed on by `export * from`, one could
 * collide with a sibling file's explicit export. So a star of such a file goes through a virtual module that
 * re-exports only what the file marks with `export`. It stays a star, so the bundler's own rules apply: the
 * importer's exports shadow it, and two stars exporting one name are ambiguous.
 */
import { readFile } from "node:fs/promises";

import { parse } from "yuku-parser";

import { declaredNames } from "./namespace-scope";

const PREFIX = "\0dts-explicit:";

/** The id ends with the file's own, so that it is treated as a declaration file. */
const explicitViewId = (file: string): string => `${PREFIX}${file}`;

const isExplicitViewId = (id: string): boolean => id.startsWith(PREFIX);

/** The file behind a view, and the view's source. */
const loadExplicitView = async (id: string): Promise<{ code: string; file: string }> => {
    const file = id.slice(PREFIX.length);
    const { program } = parse(await readFile(file, "utf8"), { lang: "dts", sourceType: "module" });
    const names = new Set(program.body.flatMap((node) => (node.type === "ExportNamedDeclaration" ? declaredNames(node).map(([name]) => name) : [])));

    return { code: `export { ${[...names].join(", ")} } from ${JSON.stringify(file)};\n`, file };
};

export { explicitViewId, isExplicitViewId, loadExplicitView };
