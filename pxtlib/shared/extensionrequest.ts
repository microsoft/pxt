namespace pxt.cpp {
    import U = pxtc.Util;

    export interface CompileExtProjectReq {
        files: Map<string>;
        target: string;
        variant: string;
        versions: { target: string; [key: string]: string };
        compileSwitches?: pxtc.CompileSwitches;
       /**
         * When building a target's bundled library, this property is used to store the
         * folder name of the bundled package being compiled, which is in turn used by
         * getExtensionInfo. This property should not be set for user projects.
         */
        rootBundleId?: string;
    }

    export function createExtensionInfoRequest(
        files: Map<string>,
        target: TargetBundle,
        variant: string,
        rootBundleId?: string
    ): string {
        if (!target || !target.id || !target.versions?.target)
            U.userError("A target ID and version are required to create an extension info request.");
        const appTarget = getAppTargetVariant(target, variant);
        packageUtils.getRootBundledPackage(appTarget.bundledpkgs, rootBundleId);
        const packages = packageUtils.prepareExtensionPackages(files, appTarget, variant, message => pxt.log(message));

        const requestFiles: Map<string> = {};
        const nativeDependencies: Map<string> = {};
        const forceUtf8 = !appTarget.compile.utf8 &&
            packages.some(pkg => pkg.config.utf8);
        for (const pkg of packages) {
            const { path, id, config: original, disabled } = pkg;
            const packageFiles = pkg.files.filter(filename => filename == "dal.d.ts" ||
                /\.(h|cpp|c|S|s)$/.test(filename) || packageUtils.isBuildFile(filename));
            const nativeFiles = packageFiles.filter(filename => !packageUtils.isBuildFile(filename));

            const config: PackageConfig = {
                name: path || rootBundleId ? original.name : "pxt-project",
                dependencies: {},
                // Agent Note: keep selected build-file names, not contents; dependency flattening loses their guards.
                files: packageFiles
            };

            if (disabled) config.disablesVariants = [variant];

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
            if (path && !packageFiles.length && !disabled && !config.yotta && !config.codal) continue;
            if (path) nativeDependencies[id] = pkg.bundleId ? "embed:" + pkg.bundleId : pkg.version;
            requestFiles[path + "pxt.json"] = canonicalJson(config);
            for (const filename of nativeFiles) {
                if (files[path + filename] != null)
                    requestFiles[path + filename] = files[path + filename];
            }
        }

        // Flatten through cppDependencies so disabled transitive packages do not
        // accidentally disable the root, and runtime membership is no longer needed.
        const mainConfig = JSON.parse(requestFiles["pxt.json"]) as PackageConfig;
        mainConfig.cppDependencies = nativeDependencies;
        if (forceUtf8) mainConfig.utf8 = true;
        requestFiles["pxt.json"] = canonicalJson(mainConfig);
        return canonicalJson({
            files: requestFiles,
            target: target.id,
            versions: target.versions as CompileExtProjectReq["versions"],
            variant: variant || "",
            compileSwitches: appTarget.compile.switches,
            rootBundleId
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
        files: Map<string>,
        target: TargetBundle,
        variant: string,
        rootBundleId?: string
    ): void {
        const data = createExtensionInfoRequest(files, target, variant, rootBundleId);

        extensionInfo.projectCompileData = ts.pxtc.encodeBase64(U.toUTF8(data));
        extensionInfo.projectCompileSha = ts.pxtc.BrowserImpl.sha256buffer(U.toUTF8Array(data));
    }
}
