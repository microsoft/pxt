/// <reference path="../../built/pxtlib.d.ts"/>

/**
 * Converts filesystem-shaped test fixtures into resolved package records.
 * Production inputs come from MainPackage's dependency graph instead.
 */
export function createExtensionInput(
    files: pxt.Map<string> | pxt.packageUtils.ExtensionInfoOptions,
    target: pxt.TargetBundle,
    rootBundleId?: string,
    variant?: string
): pxt.packageUtils.ExtensionInfoOptions {
    const isResolved = (input: typeof files): input is pxt.packageUtils.ExtensionInfoOptions =>
        typeof input.rootId == "string" && typeof input.packages == "object";
    if (isResolved(files)) return files;
    const sourceFiles = files;
    const packages: pxt.Map<pxt.packageUtils.ExtensionPackageInput> = Object.create(null);
    const paths: pxt.Map<string> = Object.create(null);
    for (const filename of Object.keys(sourceFiles)) {
        const match = /^(pxt_modules\/(.+)\/)?pxt\.json$/.exec(filename);
        if (!match) continue;
        const id = match[2] || "this";
        const config = JSON.parse(sourceFiles[filename]) as pxt.PackageConfig;
        paths[id] = match[1] || "";
        packages[id] = {
            config, files: {}, source: { version: id == "this" ? "file:." : "*" },
            nativeName: id == "this" && !rootBundleId ? "this" : config.name,
            dependencies: {}, cppDependencies: {}
        };
    }
    const resolve = (alias: string): string => {
        if (packages[alias]) return alias;
        const matches = Object.keys(packages).filter(id => id != "this" && !id.includes("/") &&
            [id, packages[id].config.name].some(name => name == alias || name.replace(/---.*/, "") == alias));
        if (matches.length > 1)
            throw new Error(`Ambiguous fixture dependency: ${alias}`);
        return matches[0];
    };
    for (const id of Object.keys(packages)) {
        const pkg = packages[id];
        const dependencies = pxt.packageUtils.getConfigDependencies(
            pkg.config, id == "this", false, alias => resolve(alias) != null
        );
        for (const [declared, resolved] of [
            [dependencies, pkg.dependencies],
            [pkg.config.cppDependencies || {}, pkg.cppDependencies]
        ]) {
            for (const alias of Object.keys(declared)) {
                const depId = resolve(alias);
                if (!depId) throw new Error(`Missing fixture dependency: ${alias}`);
                resolved[alias] = depId;
                if (packages[depId].source.version == "*")
                    packages[depId].source.version = declared[alias] || "*";
            }
        }
        for (const filename of pkg.config.files.concat(pkg.config.testFiles || [])) {
            const content = sourceFiles[paths[id] + filename];
            if (content != null) pkg.files[filename] = content;
        }
    }
    const appTarget = pxt.getAppTargetVariant(target, variant);
    for (const id of Object.keys(packages)) {
        const pkg = packages[id];
        pkg.bundleId = id == "this" ? rootBundleId :
            pxt.packageUtils.getBundledPackageId(appTarget.bundledpkgs, id, pkg.source.version);
    }
    return { rootId: "this", packages };
}
