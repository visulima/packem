import type { Plugin } from "rollup";

import { dtsEntryFileName, RE_DTS, replaceTemplateName, resolveTemplateFunction } from "./filename";
import type { OptionsResolved } from "./options";

const RE_JS_EXTENSION = /\.[cm]?jsx?$/;

/**
 * Removes the `.d` that would be doubled when a JavaScript file name is turned into a declaration name. It can be
 * spelled by the template (`[name].d.mjs`), come with the chunk name (`index.d`, which a callback sees), or both. A
 * `.d` that is part of the file's own name (`api.d.d.ts`) stays.
 */
const dropRepeatedD = (fileName: string, chunkName: string, name: string): string => {
    const extension = RE_JS_EXTENSION.exec(fileName)?.[0];

    if (extension === undefined) {
        return fileName;
    }

    const stem = fileName.slice(0, -extension.length);
    const suffix = [`${chunkName}.d`, chunkName].find((candidate) => stem.endsWith(candidate));

    if (suffix !== undefined) {
        return `${stem.slice(0, -suffix.length)}${name}${extension}`;
    }

    return !stem.endsWith(name) && stem.endsWith(".d") ? `${stem.slice(0, -2)}${extension}` : fileName;
};

const createDtsInputPlugin = ({ entry, sideEffects }: Pick<OptionsResolved, "entry" | "sideEffects">): Plugin => {
    return {
        buildStart() {
            // The `entry` filter is implemented in the generate plugin, which is not
            // active in dtsInput mode. Warn rather than silently ignore it.
            if (entry) {
                this.warn(
                    "The `entry` option has no effect in `dtsInput` mode; control which declaration files are emitted via the plugin's input list instead.",
                );
            }
        },

        name: "rollup-plugin-dts:dts-input",

        options: sideEffects
            ? undefined
            : (options) => {
                  return {
                      ...options,
                      treeshake:
                          options.treeshake === false
                              ? false
                              : {
                                    ...(typeof options.treeshake === "object" && options.treeshake),
                                    moduleSideEffects: false,
                                },
                  };
              },

        outputOptions(options) {
            return {
                ...options,
                entryFileNames(chunk) {
                    const { entryFileNames } = options;

                    if (entryFileNames) {
                        const nameTemplate = resolveTemplateFunction(entryFileNames, chunk);
                        // The chunk of `index.d.ts` is named `index.d`, so drop that `.d` before filling in a template
                        // that brings its own declaration extension.
                        const name = chunk.name.endsWith(".d") ? chunk.name.slice(0, -2) : chunk.name;

                        // `[name]` is filled in first: left to rollup, it would put `index.d` back into a JavaScript template.
                        const dtsName = dtsEntryFileName(dropRepeatedD(replaceTemplateName(nameTemplate, name), chunk.name, name), name, false);

                        if (dtsName !== undefined) {
                            return dtsName;
                        }

                        // `[name].ts` and `[name].mts` only lack the `.d` in front of their extension.
                        const renderedNameWithD = replaceTemplateName(nameTemplate, `${name}.d`);

                        if (RE_DTS.test(renderedNameWithD)) {
                            return renderedNameWithD;
                        }

                        // Ignore the user-defined entryFileNames if it doesn't match the dts pattern
                    }

                    if (RE_DTS.test(chunk.name)) {
                        return chunk.name;
                    }

                    if (chunk.name.endsWith(".d")) {
                        return "[name].ts";
                    }

                    return "[name].d.ts";
                },
                // Keeps each entry to its own exports, see the same setting in the generate plugin.
                ...(options.format !== "cjs" && options.format !== "commonjs" && { experimentalMinChunkSize: options.experimentalMinChunkSize ?? 0 }),
            };
        },
    };
};

export default createDtsInputPlugin;
