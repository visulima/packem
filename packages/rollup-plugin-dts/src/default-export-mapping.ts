/**
 * Generators map different lines of `export default <expression>`: oxc maps the declaration, tsc and tsgo only
 * `export default _default`, which does not survive bundling. A binding on an unmapped line takes that position.
 */
// eslint-disable-next-line import/no-namespace -- the ESTree node types are a large flat namespace, as in fake-js.ts
import type * as t from "yuku-parser";

// eslint-disable-next-line no-secrets/no-secrets -- the base64 alphabet
const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Whether a line of source map mappings covers `column`: its first segment starts there or before. */
const isColumnMapped = (lineMappings: string | undefined, column: number): boolean => {
    if (!lineMappings) return false;

    // The first field of the first segment is the column, as a base64 VLQ with the sign in the lowest bit.
    let value = 0;

    // Mappings are base64 and separators, so one UTF-16 unit is one character.
    for (let index = 0; index < lineMappings.length; index += 1) {
        const character = lineMappings.charAt(index);
        const digit = BASE64_DIGITS.indexOf(character);

        value += (digit % 32) * 32 ** index;

        if (digit < 32) break;
    }

    return value / 2 <= column;
};

/** The `a` of `export default a` or `export = a`. */
const findDefaultExportReference = (nodes: t.ProgramStatement[]): t.IdentifierReference | undefined => {
    for (const node of nodes) {
        let reference: t.Node | undefined;

        if (node.type === "ExportDefaultDeclaration") reference = node.declaration;
        else if (node.type === "TSExportAssignment") reference = node.expression;

        if (reference) return reference.type === "Identifier" ? reference : undefined;
    }

    return undefined;
};

/**
 * The range a binding should take in place of its own, when it is the default export and its column has no mapping
 * in the input. `inputMappings` is only asked for when the module has a default-exported binding.
 */
const createDefaultExportRange = (
    nodes: t.ProgramStatement[],
    code: string,
    inputMappings: () => string,
): ((binding: t.Identifier) => { end: number; start: number } | undefined) => {
    const reference = findDefaultExportReference(nodes);

    if (!reference) return () => undefined;

    const lineMappings = inputMappings().split(";");
    // The statement is rewritten in place afterwards, so its position is read now.
    const range = { end: reference.end, start: reference.start };
    const { name } = reference;

    return (binding) => {
        if (binding.name !== name) return undefined;

        const lines = code.slice(0, binding.start).split("\n");

        return isColumnMapped(lineMappings[lines.length - 1], (lines.at(-1) ?? "").length) ? undefined : range;
    };
};

export default createDefaultExportRange;
