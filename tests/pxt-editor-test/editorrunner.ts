/// <reference path="../../localtypings/pxteditor.d.ts"/>

/* eslint-disable mocha-no-side-effect-code */
import * as chai from "chai";
import * as dmp from "diff-match-patch";
import * as pxteditor from "../../pxteditor";
import { getTextAtTime, HistoryFile, parseHistoryFile, updateHistory } from "../../pxteditor/history";
import {
    addSimulatorThemeToFiles,
    getProjectSimulatorThemePreference,
    getSimulatorThemePresetId,
    removeSimulatorThemeFromFiles,
    resolveSimulatorTheme,
    serializeProjectSimulatorThemePreference,
} from "../../webapp/src/simulatorTheme";
import {
    copySimulatorTheme,
    getSimulatorThemeForLayout,
    getSimulatorThemePreferenceForColorThemeChange,
    isImplicitSimulatorThemePreference,
} from "../../react-common/components/theming/simulatorThemeDefaults";
import { resetEditorThemesAsync } from "../../react-common/components/theming/themeReset";
import { projectToolsPinnedOnLoad, shouldShowProjectTools } from "../../webapp/src/projectToolsState";
import { decodeWhiteboard, MAX_PROJECT_NOTE_LENGTH, ProjectNotesSaveQueue, validateProjectNotes } from "../../webapp/src/projectNotes";
import {
    filterHomeSearchCards,
    getAvailableHomeSearchFilters,
    getHomeSearchFilterOptionCounts,
} from "../../webapp/src/homeSearchFilters";
import { sortGalleryTags } from "../../webapp/src/galleryTags";
import { projectMayDeclareBlocks } from "../../webapp/src/cachedApiInfo";

pxt.appTarget = {
    versions: {
        target: "1"
    },
    appTheme: {
        defaultLocale: "en"
    }
} as any

const differ = new dmp.diff_match_patch();

describe("shared gallery and picker tags", () => {
    it("parses whitespace consistently without losing category label casing", () => {
        chai.expect(pxt.sprite.parseTags("  Sprite\t?HERO\n!tile  ")).deep.equals(["Sprite", "?HERO", "!tile"]);
        chai.expect(pxt.sprite.parseTags(["", " category-Forest ", "hero", "hero"])).deep.equals(["category-Forest", "hero"]);
        chai.expect(pxt.sprite.parseTags(["HERO", "hero", "category-Forest", "category-forest"]))
            .deep.equals(["HERO", "category-Forest"]);
    });

    it("shares case-insensitive positive, optional, and negative constraints", () => {
        const matches = pxt.sprite.compileTagFilter(" HERO\t!tile ");
        chai.expect(matches(["?Hero"])).equals(true);
        chai.expect(matches(["HERO", "TILE"])).equals(false);
        chai.expect(matches([])).equals(false);
        chai.expect(matches(undefined)).equals(false);
        chai.expect(pxt.sprite.compileTagFilter("!tile")([])).equals(true);
        chai.expect(pxt.sprite.compileTagFilter("!tile")(["?tile"])).equals(true);
        chai.expect(pxt.sprite.compileTagFilter("")()).equals(true);
    });

    it("retains the image gallery's any-selected-tag behavior", () => {
        const any = pxt.sprite.compileTagFilter(["hero", "villain"], true);
        const all = pxt.sprite.compileTagFilter(["hero", "villain"]);
        chai.expect(any(["?HERO"])).equals(true);
        chai.expect(any(["villain"])).equals(true);
        chai.expect(all(["hero"])).equals(false);
        chai.expect(all(["hero", "villain"])).equals(true);
    });

    it("merges symbol and referenced-resource tags through the common parser", () => {
        const symbol: pxtc.SymbolInfo = {
            qName: "extension.hero", kind: pxtc.SymbolKind.Variable, name: "hero", namespace: "extension",
            fileName: "test.ts", parameters: [], retType: "Image",
            attributes: { callingConvention: 0, paramDefl: {}, jres: "assets.hero", tags: "hero\tplayable" }
        };
        const apis: pxtc.ApisInfo = {
            byQName: { [symbol.qName]: symbol },
            jres: { "assets.hero": { id: "assets.hero", data: "", mimeType: "image/png", tags: ["?hero", "category-Forest"] } }
        };
        chai.expect(pxt.sprite.getSymbolTags(apis, symbol)).deep.equals(["hero", "playable", "?hero", "category-Forest"]);
        chai.expect(pxt.sprite.filterItems([
            { qName: "hero", src: "", alt: "Hero", tags: ["?HERO"] },
            { qName: "tile", src: "", alt: "Tile", tags: ["hero", "tile"] }
        ], ["hero", "!tile"]).map(item => item.qName)).deep.equals(["hero"]);
    });
});

describe("library-owned picker catalogs", () => {
    function catalogPackage(): pxt.MainPackage {
        const files: pxt.Map<pxt.Map<string>> = {};
        const host: pxt.Host = {
            readFile: (pkg, name) => files[pkg.id]?.[name],
            writeFile: () => { throw new Error("Unexpected catalog test write"); },
            downloadPackageAsync: async () => { throw new Error("Unexpected catalog test download"); },
            getHexInfoAsync: async () => { throw new Error("Unexpected native compilation"); },
            cacheStoreAsync: async () => {},
            cacheGetAsync: async () => undefined
        };
        const main = new pxt.MainPackage(host);
        main.config = { name: "main", files: [], dependencies: { alpha: "*", beta: "*" } };
        main.isLoaded = true;
        for (const id of ["alpha", "beta"]) {
            const dep = new pxt.Package(id, "*", main, main, id);
            dep.config = { name: id, files: ["pickers.jres"], dependencies: {} };
            dep.isLoaded = true;
            files[id] = { "pickers.jres": JSON.stringify({
                "*": { namespace: `${id}.pickers`, mimeType: "application/x-makecode-grid-picker" },
                icons: { gridPickerCatalog: {
                    name: "Images",
                    tabs: [{ id: "all", name: "All", flat: true, weight: 0 }, { id: "animals", name: "Animals", tags: ["animal"], weight: 80 }],
                    groups: [{ id: "birds", name: "Birds", tags: ["bird"] }],
                    filters: [{ id: "playable", name: "Playable", tags: ["playable"] }]
                } }
            }) };
            main.deps[id] = dep;
        }
        return main;
    }

    it("loads independent catalogs from multiple extension packages without target configuration", () => {
        const resources = catalogPackage().getJRes();
        chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").name).equals("Images");
        chai.expect(pxt.getGridPickerCatalog(resources, "beta.pickers.icons").groups[0].name).equals("Birds");
        chai.expect(pxt.getGridPickerCatalog(resources, "missing")).equals(undefined);
        chai.expect(Object.keys(resources)).contains("alpha.pickers.icons").and.contains("beta.pickers.icons");
    });

    describe("picker weight ordering", () => {
        it("uses descending toolbox-style weights with stable default priorities", () => {
            const items = [
                { id: "default" }, { id: "zero", weight: 0 }, { id: "high", weight: 100 },
                { id: "negative", weight: -10 }, { id: "explicitDefault", weight: 50 }, { id: "highTie", weight: 100 }
            ];
            const original = items.slice();
            chai.expect(pxt.sprite.sortByWeight(items, item => item.weight).map(item => item.id))
                .deep.equals(["high", "highTie", "default", "explicitDefault", "zero", "negative"]);
            chai.expect(items).deep.equals(original);
        });

        it("resolves JRES weights through aliases before falling back to symbol annotations", () => {
            const symbol: pxtc.SymbolInfo = {
                qName: "extension.hero", kind: pxtc.SymbolKind.Variable, name: "hero", namespace: "extension",
                fileName: "test.ts", parameters: [], retType: "Image",
                attributes: { callingConvention: 0, paramDefl: {}, jres: "assets.hero", weight: 90 }
            };
            const apis: pxtc.ApisInfo = {
                byQName: { [symbol.qName]: symbol },
                jres: { "assets.hero": { id: "assets.hero", data: "", mimeType: "image/png", weight: 0 } }
            };
            chai.expect(pxt.sprite.getSymbolWeight(apis, symbol.qName)).equals(0);
            delete apis.jres["assets.hero"].weight;
            chai.expect(pxt.sprite.getSymbolWeight(apis, symbol.qName)).equals(90);
            apis.jres["assets.hero"].weight = -5;
            chai.expect(pxt.sprite.getSymbolWeight(apis, symbol.qName)).equals(-5);
            chai.expect(pxt.sprite.getSymbolWeight(apis, "missing")).equals(undefined);
            const inflated = pxt.inflateJRes(JSON.parse('{"*":{"namespace":"weighted"},"entry":{"weight":0}}'));
            chai.expect(inflated["weighted.entry"].weight).equals(0);
        });
    });

    it("does not turn picker metadata into image or JSON gallery assets", () => {
        const resources = catalogPackage().getJRes();
        const assets = new pxt.TilemapProject();
        assets.loadAssetsJRes(resources, true);
        chai.expect(assets.getGalleryAssets(pxt.AssetType.Image)).to.have.length(0);
        chai.expect(assets.getGalleryAssets(pxt.AssetType.Json)).to.have.length(0);
    });

    it("localizes extension-owned titles independently and restores untranslated names", async () => {
        const main = catalogPackage();
        const resources = main.getJRes();
        const before = JSON.stringify(resources);
        const apis: pxtc.ApisInfo = { byQName: {}, jres: resources };
        const oldLanguage = pxt.Util.userLanguage();
        main.localizationStringsAsync = async lang => lang === "de" ? {
            "alpha.pickers.icons|gridPicker|Images": "Bilder"
        } : ({
            "alpha.pickers.icons|gridPicker|Animals": "Alpha animals",
            "beta.pickers.icons|gridPicker|Animals": "Beta animals",
            "alpha.pickers.icons|gridPicker|Birds": "Alpha birds",
            "alpha.pickers.icons|gridPicker|Playable": "Alpha playable"
        });
        try {
            pxt.Util.setUserLanguage("fr");
            await pxtc.localizeApisAsync(apis, main);
            const alpha = pxt.getGridPickerCatalog(resources, "alpha.pickers.icons");
            const beta = pxt.getGridPickerCatalog(resources, "beta.pickers.icons");
            chai.expect(alpha.tabs[0].name).equals("Alpha animals");
            chai.expect(beta.tabs[0].name).equals("Beta animals");
            chai.expect(alpha.groups[0].name).equals("Alpha birds");
            chai.expect(alpha.filters[0].name).equals("Alpha playable");
            chai.expect(alpha.tabs[1].name).equals("All");
            pxt.Util.setUserLanguage("de");
            await pxtc.localizeApisAsync(apis, main);
            chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").name).equals("Bilder");
            chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").tabs[0].name).equals("Animals");
            chai.expect(pxt.getGridPickerCatalog(resources, "beta.pickers.icons").tabs[0].name).equals("Animals");
            pxt.Util.setUserLanguage("en");
            await pxtc.localizeApisAsync(apis, main);
            chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").tabs[0].name).equals("Animals");
            chai.expect(JSON.stringify(resources)).equals(before);
        } finally {
            pxt.Util.setUserLanguage(oldLanguage);
        }
    });

    it("only reads resource-qualified catalog keys from the package dictionary", async () => {
        const main = catalogPackage();
        const resources = main.getJRes();
        const apis: pxtc.ApisInfo = { byQName: {}, jres: resources };
        const oldLanguage = pxt.Util.userLanguage();
        const getTranslation = pxtc.getBlockTranslationsCacheKey;
        const lookedUp: string[] = [];
        // Package dictionaries also hold JSDoc under bare API names, which must not become labels.
        main.localizationStringsAsync = async () => ({
            "Images": "Documentation for an API named Images",
            "Animals": "Documentation for an API named Animals",
            "All": "Documentation for an API named All",
            "Birds": "Documentation for an API named Birds",
            "Playable": "Documentation for an API named Playable",
            "alpha.pickers.icons|gridPicker|Birds": "Alpha birds"
        });
        try {
            pxt.Util.setUserLanguage("fr");
            await pxtc.localizeApisAsync(apis, main);
            chai.expect(getTranslation("Animals")).equals("Documentation for an API named Animals");
            pxtc.getBlockTranslationsCacheKey = key => {
                lookedUp.push(key);
                return getTranslation(key);
            };
            const alpha = pxt.getGridPickerCatalog(resources, "alpha.pickers.icons");
            chai.expect(alpha.name).equals("Images");
            chai.expect(alpha.tabs[0].name).equals("Animals");
            chai.expect(alpha.tabs[1].name).equals("All");
            chai.expect(alpha.groups[0].name).equals("Alpha birds");
            chai.expect(alpha.filters[0].name).equals("Playable");
            chai.expect(lookedUp).deep.equals([
                "alpha.pickers.icons|gridPicker|Images",
                "alpha.pickers.icons|gridPicker|All",
                "alpha.pickers.icons|gridPicker|Animals",
                "alpha.pickers.icons|gridPicker|Birds",
                "alpha.pickers.icons|gridPicker|Playable"
            ]);
        } finally {
            pxtc.getBlockTranslationsCacheKey = getTranslation;
            pxt.Util.setUserLanguage("en");
            await pxtc.localizeApisAsync(apis, main);
            pxt.Util.setUserLanguage(oldLanguage);
        }
    });

    it("retains former target-string translations as a fallback", () => {
        const resources = catalogPackage().getJRes();
        const oldRlf = pxt.Util.rlf;
        try {
            pxt.Util.rlf = text => text === "Animals" ? "Existing target translation" : text;
            chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").tabs[0].name)
                .equals("Existing target translation");
        } finally {
            pxt.Util.rlf = oldRlf;
        }
    });

    it("ignores malformed catalogs without blocking API localization", async () => {
        const main = catalogPackage();
        const resources = main.getJRes();
        const invalid = [
            { name: "Broken" },
            { name: "Broken", tabs: null },
            { name: "Broken", tabs: {} },
            { name: "Broken", tabs: "invalid" },
            { name: "Broken", tabs: Array.of<unknown>(null) },
            { name: "Broken", tabs: new Array<unknown>(), groups: {} },
            ...["tabs", "groups", "filters"].reduce((catalogs, collection) =>
                catalogs.concat([{}, [1], ["valid", 1]].map(tags => ({
                    name: "Broken",
                    tabs: [{ id: "valid", name: "Valid" }],
                    [collection]: [{ id: "invalid", name: "Invalid", tags }]
                }))), new Array<unknown>())
        ];
        invalid.forEach((catalog, index) => {
            resources["invalid." + index] = JSON.parse(JSON.stringify({
                id: "invalid." + index, mimeType: "application/x-makecode-grid-picker", data: "", gridPickerCatalog: catalog
            }));
        });
        const apis: pxtc.ApisInfo = { byQName: {}, jres: resources };
        const original = JSON.stringify(resources);
        const oldLanguage = pxt.Util.userLanguage();
        const oldReportError = pxt.reportError;
        const reported: string[] = [];
        pxt.reportError = (category, message) => { reported.push(category + ": " + message); };
        main.localizationStringsAsync = async () => ({
            "alpha.pickers.icons|gridPicker|Animals": "Localized animals"
        });
        try {
            for (const language of ["en", "fr", "en"]) {
                pxt.Util.setUserLanguage(language);
                chai.expect(await pxtc.localizeApisAsync(apis, main)).equals(apis);
                for (const index of invalid.keys()) {
                    const id = "invalid." + index;
                    chai.expect(pxt.getGridPickerCatalogStrings(id, resources[id].gridPickerCatalog)).deep.equals({});
                    chai.expect(pxt.getGridPickerCatalog(resources, id)).equals(undefined);
                }
                chai.expect(pxt.getGridPickerCatalog(resources, "alpha.pickers.icons").tabs[0].name)
                    .equals(language === "fr" ? "Localized animals" : "Animals");
            }
            chai.expect(reported.length).equals(invalid.length);
            chai.expect(JSON.stringify(resources)).equals(original);
        } finally {
            pxt.reportError = oldReportError;
            pxt.Util.setUserLanguage(oldLanguage);
        }
    });
});

