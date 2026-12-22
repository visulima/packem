import { afterAll, describe, expect, it } from "vitest";

import { build, removeProjects } from "./declaration-output-utils";

afterAll(removeProjects);

describe("destructured declarations", () => {
    it("exports every name a binding pattern declares", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "index.d.ts": "export declare const [a, b]: [1, 2];\nexport declare const { c, d: e, ...f }: { c: 3; d: 4; g: 5 };",
        });

        expect(
            typeCheck({
                "consumer.ts":
                    "import { a, b, c, e, f } from './index';\nexport const values: [1, 2, 3, 4, { g: 5 }] = [a, b, c, e, f];",
            }),
        ).toStrictEqual([]);
    });

    it("keeps the property name when a shorthand binding has to be renamed", async () => {
        expect.assertions(1);

        const { typeCheck } = await build({
            "first.d.ts": "export declare const { c }: { c: 1 };",
            "index.d.ts": "export { c as first } from './first';\nexport { c as second } from './second';",
            "second.d.ts": "export declare const { c }: { c: 2 };",
        });

        expect(
            typeCheck({
                "consumer.ts": "import { first, second } from './index';\nexport const values: [1, 2] = [first, second];",
            }),
        ).toStrictEqual([]);
    });
});
