import { describe, expect, it, vi } from "vitest";

import { memoizeDtsPluginByKey } from "../../../src/rollup/get-rollup-options";

const dts = vi.hoisted(() => vi.fn<(options: { logger?: unknown }) => never[]>(() => []));

vi.mock(import("@visulima/rollup-plugin-dts"), () => ({ dts } as never));

const createContext = (rollupDts: Record<string, unknown>) => {
    return { logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }, options: { rollup: { dts: rollupDts } } };
};

describe("declaration plugin logger", () => {
    it("reports through the build logger", async () => {
        expect.assertions(1);

        const context = createContext({});

        await memoizeDtsPluginByKey(() => "build-logger")(context as never, false);

        expect(dts).toHaveBeenLastCalledWith(expect.objectContaining({ logger: context.logger }));
    });

    it("keeps a logger set in the declaration options", async () => {
        expect.assertions(1);

        const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };

        await memoizeDtsPluginByKey(() => "user-logger")(createContext({ logger }) as never, false);

        expect(dts).toHaveBeenLastCalledWith(expect.objectContaining({ logger }));
    });
});