describe("gallery code cards", () => {
    it("parses comma-separated tags and search terms as arrays", () => {
        const markdownCards = pxt.gallery.parseCodeCards(`
* name: Tagged project
* tags: Community Games, User Input, Sprites
* searchTerms: platformer, jumping, side scroller
`);
        const jsonCards = pxt.gallery.parseCodeCards(JSON.stringify({
            name: "Legacy tagged project",
            tags: "Community Games, User Input, Sprites",
            searchTerms: "platformer, jumping, side scroller"
        }));
        chai.expect(markdownCards[0].tags).deep.equals(["Community Games", "User Input", "Sprites"]);
        chai.expect(markdownCards[0].searchTerms).deep.equals(["platformer", "jumping", "side scroller"]);
        chai.expect(jsonCards[0].tags).deep.equals(["Community Games", "User Input", "Sprites"]);
        chai.expect(jsonCards[0].searchTerms).deep.equals(["platformer", "jumping", "side scroller"]);
    });
});

describe("cached api info", () => {
    it("uses the cache when the project only has generated TypeScript files", () => {
        chai.expect(projectMayDeclareBlocks([
            pxt.CONFIG_NAME,
            pxt.MAIN_BLOCKS,
            pxt.MAIN_TS,
            pxt.TUTORIAL_CODE_START,
            pxt.TUTORIAL_CODE_STOP,
            pxt.TILEMAP_CODE,
            pxt.IMAGES_CODE,
            "README.md"
        ])).equals(false);
    });

    it("uses the cache when the only other TypeScript files are under pxt_modules", () => {
        chai.expect(projectMayDeclareBlocks([pxt.MAIN_TS, "pxt_modules/lib/lib.ts"])).equals(false);
    });

    it("uses the cache when files in folders are not TypeScript", () => {
        chai.expect(projectMayDeclareBlocks([pxt.MAIN_TS, "assets/data.json", "docs/notes.md"])).equals(false);
    });

    it("skips the cache when the project has a top-level TypeScript file", () => {
        chai.expect(projectMayDeclareBlocks([pxt.MAIN_TS, "custom.ts"])).equals(true);
    });

    it("skips the cache when the project has a TypeScript file in a folder", () => {
        chai.expect(projectMayDeclareBlocks([pxt.MAIN_TS, "lib/blocks.ts"])).equals(true);
    });

    it("skips the cache when a folder file shares a generated file's name", () => {
        chai.expect(projectMayDeclareBlocks([pxt.MAIN_TS, "lib/" + pxt.MAIN_TS])).equals(true);
    });
});

function diffText(a: string, b: string) {
    return pxt.diff.computePatch(a, b);
}

function patchText(patch: unknown, a: string) {
    return pxt.diff.applyPatch(a, patch as any)
}

const filename = "main.ts";

describe("project-tools pin defaults", () => {
    it("uses classic side docs instead of project tools in read-only editors", () => {
        chai.expect(shouldShowProjectTools(true, true, false, false, false, true)).equals(true);
        chai.expect(shouldShowProjectTools(true, true, false, false, true, true)).equals(false);
    });

    it("auto-pins initial documentation but preserves explicit pin and unpin choices on reload", () => {
        const header = { id: "same" } as pxt.workspace.Header;
        chai.expect(projectToolsPinnedOnLoad({ home: true }, "new", true, false)).equals(true);
        chai.expect(projectToolsPinnedOnLoad({ home: false }, "new", true, true)).equals(true);
        chai.expect(projectToolsPinnedOnLoad({ home: true }, "new", false, false)).equals(false);
        chai.expect(projectToolsPinnedOnLoad({ header, sideDocsPinned: false }, "same", true, false)).equals(false);
        chai.expect(projectToolsPinnedOnLoad({ header, sideDocsPinned: true }, "same", true, false)).equals(true);
    });
});

describe("private project notes", () => {
    const notesWithBoard = (content: Partial<pxt.workspace.WhiteboardContent> = {}): pxt.workspace.ProjectNotes => ({
        whiteboards: [{ id: "whiteboard-1", name: "Whiteboard 1", text: "", ...content }],
        activeWhiteboardId: "whiteboard-1"
    });

    it("round-trips an odd-height image and rejects corrupt or oversized images", () => {
        const bitmap = new pxt.sprite.Bitmap(3, 5);
        bitmap.set(2, 4, 12);
        const encoded = pxt.sprite.base64EncodeBitmap(bitmap.data());
        chai.expect(decodeWhiteboard(encoded).equals(bitmap)).equals(true);
        chai.expect(() => decodeWhiteboard(encoded.slice(0, -8))).throws();
        chai.expect(() => decodeWhiteboard("A".repeat(45004))).throws("Invalid whiteboard image");
        chai.expect(() => decodeWhiteboard(pxt.sprite.base64EncodeBitmap(new pxt.sprite.Bitmap(257, 1).data()))).throws();
    });

    it("validates immutable note content and rejects unsafe palettes, oversized text and invalid schemas", () => {
        const image = pxt.sprite.base64EncodeBitmap(new pxt.sprite.Bitmap(3, 5).data());
        const original = notesWithBoard({ text: "x".repeat(MAX_PROJECT_NOTE_LENGTH), image, palette: new Array<string>(16).fill("#AbCdEf") });
        Object.freeze(original.whiteboards[0].palette);
        Object.freeze(original.whiteboards[0]);
        Object.freeze(original.whiteboards);
        chai.expect(validateProjectNotes(Object.freeze(original))).deep.equals(original);
        const second = { id: "second", name: "Other", text: "" };
        for (const invalid of [
            { text: "x".repeat(MAX_PROJECT_NOTE_LENGTH + 1) },
            { image: "invalid" },
            { palette: ["#fff"] },
            { palette: new Array<string>(16).fill("url(https://example.com)") },
        ]) {
            chai.expect(() => validateProjectNotes({ ...original, whiteboards: [original.whiteboards[0], { ...second, ...invalid }] })).throws();
        }
        chai.expect(() => validateProjectNotes({ text: "" } as unknown as pxt.workspace.ProjectNotes)).throws();
    });

    it("persists a selected saved snapshot after an older local save settles", async () => {
        const queue = new ProjectNotesSaveQueue();
        const writes: string[] = [];
        let release = () => {};
        const pending = new Promise<void>(resolve => release = resolve);
        const localSave = queue.enqueue(async () => {
            await pending;
            writes.push("local");
        });
        const selectedSave = queue.enqueue(async () => {
            writes.push("saved");
        });

        await Promise.resolve();
        chai.expect(writes).deep.equals([]);
        release();
        await Promise.all([localSave, selectedSave]);
        chai.expect(writes).deep.equals(["local", "saved"]);
    });
});

