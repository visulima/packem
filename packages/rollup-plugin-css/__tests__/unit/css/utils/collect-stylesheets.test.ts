import type { GetModuleInfo } from "rollup";
import { describe, expect, it } from "vitest";

import collectStylesheets from "../../../../src/utils/collect-stylesheets";

type Graph = Record<string, string[]>;

const isStylesheet = (id: string): boolean => id.endsWith(".css");

const createGetModuleInfo = (graph: Graph): GetModuleInfo => {
    const importedIds = new Map(Object.entries(graph));

    return ((id: string) => (importedIds.has(id) ? { importedIds: importedIds.get(id) } : undefined)) as unknown as GetModuleInfo;
};

const collect = (modules: string[], graph: Graph): string[] => collectStylesheets(modules, createGetModuleInfo(graph), isStylesheet);

/** Expands the whole graph below every module on its own, which is what defines the order. */
const collectByExpandingEveryModule = (modules: string[], graph: Graph): string[] => {
    const lastIndex = new Map<string, number>();
    let index = 0;

    for (const module of modules) {
        const visited = new Set<string>();
        let current = [module];

        while (current.some((id) => !isStylesheet(id))) {
            current = current.flatMap((id) => {
                if (isStylesheet(id)) {
                    return [id];
                }

                if (visited.has(id)) {
                    return [];
                }

                visited.add(id);

                return graph[id] ?? [];
            });
        }

        for (const id of current) {
            lastIndex.set(id, index);
            index += 1;
        }
    }

    return [...lastIndex].toSorted((a, b) => a[1] - b[1]).map(([id]) => id);
};

describe("collectStylesheets", () => {
    it("should put a shared stylesheet where it is reached last", () => {
        expect.assertions(1);

        const graph = { "button.js": ["base.css", "button.css"], "card.js": ["card.css", "base.css"] };

        expect(collect(["button.js", "card.js"], graph)).toStrictEqual(["button.css", "card.css", "base.css"]);
    });

    it("should follow imports of modules outside of the chunk", () => {
        expect.assertions(1);

        expect(collect(["entry.js"], { "entry.js": ["lib.js", "entry.css"], "lib.js": ["lib.css"] })).toStrictEqual(["lib.css", "entry.css"]);
    });

    it("should accept circular imports, unknown modules and stylesheets that are modules of the chunk", () => {
        expect.assertions(1);

        const graph = { "a.js": ["b.js", "external", "a.css"], "b.js": ["a.js", "b.css"] };

        expect(collect(["own.css", "a.js", "b.js"], graph)).toStrictEqual(["own.css", "a.css", "b.css"]);
    });

    it("should expand each module once", () => {
        expect.assertions(1);

        const modules = Array.from({ length: 100 }, (_, index) => `${String(index)}.js`);
        const graph = Object.fromEntries(modules.map((id, index) => [id, [...modules.slice(index + 1, index + 4), `${String(index)}.css`]]));
        const getModuleInfo = createGetModuleInfo(graph);
        let calls = 0;

        collectStylesheets(
            modules,
            (id) => {
                calls += 1;

                return getModuleInfo(id);
            },
            isStylesheet,
        );

        expect(calls).toBe(100);
    });

    it("should keep the order that expanding every module gives, for any graph", () => {
        expect.assertions(500);

        let seed = 1;

        const random = (limit: number): number => {
            seed = (seed * 16_807) % 2_147_483_647;

            return seed % limit;
        };

        for (let run = 0; run < 500; run += 1) {
            const size = 1 + random(8);
            const graph: Graph = {};

            for (let index = 0; index < size; index += 1) {
                graph[`${String(index)}.js`] = Array.from({ length: random(6) }, () => {
                    const isModule = random(2) === 0;

                    return `${String(random(isModule ? size + 1 : 6))}.${isModule ? "js" : "css"}`;
                });
            }

            const modules = Object.keys(graph).toSorted(() => random(3) - 1);

            expect(collect(modules, graph)).toStrictEqual(collectByExpandingEveryModule(modules, graph));
        }
    });
});
