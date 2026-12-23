import { createReadStream, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Transform } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

import { afterAll, beforeAll, test } from "vitest";

import brotliSize from "../src/packem/utils/brotli-size";
import createSuffixLookup from "../src/packem/utils/create-suffix-lookup";
import gzipSize from "../src/packem/utils/gzip-size";

/** The size report of a library with many entries: small files, five per entry of a dual-format build. */
const FILES = 500;

let directory: string;
let files: string[];

beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "packem-size-bench-"));
    files = Array.from({ length: FILES }, (_, index) => {
        const file = join(directory, `file-${String(index)}.js`);

        writeFileSync(file, `export const value${String(index)} = (input) => input + ${String(index)};\n`.repeat(20));

        return file;
    });
});

afterAll(() => {
    rmSync(directory, { force: true, recursive: true });
});

// Baseline: the previous implementation, a stream per file and format.
const streamedSize = async (file: string, compressor: Transform): Promise<number> => {
    let size = 0;

    for await (const chunk of createReadStream(file).pipe(compressor)) {
        size += (chunk as Buffer).length;
    }

    return size;
};

test("compressed sizes of 500 files", { timeout: 0 }, async ({ bench }) => {
    await bench.compare(
        bench("before (streams)", async () => {
            await Promise.all(
                files.flatMap((file) => [
                    streamedSize(file, createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })),
                    streamedSize(file, createGzip({ level: 9 })),
                ]),
            );
        }),
        bench("after (one read, one call)", async () => {
            await Promise.all(
                files.map(async (file) => {
                    const data = await readFile(file);

                    await Promise.all([brotliSize(data), gzipSize(data)]);
                }),
            );
        }),
    );
});

test("find 1000 chunks among 1000 files", { timeout: 0 }, async ({ bench }) => {
    const entries = Array.from({ length: 1000 }, (_, index) => {
        return { path: `packem_shared/chunk-${String(index)}.js` };
    });
    const suffixes = Array.from({ length: 1000 }, (_, index) => `packem_shared/chunk-${String((index * 7) % 1000)}.js`);

    await bench.compare(
        bench("before (scan)", () => {
            for (const suffix of suffixes) entries.find((entry) => entry.path.endsWith(suffix));
        }),
        bench("after (file name lookup)", () => {
            const find = createSuffixLookup(entries);

            for (const suffix of suffixes) find(suffix);
        }),
    );
});