const simulatorTheme: pxt.SimulatorTheme = {
    "background-color": "#111111",
    "button-stroke": "#222222",
    "text-color": "#333333",
    "button-fill": "#444444",
    "dpad-fill": "#555555",
    "joystick-handle-stroke": "#666666",
    layout: "default",
};

describe("home search filters", () => {
    it("normalizes canonical filter metadata and drops unknown IDs", () => {
        const lineCard = pxt.gallery.parseCodeCards(`
* name: Filtered activity
* activityType: video, resource, movie
* language: blocks, js, typescript
* difficulty: beginner, expert, beginer
* duration: 30-minutes
* targetAge: 9-12, 13-18, teenager
`)[0];
        const jsonCard = pxt.gallery.parseCodeCards(JSON.stringify({
            name: "JSON activity",
            activityType: "project",
            language: ["py", "py", "python"],
            difficulty: "intermediate",
            duration: ["15-minutes", "short"],
            targetAge: ["adult", "adult"],
        }))[0];

        chai.expect(lineCard.activityType).deep.equals(["video", "resource"]);
        chai.expect(lineCard.language).deep.equals(["blocks", "js"]);
        chai.expect(lineCard.difficulty).deep.equals(["beginner", "expert"]);
        chai.expect(lineCard.duration).deep.equals(["30-minutes"]);
        chai.expect(lineCard.targetAge).deep.equals(["9-12", "13-18"]);
        chai.expect(jsonCard.activityType).deep.equals(["project"]);
        chai.expect(jsonCard.language).deep.equals(["py"]);
        chai.expect(jsonCard.difficulty).deep.equals(["intermediate"]);
        chai.expect(jsonCard.duration).deep.equals(["15-minutes"]);
        chai.expect(jsonCard.targetAge).deep.equals(["adult"]);
    });

    it("uses explicit activity type and language values instead of inferred values", () => {
        const card: pxt.CodeCard = {
            name: "JavaScript video",
            cardType: "tutorial",
            editor: "blocks",
            activityType: "video",
            language: "js",
        };
        const filters = getAvailableHomeSearchFilters([card]);
        const byId = pxt.Util.toDictionary(filters, filter => filter.id);

        chai.expect(byId.activityType.options.map(option => option.id)).deep.equals(["video"]);
        chai.expect(byId.language.options.map(option => option.id)).deep.equals(["js"]);
        chai.expect(filterHomeSearchCards([card], {
            activityType: ["tutorial"],
            language: ["blocks"],
        })).deep.equals([]);
        chai.expect(filterHomeSearchCards([card], {
            activityType: ["video"],
            language: ["js"],
        })).deep.equals([card]);
    });

    it("only exposes filter options represented by searchable cards", () => {
        const filters = getAvailableHomeSearchFilters([
            {
                name: "Blocks tutorial",
                cardType: "tutorial",
                editor: "blocks",
                difficulty: ["beginner"],
                otherActions: [{ url: "/tutorial", cardType: "tutorial", editor: "py" }],
            },
            {
                name: "Skillmap",
                cardType: "link",
                url: "https://example.com/--skillmap#intro",
            },
        ]);
        const byId = pxt.Util.toDictionary(filters, filter => filter.id);

        chai.expect(byId.activityType.options.map(option => option.id)).deep.equals(["tutorial", "skillmap"]);
        chai.expect(byId.language.options.map(option => option.id)).deep.equals(["blocks", "py"]);
        chai.expect(byId.difficulty.options.map(option => option.id)).deep.equals(["beginner"]);
        chai.expect(byId.duration).equals(undefined);
        chai.expect(byId.targetAge).equals(undefined);
        chai.expect(byId.activityType.options.some(option => option.id === "extension")).equals(false);
    });

    it("does not infer a language from the card type", () => {
        const unspecifiedTutorial: pxt.CodeCard = {
            name: "Unspecified tutorial",
            cardType: "tutorial",
        };
        const pythonTutorial: pxt.CodeCard = {
            name: "Python tutorial",
            cardType: "tutorial",
            editor: "py",
        };
        const javascriptExample: pxt.CodeCard = {
            name: "JavaScript example",
            cardType: "example",
            editor: "js",
        };
        const filters = getAvailableHomeSearchFilters([
            unspecifiedTutorial,
            pythonTutorial,
            javascriptExample,
        ]);
        const byId = pxt.Util.toDictionary(filters, filter => filter.id);

        chai.expect(byId.language.options.map(option => option.id)).deep.equals(["js", "py"]);
        chai.expect(filterHomeSearchCards([unspecifiedTutorial], { language: ["blocks"] })).deep.equals([]);
        chai.expect(filterHomeSearchCards([pythonTutorial], { language: ["py"] })).deep.equals([pythonTutorial]);
    });

    it("matches any selected value within a filter and every selected filter", () => {
        const cards: pxt.CodeCard[] = [
            { name: "Beginner blocks", cardType: "tutorial", editor: "blocks", difficulty: "beginner", targetAge: ["9-12"] },
            { name: "Beginner Python", cardType: "tutorial", editor: "py", difficulty: "beginner", targetAge: ["13-18"] },
            { name: "Expert Python", cardType: "tutorial", editor: "py", difficulty: "expert", targetAge: ["9-12"] },
        ];
        const matches = filterHomeSearchCards(cards, {
            language: ["blocks", "py"],
            difficulty: ["beginner"],
            targetAge: ["9-12"],
        });

        chai.expect(matches.map(card => card.name)).deep.equals(["Beginner blocks"]);
    });

    it("counts each option against the query candidates and other active filters", () => {
        const queryMatches: pxt.CodeCard[] = [
            { name: "Beginner blocks", cardType: "tutorial", editor: "blocks", difficulty: "beginner", targetAge: ["9-12"] },
            { name: "Beginner Python", cardType: "tutorial", editor: "py", difficulty: "beginner", targetAge: ["13-18"] },
            { name: "Expert Python", cardType: "tutorial", editor: "py", difficulty: "expert", targetAge: ["9-12"] },
        ];
        const counts = getHomeSearchFilterOptionCounts(queryMatches, {
            language: ["blocks", "py"],
            difficulty: ["beginner"],
            targetAge: ["9-12"],
        });

        chai.expect(counts.language.blocks).equals(1);
        chai.expect(counts.language.py).equals(0);
        chai.expect(counts.difficulty.beginner).equals(1);
        chai.expect(counts.difficulty.expert).equals(1);
        chai.expect(counts.targetAge["9-12"]).equals(1);
        chai.expect(counts.targetAge["13-18"]).equals(1);
    });
});

