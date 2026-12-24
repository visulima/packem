/**
 * Modified copy of https://github.com/cprecioso/rollup-plugin-chunk-per-export/blob/main/src/index.ts
 */
import type { ModuleInfo, Plugin } from "rollup";

import gatherExports from "./gather";

const chunkSplitter = (): Plugin => {
    return {
        moduleParsed: {
            async handler(info: ModuleInfo) {
                if (!info.isEntry) {
                    return;
                }

                for await (const exported of gatherExports(this, info)) {
                    if (exported.id === info.id) {
                        continue;
                    }

                    this.emitFile({
                        id: exported.id,
                        // Entries are handled at the same time, and the chunk is named after the first one to emit it. The
                        // name in the module itself is the same for all of them, an alias is not.
                        name: exported.sourceName === "default" ? exported.exportedName : exported.sourceName,
                        preserveSignature: "exports-only",
                        type: "chunk",
                    });
                }
            },
            order: "post",
        },
        name: "packem:chunk-splitter",
    };
};

export default chunkSplitter;
