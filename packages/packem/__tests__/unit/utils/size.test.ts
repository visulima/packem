import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transform } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import brotliSize from "../../../src/packem/utils/brotli-size";
import gzipSize from "../../../src/packem/utils/gzip-size";

/** Compressible, but not trivially so: numbered lines of code. */
const createContent = (bytes: number): Buffer => {
    const lines = Array.from(
        { length: Math.ceil(bytes / 40) },
        (_, index) => `export const value${String(index)} = compute(${String((index * 7919) % 10_007)}, "name-${String(index % 97)}");\n`,
    );

    return Buffer.from(lines.join("").slice(0, bytes));
};

let temporaryDirectory: string;

/** The size a file has when it is piped through the compressor. */
const streamedSize = async (content: Buffer, compressor: Transform): Promise<number> => {
    const file = join(temporaryDirectory, "content.js");

    await writeFile(file, content);

    let size = 0;

    for await (const chunk of createReadStream(file).pipe(compressor)) {
        size += (chunk as Buffer).length;
    }

    return size;
};

describe("reported sizes", () => {
    beforeEach(async () => {
        temporaryDirectory = await mkdtemp(join(tmpdir(), "packem-size-"));
    });

    afterEach(async () => {
        await rm(temporaryDirectory, { recursive: true });
    });

    // 64 KiB is one chunk of a read stream; brotli picks another algorithm from 1 MiB on, if it knows the size.
    it.each([0, 100, 64 * 1024, 64 * 1024 + 1, 1024 * 1024, 1024 * 1024 + 1])("should be those of the streamed file for %i bytes", async (bytes) => {
        expect.assertions(2);

        const content = createContent(bytes);

        await expect(gzipSize(content)).resolves.toBe(await streamedSize(content, createGzip({ level: 9 })));
        await expect(brotliSize(content)).resolves.toBe(await streamedSize(content, createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })));
    });
});