describe("simulator themes", () => {
    const defaultSimulatorTheme = simulatorTheme;
    const purpleSimulatorTheme = { ...simulatorTheme, "background-color": "#660066" };
    const redSimulatorTheme = { ...simulatorTheme, "background-color": "#660000" };
    const tealSimulatorTheme = { ...simulatorTheme };
    const retroSimulatorTheme = { ...simulatorTheme, "background-color": "#FCF7E4", layout: "retro" };
    const presets: pxt.SimulatorThemePreset[] = [
        {
            id: "default",
            name: "Default",
            theme: defaultSimulatorTheme,
        },
        {
            id: "purple",
            name: "Purple",
            theme: purpleSimulatorTheme,
        },
        {
            id: "red",
            name: "Red",
            theme: redSimulatorTheme,
        },
        {
            id: "teal",
            name: "Teal",
            theme: tealSimulatorTheme,
        },
        {
            id: "retro",
            name: "Retro",
            theme: retroSimulatorTheme,
        },
    ];
    const lightTheme = { id: "light", name: "Light", colors: {} };
    const darkTheme = { id: "dark", name: "Dark", colors: {} };
    const tokyoNightTheme = {
        id: "tokyo-night",
        name: "Tokyo Night",
        defaultSimulatorTheme: "purple",
        colors: {},
    };
    const inlineSimulatorTheme = {
        id: "inline",
        name: "Inline",
        defaultSimulatorTheme: {
            "background-color": "#123456",
            layout: "inline",
        },
        colors: {},
    };

    it("loads shared and target translations for skillmaps", async () => {
        const requestedUrls: string[] = [];
        const originalHttpGetJsonAsync = pxt.Util.httpGetJsonAsync;
        pxt.Util.httpGetJsonAsync = <T>(url: string) => {
            requestedUrls.push(url);
            return Promise.resolve({} as T);
        };

        try {
            await pxt.Util.downloadTranslationsAsync(
                "arcade",
                "https://example.com/",
                "fr",
                false,
                ts.pxtc.Util.TranslationsKind.SkillMap
            );
        } finally {
            pxt.Util.httpGetJsonAsync = originalHttpGetJsonAsync;
        }

        chai.expect(requestedUrls).to.include.members([
            "https://example.com/locales/fr/strings.json",
            "https://example.com/locales/fr/target-strings.json",
            "https://example.com/locales/fr/skillmap-strings.json",
        ]);
    });

    it("initializes an empty cloud-synced simulator theme map", () => {
        chai.expect(pxt.auth.DEFAULT_USER_PREFERENCES().simulatorThemes).deep.equals({});
    });

    describe("reset editor-wide themes", () => {
        const target = {
            appTheme: { defaultColorTheme: lightTheme.id },
            colorThemeMap: { light: lightTheme, dark: darkTheme },
            simulator: { themePresets: presets },
        } as Pick<pxt.TargetBundle, "appTheme" | "colorThemeMap" | "simulator">;

        it("saves the configured editor default then clears the simulator preference", async () => {
            const calls: string[] = [];
            const result = await resetEditorThemesAsync(target, async theme => {
                chai.expect(theme).equals(lightTheme);
                calls.push("editor");
            }, async () => { calls.push("simulator"); });

            chai.expect(calls).deep.equals(["editor", "simulator"]);
            chai.expect(result).deep.equals({ presetId: "default", theme: defaultSimulatorTheme });
        });

        it("uses the default editor theme's simulator colors and layout", async () => {
            const configuredTarget = {
                ...target,
                appTheme: { ...target.appTheme, defaultColorTheme: inlineSimulatorTheme.id },
                colorThemeMap: { ...target.colorThemeMap, inline: inlineSimulatorTheme },
            };
            const result = await resetEditorThemesAsync(configuredTarget, async () => {}, async () => {});
            chai.expect(result?.theme).deep.equals({
                ...defaultSimulatorTheme,
                "background-color": "#123456",
                layout: "inline",
            });
        });

        it("preserves project themes instead of replacing them with the editor default", async () => {
            const projectTheme = Object.freeze({ ...retroSimulatorTheme });
            const projectConfig = Object.freeze({ name: "themed project", theme: projectTheme });
            const before = JSON.stringify(projectConfig);
            const result = await resetEditorThemesAsync(target, async () => {}, async () => {});

            chai.expect(JSON.stringify(projectConfig)).equals(before);
            chai.expect(resolveSimulatorTheme(projectConfig.theme, undefined, result?.theme, false))
                .equals(projectTheme);
        });

        it("resets editor preferences even on targets without simulator themes", async () => {
            let simulatorCleared = false;
            const result = await resetEditorThemesAsync({ ...target, simulator: undefined }, async theme => {
                chai.expect(theme).equals(lightTheme);
            }, async () => { simulatorCleared = true; });
            chai.expect(result).equals(undefined);
            chai.expect(simulatorCleared).equals(true);
        });

        it("does not change preferences if the default editor theme is unavailable", async () => {
            let changed = false;
            let failed = false;
            try {
                await resetEditorThemesAsync({ ...target, colorThemeMap: {} },
                    async () => { changed = true; }, async () => { changed = true; });
            } catch {
                failed = true;
            }
            chai.expect(failed).equals(true);
            chai.expect(changed).equals(false);
        });

        it("propagates persistence errors so the confirmation can offer retry", async () => {
            const error = new Error("Unable to save preferences");
            let caught: unknown;
            try {
                await resetEditorThemesAsync(target, async () => {}, async () => { throw error; });
            } catch (err) {
                caught = err;
            }
            chai.expect(caught).equals(error);
        });
    });

    it("uses the user theme only when project and device themes are absent", () => {
        chai.expect(resolveSimulatorTheme(undefined, undefined, simulatorTheme, false)).equals(simulatorTheme);
        chai.expect(resolveSimulatorTheme("project", undefined, simulatorTheme, false)).equals("project");
        chai.expect(resolveSimulatorTheme(undefined, "device", simulatorTheme, false)).equals("device");
    });

    it("lets multiplayer override all other simulator themes", () => {
        chai.expect(resolveSimulatorTheme("project", "device", simulatorTheme, true)).equals(undefined);
    });

    it("adds a simulator theme to a copied share config", () => {
        const files: pxt.workspace.ScriptText = {
            [pxt.CONFIG_NAME]: JSON.stringify({ name: "test", theme: "project" }),
            [pxt.MAIN_TS]: "",
        };
        const sharedFiles = addSimulatorThemeToFiles(files, simulatorTheme);

        chai.expect(JSON.parse(sharedFiles[pxt.CONFIG_NAME]).theme).deep.equals(simulatorTheme);
        chai.expect(JSON.parse(files[pxt.CONFIG_NAME]).theme).equals("project");
    });

    it("matches project themes to built-in presets", () => {
        chai.expect(getSimulatorThemePresetId("DEFAULT", presets)).equals("default");
        chai.expect(getSimulatorThemePresetId({ ...simulatorTheme }, presets)).equals("default");
        chai.expect(getSimulatorThemePresetId({ ...simulatorTheme, layout: "retro" }, presets)).equals("default");
        chai.expect(getSimulatorThemePresetId({ ...simulatorTheme, "button-fill": "#666666" }, presets)).equals(undefined);
        chai.expect(pxt.auth.simulatorThemeColorsEqual(simulatorTheme, { ...simulatorTheme, layout: "retro" })).equals(true);
    });

    it("resolves string project themes to their canonical presets", () => {
        chai.expect(getProjectSimulatorThemePreference("RETRO", presets, defaultSimulatorTheme))
            .deep.equals({ presetId: "retro", theme: retroSimulatorTheme });
    });

    it("preserves unknown string project themes as custom layouts", () => {
        chai.expect(getProjectSimulatorThemePreference("target-layout", presets, defaultSimulatorTheme))
            .deep.equals({
                presetId: "custom",
                theme: { ...defaultSimulatorTheme, layout: "target-layout" },
            });
    });

    it("rejects malformed project theme overrides", () => {
        chai.expect(getProjectSimulatorThemePreference({
            "background-color": "invalid",
        }, presets, defaultSimulatorTheme)).equals(undefined);
    });

    it("serializes canonical project themes by preset ID", () => {
        chai.expect(serializeProjectSimulatorThemePreference({
            presetId: "teal",
            theme: tealSimulatorTheme,
        }, presets)).equals("teal");
    });

    it("serializes independently customized layouts as full themes", () => {
        const preference = {
            presetId: "red",
            theme: { ...redSimulatorTheme, layout: "retro" },
        };
        chai.expect(serializeProjectSimulatorThemePreference(preference, presets))
            .deep.equals(preference.theme);
    });

    it("requires a layout in persisted themes", () => {
        const themeWithoutLayout = { ...simulatorTheme } as Partial<pxt.SimulatorTheme>;
        delete themeWithoutLayout.layout;

        chai.expect(pxt.auth.isValidSimulatorTheme(simulatorTheme)).equals(true);
        chai.expect(pxt.auth.isValidSimulatorTheme(themeWithoutLayout)).equals(false);
    });

    it("accepts sparse themes with target-defined colors", () => {
        chai.expect(pxt.auth.isValidSimulatorTheme({
            "background-color": "#123456",
            "screen-border": "#ABCDEF",
            layout: "target-layout",
        })).equals(true);
    });

    it("rejects malformed simulator theme preferences", () => {
        const invalidColors = ["", "#12345", "#1234567", "123456", "not-a-color"];
        for (const color of invalidColors) {
            chai.expect(pxt.auth.isValidSimulatorTheme({
                ...simulatorTheme,
                "background-color": color,
            }), color).equals(false);
        }

        chai.expect(pxt.auth.isValidSimulatorThemePreference({
            presetId: "default",
            theme: simulatorTheme,
        })).equals(true);
        chai.expect(pxt.auth.isValidSimulatorThemePreference({
            presetId: "",
            theme: simulatorTheme,
        })).equals(false);
    });

    it("uses a color theme's simulator default when no preference is set", () => {
        const result = getSimulatorThemePreferenceForColorThemeChange(
            undefined,
            lightTheme,
            tokyoNightTheme,
            presets
        );

        chai.expect(result).deep.equals({ presetId: "default", theme: purpleSimulatorTheme });
    });

    it("merges an inline color theme simulator default over Default", () => {
        const result = getSimulatorThemePreferenceForColorThemeChange(
            undefined,
            lightTheme,
            inlineSimulatorTheme,
            presets
        );

        chai.expect(result).deep.equals({
            presetId: "default",
            theme: {
                ...defaultSimulatorTheme,
                "background-color": "#123456",
                layout: "inline",
            },
        });
    });

    it("moves between color theme simulator defaults", () => {
        const defaultPreference = { presetId: "default", theme: defaultSimulatorTheme };
        const purplePreference = getSimulatorThemePreferenceForColorThemeChange(
            defaultPreference,
            lightTheme,
            tokyoNightTheme,
            presets
        );
        const restoredPreference = getSimulatorThemePreferenceForColorThemeChange(
            purplePreference,
            tokyoNightTheme,
            lightTheme,
            presets
        );

        chai.expect(purplePreference).deep.equals({ presetId: "default", theme: purpleSimulatorTheme });
        chai.expect(restoredPreference).deep.equals(defaultPreference);
    });

    it("uses the theme's layout while moving between color theme simulator defaults", () => {
        const preference = { presetId: "default", theme: { ...defaultSimulatorTheme, layout: "retro" } };

        chai.expect(getSimulatorThemePreferenceForColorThemeChange(
            preference,
            lightTheme,
            tokyoNightTheme,
            presets
        )).deep.equals({ presetId: "default", theme: purpleSimulatorTheme });
    });

    it("preserves user-selected simulator themes when the color theme changes", () => {
        const preferences = [
            { presetId: "red", theme: redSimulatorTheme },
            { presetId: "purple", theme: purpleSimulatorTheme },
            { presetId: "teal", theme: tealSimulatorTheme },
            { presetId: "custom", theme: { ...simulatorTheme } },
        ];

        for (const preference of preferences) {
            chai.expect(getSimulatorThemePreferenceForColorThemeChange(
                preference,
                lightTheme,
                tokyoNightTheme,
                presets
            )).equals(preference);
        }
    });

    it("does not create a simulator preference between unpinned color themes", () => {
        chai.expect(getSimulatorThemePreferenceForColorThemeChange(
            undefined,
            lightTheme,
            darkTheme,
            presets
        )).equals(undefined);
    });

    it("keeps the existing default between unpinned color themes", () => {
        const defaultPreference = { presetId: "default", theme: defaultSimulatorTheme };

        chai.expect(getSimulatorThemePreferenceForColorThemeChange(
            defaultPreference,
            lightTheme,
            darkTheme,
            presets
        )).equals(defaultPreference);
    });

    it("only treats the Default preset on the Default layout as implicit", () => {
        chai.expect(isImplicitSimulatorThemePreference({
            presetId: "default",
            theme: purpleSimulatorTheme,
        }, presets)).equals(true);
        chai.expect(isImplicitSimulatorThemePreference({
            presetId: "custom",
            theme: defaultSimulatorTheme,
        }, presets)).equals(false);
        chai.expect(isImplicitSimulatorThemePreference({
            presetId: "default",
            theme: { ...defaultSimulatorTheme, layout: "retro" },
        }, presets)).equals(false);
    });

    it("changes layout without changing custom colors", () => {
        const customTheme = { ...simulatorTheme, "background-color": "#ABCDEF" };

        chai.expect(getSimulatorThemeForLayout(customTheme, "retro"))
            .deep.equals({ ...customTheme, layout: "retro" });
    });

    it("fills missing colors declared by a layout", () => {
        const borderField: pxt.SimulatorThemeColorField = {
            property: "screen-border",
            label: "Screen border",
            defaultValue: "#ABCDEF",
        };
        chai.expect(getSimulatorThemeForLayout(simulatorTheme, "retro", [borderField]))
            .deep.equals({ ...simulatorTheme, layout: "retro", "screen-border": "#ABCDEF" });
        chai.expect(getSimulatorThemeForLayout({
            ...simulatorTheme,
            "screen-border": "#123456",
        }, "retro", [borderField])).deep.equals({
            ...simulatorTheme,
            layout: "retro",
            "screen-border": "#123456",
        });
    });

    it("selects the default layout without changing its colors", () => {
        chai.expect(getSimulatorThemeForLayout(retroSimulatorTheme, "default"))
            .deep.equals({ ...retroSimulatorTheme, layout: "default" });
    });

    it("preserves colors for a target-specific layout without a preset", () => {
        chai.expect(getSimulatorThemeForLayout(simulatorTheme, "target-layout"))
            .deep.equals({ ...simulatorTheme, layout: "target-layout" });
    });

    it("copies target-defined colors and ignores reserved or malformed properties", () => {
        const themeWithMalformedProperty = {
            ...simulatorTheme,
            "screen-border": "#ABCDEF",
            skin: "#123456",
            extra: "ignored",
        } as pxt.SimulatorTheme;
        chai.expect(copySimulatorTheme(themeWithMalformedProperty)).deep.equals({
            ...simulatorTheme,
            "screen-border": "#ABCDEF",
        });
    });

    it("removes a simulator theme from an editable shared-project copy", () => {
        const files: pxt.workspace.ScriptText = {
            [pxt.CONFIG_NAME]: JSON.stringify({ name: "test", theme: simulatorTheme }),
            [pxt.MAIN_TS]: "",
        };
        const importedFiles = removeSimulatorThemeFromFiles(files);

        chai.expect(JSON.parse(importedFiles[pxt.CONFIG_NAME]).theme).equals(undefined);
        chai.expect(JSON.parse(files[pxt.CONFIG_NAME]).theme).deep.equals(simulatorTheme);
        chai.expect(importedFiles).not.equals(files);
    });

    it("leaves shared-project files without a simulator theme unchanged", () => {
        const files: pxt.workspace.ScriptText = {
            [pxt.CONFIG_NAME]: JSON.stringify({ name: "test" }),
            [pxt.MAIN_TS]: "",
        };

        chai.expect(removeSimulatorThemeFromFiles(files)).equals(files);
    });
});

