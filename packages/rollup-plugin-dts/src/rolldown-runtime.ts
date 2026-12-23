/**
 * Rolldown gives its helpers (`__exportAll`, `__name`, …) a chunk of their own. Declarations call none of them,
 * so declaration chunks do not import it.
 */
import path from "node:path";

import type { OutputBundle, OutputChunk, RenderedChunk } from "rollup";
import type { ProgramStatement } from "yuku-parser";

import { RE_DTS } from "./filename";

const ROLLDOWN_RUNTIME_ID = "\0rolldown/runtime.js";

const isRuntimeOnlyChunk = (chunk: { moduleIds: string[] } | undefined): boolean =>
    chunk !== undefined && chunk.moduleIds.length > 0 && chunk.moduleIds.every((id) => id === ROLLDOWN_RUNTIME_ID);

/** Whether a statement of `chunk` imports the runtime chunk. */
const isRuntimeChunkImport = (node: ProgramStatement, chunk: RenderedChunk, chunks: Record<string, RenderedChunk>): boolean =>
    node.type === "ImportDeclaration" && isRuntimeOnlyChunk(chunks[path.posix.join(path.posix.dirname(chunk.fileName), node.source.value)]);

/**
 * Removes the recorded imports of the statements `isRuntimeChunkImport` dropped, and the runtime chunk itself
 * when no JavaScript chunk imports it.
 */
const removeRuntimeImports = (bundle: OutputBundle): void => {
    const chunks = Object.values(bundle).filter((chunk): chunk is OutputChunk => chunk.type === "chunk");

    for (const runtime of chunks.filter((chunk) => isRuntimeOnlyChunk(chunk))) {
        const importers = chunks.filter((chunk) => chunk.imports.includes(runtime.fileName));
        const declarationImporters = importers.filter((chunk) => RE_DTS.test(chunk.fileName));

        if (declarationImporters.length === 0) continue;

        for (const importer of declarationImporters) {
            importer.imports = importer.imports.filter((fileName) => fileName !== runtime.fileName);
        }

        if (declarationImporters.length === importers.length) {
            // eslint-disable-next-line no-param-reassign -- deleting from the bundle is how rollup removes an output
            delete bundle[runtime.fileName];
            // eslint-disable-next-line no-param-reassign -- as above
            delete bundle[`${runtime.fileName}.map`];
        }
    }
};

export { isRuntimeChunkImport, removeRuntimeImports };
