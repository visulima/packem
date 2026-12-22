import type { Plugin } from "rollup";

import { dtsEntryFileName, RE_DTS, replaceTemplateName, resolveTemplateFunction } from "./filename";
import type { OptionsResolved } from "./options";

const RE_D_BEFORE_JS = /\.d(?=\.[cm]?jsx?$)/;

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
                        // The template may spell the `.d` itself in front of a JavaScript extension (`[name].d.mjs`).
                        const dtsName = dtsEntryFileName(replaceTemplateName(nameTemplate, name).replace(RE_D_BEFORE_JS, ""), name, false);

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
