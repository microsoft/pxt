namespace pxt.cpp {
    import U = pxtc.Util;

    export interface CompileExtProjectReq extends packageUtils.ExtensionInfoOptions {
        target: string;
        variant: string;
        versions: { target: string; [key: string]: string };
        compileSwitches?: pxtc.CompileSwitches;
    }

    export function createExtensionInfoRequest(
        input: packageUtils.ExtensionInfoOptions,
        target: TargetBundle,
        variant: string
    ): string {
        if (!target || !target.id || !target.versions?.target)
            U.userError("A target ID and version are required to create an extension info request.");
        const appTarget = getAppTargetVariant(target, variant);
        const packages = packageUtils.prepareExtensionPackages(input, appTarget, variant, message => pxt.log(message));

        const requestPackages: Map<packageUtils.ExtensionPackageInput> = Object.create(null);
        for (const pkg of packages) {
            const { id, config: original } = pkg;
            const packageFiles = pkg.selectedFiles.filter(filename => filename == "dal.d.ts" ||
                /\.(h|cpp|c|S|s)$/.test(filename) || packageUtils.isBuildFile(filename));
            const nativeFiles = packageFiles.filter(filename => !packageUtils.isBuildFile(filename));

            const config: PackageConfig = {
                name: id == input.rootId && pkg.nativeName == "this" ? "pxt-project" : original.name,
                dependencies: {},
                files: packageFiles
            };

            if (original.disablesVariants) config.disablesVariants = original.disablesVariants;
            if (original.utf8 !== undefined) config.utf8 = original.utf8;

            if (original.yotta) {
                const yotta = original.yotta;
                config.yotta = {
                    dependencies: yotta.dependencies,
                    config: yotta.config,
                    optionalConfig: yotta.optionalConfig,
                    configIsJustDefaults: yotta.configIsJustDefaults,
                    ignoreConflicts: yotta.ignoreConflicts
                };
            }

            if (original.codal) config.codal = original.codal;
            const files: Map<string> = Object.create(null);
            for (const filename of nativeFiles) {
                const content = Object.prototype.hasOwnProperty.call(pkg.files, filename) ? pkg.files[filename] : undefined;
                if (content != null) files[filename] = content;
            }
            requestPackages[id] = {
                config, files, source: pkg.source, nativeName: pkg.nativeName, bundleId: pkg.bundleId,
                dependencies: pkg.dependencies, cppDependencies: pkg.cppDependencies
            };
        }

        return canonicalJson({
            rootId: input.rootId,
            packages: requestPackages,
            target: target.id,
            versions: target.versions as CompileExtProjectReq["versions"],
            variant: variant || "",
            compileSwitches: appTarget.compile.switches
        } as CompileExtProjectReq);
    }

    function canonicalJson(value: unknown): string {
        return JSON.stringify(value, (_key, item: unknown) => {
            if (!item || typeof item != "object" || Array.isArray(item)) return item;
            const result: Map<unknown> = Object.create(null);
            for (const key of Object.keys(item).sort())
                result[key] = (item as Map<unknown>)[key];
            return result;
        });
    }

    export function injectProjectCompileData(
        extensionInfo: pxtc.ExtensionInfo,
        input: packageUtils.ExtensionInfoOptions,
        target: TargetBundle,
        variant: string
    ): void {
        const data = createExtensionInfoRequest(input, target, variant);

        extensionInfo.projectCompileData = ts.pxtc.encodeBase64(U.toUTF8(data));
        extensionInfo.projectCompileSha = ts.pxtc.BrowserImpl.sha256buffer(U.toUTF8Array(data));
    }
}
