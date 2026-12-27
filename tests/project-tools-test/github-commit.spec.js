"use strict";

const assert = require("assert");
const fs = require("fs");
const vm = require("vm");
const { source } = require("./source");

function createEnvironment() {
    const context = vm.createContext({
        console, Uint8Array, Uint16Array, Uint32Array, ArrayBuffer, DataView, Error, TextDecoder, TextEncoder,
        setTimeout: () => 1, clearTimeout: () => {},
        atob: s => Buffer.from(s, "base64").toString("binary"),
        btoa: s => Buffer.from(s, "binary").toString("base64")
    });
    vm.runInContext(fs.readFileSync("built/pxtlib.js", "utf8"), context);
    const pxt = context.pxt;
    pxt.U.guidGen = () => "session";
    pxt.debug = pxt.log = pxt.tickEvent = () => {};
    pxt.storage.getLocal = () => "";
    pxt.storage.setLocal = pxt.storage.removeLocal = () => {};
    pxt.appTarget = { id: "arcade", appTheme: {}, versions: { target: "4.2.1" } };
    pxt.BrowserUtils.isSkillmapEditor = () => false;
    context.lf = pxt.U.lf;

    const load = (file, imports) => {
        const exports = {};
        vm.runInContext(`(function(require, exports) {${source(file)}\n})`, context)(id => imports[id] || {}, exports);
        return exports;
    };
    const memory = load("webapp/src/memoryworkspace.ts", {});
    const workspace = load("webapp/src/workspace.ts", {
        "./memoryworkspace": memory,
        "./cloudsync": { ensureGitHubTokenAsync: async () => {}, syncAsync: async () => {} },
        "./data": { mountVirtualApi: () => {}, invalidate: () => {}, invalidateHeader: () => {} },
        "./auth": { hasIdentity: () => false, userProfile: () => undefined },
        "crypto-js/sha1": require("crypto-js/sha1")
    });
    workspace.setupWorkspace("mem");
    return { pxt, workspace, provider: memory.provider };
}

function config(files, testFiles) {
    return JSON.stringify({ name: "test", files, testFiles, dependencies: {} }, null, 4) + "\n";
}

// Commits a project whose repository holds `remote`, after `edit` has changed the local copy.
// With `teammate`, the branch has moved on to those files and the project is pulled first.
async function commitProject({ remote, edit, teammate, folder = "", missing = [], options }) {
    const { pxt, workspace, provider } = createEnvironment();
    const blobs = {};
    const blob = content => {
        const sha = workspace.gitsha(content);
        blobs[sha] = content;
        return sha;
    };
    const repoPath = name => folder ? `${folder}/${name}` : name;
    const toTree = files => {
        const tree = Object.keys(files)
            .filter(name => missing.indexOf(name) < 0)
            .map(name => ({ path: repoPath(name), type: "blob", sha: blob(files[name]) }));
        // a file at the repository root that is not part of the project
        tree.push({ path: "LICENSE", type: "blob", sha: blob("MIT") });
        if (folder)
            tree.push({ path: "extra.ts", type: "blob", sha: blob("root") });
        return tree;
    };
    const commits = { base: toTree(remote) };
    if (teammate)
        commits.teammate = toTree(teammate);
    const getCommit = sha => ({ sha, tree: { sha, tree: commits[sha].map(e => ({ ...e })) } });

    const repo = `owner/repo${folder ? "/" + folder : ""}#master`;
    const baseCommit = getCommit("base");
    baseCommit.tree.tree.forEach(e => e.blobContent = blobs[e.sha]);

    const text = { ...remote, ".git.json": JSON.stringify({ repo, commit: baseCommit, isFork: false }) };
    edit(text);

    const requests = [];
    pxt.github.createObjectAsync = async (slug, type, data) => {
        if (type === "blob") return blob(data.content);
        if (type === "tree") {
            const request = JSON.parse(JSON.stringify(data));
            requests.push(request);
            const changed = request.tree.map(e => e.path);
            commits.committed = commits[request.base_tree].filter(e => changed.indexOf(e.path) < 0)
                .concat(request.tree.filter(e => e.sha !== null));
        }
        return "committed";
    };
    pxt.github.fastForwardAsync = async () => true;
    pxt.github.getRefAsync = async () => teammate ? "teammate" : "base";
    pxt.github.getCommitAsync = async (slug, sha) => getCommit(sha);
    const content = (sha, name) => blobs[commits[sha].find(e => e.path === repoPath(name)).sha];
    pxt.github.downloadTextAsync = async (slug, sha, name) => content(sha, name);

    const header = { id: "project", name: "test", target: "arcade" };
    await provider.setAsync(header, null, text);
    await workspace.syncAsync();
    if (teammate)
        assert.equal(await workspace.pullAsync(header), workspace.PullStatus.GotChanges);
    await workspace.commitAsync(header, options);

    assert.equal(requests.length, 1);
    const entries = requests[0].tree;
    return {
        written: entries.filter(e => e.sha !== null).map(e => e.path).sort(),
        deleted: entries.filter(e => e.sha === null).map(e => e.path).sort(),
        remotePaths: commits.committed.map(e => e.path).sort(),
        remoteText: name => content("committed", name),
        local: await workspace.getTextAsync(header.id)
    };
}

