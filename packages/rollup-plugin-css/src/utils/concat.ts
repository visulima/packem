import type { RawSourceMap, SourceMapConsumer } from "source-map-js";
import { SourceMapGenerator } from "source-map-js";

import type { Extracted } from "../loaders/types";
import { mm } from "./sourcemap";

interface Concatenated {
    css: string;
    map: SourceMapGenerator;
}

interface ParsedMap {
    consumer?: SourceMapConsumer;
    data?: RawSourceMap;
    /** What was parsed, as a caller can give the same object another map. */
    map?: string;
}

// A stylesheet is part of the file of every chunk that reaches it, so its map is parsed once for all of them.
const parsedMaps = new WeakMap<Extracted, ParsedMap>();

const parseMap = (extracted: Extracted): ParsedMap => {
    let parsed = parsedMaps.get(extracted);

    if (parsed === undefined || parsed.map !== extracted.map) {
        const mapModifier = mm(extracted.map);

        parsed = { consumer: mapModifier.toConsumer(), data: mapModifier.toObject(), map: extracted.map };
        parsedMaps.set(extracted, parsed);
    }

    return parsed;
};

/**
 * Concatenates multiple CSS data objects into a single unified object with source map support.
 *
 * This utility function merges CSS content from multiple sources while
 * properly handling source maps and metadata. It's used during the build
 * process to combine CSS from different modules or chunks while preserving
 * accurate source mapping information for debugging.
 *
 * The function:
 * - Concatenates CSS content with newline separators
 * - Merges source maps from all inputs
 * - Adjusts line/column mappings for the combined output
 * - Preserves source content for debugging
 * @param extracted Array of extracted CSS data objects to concatenate
 * @returns Promise resolving to concatenated CSS with merged source maps
 * @example
 * ```typescript
 * const extracted = [
 *   { css: '.header {}', map: headerSourceMap },
 *   { css: '.footer {}', map: footerSourceMap }
 * ];
 *
 * const result = await concat(extracted);
 * // Result: Combined CSS with properly merged source maps
 * ```
 */
const concat = (extracted: Extracted[]): Promise<Concatenated> => {
    const sm = new SourceMapGenerator({ file: "" });
    const content = [];

    let offset = 0;

    for (const extract of extracted) {
        const { css } = extract;

        content.push(css);

        const { consumer, data } = parseMap(extract);

        if (data && consumer) {
            consumer.eachMapping((item) => {
                const mapping: Parameters<typeof sm.addMapping>[0] = {
                    generated: { column: item.generatedColumn, line: offset + item.generatedLine },
                };

                // `eachMapping` yields generated-only segments whose original
                // position/source are null. source-map-js treats a present
                // `original` object as a full mapping and asserts that its
                // line/column are numbers and `source` is a string, so only
                // attach it when the original position is actually present.
                if (typeof item.originalLine === "number" && typeof item.originalColumn === "number" && typeof item.source === "string") {
                    mapping.original = { column: item.originalColumn, line: item.originalLine };
                    mapping.source = item.source;

                    if (typeof item.name === "string") {
                        mapping.name = item.name;
                    }
                }

                sm.addMapping(mapping);
            });

            if (data.sourcesContent) {
                for (const source of data.sources) {
                    sm.setSourceContent(source, consumer.sourceContentFor(source, true));
                }
            }
        }

        // Always advance the offset so subsequent chunks get correct line numbers,
        // regardless of whether this chunk had a source map.
        offset += css.split("\n").length;
    }

    return Promise.resolve({
        css: content.join("\n"),
        map: sm,
    });
};

export default concat;
