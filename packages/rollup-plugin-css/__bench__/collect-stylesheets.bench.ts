import type { GetModuleInfo } from "rollup";
import { test } from "vitest";

import collectStylesheets from "../src/utils/collect-stylesheets";

/**
 * The stylesheets of one chunk that holds a whole component library. Every component imports its own
 * stylesheet and three other components. The plugin collects them twice per output format.
 */
const createGraph = (size: number): { getModuleInfo: GetModuleInfo; modules: string[] } => {
    const importedIds = new Map(
        Array.from({ length: size }, (_, index) => [
            `${String(index)}.js`,
            [`${String(index)}.css`, ...[index + 1, index + 2, index + 7].filter((target) => target < size).map((target) => `${String(target)}.js`)],
        ]),
    );

    return {
        getModuleInfo: ((id: string) => {
            return { importedIds: importedIds.get(id) ?? [] };
        }) as unknown as GetModuleInfo,
        // Execution order: imports first.
        modules: [...importedIds.keys()].toReversed(),
    };
};

const isStylesheet = (id: string): boolean => id.endsWith(".css");

// Baseline: the previous implementation, which expanded the graph below every module of the chunk.
const collectBefore = (modules: string[], getModuleInfo: GetModuleInfo): string[] => {
    const ids: string[] = [];

    for (const module of modules) {
        const traversed = new Set<string>();
        let current = [module];

        do {
            const imports: string[] = [];

            for (const id of current) {
                if (traversed.has(id)) {
                    continue;
                }

                if (isStylesheet(id)) {
                    imports.push(id);

                    continue;
                }

                traversed.add(id);
                imports.push(...(getModuleInfo(id)?.importedIds ?? []));
            }

            current = imports;
        } while (current.some((id) => !isStylesheet(id)));

        ids.push(...current);
    }

    return ids;
};

for (const size of [100, 400]) {
    test(`collect the stylesheets of ${String(size)} components`, { timeout: 0 }, async ({ bench }) => {
        const { getModuleInfo, modules } = createGraph(size);

        await bench.compare(
            bench("before (expand below every module)", () => {
                collectBefore(modules, getModuleInfo);
            }),
            bench("after (expand every module once)", () => {
                collectStylesheets(modules, getModuleInfo, isStylesheet);
            }),
        );
    });
}