const versions = [
    "Here is some text",
    "Here is some more text", // 100
    "Completely different words", // 200
    "Not sure what to write now", // 300
    "What's important is that I have a lot of versions", // 400
    "Mission accomplished", // 500
    "Or maybe not quite yet", // 600
    "Maybe one more?", // 700
    "That should do it", // 800
];

function checkTimestamp(e: pxteditor.history.HistoryEntry, value: number) {
    chai.expect(e.timestamp).to.equal(value);
}

function checkCollapsedHistory(collapsedProject: pxt.workspace.ScriptText, originalProject: pxt.workspace.ScriptText) {
    const collapsedHistory = parseHistoryFile(collapsedProject[pxt.HISTORY_FILE]);
    const originalHistory = parseHistoryFile(originalProject[pxt.HISTORY_FILE]);

    for (const entry of collapsedHistory.entries) {
        const { files } = getTextAtTime(collapsedProject, collapsedHistory, entry.timestamp, patchText);
        const { files: originalFiles } = getTextAtTime(originalProject, originalHistory, entry.timestamp, patchText);

        chai.expect(files[pxt.MAIN_TS]).equals(originalFiles[pxt.MAIN_TS]);
        chai.expect(files[pxt.MAIN_BLOCKS]).equals(originalFiles[pxt.MAIN_BLOCKS]);
        chai.expect(files[pxt.CONFIG_NAME]).equals(originalFiles[pxt.CONFIG_NAME]);
    }
}

function testDiff(textA: string, textB: string) {
    const dmpPatch = differ.patch_make(textA, textB);
    const ourPatch = pxt.diff.computePatch(textA, textB);

    const dmpResult = differ.patch_apply(dmpPatch, textA)[0];
    const ourDmpResult = pxt.diff.applyPatch(textA, dmpPatch as any);
    const ourPatchResult = pxt.diff.applyPatch(textA, ourPatch);

    chai.expect(ourDmpResult).eq(dmpResult, "did not apply DMP patch correctly");
    chai.expect(ourPatchResult).eq(textB);
}

describe("diffing+patching", () => {
    it("should support the diff-match-patch format", () => {
        const textA = "Hello, my name is richard. I enjoy things";
        const textB = "Goodbye, my name is roberta. I dislike things";
        testDiff(textA, textB);
    });

    it("should handle new line deletions at the end of the file", () => {
        const textA = "Hello, \nmy name is roberta.\nI enjoy things\n";
        const textB = "Goodbye, \nmy name is roberta.\nI dislike things";
        testDiff(textA, textB);
    });

    it("should handle new line deletions at the end of the file when there is more than one", () => {
        const textA = "Hello, \nmy name is roberta.\nI enjoy things\n\n";
        const textB = "Goodbye, \nmy name is roberta.\nI dislike things\n";
        testDiff(textA, textB);
    });

    it("should handle new line deletions at the end of the file", () => {
        const textA = "Hello, \nmy name is roberta.\nI enjoy things";
        const textB = "Goodbye, \nmy name is roberta.\nI dislike things\n";
        testDiff(textA, textB);
    });

    it("should handle new line additions at the end of the file when there is more than one", () => {
        const textA = "Hello, \nmy name is roberta.\nI enjoy things\n";
        const textB = "Goodbye, \nmy name is roberta.\nI dislike things\n\n";
        testDiff(textA, textB);
    });

    it("should handle \\n -> \\r\\n", () => {
        const textA = "Hello, \nmy name is roberta.\nI enjoy things\n";
        const textB = "Goodbye, \r\nmy name is roberta.\r\nI dislike things\r\n";
        testDiff(textA, textB);
    });

    it("should handle \\r\\n -> \\n", () => {
        const textA = "Hello, \r\nmy name is roberta.\r\nI enjoy things\r\n";
        const textB = "Goodbye, \nmy name is roberta.\nI dislike things\n";
        testDiff(textA, textB);
    });
});

describe("history", () => {
    it("should create and apply patches", () => {
        let { text, history } = createTestHistory();

        for (let i = 0; history.length > 0; i++) {
            chai.expect(text[filename]).to.equal(versions[versions.length - 1 - i]);
            text = pxteditor.history.applyDiff(text, history.pop(), patchText);
        }

        chai.expect(text[filename]).to.equal(versions[0]);
    });

    it("should handle adding and removing files", () => {
        const v1 = { "main.ts": versions[0] };
        const v2 = { "main.ts": versions[1], "custom.blocks": versions[2] };
        const v3 = { "custom.blocks": versions[3] };

        const history: pxteditor.history.HistoryEntry[] = [];
        history.push(pxteditor.history.diffScriptText(v1, v2, Date.now(), diffText));
        history.push(pxteditor.history.diffScriptText(v2, v3, Date.now(), diffText));

        const res1 = pxteditor.history.applyDiff({...v3}, history.pop(), patchText);
        chai.expect(res1["main.ts"]).to.equal(versions[1]);
        chai.expect(res1["custom.blocks"]).to.equal(versions[2]);

        const res2 = pxteditor.history.applyDiff({...res1}, history.pop(), patchText);
        chai.expect(res2["main.ts"]).to.equal(versions[0]);
        chai.expect(res2["custom.blocks"]).to.equal(undefined);
    });
})

function createTestHistory() {
    let previous: pxt.workspace.ScriptText = { [filename]: versions[0] };

    let oldTheme = pxt.appTarget.appTheme;

    pxt.appTarget.appTheme = {
        timeMachineDiffInterval: 1
    }

    for (let i = 0; i < versions.length; i++) {
        let current = { ...previous, [filename]: versions[i] };

        updateHistory(previous, current, 100 * i, [], diffText, patchText);

        previous = current;
    }

    // console.log(JSON.stringify(parseHistoryFile(previous[pxt.HISTORY_FILE]).entries, null, 4));
    pxt.appTarget.appTheme = oldTheme;

    return {
        text: previous as pxt.workspace.ScriptText,
        history: parseHistoryFile(previous[pxt.HISTORY_FILE]).entries
    };
}

const testVersions: pxt.workspace.ScriptText[] = [];
const words = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.".split(" ");

let prevLines: string[];
function makeFile() {
    const numWords = Math.ceil(Math.random() * 100) + 10;
    let result = "";

    for (let i = 0; i < numWords; i++) {
        result += words[Math.floor(Math.random() * words.length)] + " ";
        if (i % 10 === 0) {
            result += "\n"
        }
    }

    const lines = result.split("\n");

    if (prevLines) {
        for (let i = 0; i < 3; i++) {
            lines.splice(
                Math.floor(Math.random() * (lines.length - 1)),
                0,
                prevLines[Math.floor(Math.random() * (prevLines.length - 1))]
            )
        }
    }

    prevLines = lines;

    result = lines.join("\n");

    if (Math.random() < 0.5) {
        result += "\n";
    }

    return result;
}

for (let i = 0; i < 20; i++) {
    const config: pxt.PackageConfig = {
        name: "test",
        dependencies: {},
        files: [
            pxt.IMAGES_JRES,
            pxt.TILEMAP_JRES,
            pxt.MAIN_BLOCKS,
        ],
        preferredEditor: pxt.BLOCKS_PROJECT_NAME
    };
    testVersions.push({
        [pxt.MAIN_BLOCKS]: makeFile(),
        [pxt.MAIN_TS]: makeFile(),
        [pxt.CONFIG_NAME]: JSON.stringify(config, null, 4)
    });
}

const ONE_MINUTE = 1000 * 60;
const ONE_HOUR = ONE_MINUTE * 60;
const ONE_DAY = ONE_HOUR * 24;

const testProject = createProjectText();

console.log((JSON.parse(testProject[pxt.HISTORY_FILE]) as HistoryFile).entries.map(e => new Date(e.timestamp).toLocaleString()).join("\n"));


