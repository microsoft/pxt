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
        chai.expect(updates).equals(2);
        chai.expect(builds).equals(2);
    });

    it("reuses existing build directories and legacy caches without a build-file manifest", async () => {
        for (const [index, sha] of [undefined, "old", "new"].entries()) {
            for (const force of [false, true]) {
                const buildEngine = engine();
                buildEngine.buildPath = path.join(directory, `${index}-${force}`);
                fs.mkdirSync(buildEngine.buildPath);
                if (sha)
                    fs.writeFileSync(path.join(buildEngine.buildPath, "buildcache.json"), JSON.stringify({
                        sha, modSha: pxt.Util.sha256("{}")
                    }));
                const filenames = ["Makefile", "engine.mk"];
                for (const filename of filenames)
                    fs.writeFileSync(path.join(buildEngine.buildPath, filename), "# previous file");
                let builds = 0;
                buildEngine.buildAsync = async () => { builds++; };
                await build.buildHexAsync(
                    buildEngine, undefined, extensionInfo("new", { "/package.json": "{}" }), force
                );
                chai.expect(builds).equals(sha == "new" && !force ? 0 : 1);
                for (const filename of filenames)
                    chai.expect(fs.readFileSync(path.join(buildEngine.buildPath, filename), "utf8"))
                        .equals("# previous file");
            }
        }
    });
});
