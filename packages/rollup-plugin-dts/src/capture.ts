/**
 * The bundler names top-level bindings without seeing what a namespace or a type binds, so it can give an outer
 * binding a name that hides it where it is referenced. Those bindings are renamed in the rendered chunk, where the
 * final names are known. Exports keep their names.
 */
import { b, nameOf } from "yuku-ast";
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

import type { Meaning } from "./declarations";
import type { Alias, Scope } from "./namespace-scope";
import { isDeclaredIn, lookupMeaning, rootIdentifier } from "./namespace-scope";

/** Where a reference to an outer binding sits, and what the place means. */
interface ReferenceSite {
    meaning: Meaning | "any";
    /** The scopes around the site, none of which declares the name it was written with. */
    scopes: Scope[];
}

/** A reference to an outer binding, where it is written. */
interface OuterReference extends ReferenceSite {
    /** An alias around the reference that has its name, and is what it refers to unless it lacks the meaning. */
    alias?: Alias;
    /** For the target of a namespace alias: the places that use the alias, where the target may be written too. */
    aliasUses?: ReferenceSite[];
}

/** Whether the target of an alias can have a meaning. One that is not known always can. */
const targetServes = ({ meanings }: Alias, meaning: Meaning | "any"): boolean => meaning === "any" || !meanings || meanings.has(meaning);

/** A new name for each chunk binding that is hidden at one of its references, as the bundler rendered them. */
const chooseCaptureRenames = (rendered: { node: t.Node; reference: OuterReference }[], bindings: Set<string>): Map<string, string> => {
    const references = rendered.flatMap(({ node, reference }) => {
        const name = rootIdentifier(node)?.name;

        if (name === undefined) return [];

        // Only a target the bundler shortened to a bare name can replace the alias at its uses.
        const sites = node.type === "Identifier" ? [reference, ...(reference.aliasUses ?? [])] : [reference];

        return sites.map(({ meaning, scopes }) => {
            return { meaning: lookupMeaning(node, meaning), name, scopes };
        });
    });
    const captured = new Set(
        references.filter(({ meaning, name, scopes }) => bindings.has(name) && isDeclaredIn(scopes, name, meaning)).map(({ name }) => name),
    );
    const renames = new Map<string, string>();

    if (captured.size === 0) return renames;

    const taken = new Set([...bindings, ...references.flatMap(({ name, scopes }) => [name, ...scopes.flatMap((scope) => [...scope.keys()])])]);

    for (const name of captured) {
        let index = 1;

        while (taken.has(`${name}$${String(index)}`)) index += 1;

        const next = `${name}$${String(index)}`;

        taken.add(next);
        renames.set(name, next);
    }

    return renames;
};

const renameLocals = (specifiers: (t.ExportSpecifier | t.ImportDeclarationSpecifier)[], renames: Map<string, string>): void => {
    for (const specifier of specifiers) {
        // The local may be the very node that names the imported or exported binding, so it is replaced.
        const next = renames.get(nameOf(specifier.local));

        if (next) specifier.local = b.Identifier({ name: next });
    }
};

/**
 * Renames the chunk's bindings where imports, export lists and namespace objects name them. Declarations and their
 * references are renamed as they are restored.
 */
const renameChunkBindings = (statements: t.ProgramStatement[], renames: Map<string, string>): void => {
    if (renames.size === 0) return;

    const replacement = (node: t.Node): t.IdentifierReference | undefined => {
        const next = node.type === "Identifier" ? renames.get(node.name) : undefined;

        return next === undefined ? undefined : b.Identifier({ name: next });
    };

    for (const statement of statements) {
        if (statement.type === "ImportDeclaration" || (statement.type === "ExportNamedDeclaration" && !statement.source)) {
            renameLocals(statement.specifiers, renames);
        } else if (statement.type === "TSExportAssignment") {
            statement.expression = replacement(statement.expression) ?? statement.expression;
        } else if (statement.type === "ExportDefaultDeclaration") {
            statement.declaration = replacement(statement.declaration) ?? statement.declaration;
        } else if (statement.type === "TSModuleDeclaration" && statement.body?.type === "TSModuleBlock") {
            // A namespace object the bundler generated: its name is a binding, its export list names others.
            statement.id = replacement(statement.id) ?? statement.id;
            renameChunkBindings(statement.body.body, renames);
        }
    }
};

export type { OuterReference, ReferenceSite };
export { chooseCaptureRenames, renameChunkBindings, targetServes };
