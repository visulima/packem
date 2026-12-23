import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);

const gzipSize = async (data: Uint8Array): Promise<number> => {
    const compressed = await compress(data, { level: 9 });

    return compressed.length;
};

export default gzipSize;
