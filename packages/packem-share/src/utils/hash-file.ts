import { readFileSync } from "@visulima/fs";

import getCacheHash from "./get-cache-hash";

/** The hash of a file's content, or `undefined` for one that cannot be read, such as a deleted file or a directory. */
const hashFile = (path: string): string | undefined => {
    try {
        return getCacheHash(readFileSync(path, { buffer: true }));
    } catch {
        return undefined;
    }
};

export default hashFile;
