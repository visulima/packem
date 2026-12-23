import { createDebug } from "obug";
import type { Plugin } from "rollup";

import createBannerPlugin from "./banner";
import createDtsInputPlugin from "./dts-input";
import createFakeJsPlugin from "./fake-js";
import { createGeneratePlugin } from "./generate";
import type { Options } from "./options";
import { resolveOptions } from "./options";
import createDtsResolvePlugin from "./resolver";

const debug = createDebug("rollup-plugin-dts:options");

export const dts = (options: Options = {}): Plugin[] => {
    debug("resolving dts options");
    const resolved = resolveOptions(options);

    debug("resolved dts options %o", resolved);

    const plugins: Plugin[] = [];
    const entryChunkNames = new Set<string>();
    const entriesWithJavaScript = new Set<string>();

    if (options.dtsInput) {
        plugins.push(createDtsInputPlugin(resolved));
    } else {
        plugins.push(createGeneratePlugin(resolved, entryChunkNames, entriesWithJavaScript));
    }

    plugins.push(createDtsResolvePlugin(resolved), createFakeJsPlugin(resolved, entryChunkNames, entriesWithJavaScript));

    if (options.banner || options.footer) {
        plugins.push(createBannerPlugin(resolved));
    }

    return plugins;
};

export { type CustomLanguage } from "./custom-language";
export { default as createFakeJsPlugin } from "./fake-js";
export { RE_CSS, RE_DTS, RE_DTS_MAP, RE_JS, RE_JSON, RE_NODE_MODULES, RE_TS, RE_VUE } from "./filename";
export { createGeneratePlugin } from "./generate";
export { type FilterPattern, type Generator, type Logger, type Options, resolveOptions } from "./options";
export { default as createTsMacroLanguage } from "./tsc/ts-macro";
export { createVueLanguage, type VueLanguageOptions } from "./tsc/vue";