describe("updateHistory", () => {
    it("should generate diffs", () => {
        let prevText = { ...testVersions[0] };

        for (let i = 1; i < testVersions.length; i++) {
            let nextText = { ...testVersions[i] };

            pxteditor.history.updateHistory(prevText, nextText, i * ONE_HOUR, [], diffText, patchText);

            prevText = nextText;
        }

        const history = pxteditor.history.parseHistoryFile(prevText[pxt.HISTORY_FILE]);

        chai.expect(history.entries.length).to.equal(testVersions.length - 1);

        let currentText = prevText;
        for (let i = 0; i < history.entries.length; i++) {
            currentText = pxteditor.history.applyDiff(currentText, history.entries[history.entries.length - 1 - i], patchText);
            const comp = testVersions[testVersions.length - 2 - i];

            chai.expect(currentText[pxt.MAIN_BLOCKS]).to.equal(comp[pxt.MAIN_BLOCKS])
            chai.expect(currentText[pxt.MAIN_TS]).to.equal(comp[pxt.MAIN_TS])
            chai.expect(currentText[pxt.CONFIG_NAME]).to.equal(comp[pxt.CONFIG_NAME])
        }
    });

    it("should collapse diffs", () => {
        let prevText = { ...testVersions[0] };

        for (let i = 1; i < testVersions.length; i++) {
            let nextText = { ...testVersions[i] };

            pxteditor.history.updateHistory(prevText, nextText, i * ONE_MINUTE, [], diffText, patchText);

            prevText = nextText;
        }

        const history = pxteditor.history.parseHistoryFile(prevText[pxt.HISTORY_FILE]);

        chai.expect(history.entries.length).to.equal(Math.floor((testVersions.length / 5)) + 1);

        for (let i = 0; i < history.entries.length; i++) {
            const index = history.entries.length - 1 - i;
            const timestamp = history.entries[index].timestamp;
            const currentText = getTextAtTime(prevText, history, timestamp, patchText).files;

            const compIndex = index ? Math.floor(history.entries[index].timestamp / ONE_MINUTE) : 0;
            const comp = testVersions[compIndex];

            chai.expect(currentText[pxt.MAIN_BLOCKS]).to.equal(comp[pxt.MAIN_BLOCKS])
            chai.expect(currentText[pxt.MAIN_TS]).to.equal(comp[pxt.MAIN_TS])
            chai.expect(currentText[pxt.CONFIG_NAME]).to.equal(comp[pxt.CONFIG_NAME])
        }
    });

    it("should generate snapshots", () => {
        let prevText = { ...testVersions[0] };

        for (let i = 1; i < testVersions.length; i++) {
            let nextText = { ...testVersions[i] };

            pxteditor.history.updateHistory(prevText, nextText, i * ONE_HOUR, [], diffText, patchText);

            prevText = nextText;
        }

        const history = pxteditor.history.parseHistoryFile(prevText[pxt.HISTORY_FILE]);

        chai.expect(history.snapshots.length).to.equal(testVersions.length - 1);

        let currentText = prevText;
        for (let i = 0; i < history.snapshots.length; i++) {
            const index = history.snapshots.length - 1 - i;
            currentText = pxteditor.history.applySnapshot(currentText, history.snapshots[index].text)
            const comp = testVersions[testVersions.length - 2 - i];

            chai.expect(currentText[pxt.MAIN_BLOCKS]).to.equal(comp[pxt.MAIN_BLOCKS])
            chai.expect(currentText[pxt.MAIN_TS]).to.equal("")
            chai.expect(currentText[pxt.CONFIG_NAME]).to.equal(comp[pxt.CONFIG_NAME])
        }
    });

    it("should collapse snapshots", () => {
        let prevText = { ...testVersions[0] };

        const period = ONE_HOUR * 7;

        for (let i = 1; i < testVersions.length; i++) {
            let nextText = { ...testVersions[i] };

            pxteditor.history.updateHistory(prevText, nextText, i * period, [], diffText, patchText);

            prevText = nextText;
        }

        const history = pxteditor.history.parseHistoryFile(prevText[pxt.HISTORY_FILE]);
        chai.expect(history.snapshots.length).to.equal(10);

        let currentText = prevText;
        for (let i = 0; i < history.snapshots.length; i++) {
            const index = history.snapshots.length - 1 - i;
            currentText = pxteditor.history.applySnapshot(currentText, history.snapshots[index].text);

            const compIndex = index ? Math.floor(history.snapshots[index].timestamp / period) - 1 : 0;
            const comp = testVersions[compIndex];

            chai.expect(currentText[pxt.MAIN_BLOCKS]).to.equal(comp[pxt.MAIN_BLOCKS], index + "")
            chai.expect(currentText[pxt.MAIN_TS]).to.equal("")
            chai.expect(currentText[pxt.CONFIG_NAME]).to.equal(comp[pxt.CONFIG_NAME])
        }
    });

    it("should preserve extension event diffs when collapsing", () => {
        const beforeText: pxt.workspace.ScriptText = { ...testVersions[0] };
        const afterConfig = JSON.parse(beforeText[pxt.CONFIG_NAME]) as pxt.PackageConfig;
        afterConfig.dependencies["test-extension"] = "github:test/test-extension#v2.0.0";
        let prevText: pxt.workspace.ScriptText = {
            ...beforeText,
            [pxt.CONFIG_NAME]: JSON.stringify(afterConfig, null, 4)
        };
        const event: pxteditor.history.SnapshotEvent = {
            type: "extension-updated",
            extensionName: "test-extension"
        };
        pxteditor.history.pushExtensionEventOnHistory(prevText, beforeText, 1, event, diffText);

        const period = ONE_HOUR * 7;
        for (let i = 2; i < testVersions.length; i++) {
            const nextText = { ...testVersions[i] };
            pxteditor.history.updateHistory(prevText, nextText, i * period, [], diffText, patchText);
            prevText = nextText;
        }

        const history = pxteditor.history.parseHistoryFile(prevText[pxt.HISTORY_FILE]);
        const eventEntries = history.entries.filter(entry => entry.event?.extensionName === "test-extension");
        chai.expect(eventEntries).to.have.length(2);

        const before = getTextAtTime(prevText, history, eventEntries[0].timestamp, patchText);
        const after = getTextAtTime(prevText, history, eventEntries[1].timestamp, patchText);
        const restoredBeforeConfig = JSON.parse(before.files[pxt.CONFIG_NAME]) as pxt.PackageConfig;
        const restoredAfterConfig = JSON.parse(after.files[pxt.CONFIG_NAME]) as pxt.PackageConfig;
        chai.expect(restoredBeforeConfig.dependencies["test-extension"]).to.equal(undefined);
        chai.expect(restoredAfterConfig.dependencies["test-extension"]).to.equal("github:test/test-extension#v2.0.0");
    });

    it("should restore to the version on the timestamp", () => {
        const project = { ...testProject };
        const history = JSON.parse(project[pxt.HISTORY_FILE]) as HistoryFile;

        for (const entry of history.entries) {
            const { files } = getTextAtTime(project, history, entry.timestamp, patchText);

            chai.expect(files[pxt.MAIN_TS]).equals(entry.timestamp.toString());
        }
    });
});

describe("collapseHistory", () => {
    it("should collapse history entries", () => {
        const project = { ...testProject };
        const collapsed = { ...project };
        const history = JSON.parse(project[pxt.HISTORY_FILE]) as HistoryFile;

        pxteditor.history.collapseHistory(
            collapsed,
            { interval: ONE_DAY },
            diffText,
            patchText
        );

        // taken from createProjectText below
        const expectedTimes = [
            // first entry
            new Date(2024, 8, 12, 8, 0, 0, 0),
            // end of each day
            new Date(2024, 8, 12, 8, 24, 0, 0),
            new Date(2024, 8, 13, 10, 7, 0, 0),
            new Date(2024, 8, 15, 8, 30, 45, 0),
        ]

        const newHistory = parseHistoryFile(collapsed[pxt.HISTORY_FILE]);

        chai.expect(newHistory.entries.length).to.equal(4);


        for (let i = 1; i < newHistory.entries.length; i++) {
            const entry = newHistory.entries[i];

            chai.expect(entry.timestamp).to.equal(expectedTimes[i].getTime());

            const { files } = getTextAtTime(project, newHistory, entry.timestamp, patchText);
            const { files: originalFiles } = getTextAtTime(project, history, entry.timestamp, patchText);

            chai.expect(files[pxt.MAIN_TS]).equals(originalFiles[pxt.MAIN_TS]);
        }
    });

    it("should collapse entries at a given interval", () => {
        let { text } = createTestHistory();

        const collapsed = { ...text };

        pxteditor.history.collapseHistory(collapsed, { interval: 250 }, diffText, patchText);
        checkCollapsedHistory(collapsed, text);
        const entries = parseHistoryFile(collapsed[pxt.HISTORY_FILE]).entries;

        chai.expect(entries.length).to.equal(3);
        checkTimestamp(entries[0], 0);
        checkTimestamp(entries[1], 200);
        checkTimestamp(entries[2], 500);
    });

    it("should respect a min timestamp when collapsing", () => {
        let { text } = createTestHistory();

        const collapsed = { ...text };

        pxteditor.history.collapseHistory(collapsed, { interval: 250, minTime: 300  }, diffText, patchText);
        checkCollapsedHistory(collapsed, text);

        const entries = parseHistoryFile(collapsed[pxt.HISTORY_FILE]).entries;

        chai.expect(entries.length).to.equal(4);
        checkTimestamp(entries[0], 0);
        checkTimestamp(entries[1], 100);
        checkTimestamp(entries[2], 200);
        checkTimestamp(entries[3], 500);
    });

    it("should respect a max timestamp when collapsing", () => {
        let { text } = createTestHistory();

        const collapsed = { ...text };

        pxteditor.history.collapseHistory(collapsed, { interval: 250, maxTime: 500 }, diffText, patchText);
        checkCollapsedHistory(collapsed, text);

        const entries = parseHistoryFile(collapsed[pxt.HISTORY_FILE]).entries;

        chai.expect(entries.length).to.equal(4);
        checkTimestamp(entries[0], 0);
        checkTimestamp(entries[1], 300);
        checkTimestamp(entries[2], 600);
        checkTimestamp(entries[3], 700);
    });

    it("should respect a min + max timestamp when collapsing", () => {
        let { text } = createTestHistory();

        const collapsed = { ...text };

        pxteditor.history.collapseHistory(collapsed, { interval: 250, minTime: 300, maxTime: 600 }, diffText, patchText);
        checkCollapsedHistory(collapsed, text);

        const entries = parseHistoryFile(collapsed[pxt.HISTORY_FILE]).entries;

        chai.expect(entries.length).to.equal(5);
        checkTimestamp(entries[0], 0);
        checkTimestamp(entries[1], 100);
        checkTimestamp(entries[2], 200);
        checkTimestamp(entries[3], 400);
        checkTimestamp(entries[4], 700);
    });
});

describe("pushSnapshotOnHistory", () => {
    it("should preserve snapshot event metadata", () => {
        const text = { ...testProject };
        delete text[pxt.HISTORY_FILE];
        const event: pxteditor.history.SnapshotEvent = {
            type: "extension-removed",
            phase: "before",
            extensionName: "test-extension"
        };
        const snapshotText = {
            ...text,
            [pxt.MAIN_BLOCKS]: "before extension change"
        };

        pxteditor.history.pushSnapshotOnHistory(text, 100, event, snapshotText);
        pxteditor.history.pushSnapshotOnHistory(text, 100, {
            ...event,
            phase: "after"
        });

        const history = pxteditor.history.parseHistoryFile(text[pxt.HISTORY_FILE]);
        chai.expect(history.snapshots).to.have.length(2);
        chai.expect(history.snapshots[0].event).to.deep.equal(event);
        chai.expect(history.snapshots[0].text[pxt.HISTORY_FILE]).to.equal(undefined);
        chai.expect(history.snapshots[0].text[pxt.MAIN_BLOCKS]).to.equal("before extension change");
        chai.expect(history.snapshots[1].timestamp).to.equal(101);
        chai.expect(history.snapshots[1].event.phase).to.equal("after");
    });
});

