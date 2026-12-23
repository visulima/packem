import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

const compress = promisify(brotliCompress);

const MAX_SIZE_HINT = 64 * 1024;

// Quality 4 trades ~5% larger reported size for ~10x faster compression vs
// quality 11. The output is build-time reporting only — actual CDN delivery
// re-compresses at the operator's chosen level — so the slow max-quality
// estimate isn't load-bearing.
const brotliSize = async (data: Uint8Array): Promise<number> => {
    const compressed = await compress(data, {
        params: {
            [constants.BROTLI_PARAM_QUALITY]: 4,
            // Without a hint brotli goes by the length of the input, and compresses files
            // over 1 MB differently from a stream, which it knows only the first 64 KB of.
            [constants.BROTLI_PARAM_SIZE_HINT]: Math.min(data.length, MAX_SIZE_HINT),
        },
    });

    return compressed.length;
};

export default brotliSize;
