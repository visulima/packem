/**
 * Implicit exports of a declaration file are there to be imported by name. Passed on by `export * from`, one could
 * collide with a sibling file's explicit export. So a star of such a file goes through a virtual module that
 * re-exports only what the file marks with `export`. It stays a star, so the bundler's own rules apply: the
 * importer's exports shadow it, and two stars exporting one name are ambiguous.
 *
 * What a file marks is read from the text the bundler has of it, which other plugins may have supplied.
 */
import type { PluginContext, ResolvedId } from "rollup";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

import { declaredNames } from "./declarations";
import { hasImplicitExports } from "./normalize-exports";

const PREFIX = "\0dts-explicit:";

/** The module meta holding the explicit export names of a file with implicit ones, and nothing for any other. */
const META_KEY = "dtsExplicitExports";

/** The id ends with the file's own, so that it is treated as a declaration file. */
const explicitViewId = (file: string): string => `${PREFIX}${file}`;

const isExplicitViewId = (id: string): boolean => id.startsWith(PREFIX);

/** To be read before the implicit exports of a file are written out. */
const explicitExportsMeta = (program: t.Program): Record<string, string[] | undefined> => {
    if (!hasImplicitExports(program)) return { [META_KEY]: undefined };

    const names = program.body.flatMap((node) => (node.type === "ExportNamedDeclaration" ? declaredNames(node).map(([name]) => name) : []));

    return { [META_KEY]: [...new Set(names)] };
};

/** The file behind a view, and the view's source. */
const loadExplicitView = async (context: PluginContext, id: string): Promise<{ code: string; file: string }> => {
    const file = id.slice(PREFIX.length);
    const { meta } = await context.load({ id: file });
    const names = meta[META_KEY] as string[] | undefined;

    return { code: `export ${names ? `{ ${names.join(", ")} }` : "*"} from ${JSON.stringify(file)};\n`, file };
};

/**
 * Tells the transform of a module whether a module it stars needs a view. That takes the other module transformed, so
 * files starring each other would wait for each other forever. A module that is waiting has an `export * from` of its
 * own, and so no implicit exports: the one closing such a circle needs no answer from it.
 */
const createViewCheck = (): ((context: PluginContext, importer: string, target: ResolvedId) => Promise<boolean>) => {
    const waiting = new Map<string, Set<string>>();
    const waitsFor = (from: string, to: string, seen: Set<string>): boolean =>
        from === to || [...(waiting.get(from) ?? [])].some((next) => !seen.has(next) && waitsFor(next, to, seen.add(next)));

    return async (context, importer, target) => {
        if (waitsFor(target.id, importer, new Set())) return false;

        const targets = waiting.get(importer) ?? new Set<string>();

        waiting.set(importer, targets.add(target.id));

        try {
            const { meta } = await context.load(target);

            return Boolean(meta[META_KEY]);
        } finally {
            targets.delete(target.id);
        }
    };
};

export { createViewCheck, explicitExportsMeta, explicitViewId, isExplicitViewId, loadExplicitView };