describe("pushExtensionEventOnHistory", () => {
    it("should store extension changes as a pxt.json diff with before and after markers", () => {
        const beforeText: pxt.workspace.ScriptText = { ...testVersions[0] };
        const afterConfig = JSON.parse(beforeText[pxt.CONFIG_NAME]) as pxt.PackageConfig;
        afterConfig.dependencies["test-extension"] = "github:test/test-extension#v2.0.0";
        const afterText: pxt.workspace.ScriptText = {
            ...beforeText,
            [pxt.CONFIG_NAME]: JSON.stringify(afterConfig, null, 4)
        };
        const event: pxteditor.history.SnapshotEvent = {
            type: "extension-updated",
            extensionName: "test-extension"
        };

        pxteditor.history.updateHistory(beforeText, afterText, 99, [], diffText, patchText);
        pxteditor.history.pushExtensionEventOnHistory(afterText, beforeText, 100, event, diffText);

        const history = pxteditor.history.parseHistoryFile(afterText[pxt.HISTORY_FILE]);
        chai.expect(history.snapshots).to.have.length(1);
        chai.expect(history.snapshots[0].event).to.equal(undefined);
        chai.expect(history.entries).to.have.length(2);
        chai.expect(history.entries[0].event.phase).to.equal("before");
        chai.expect(history.entries[0].changes).to.have.length(0);
        chai.expect(history.entries[1].event.phase).to.equal("after");
        chai.expect(history.entries[1].changes).to.have.length(1);
        chai.expect(history.entries[1].changes[0].filename).to.equal(pxt.CONFIG_NAME);

        const after = pxteditor.history.getTextAtTime(afterText, history, history.entries[1].timestamp, patchText);
        const before = pxteditor.history.getTextAtTime(afterText, history, history.entries[0].timestamp, patchText);
        chai.expect(after.files[pxt.CONFIG_NAME]).to.equal(afterText[pxt.CONFIG_NAME]);
        chai.expect(before.files[pxt.CONFIG_NAME]).to.equal(beforeText[pxt.CONFIG_NAME]);

        const nextText: pxt.workspace.ScriptText = {
            ...afterText,
            [pxt.MAIN_TS]: "changed after extension event"
        };
        pxteditor.history.updateHistory(afterText, nextText, 200, [], diffText, patchText);
        const nextHistory = pxteditor.history.parseHistoryFile(nextText[pxt.HISTORY_FILE]);
        const timestamps = nextHistory.entries.map(entry => entry.timestamp);
        chai.expect(new Set(timestamps).size).to.equal(timestamps.length);
    });

    it("should preserve timed snapshots that predate the extension change", () => {
        const beforeText: pxt.workspace.ScriptText = { ...testVersions[0] };
        pxteditor.history.pushSnapshotOnHistory(beforeText, 50);
        const afterConfig = JSON.parse(beforeText[pxt.CONFIG_NAME]) as pxt.PackageConfig;
        afterConfig.dependencies["test-extension"] = "github:test/test-extension#v2.0.0";
        const afterText: pxt.workspace.ScriptText = {
            ...beforeText,
            [pxt.CONFIG_NAME]: JSON.stringify(afterConfig, null, 4)
        };

        pxteditor.history.updateHistory(beforeText, afterText, 99, [], diffText, patchText);
        pxteditor.history.pushExtensionEventOnHistory(afterText, beforeText, 100, {
            type: "extension-updated",
            extensionName: "test-extension"
        }, diffText);

        const history = pxteditor.history.parseHistoryFile(afterText[pxt.HISTORY_FILE]);
        chai.expect(history.snapshots).to.have.length(1);
        chai.expect(history.snapshots[0].timestamp).to.equal(50);
        chai.expect(history.entries.filter(entry => entry.event)).to.have.length(2);
    });

    it("should preserve automatic history when pxt.json did not change", () => {
        const beforeText: pxt.workspace.ScriptText = { ...testVersions[0] };
        const afterText: pxt.workspace.ScriptText = {
            ...beforeText,
            [pxt.MAIN_TS]: "non-extension change"
        };
        pxteditor.history.updateHistory(beforeText, afterText, 99, [], diffText, patchText);
        const automaticHistory = afterText[pxt.HISTORY_FILE];

        pxteditor.history.pushExtensionEventOnHistory(afterText, beforeText, 100, {
            type: "extension-updated",
            extensionName: "test-extension"
        }, diffText);

        chai.expect(afterText[pxt.HISTORY_FILE]).to.equal(automaticHistory);
    });
});

describe("updateShareHistory", () => {
    it("should preserve the type of shared versions", () => {
        const text = { ...testVersions[0] };
        pxteditor.history.updateShareHistory(text, 100, [{
            id: "snapshot-id",
            type: "snapshot"
        }]);
        pxteditor.history.updateShareHistory(text, 200, [{
            id: "snapshot-id",
            type: "snapshot"
        }, {
            id: "permalink-id",
            type: "permalink"
        }]);

        const history = pxteditor.history.parseHistoryFile(text[pxt.HISTORY_FILE]);
        chai.expect(history.shares).to.deep.equal([{
            id: "snapshot-id",
            type: "snapshot",
            timestamp: 100
        }, {
            id: "permalink-id",
            type: "permalink",
            timestamp: 200
        }]);
    });
});


describe("pxt.github.normalizeTutorialPath", () => {
    const testPath = "Mojang/EducationContent/computing/unit-2/lesson-1";

    it("should parse repos of the format owner/repo/path/to/file", () => {
        chai.expect(pxt.github.normalizeTutorialPath(testPath)).equals(testPath);
    });

    it("should parse repos of the format github:owner/repo/path/to/file", () => {
        const path = "github:" + testPath;
        chai.expect(pxt.github.normalizeTutorialPath(path)).equals(testPath);
    });

    it("should parse repos of the format https://github.com/owner/repo/path/to/file", () => {
        const path = "https://github.com/" + testPath;
        chai.expect(pxt.github.normalizeTutorialPath(path)).equals(testPath);

        const path2 = "http://github.com/" + testPath;
        chai.expect(pxt.github.normalizeTutorialPath(path2)).equals(testPath);
    });

    it("should parse actual links to markdown files in github", () => {
        const url = "https://github.com/Mojang/EducationContent/blob/master/computing/unit-2/lesson-1.md";
        chai.expect(pxt.github.normalizeTutorialPath(url)).equals(testPath);
    });
});

describe("pxt.github local repositories", () => {
    const monoConfig = JSON.stringify({ name: "ext", description: "Nested extension", dependencies: {}, files: ["main.ts"] });
    const serverFiles: pxt.Map<any> = {
        "localrepos": { repos: ["owner/mono"] },
        "gh/owner/mono": { name: "mono", description: "Monorepo root" },
        "gh/owner/mono/refs": { refs: {} },
        "gh/owner/mono/ext/text": { "pxt.json": monoConfig, "main.ts": "namespace ext {}" },
    };
    let requests: string[];
    let refuseWithoutToken: boolean;
    let saved: { isNodeJS: boolean, localToken: string, localRequestAsync: any, packagesConfigAsync: any };

    class SilentLogger extends pxt.ConsoleLogger {
        log() { }
        error() { }
    }

    function serveAt(href: string) {
        (global as any).window = { location: { href } };
    }

    before(() => {
        saved = {
            isNodeJS: pxt.Util.isNodeJS,
            localToken: pxt.Cloud.localToken,
            localRequestAsync: pxt.Cloud.localRequestAsync,
            packagesConfigAsync: pxt.packagesConfigAsync
        };
        pxt.setLogger(new SilentLogger());
        pxt.Util.isNodeJS = false;
        pxt.Cloud.localToken = "local-token";
        (pxt.Cloud as any).localRequestAsync = (path: string) => {
            requests.push(path);
            if (refuseWithoutToken && !pxt.Cloud.localToken)
                return Promise.resolve({ statusCode: 403, headers: {}, buffer: undefined, json: undefined, text: "Error 403" });
            const json = serverFiles[path];
            return Promise.resolve(json
                ? { statusCode: 200, headers: {}, buffer: undefined, json, text: JSON.stringify(json) }
                : { statusCode: 404, headers: {}, buffer: undefined, json: undefined, text: `${path}: missing on disk` });
        };
        (pxt as any).packagesConfigAsync = () => Promise.resolve({});
    });

    beforeEach(() => {
        requests = [];
        refuseWithoutToken = false;
        pxt.Cloud.localToken = "local-token";
    });

    after(async () => {
        serveAt("http://localhost:3232/");
        serverFiles["localrepos"] = { repos: [] };
        await pxt.github.initLocalReposAsync();
        delete (global as any).window;
        pxt.Util.isNodeJS = saved.isNodeJS;
        pxt.Cloud.localToken = saved.localToken;
        (pxt.Cloud as any).localRequestAsync = saved.localRequestAsync;
        (pxt as any).packagesConfigAsync = saved.packagesConfigAsync;
        pxt.setLogger(new pxt.ConsoleLogger());
    });

    it("does not consult a server that is not on localhost", async () => {
        serveAt("https://arcade.makecode.com/");
        await pxt.github.initLocalReposAsync();
        chai.expect(requests).deep.equals([]);
        chai.expect(pxt.github.isLocalRepo("owner/mono")).equals(false);
    });

    it("lists the locally served repositories without a local token when the server allows it (pxt serve --noauth)", async () => {
        serveAt("http://localhost:3232/");
        pxt.Cloud.localToken = "";
        await pxt.github.initLocalReposAsync();
        chai.expect(requests).deep.equals(["localrepos"]);
        chai.expect(pxt.github.isLocalRepo("owner/mono")).equals(true);
    });

    it("resolves no repositories locally when the server refuses the listing", async () => {
        serveAt("http://localhost:3232/");
        pxt.Cloud.localToken = "";
        refuseWithoutToken = true;
        await pxt.github.initLocalReposAsync();
        chai.expect(requests).deep.equals(["localrepos"]);
        chai.expect(pxt.github.isLocalRepo("owner/mono")).equals(false);
    });

    it("lists the locally served repositories from the local server", async () => {
        serveAt("http://localhost:3232/");
        await pxt.github.initLocalReposAsync();
        chai.expect(requests).deep.equals(["localrepos"]);
        chai.expect(pxt.github.isLocalRepo("github:Owner/Mono/ext#v1.0.0")).equals(true);
        chai.expect(pxt.github.isLocalRepo("owner/mono")).equals(true);
        chai.expect(pxt.github.isLocalRepo("owner/other")).equals(false);
    });

    it("treats locally served repositories as approved", () => {
        chai.expect(pxt.github.repoStatus(pxt.github.parseRepoId("owner/mono/ext"), {}))
            .equals(pxt.github.GitRepoStatus.Approved);
        chai.expect(pxt.github.repoStatus(pxt.github.parseRepoId("owner/other"), {}))
            .equals(pxt.github.GitRepoStatus.Unknown);
    });

    it("reads repository metadata from the local server", async () => {
        const repo = await pxt.github.repoAsync("owner/mono/ext", {});
        chai.expect(requests).deep.equals(["gh/owner/mono"]);
        chai.expect(repo.name).equals("mono-ext");
        chai.expect(repo.fullName).equals("owner/mono/ext");
        chai.expect(repo.status).equals(pxt.github.GitRepoStatus.Approved);
    });

    it("reports no versions and no refs", async () => {
        chai.expect(await pxt.github.latestVersionAsync("owner/mono", {})).equals(undefined);
        chai.expect(await pxt.github.listRefsAsync("owner/mono")).deep.equals([]);
        chai.expect(requests).deep.equals(["gh/owner/mono/refs"]);
    });

    it("adds a locally served extension without a ref", async () => {
        const res = await pxt.github.downloadLatestPackageAsync(pxt.github.parseRepoId("owner/mono/ext"));
        chai.expect(res.version).equals("github:owner/mono/ext");
        chai.expect(res.config.name).equals("ext");
        chai.expect(requests).deep.equals(["gh/owner/mono/ext/text"]);
    });

    it("serves the working tree for any requested ref", async () => {
        const pkg = await pxt.github.downloadPackageAsync("github:owner/mono/ext#v1.0.0", {});
        chai.expect(pkg.files["main.ts"]).equals("namespace ext {}");
        chai.expect(requests).deep.equals(["gh/owner/mono/ext/text"]);
    });

    it("fails with the local server's error when the package is missing", async () => {
        let err: any;
        try {
            await pxt.github.downloadPackageAsync("github:owner/mono/nothere", {});
        } catch (e) {
            err = e;
        }
        chai.expect(err, "expected an error").to.exist;
        chai.expect(err.message).equals("gh/owner/mono/nothere/text: missing on disk");
        chai.expect(err.statusCode).equals(404);
        chai.expect(requests).deep.equals(["gh/owner/mono/nothere/text"]);
    });
});

