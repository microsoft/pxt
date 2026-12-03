import "mocha";
import * as chai from "chai";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as build from "../../cli/buildengine";

const rimraf: { sync(directory: string): void } = require("rimraf");

describe("local native build files", () => {
    let directory: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "pxt-native-build-"));
    });

    afterEach(() => {
        rimraf.sync(directory);
    });

    function engine(moduleConfig = "package.json"): build.BuildEngine {
        return {
            id: "test",
            buildPath: directory,
            appPath: "pxtapp",
            moduleConfig,
            prepBuildDirAsync: async () => {},
            setPlatformAsync: async () => {},
            updateEngineAsync: async () => {},
            buildAsync: async () => {},
            deployAsync: async () => {},
            patchHexInfo: () => ({ hex: [] })
        };
    }

    function extensionInfo(sha: string, generatedFiles: pxt.Map<string>): pxtc.ExtensionInfo {
        return {
            functions: [],
            compileData: "",
            shimsDTS: "",
            enumsDTS: "",
            onlyPublic: true,
            sha,
            generatedFiles,
            extensionFiles: { "/pxtapp/main.cpp": "// source" }
        };
    }

    it("creates a fresh build directory before writing its cache", async () => {
        const buildEngine = engine();
        buildEngine.buildPath = path.join(directory, "fresh");
        let built = false;
        buildEngine.buildAsync = async () => { built = true; };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("first", { "/package.json": "{}" }), false);
        chai.expect(built).equals(true);
        chai.expect(fs.readFileSync(path.join(buildEngine.buildPath, "pxtapp/main.cpp"), "utf8")).equals("// source");
        chai.expect(JSON.parse(fs.readFileSync(path.join(buildEngine.buildPath, "buildcache.json"), "utf8")).sha).equals("first");
    });

    it("handles absent and empty module configurations as distinct build states", async () => {
        const buildEngine = engine("sdkconfig.defaults");
        let updates = 0;
        let builds = 0;
        buildEngine.updateEngineAsync = async () => { updates++; };
        buildEngine.buildAsync = async () => { builds++; };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("first", {}), false);
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("empty", { "/sdkconfig.defaults": "" }), false);
        chai.expect(fs.readFileSync(path.join(directory, "sdkconfig.defaults"), "utf8")).equals("");
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("missing", {}), false);
        chai.expect(fs.existsSync(path.join(directory, "sdkconfig.defaults"))).equals(false);
        chai.expect(updates).equals(3);
        chai.expect(builds).equals(3);
    });

    it("removes previously generated build files before the next build", async () => {
        const buildEngine = engine();
        const generatedFiles = {
            "/package.json": "{}",
            "/Makefile": "# make",
            "/Makefile.inc": "# sources",
            "/fragments/options.mk": "# options",
            "/CMakeLists.txt": "# cmake"
        };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("first", generatedFiles), false);
        fs.writeFileSync(path.join(directory, "other.mk"), "# engine file");
        buildEngine.buildAsync = async () => {
            for (const filename of Object.keys(generatedFiles).filter(name => name != "/package.json"))
                chai.expect(fs.existsSync(path.join(directory, filename.slice(1))), filename).equals(false);
            chai.expect(fs.readFileSync(path.join(directory, "other.mk"), "utf8")).equals("# engine file");
        };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("second", { "/package.json": "{}" }), false);
    });

    it("updates build-file tracking even when compilation fails", async () => {
        const buildEngine = engine();
        buildEngine.buildAsync = async () => { throw new Error("Build failed"); };
        let error: Error;
        try {
            await build.buildHexAsync(buildEngine, undefined, extensionInfo("first", {
                "/package.json": "{}", "/feature.mk": "# feature"
            }), false);
        } catch (e) {
            error = e;
        }
        chai.expect(error && error.message).equals("Build failed");
        buildEngine.buildAsync = async () => {
            chai.expect(fs.existsSync(path.join(directory, "feature.mk"))).equals(false);
        };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("second", { "/package.json": "{}" }), false);
    });

    it("retains build-file tracking when writing an incoming file fails", async () => {
        const buildEngine = engine();
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("first", {
            "/package.json": "{}", "/old.mk": "# previous"
        }), false);
        fs.writeFileSync(path.join(directory, "blocked"), "# existing file");
        fs.writeFileSync(path.join(directory, "other.mk"), "# engine file");
        let error: NodeJS.ErrnoException;
        try {
            await build.buildHexAsync(buildEngine, undefined, extensionInfo("partial", {
                "/package.json": "{}", "/feature.mk": "# feature", "/blocked/later.txt": "// later file"
            }), false);
        } catch (e) {
            error = e;
        }
        chai.expect(error && error.code).oneOf(["ENOTDIR", "ENOENT"]);
        chai.expect(fs.existsSync(path.join(directory, "feature.mk"))).equals(true);
        const cache = JSON.parse(fs.readFileSync(path.join(directory, "buildcache.json"), "utf8"));
        chai.expect(cache.sha).equals("");
        chai.expect(cache.generatedBuildFiles).includes("/old.mk");
        chai.expect(cache.generatedBuildFiles).includes("/feature.mk");
        buildEngine.buildAsync = async () => {
            chai.expect(fs.existsSync(path.join(directory, "feature.mk"))).equals(false);
            chai.expect(fs.readFileSync(path.join(directory, "other.mk"), "utf8")).equals("# engine file");
        };
        await build.buildHexAsync(buildEngine, undefined, extensionInfo("next", { "/package.json": "{}" }), false);
        chai.expect(JSON.parse(fs.readFileSync(path.join(directory, "buildcache.json"), "utf8")).generatedBuildFiles)
            .deep.equals([]);
    });

    it("rejects untracked build directories before cache hits or forced builds without altering their files", async () => {
        for (const [index, sha] of [undefined, "old", "new"].entries()) {
            for (const force of [false, true]) {
                const buildEngine = engine();
                buildEngine.buildPath = path.join(directory, `${index}-${force}`);
                fs.mkdirSync(buildEngine.buildPath);
                if (sha)
                    fs.writeFileSync(path.join(buildEngine.buildPath, "buildcache.json"), JSON.stringify({
                        sha, modSha: pxt.Util.sha256("{}")
                    }));
                const filenames = ["Makefile", "Makefile.inc", "CMakeLists.txt", "removed-library.mk"];
                for (const filename of filenames)
                    fs.writeFileSync(path.join(buildEngine.buildPath, filename), "# previous file");
                buildEngine.buildAsync = async () => { throw new Error("Untracked directory was used"); };
                let error: Error;
                try {
                    await build.buildHexAsync(
                        buildEngine, undefined, extensionInfo("new", { "/package.json": "{}" }), force
                    );
                } catch (e) {
                    error = e;
                }
                chai.expect(error && error.message).contains("has no generated-file tracking");
                chai.expect(error.message).contains(buildEngine.buildPath);
                for (const filename of filenames)
                    chai.expect(fs.readFileSync(path.join(buildEngine.buildPath, filename), "utf8"))
                        .equals("# previous file");
            }
        }
    });
});
