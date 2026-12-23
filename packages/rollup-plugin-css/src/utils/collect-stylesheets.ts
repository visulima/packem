import type { GetModuleInfo } from "rollup";

/** An import, with the imports of its module if it is the one that expands it. */
interface ImportNode {
    id: string;
    imports?: ImportNode[];
}

/**
 * Expands what a module imports, down to the stylesheets and to modules visited before.
 *
 * Goes level by level: a module imported in several places is expanded where it is closest to the root.
 */
const expandImports = (moduleId: string, visited: Set<string>, getModuleInfo: GetModuleInfo, isStylesheet: (id: string) => boolean): ImportNode => {
    const root: ImportNode = { id: moduleId };
    let level = [root];

    while (level.length > 0) {
        const expanded = level.filter(({ id }) => {
            if (visited.has(id) || isStylesheet(id)) {
                return false;
            }

            visited.add(id);

            return true;
        });

        for (const node of expanded) {
            node.imports = (getModuleInfo(node.id)?.importedIds ?? []).map((id) => {
                return { id };
            });
        }

        level = expanded.flatMap((node) => node.imports ?? []);
    }

    return root;
};

/**
 * Collects the stylesheets that a chunk's modules import, directly or through other modules, in the order
 * their rules have to be in: a stylesheet reached more than once counts where it is reached last.
 *
 * The modules are walked from the last one, so whatever an earlier module shares with a later one already
 * has its place, and no module has to be expanded twice.
 * @param chunkModules The ids of the chunk's modules, in execution order.
 * @param getModuleInfo Rollup's module info getter.
 * @param isStylesheet Whether an id is a stylesheet, whose own imports are not followed.
 * @returns The ids of the stylesheets, each once.
 */
const collectStylesheets = (chunkModules: string[], getModuleInfo: GetModuleInfo, isStylesheet: (id: string) => boolean): string[] => {
    const visited = new Set<string>();
    // Last one first, as a set keeps the order of insertion.
    const stylesheets = new Set<string>();

    for (const moduleId of chunkModules.toReversed()) {
        const stack = [expandImports(moduleId, visited, getModuleInfo, isStylesheet)];

        for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
            if (node.imports) {
                stack.push(...node.imports);
            } else if (isStylesheet(node.id)) {
                stylesheets.add(node.id);
            }
        }
    }

    return [...stylesheets].toReversed();
};

export default collectStylesheets;
