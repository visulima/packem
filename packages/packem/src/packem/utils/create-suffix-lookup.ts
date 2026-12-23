type FindBySuffix<T> = (suffix: string) => T | undefined;

/**
 * Finds the first entry whose path ends with a suffix, as `entries.find()` with `endsWith()` does.
 *
 * The size report asks once per chunk of every entry, so entries are looked up by file name first.
 * A suffix without a directory can also match the end of a longer file name and still checks them all.
 */
const createSuffixLookup = <T extends { path: string }>(entries: T[]): FindBySuffix<T> => {
    const byFileName = new Map<string, T[]>();

    for (const entry of entries) {
        const fileName = entry.path.slice(entry.path.lastIndexOf("/") + 1);
        const sameName = byFileName.get(fileName);

        if (sameName) {
            sameName.push(entry);
        } else {
            byFileName.set(fileName, [entry]);
        }
    }

    return (suffix) => {
        const separator = suffix.lastIndexOf("/");
        const candidates = separator === -1 ? entries : (byFileName.get(suffix.slice(separator + 1)) ?? []);

        return candidates.find((entry) => entry.path.endsWith(suffix));
    };
};

export type { FindBySuffix };
export default createSuffixLookup;
