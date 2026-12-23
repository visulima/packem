import { describe, expect, it } from "vitest";

import concat from "../../../../src/utils/concat";

const createMap = (source: string): string => JSON.stringify({ mappings: "AAAA", names: [], sources: [source], version: 3 });

describe("concat", () => {
    it("should join stylesheets and their source maps", async () => {
        expect.assertions(2);

        const { css, map } = await concat([
            { css: ".a {}", id: "a.css", map: createMap("a.css") },
            { css: ".b {}", id: "b.css", map: createMap("b.css") },
        ]);

        expect(css).toBe(".a {}\n.b {}");
        expect(JSON.parse(map.toString())).toMatchObject({ mappings: "AAAA;ACAA", sources: ["a.css", "b.css"] });
    });

    it("should use the current map of an object that was joined before", async () => {
        expect.assertions(2);

        const extracted: Parameters<typeof concat>[0][number] = { css: ".a {}", id: "a.css" };
        const before = await concat([extracted]);

        expect(JSON.parse(before.map.toString())).toMatchObject({ sources: [] });

        extracted.map = createMap("a.css");

        const after = await concat([extracted]);

        expect(JSON.parse(after.map.toString())).toMatchObject({ sources: ["a.css"] });
    });
});