describe("GitHub commit", () => {
    const remote = {
        "pxt.json": config(["main.ts", "extra.ts"]),
        "main.ts": "let x = 1\n",
        "extra.ts": "let y = 2\n"
    };
    const trash = text => {
        text["pxt.json"] = config(["main.ts"]);
        delete text["extra.ts"];
    };

    it("deletes a trashed file from the repository", async () => {
        const result = await commitProject({ remote, edit: trash });
        assert.deepStrictEqual(result.deleted, ["extra.ts"]);
        assert.deepStrictEqual(result.written, ["pxt.json"]);
        assert.deepStrictEqual(result.remotePaths, ["LICENSE", "main.ts", "pxt.json"]);
        assert.equal(result.local["extra.ts"], undefined);
    });

    it("deletes a trashed test file once, even if it was listed twice", async () => {
        const result = await commitProject({
            remote: { ...remote, "pxt.json": config(["main.ts", "extra.ts"], ["extra.ts"]) },
            edit: trash
        });
        assert.deepStrictEqual(result.deleted, ["extra.ts"]);
    });

    it("keeps a file that was only removed from pxt.json", async () => {
        const result = await commitProject({
            remote,
            edit: text => {
                text["pxt.json"] = config(["main.ts"]);
                text["extra.ts"] = "";
            }
        });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("does not delete a file that is missing from the base tree", async () => {
        const result = await commitProject({ remote, edit: trash, missing: ["extra.ts"] });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("deletes inside the folder of a nested project", async () => {
        const result = await commitProject({ remote, edit: trash, folder: "sub" });
        assert.deepStrictEqual(result.deleted, ["sub/extra.ts"]);
        assert.deepStrictEqual(result.remotePaths, ["LICENSE", "extra.ts", "sub/main.ts", "sub/pxt.json"]);
    });

    it("deletes nothing when only some files are committed", async () => {
        const result = await commitProject({ remote, edit: trash, options: { filenamesToCommit: ["pxt.json"] } });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("deletes nothing when the base pxt.json cannot be read", async () => {
        const result = await commitProject({ remote: { ...remote, "pxt.json": "{" }, edit: trash });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("still deletes a trashed file after pulling a teammate's change", async () => {
        const result = await commitProject({
            remote,
            edit: trash,
            teammate: { ...remote, "main.ts": "let x = 3\n" }
        });
        assert.deepStrictEqual(result.deleted, ["extra.ts"]);
        assert.equal(result.remoteText("main.ts"), "let x = 3\n");
    });

    it("keeps a file that was only removed from pxt.json, after a pull", async () => {
        const result = await commitProject({
            remote,
            edit: text => text["pxt.json"] = config(["main.ts"]),
            teammate: { ...remote, "pxt.json": config(["main.ts", "extra.ts", "new.ts"]), "new.ts": "let z = 4\n" }
        });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("keeps a teammate's new file when the base pxt.json could not be read", async () => {
        const result = await commitProject({
            remote: { ...remote, "pxt.json": "{" },
            edit: text => {
                text["pxt.json"] = remote["pxt.json"];
                text["main.ts"] = "let x = 5\n";
            },
            teammate: { ...remote, "pxt.json": config(["main.ts", "extra.ts", "new.ts"]), "new.ts": "let z = 4\n" }
        });
        assert.deepStrictEqual(result.deleted, []);
        assert.ok(result.remotePaths.includes("new.ts"));
    });

    it("keeps a trashed file that a teammate edited while changing pxt.json", async () => {
        const result = await commitProject({
            remote,
            edit: trash,
            teammate: {
                ...remote,
                "pxt.json": config(["main.ts", "extra.ts", "new.ts"]),
                "extra.ts": "let y = 9\n",
                "new.ts": "let z = 4\n"
            }
        });
        assert.deepStrictEqual(result.deleted, []);
        assert.equal(result.remoteText("extra.ts"), "let y = 9\n");
    });

    it("keeps a file that is still listed in pxt.json but has no local content", async () => {
        const result = await commitProject({
            remote,
            edit: text => {
                text["main.ts"] = "let x = 5\n";
                delete text["extra.ts"];
            }
        });
        assert.deepStrictEqual(result.deleted, []);
    });

    it("deletes a trashed file that was empty", async () => {
        const result = await commitProject({ remote: { ...remote, "extra.ts": "" }, edit: trash });
        assert.deepStrictEqual(result.deleted, ["extra.ts"]);
    });
});