function createProjectText(): pxt.workspace.ScriptText {
    // A realistic timeline of project edits
    const dates = [
        new Date(2024, 8, 12, 8, 0, 0, 0),
        new Date(2024, 8, 12, 8, 15, 0, 0),
        new Date(2024, 8, 12, 8, 17, 0, 0),
        new Date(2024, 8, 12, 8, 23, 0, 0),
        new Date(2024, 8, 12, 8, 24, 0, 0),

        new Date(2024, 8, 13, 8, 25, 0, 0),
        new Date(2024, 8, 13, 8, 45, 0, 0),
        new Date(2024, 8, 13, 8, 47, 0, 0),
        new Date(2024, 8, 13, 9, 13, 0, 0),
        new Date(2024, 8, 13, 9, 27, 0, 0),
        new Date(2024, 8, 13, 9, 34, 0, 0),
        new Date(2024, 8, 13, 9, 52, 0, 0),
        new Date(2024, 8, 13, 9, 54, 0, 0),
        new Date(2024, 8, 13, 9, 56, 0, 0),
        new Date(2024, 8, 13, 10, 5, 0, 0),
        new Date(2024, 8, 13, 10, 7, 0, 0),

        new Date(2024, 8, 15, 8, 0, 0, 0),
        new Date(2024, 8, 15, 8, 15, 0, 0),
        new Date(2024, 8, 15, 8, 15, 20, 0),
        new Date(2024, 8, 15, 8, 15, 45, 0),
        new Date(2024, 8, 15, 8, 16, 0, 0),
        new Date(2024, 8, 15, 8, 16, 20, 0),
        new Date(2024, 8, 15, 8, 16, 45, 0),
        new Date(2024, 8, 15, 8, 17, 0, 0),
        new Date(2024, 8, 15, 8, 17, 20, 0),
        new Date(2024, 8, 15, 8, 17, 45, 0),
        new Date(2024, 8, 15, 8, 18, 0, 0),
        new Date(2024, 8, 15, 8, 18, 20, 0),
        new Date(2024, 8, 15, 8, 18, 45, 0),
        new Date(2024, 8, 15, 8, 19, 0, 0),
        new Date(2024, 8, 15, 8, 19, 20, 0),
        new Date(2024, 8, 15, 8, 19, 45, 0),
        new Date(2024, 8, 15, 8, 20, 0, 0),
        new Date(2024, 8, 15, 8, 20, 20, 0),
        new Date(2024, 8, 15, 8, 20, 45, 0),
        new Date(2024, 8, 15, 8, 21, 0, 0),
        new Date(2024, 8, 15, 8, 21, 20, 0),
        new Date(2024, 8, 15, 8, 21, 45, 0),
        new Date(2024, 8, 15, 8, 22, 0, 0),
        new Date(2024, 8, 15, 8, 22, 20, 0),
        new Date(2024, 8, 15, 8, 22, 45, 0),
        new Date(2024, 8, 15, 8, 23, 0, 0),
        new Date(2024, 8, 15, 8, 23, 20, 0),
        new Date(2024, 8, 15, 8, 23, 45, 0),
        new Date(2024, 8, 15, 8, 24, 0, 0),
        new Date(2024, 8, 15, 8, 24, 20, 0),
        new Date(2024, 8, 15, 8, 24, 45, 0),
        new Date(2024, 8, 15, 8, 25, 0, 0),
        new Date(2024, 8, 15, 8, 25, 20, 0),
        new Date(2024, 8, 15, 8, 25, 45, 0),
        new Date(2024, 8, 15, 8, 26, 0, 0),
        new Date(2024, 8, 15, 8, 26, 20, 0),
        new Date(2024, 8, 15, 8, 26, 45, 0),
        new Date(2024, 8, 15, 8, 27, 0, 0),
        new Date(2024, 8, 15, 8, 27, 20, 0),
        new Date(2024, 8, 15, 8, 27, 45, 0),
        new Date(2024, 8, 15, 8, 28, 0, 0),
        new Date(2024, 8, 15, 8, 28, 20, 0),
        new Date(2024, 8, 15, 8, 28, 45, 0),
        new Date(2024, 8, 15, 8, 29, 0, 0),
        new Date(2024, 8, 15, 8, 29, 20, 0),
        new Date(2024, 8, 15, 8, 29, 45, 0),
        new Date(2024, 8, 15, 8, 30, 0, 0),
        new Date(2024, 8, 15, 8, 30, 20, 0),
        new Date(2024, 8, 15, 8, 30, 45, 0),

        new Date(2024, 8, 18, 8, 45, 0, 0),
    ];

    let currentText = {
        [pxt.MAIN_TS]: "start"
    };

    // At each time, push an edit that contains the
    // timestamp
    for (const date of dates) {
        const newText = {
            ...currentText,
            [pxt.MAIN_TS]: "" + date.getTime()
        };

        updateHistory(
            currentText,
            newText,
            date.getTime(),
            [],
            diffText,
            patchText
        )

        currentText = {
            ...newText
        };
    }

    return currentText;
}
describe("sortGalleryTags", () => {
    it("orders tags alphabetically by displayed label without mutating the input", () => {
        const tags = ["people", "food", "aquatic", "misc"];
        const sorted = sortGalleryTags(tags, t => t);
        chai.expect(sorted).deep.equals(["aquatic", "food", "misc", "people"]);
        chai.expect(tags).deep.equals(["people", "food", "aquatic", "misc"]);
    });

    it("sorts by the translated label rather than the tag id", () => {
        const labels: { [tag: string]: string } = { animals: "Zebras", food: "Apples", people: "Mice" };
        chai.expect(sortGalleryTags(["animals", "food", "people"], t => labels[t])).deep.equals(["food", "people", "animals"]);
    });

    it("breaks label ties by tag so the order is deterministic", () => {
        chai.expect(sortGalleryTags(["b", "a"], () => "same")).deep.equals(["a", "b"]);
    });
});

describe("timeSince", () => {
    const MINUTE = 60;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const MONTH = 30 * DAY;
    const YEAR = 365 * DAY;

    const intl = Intl as { RelativeTimeFormat?: unknown };
    const oldRelativeTimeFormat = intl.RelativeTimeFormat;
    const oldNow = Date.now;
    const oldLanguage = pxt.Util.userLanguage();
    const oldStrings = pxt.Util.getLocalizedStrings();

    beforeEach(() => {
        Date.now = () => 1.8e12;
    });

    afterEach(() => {
        intl.RelativeTimeFormat = oldRelativeTimeFormat;
        Date.now = oldNow;
        pxt.Util.setUserLanguage(oldLanguage);
        pxt.Util.setLocalizedStrings(oldStrings);
    });

    const secondsFromNow = (seconds: number) => pxt.Util.timeSince(1.8e9 + seconds);

    function expectEnglish() {
        const expected: [number, string][] = [
            [-5, "a few seconds ago"],
            [-10, "10 seconds ago"],
            [-59, "59 seconds ago"],
            [-MINUTE, "a minute ago"],
            [-2 * MINUTE, "2 minutes ago"],
            [-HOUR, "an hour ago"],
            [-23.9 * HOUR, "23 hours ago"],
            [-DAY, "1 day ago"],
            [-29 * DAY, "29 days ago"],
            [-MONTH, "1 month ago"],
            [-3 * MONTH, "3 months ago"],
            [-YEAR, "1 year ago"],
            [-2 * YEAR, "2 years ago"],
            [20, "now"],
            [45, "in a few seconds"],
            [MINUTE, "in a minute"],
            [5 * MINUTE, "in 5 minutes"],
            [HOUR, "in an hour"],
            [2 * HOUR, "in 2 hours"],
            [DAY, "in 1 day"],
            [2 * DAY, "in 2 days"],
            [MONTH, "in 1 month"],
            [3 * MONTH, "in 3 months"],
            [YEAR, "in 1 year"],
            [2 * YEAR, "in 2 years"],
        ];
        for (const [seconds, text] of expected) {
            chai.expect(secondsFromNow(seconds)).equals(text);
        }
    }

    it("describes past and future times in English", () => {
        pxt.Util.setUserLanguage("en");
        expectEnglish();
    });

    it("uses our own strings when the browser has no Intl.RelativeTimeFormat", () => {
        intl.RelativeTimeFormat = undefined;
        pxt.Util.setUserLanguage("en");
        expectEnglish();
    });

    it("uses the plural forms of the user's language", () => {
        // The approved es-MX translations. The months used to come out as "Hace 3 mesess"
        pxt.Util.setUserLanguage("es-MX");
        pxt.Util.setLocalizedStrings({
            "a minute ago": "hace un minuto",
            "{0} month{0:s} ago": "Hace {0} meses{0:s}"
        });
        chai.expect(secondsFromNow(-MINUTE)).equals("hace un minuto");
        chai.expect(secondsFromNow(-MONTH)).equals("hace 1 mes");
        chai.expect(secondsFromNow(-3 * MONTH)).equals("hace 3 meses");

        pxt.Util.setUserLanguage("fr");
        chai.expect(secondsFromNow(3 * MONTH)).equals("dans 3 mois");

        // Polish has more than two forms
        pxt.Util.setUserLanguage("pl");
        chai.expect([1, 3, 5].map(n => secondsFromNow(-n * MONTH)))
            .deep.equals(["1 miesiąc temu", "3 miesiące temu", "5 miesięcy temu"]);
    });

    it("keeps the translated string for a language the browser doesn't know", () => {
        pxt.Util.setUserLanguage("gn");
        pxt.Util.setLocalizedStrings({ "{0} month{0:s} ago": "translated {0}" });
        chai.expect(secondsFromNow(-3 * MONTH)).equals("translated 3");
    });

    it("shows the string being translated in translation mode", () => {
        pxt.Util.setUserLanguage(pxt.Util.TRANSLATION_LOCALE);
        pxt.Util.setLocalizedStrings({ "{0} month{0:s} ago": "crwdns1:0{0}crwdne1:0" });
        chai.expect(secondsFromNow(-3 * MONTH)).equals("crwdns1:03crwdne1:0");
    });
});
