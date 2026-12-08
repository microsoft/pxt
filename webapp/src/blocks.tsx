import * as React from "react";
import * as ReactDOM from "react-dom";
import * as Blockly from "blockly";
import * as pkg from "./package";
import * as data from "./data";
import * as auth from "./auth";
import * as core from "./core";
import * as cmds from "./cmds"
import * as toolboxeditor from "./toolboxeditor"
import * as compiler from "./compiler"
import * as toolbox from "./toolbox";
import * as snippets from "./blocksSnippets";
import * as workspace from "./workspace";
import * as simulator from "./simulator";
import * as dialogs from "./dialogs";
import * as blocklyFieldView from "./blocklyFieldView";
import { CreateFunctionDialog } from "./createFunction";
import { initializeSnippetExtensions } from './snippetBuilder';

import * as pxtblockly from "../../pxtblocks";
import { WorkspaceSearch } from "@blockly/plugin-workspace-search";

import Util = pxt.Util;
import { DebuggerToolbox } from "./debuggerToolbox";
import { ErrorDisplayInfo, ErrorList, StackFrameDisplayInfo } from "./errorList";
import { resolveExtensionUrl } from "./extensionManager";
import { experiments, initEditorExtensionsAsync } from "../../pxteditor";
import { ErrorHelpException, ErrorHelpTourResponse, getErrorHelpAsTour } from "./errorHelp";


import IProjectView = pxt.editor.IProjectView;
import MuteState = pxt.editor.MuteState;
import SimState = pxt.editor.SimState;


import { DuplicateOnDragConnectionChecker, shouldDuplicateOnDrag } from "../../pxtblocks/plugins/duplicateOnDrag";
import { PathObject } from "../../pxtblocks/plugins/renderer/pathObject";
import { Measurements } from "./constants";
import { flow, initCopyPaste } from "../../pxtblocks";
import { initContextMenu } from "../../pxtblocks/contextMenu";
import { assertMethod } from "../../pxtblocks/monkeyPatches/util";
import { HIDDEN_CLASS_NAME } from "../../pxtblocks/plugins/flyout/blockInflater";
import { AIFooter } from "../../react-common/components/controls/AIFooter";
import { getShortcutKeysShort, LIST_SHORTCUTS_SHORTCUT } from "./shortcut_formatting";
import { FlyoutButton } from "../../pxtblocks/plugins/flyout/flyoutButton";
import * as backpack from "./components/backpack/service";
import { BackpackUserError, backpackUserErrorMessage } from "./components/backpack/errors";
import { BackpackAssetChoice, chooseBackpackAssetAsync } from "./components/backpack/BackpackAssetChooser";
import { assetToGalleryItem } from "./assets";
import { addBackpackToProjectAsync, BackpackProjectHost, getBackpackRequirements } from "./components/backpack/project";
import { BlockSnippetRequirements, ensureBlockSnippetAsync, getBlockSnippetRequirements, getBlockSnippetTypes } from "./blockSnippet";
import { backpackPreviewAsync } from "./components/backpack/BackpackPreview";
import { clearBackpackDragState } from "../../pxtblocks/backpackDrag";
import { BACKPACK_DRAG_OVER_CLASS, getBackpackDragTargets } from "./components/backpack/useBackpackDrag";
import { projectToolTabId } from "./projectToolsState";

interface CopyDataEntry {
    version: 1;
    data: Blockly.ICopyData;
    coord: Blockly.utils.Coordinate;
    workspaceId: string;
    targetVersion: string;
    headerId: string;
    /** Workspace comments and older clipboard entries have no block requirements. */
    requirements?: BlockSnippetRequirements;
}

export class Editor extends toolboxeditor.ToolboxEditor {
    editor: Blockly.WorkspaceSvg;
    currFile: pkg.File;
    delayLoadXml: string;
    typeScriptSaveable: boolean;
    loadingXml: boolean;
    loadingXmlPromise: Promise<any>;
    compilationResult: pxtblockly.BlockCompilationResult;
    shouldFocusWorkspace = false;
    functionsDialog: CreateFunctionDialog = null;

    showCategories: boolean = true;
    breakpointsByBlock: pxt.Map<number>; // Map block id --> breakpoint ID
    breakpointsSet: number[]; // the IDs of the breakpoints set.
    currentFlyoutKey: string;

    private ignoreFlyoutPreviousNode = false;
    private pendingResize = false;
    private flyoutNavigatorInitialized = false;
    private keyboardControlsInitialized = false;

    protected intersectionObserver: IntersectionObserver;
    private errors: ErrorDisplayInfo[] = [];

    protected debuggerToolbox: DebuggerToolbox;
    protected highlightedStatement: pxtc.LocationInfo;

    // Blockly plugins
    protected workspaceSearch: WorkspaceSearch;
    private disposeBackpackWorkspace: () => void;
    private disposeBackpackEditor: () => void;
    private pasteInProgress = false;
    private choosingBackpackAsset = false;

    public nsMap: pxt.Map<toolbox.BlockDefinition[]>;

    constructor(parent: IProjectView) {
        super(parent);

        this.onErrorListResize = this.onErrorListResize.bind(this)
        this.getDisplayInfoForBlockError = this.getDisplayInfoForBlockError.bind(this)
        this.getDisplayInfoForException = this.getDisplayInfoForException.bind(this)
        this.createTourFromResponse = this.createTourFromResponse.bind(this)
        this.getErrorHelp = this.getErrorHelp.bind(this)
        this.startDebugger = this.startDebugger.bind(this);

        document.addEventListener("keydown", this.trackKeyboardInput, true);
        document.addEventListener("pointerdown", this.trackPointerInput, true);
    }

    private lastInputModality: "keyboard" | "pointer";
    private trackKeyboardInput = () => {
        this.lastInputModality = "keyboard";
    };
    private trackPointerInput = () => {
        this.lastInputModality = "pointer";
    };
    setBreakpointsMap(breakpoints: pxtc.Breakpoint[], procCallLocations: pxtc.LocationInfo[]): void {
        if (!breakpoints || !this.compilationResult) return;
        const blockToAllBreakpoints: { [index: string]: pxtc.Breakpoint[] } = {};

        for (const breakpoint of breakpoints) {
            const blockId = pxtblockly.findBlockIdByLine(this.compilationResult.sourceMap, { start: breakpoint.line, length: breakpoint.endLine - breakpoint.line });
            if (!blockToAllBreakpoints[blockId]) blockToAllBreakpoints[blockId] = [];
            blockToAllBreakpoints[blockId].push(breakpoint);
        }

        this.breakpointsByBlock = {};
        for (const blockId of Object.keys(blockToAllBreakpoints)) {
            // Default to the last breakpoint for the block
            let breakpoint = blockToAllBreakpoints[blockId][blockToAllBreakpoints[blockId].length - 1];

            const block = this.editor.getBlockById(blockId);
            if (!block) {
                this.breakpointsByBlock[blockId] = breakpoint.id;
                continue;
            }

            switch (block.type) {
                case "pxt_controls_for":
                case "controls_for":
                case "controls_simple_for":
                    // Get the conditional breakpoint
                    breakpoint = blockToAllBreakpoints[blockId][2];
                    break;
            }

            this.breakpointsByBlock[blockId] = breakpoint.id;
        }
    }

    setBreakpointsFromBlocks(): void {
        this.breakpointsSet = this.getBreakpoints();
        simulator.driver.setBreakpoints(this.breakpointsSet);
    }

    getBreakpoints() {
        const breakpoints: number[] = []
        const map = this.breakpointsByBlock;
        if (map && this.editor) {
            this.editor.getAllBlocks(false).forEach(block => {
                if (map[block.id] && isBreakpointSet(block)) {
                    breakpoints.push(this.breakpointsByBlock[block.id]);
                }
            });
        }
        return breakpoints;
    }

    addBreakpointFromEvent(blockId: string) {
        this.breakpointsSet.push(this.breakpointsByBlock[blockId]);
        simulator.driver.setBreakpoints(this.breakpointsSet);
    }

    removeBreakpointFromEvent(blockId: string) {
        let breakpointId = this.breakpointsByBlock[blockId];
        this.breakpointsSet.filter(breakpoint => breakpoint != breakpointId);
        simulator.driver.setBreakpoints(this.breakpointsSet);
    }

    clearBreakpoints(): void {
        simulator.driver.setBreakpoints([]);
    }

    setVisible(v: boolean) {
        super.setVisible(v);
        this.isVisible = v;
        let classes = '#blocksEditor .blocklyToolbox, #blocksEditor .blocklyWidgetDiv, #blocksEditor .blocklyToolbox';
        if (this.isVisible) {
            pxt.Util.toArray(document.querySelectorAll(classes)).forEach((el: HTMLElement) => el.style.display = '');
            // Fire a resize event since the toolbox may have changed width and height.
            this.parent.fireResize();
        }
        else {
            pxt.Util.toArray(document.querySelectorAll(classes)).forEach((el: HTMLElement) => el.style.display = 'none');
            if (this.editor) Blockly.hideChaff();
            if (this.toolbox) this.toolbox.clearExpandedItem();
            if (this.editor) clearBackpackDragState(this.editor);
        }
        backpack.notifyBackpackEditorChanged();
    }

    saveToTypeScriptAsync(willOpenTypeScript = false): Promise<string> {
        if (!this.typeScriptSaveable) return Promise.resolve(undefined);
        this.clearHighlightedStatements();
        try {
            return pxtblockly.compileAsync(this.editor, this.blockInfo, { emitTilemapLiterals: willOpenTypeScript })
                .then((compilationResult) => {
                    this.compilationResult = compilationResult;
                    pxt.tickEvent("activity.blocks.compile");

                    let next = Promise.resolve();
                    if (willOpenTypeScript && this.parent) {
                        // If we are opening TypeScript, clean up the temporary assets
                        // We need to do these steps in this order:
                        //   1. Remove the block data elements for each field
                        //   2. Save the XML with the blocks data removed (otherwise reloading the blocks will break)
                        //   3. Dispose of the temporary assets themselves
                        clearTemporaryAssetBlockData(this.editor)
                        next = this.parent.saveCurrentSourceAsync()
                            .then(() => disposeOfTemporaryAssets(this.editor))
                    }

                    return next.then(() => this.compilationResult.source)
                });
        } catch (e) {
            pxt.reportException(e)
            core.errorNotification(lf("Sorry, we were not able to convert this program."))
            return Promise.resolve(undefined);
        }
    }

    domUpdate() {
        if (this.delayLoadXml) {
            if (this.loadingXml) return
            pxt.debug(`loading blockly`)
            pxt.perf.measureStart(Measurements.DomUpdateLoadBlockly)
            this.loadingXml = true;

            const flyout = this.editor.getFlyout() as pxtblockly.CachingFlyout;
            if (flyout && typeof flyout.clearBlockCache === 'function') {
                flyout.clearBlockCache();
            }

            const loadingDimmer = document.createElement("div");
            loadingDimmer.className = "ui active dimmer";
            const loading = document.createElement("div");
            loading.className = "ui text loader";
            loading.appendChild(document.createTextNode(lf("Loading blocks...")));
            loadingDimmer.appendChild(loading);
            let editorDiv = document.getElementById("blocksEditor");
            editorDiv.appendChild(loadingDimmer);

            compiler.clearCaches(); // ensure that we refresh the blocks list
            this.loadingXmlPromise = this.loadBlocklyAsync()
                .then(() => compiler.getBlocksAsync())
                .then(bi => {
                    this.blockInfo = bi;

                    // Initialize blocks in Blockly and update our toolbox
                    pxtblockly.initialize(this.blockInfo);

                    this.nsMap = this.partitionBlocks();
                    this.refreshToolbox();

                    pxt.debug(`loading block workspace`)
                    let xml = this.delayLoadXml;
                    this.delayLoadXml = undefined;
                    this.loadBlockly(xml);

                    this.resize();
                    Blockly.svgResize(this.editor);
                    this.shouldFocusWorkspace = true;
                }).finally(() => {
                    try {
                        // It's possible Blockly reloads and the loading dimmer is no longer a child of the editorDiv
                        editorDiv.removeChild(loadingDimmer);
                    } catch { }
                    this.loadingXml = false;
                    this.loadingXmlPromise = null;
                    backpack.notifyBackpackEditorChanged();
                    pxt.perf.measureEnd(Measurements.DomUpdateLoadBlockly, { projectHeaderId: this.parent.state.header?.id });
                    // Do Not Remove: This is used by the skillmap
                    this.parent.onEditorContentLoaded();
                });
        }
    }

    onPageVisibilityChanged(isVisible: boolean) {
        if (!isVisible) return;
        if (!this.parent.state.debugging) {
            this.highlightStatement(this.highlightedStatement);
        }
    }

    isDropdownDivVisible(): boolean {
        return typeof Blockly !== "undefined"
            && Blockly.DropDownDiv
            && Blockly.DropDownDiv.isVisible();
    }

    beforeCompile() {
        // close all field editors to make sure
        // that all changes are commited
        // it is quite common for users to click download
        // while a field editor is still opened and the changes are not commited
        if (typeof Blockly === "undefined") return;

        Blockly.DropDownDiv.hide();
        Blockly.WidgetDiv.hide();
    }

    getTemporaryAssets(): pxt.Asset[] {
        if (!this.editor) return [];

        return pxtblockly.getTemporaryAssets(this.editor, pxt.AssetType.Image)
            .concat(pxtblockly.getTemporaryAssets(this.editor, pxt.AssetType.Animation))
            .concat(pxtblockly.getTemporaryAssets(this.editor, pxt.AssetType.Song));
    }

    updateTemporaryAsset(asset: pxt.Asset) {
        const block = this.editor.getBlockById(asset.meta.temporaryInfo.blockId);
        (block.getField(asset.meta.temporaryInfo.fieldName) as pxtblockly.FieldAssetEditor<any, any>).updateAsset(asset);
    }

    private saveBlockly(): string {
        // make sure we don't return an empty document before we get started
        // otherwise it may get saved and we're in trouble
        if (this.delayLoadXml) return this.delayLoadXml;
        return this.serializeBlocks();
    }

    /**
     * Serializes the blocks in the editor to XML.
     * @param normalize Whether to normalize the XML (remove id, x, y attributes)
     * @param forceKeepIds Whether to force keeping the block ids in the XML
     * @returns The serialized XML string
     */
    private serializeBlocks(normalize?: boolean, forceKeepIds?: boolean): string {
        // store ids when using github
        let xml = pxtblockly.saveWorkspaceXml(this.editor, forceKeepIds ||
            (!normalize && this.parent.state
            && this.parent.state.header
            && !!this.parent.state.header.githubId));
        // strip out id, x, y attributes
        if (normalize) xml = xml.replace(/(x|y|id)="[^"]*"/g, '')
        pxt.debug(xml)
        return xml;
    }

    private loadBlockly(s: string): boolean {
        if (this.serializeBlocks() == s) {
            this.typeScriptSaveable = true;
            pxt.debug('blocks already loaded...');
            return false;
        }

        this.typeScriptSaveable = false;
        pxtblockly.clearWithoutEvents(this.editor);
        try {
            const text = s || `<block type="${ts.pxtc.ON_START_TYPE}"></block>`;
            const xml = Blockly.utils.xml.textToDom(text);
            this.cleanXmlForWorkspace(xml);
            pxtblockly.domToWorkspaceNoEvents(xml, this.editor);

            this.initLayout(xml);
            this.editor.clearUndo();
            this.reportDeprecatedBlocks();
            this.updateGrayBlocks();

            this.typeScriptSaveable = true;

            if (this.shouldFocusWorkspace) {
                this.focusWorkspace();
            }
        } catch (e) {
            pxt.log(e);
            pxtblockly.clearWithoutEvents(this.editor);
            this.switchToTypeScript();
            this.changeCallback();
            return false;
        }

        this.changeCallback();

        return true;
    }

    private cleanXmlForWorkspace(dom: Element) {
        // Clear out any deletable flags. There are currently no scenarios where we rely on this flag,
        // and it can be persisted erroneously (with value "false") if the app closes unexpectedly while in debug mode.
        dom.querySelectorAll("block[deletable], shadow[deletable]").forEach(b => { b.removeAttribute("deletable") });
    }

    private initLayout(xml: Element) {
        const flyoutOnly = !this.editor.getToolbox() && this.editor.getFlyout();

        if (!flyoutOnly) {
            // If the blocks file has no location info (e.g. it's from the decompiler), format the code.
            let needsLayout = false;
            for (const child of xml.childNodes) {
                if (!pxt.BrowserUtils.isElement(child)) continue;
                if (child.localName !== "block" && child.localName !== "comment") continue;

                const x = child.getAttribute("x") ?? "10";
                const y = child.getAttribute("y") ?? "10";

                if (x === "10" && y === "10") {
                    needsLayout = true;
                    break;
                }
            }

            if (needsLayout) {
                pxtblockly.flow(this.editor, { useViewWidth: true });
                return;
            }
        }

        let minDistanceFromOrigin: number;
        let closestToOrigin: Blockly.utils.Coordinate;

        for (const comment of this.editor.getTopComments(false) as Blockly.comments.RenderedWorkspaceComment[]) {
            const coord = comment.getRelativeToSurfaceXY();

            const distanceFromOrigin = Math.sqrt(coord.x * coord.x + coord.y * coord.y);

            if (minDistanceFromOrigin === undefined || distanceFromOrigin < minDistanceFromOrigin) {
                closestToOrigin = coord;
                minDistanceFromOrigin = distanceFromOrigin;
            }
        }

        for (const block of this.editor.getTopBlocks(false)) {
            const coord = block.getRelativeToSurfaceXY();

            const distanceFromOrigin = Math.sqrt(coord.x * coord.x + coord.y * coord.y);

            if (minDistanceFromOrigin === undefined || distanceFromOrigin < minDistanceFromOrigin) {
                closestToOrigin = coord;
                minDistanceFromOrigin = distanceFromOrigin;
            }
        }

        if (closestToOrigin) {
            // Otherwise translate the blocks so that they are positioned on the top left
            for (const comment of this.editor.getTopComments(false) as Blockly.comments.RenderedWorkspaceComment[]) {
                comment.moveBy(-closestToOrigin.x, -closestToOrigin.y);
            }
            for (const block of this.editor.getTopBlocks(false)) {
                block.moveBy(-closestToOrigin.x, -closestToOrigin.y);
            }
        }
        this.editor.scrollX = 10;
        this.editor.scrollY = 10;

        // Forces scroll to take effect
        this.editor.resizeContents();
    }

    private initPrompts() {
        // Overriding blockly prompts to use semantic modals

        /**
         * Wrapper to window.alert() that app developers may override to
         * provide alternatives to the modal browser window.
         * @param {string} message The message to display to the user.
         * @param {function()=} opt_callback The callback when the alert is dismissed.
         */
        Blockly.dialog.setAlert((message, opt_callback) => {
            this.setFlyoutForceOpen(true);
            return core.confirmAsync({
                hideCancel: true,
                header: lf("Alert"),
                agreeLbl: lf("Ok"),
                agreeClass: "positive",
                agreeIcon: "checkmark",
                body: message,
                size: "tiny"
            }).then(() => {
                this.setFlyoutForceOpen(false);
                if (opt_callback) {
                    opt_callback();
                }
            })
        })

        /**
         * Wrapper to window.confirm() that app developers may override to
         * provide alternatives to the modal browser window.
         * @param {string} message The message to display to the user.
         * @param {!function(boolean)} callback The callback for handling user response.
         */
        Blockly.dialog.setConfirm((message, callback) => {
            this.setFlyoutForceOpen(true);
            return core.confirmAsync({
                header: lf("Confirm"),
                body: message,
                agreeLbl: lf("Yes"),
                agreeClass: "positive",
                agreeIcon: "checkmark",
                disagreeLbl: lf("No"),
                disagreeClass: "cancel",
                disagreeIcon: "cancel",
                size: "tiny"
            }).then(b => {
                this.setFlyoutForceOpen(false);
                callback(b == 1);
            })
        });


        pxtblockly.external.setPrompt((message, defaultValue, callback, options?: Partial<core.PromptOptions>) => {
            this.setFlyoutForceOpen(true);
            return core.promptAsync({
                header: message,
                initialValue: defaultValue,
                agreeLbl: lf("Ok"),
                hasCloseIcon: true,
                size: "tiny",
                ...options
            }).then(value => {
                this.setFlyoutForceOpen(false);
                callback(value);
            })
        }, true);

        if (pxt.Util.isTranslationMode()) {
            pxtblockly.external.setPromptTranslateBlock(dialogs.promptTranslateBlock);
        }

        pxtblockly.external.setCopyPaste(
            (workspace, event, shortcut, scope) => workspace instanceof Blockly.WorkspaceSvg
                && copy(workspace, event, shortcut, scope, this.blockInfo),
            (workspace, event, shortcut, scope) => workspace instanceof Blockly.WorkspaceSvg
                && cut(workspace, event, shortcut, scope, this.blockInfo),
            this.pasteCallback, this.copyPrecondition, this.pastePrecondition
        );
    }

    private initBlocklyToolbox() {
        if (pxt.shell.isReadOnly()) {
            return;
        }

        // Remove unwanted additional tab stop from the editor.
        // We add tabindex to the tree wrapping the toolbox categories (excluding search) instead.
        const toolboxDiv = this.getToolboxDiv();

        // toolbox div might not exist if this is a read-only editor
        if (toolboxDiv) {
            toolboxDiv.removeAttribute("tabindex");
        }

        let editor = this;
        /**
         * Move the toolbox to the edge.
         */
        assertMethod(Blockly.Toolbox.prototype, "position");
        const oldToolboxPosition = Blockly.Toolbox.prototype.position;
        Blockly.Toolbox.prototype.position = function () {
            oldToolboxPosition.call(this);
            editor.resizeToolbox();
        };

        /**
         * Override blockly methods to support our custom toolbox.
         *
         * We don't generally use this selection but keyboard nav will trigger
         * it to select the first category and clear the selection.
         */
        const that = this;
        if (!this.flyoutNavigatorInitialized) {
            assertMethod(Blockly.FlyoutNavigator.prototype, "getOutNode");
            const oldFlyoutGetOutNode = Blockly.FlyoutNavigator.prototype.getOutNode;
            Blockly.FlyoutNavigator.prototype.getOutNode = function(_node?: Blockly.IFocusableNode | null, _bypassAdjustments = false) {
                const toolbox = that.editor.getToolbox();
                if (!toolbox || !that.toolbox) return oldFlyoutGetOutNode.call(this, _node, _bypassAdjustments);

                // Focus the React toolbox tree and return a non-null node so the
                // left-arrow shortcut doesn't beep. Blockly's subsequent
                // focusNode(firstItem) is a no-op because React replaced the stock
                // toolbox DOM, so firstItem's element is detached from the document
                // and .focus() on it does nothing.
                const firstItem = toolbox.getToolboxItems()[0];
                Blockly.getFocusManager().focusNode(firstItem);
                that.toolbox.focus();
                return firstItem;
            }
            this.flyoutNavigatorInitialized = true;
        }
        assertMethod(Blockly.Toolbox.prototype, "getFocusableElement");
        Blockly.Toolbox.prototype.getFocusableElement = function() {
            return that.getToolboxDiv()?.querySelector(".blocklyTreeRoot [role=tree]") as HTMLElement ?? that.getBlocksAreaDiv();
        };
        assertMethod(Blockly.Toolbox.prototype, "getRestoredFocusableNode");
        Blockly.Toolbox.prototype.getRestoredFocusableNode = function() {
            return null;
        };
        assertMethod(Blockly.Toolbox.prototype, "onTreeFocus");
        Blockly.Toolbox.prototype.onTreeFocus = function() {
            return;
        };
        assertMethod(Blockly.Toolbox.prototype, "setSelectedItem");
        Blockly.Toolbox.prototype.setSelectedItem = function (newItem: Blockly.ISelectableToolboxItem | null) {
            if (newItem === null) {
                that.hideFlyout();
            }
        };
        assertMethod(Blockly.Toolbox.prototype, "clearSelection");
        Blockly.Toolbox.prototype.clearSelection = function () {
            that.hideFlyout();
            that.toolbox.clearExpandedItem();
        };
        assertMethod(Blockly.Toolbox.prototype, "onTreeBlur");
        const oldToolboxOnTreeBlur = Blockly.Toolbox.prototype.onTreeBlur;
        Blockly.Toolbox.prototype.onTreeBlur = function (nextTree: Blockly.IFocusableTree | null) {
            // If the search box is focused and there are search results, the flyout is set to forceOpen.
            // Otherwise, the flyout closes and then re-opens causing an unpleasant visual effect.
            if ((that.editor.getFlyout() as pxtblockly.CachingFlyout).forceOpen) {
                that.toolbox.clear();
                that.toolbox.clearExpandedItem();
                that.setFlyoutForceOpen(false);
                return;
            }
            oldToolboxOnTreeBlur.call(this, nextTree);
        };
        assertMethod(Blockly.WorkspaceSvg.prototype, "refreshToolboxSelection");
        Blockly.WorkspaceSvg.prototype.refreshToolboxSelection = function (this: any) {
            let ws = this.isFlyout ? this.targetWorkspace : this;
            if (ws && !ws.currentGesture_ && ws.toolbox_ && ws.toolbox_.flyout_) {
                that.toolbox.refreshSelection();
            }
        };
        assertMethod(Blockly.WorkspaceSvg.prototype, "getRestoredFocusableNode");
        const oldWorkspaceSvgGetRestoredFocusableNode = Blockly.WorkspaceSvg.prototype.getRestoredFocusableNode;
        Blockly.WorkspaceSvg.prototype.getRestoredFocusableNode = function (previousNode: Blockly.IFocusableNode | null) {
            // Specifically handle flyout case to work with the caching flyout implementation
            if (this.isFlyout &&
                (!previousNode || that.isFlyoutItemDisposed(previousNode, previousNode instanceof Blockly.BlockSvg ? previousNode : null) || that.ignoreFlyoutPreviousNode)
            ) {
                const flyout = that.editor.getFlyout();
                const navigator = flyout.getWorkspace().getNavigator();
                const node = navigator.getFirstNode();
                that.ignoreFlyoutPreviousNode = false;
                return node;
            }
            return oldWorkspaceSvgGetRestoredFocusableNode.call(this, previousNode);
        };
        assertMethod(Blockly.WorkspaceSvg.prototype, "onTreeBlur");
        const oldWorkspaceSvgOnTreeBlur = Blockly.WorkspaceSvg.prototype.onTreeBlur;
        Blockly.WorkspaceSvg.prototype.onTreeBlur = function (nextTree: Blockly.IFocusableTree | null): void {
            // Keep the flyout open whe a variable is created.
            if ((that.editor.getFlyout() as pxtblockly.CachingFlyout)?.forceOpen) {
                that.setFlyoutForceOpen(false);
                return;
            }
            oldWorkspaceSvgOnTreeBlur.call(this, nextTree);
        };
        assertMethod(Blockly, "hideChaff");
        const oldHideChaff = Blockly.hideChaff;
        (Blockly as any).hideChaff = function (opt_allowToolbox?: boolean) {
            oldHideChaff(opt_allowToolbox);
            if (!opt_allowToolbox) that.hideFlyout();
        };
    }

    private initWorkspaceSounds() {
        const editor = this;

        assertMethod(Blockly.WorkspaceAudio.prototype, "play");
        const oldAudioPlay = Blockly.WorkspaceAudio.prototype.play;
        Blockly.WorkspaceAudio.prototype.play = function (name: string, opt_volume?: number) {
            const themeVolume = pxt.appTarget?.appTheme?.blocklySoundVolume;

            if (editor?.parent.state.mute === MuteState.Muted) {
                opt_volume = 0;
            }
            else if (themeVolume != undefined) {
                if (opt_volume != undefined) {
                    opt_volume *= themeVolume;
                }
                else {
                    opt_volume = themeVolume;
                }
            }
            return oldAudioPlay.call(this, name, opt_volume);
        };
    }

    private initKeyboardControls() {
        // Shortcuts are global, so workspace rebuilds must not register or wrap them again.
        if (this.keyboardControlsInitialized) return;

        Blockly.ShortcutRegistry.registry.register({
            name: LIST_SHORTCUTS_SHORTCUT,
            callback: (workspace) => {
                Blockly.Toast.hide(workspace, "helpHint");
                return true
            },
            keyCodes: [
                Blockly.ShortcutRegistry.registry.createSerializedKey(Blockly.utils.KeyCodes.SLASH, [
                    Blockly.utils.KeyCodes.META,
                ]),
                Blockly.ShortcutRegistry.registry.createSerializedKey(Blockly.utils.KeyCodes.SLASH, [
                    Blockly.utils.KeyCodes.CTRL,
                ]),
            ]
        });

        const cleanUpWorkspace = Blockly.ShortcutRegistry.registry.getRegistry()[Blockly.ShortcutItems.names.CLEANUP];
        Blockly.ShortcutRegistry.registry.unregister(cleanUpWorkspace.name);
        Blockly.ShortcutRegistry.registry.register({
            ...cleanUpWorkspace,
            name: Blockly.ShortcutItems.names.CLEANUP,
            // The default key is 'c' to "clean up workspace". Use 'f' instead to align with "format code".
            keyCodes: [Blockly.ShortcutRegistry.registry.createSerializedKey(Blockly.utils.KeyCodes.F, null)],
            callback: (workspace) => {
                flow(workspace, { useViewWidth: true });
                return true
            }
        });

        const startMoveShortcut = Blockly.ShortcutRegistry.registry.getRegistry()[Blockly.ShortcutItems.names.START_MOVE];
        Blockly.ShortcutRegistry.registry.unregister(startMoveShortcut.name);
        Blockly.ShortcutRegistry.registry.register({
            ...startMoveShortcut,
            callback: (workspace, e, shortcut, scope) => {
                maybeCloneBlockForMove(workspace);

                return startMoveShortcut.callback!(workspace, e, shortcut, scope);
            }
        });

        // Blockly's disconnect action unplugs the focused block, which would
        // pull a duplicate-on-drag block out of its slot. Match the drag/move
        // behavior instead: leave the original in place and disconnect a clone.
        const disconnectShortcut = Blockly.ShortcutRegistry.registry.getRegistry()[Blockly.ShortcutItems.names.DISCONNECT];
        Blockly.ShortcutRegistry.registry.unregister(disconnectShortcut.name);
        Blockly.ShortcutRegistry.registry.register({
            ...disconnectShortcut,
            preconditionFn: (workspace, scope) => {
                const focused = scope.focusedNode;
                // duplicate-on-drag blocks (including allowlisted shadows) have special
                // casing below so allow them through.
                if (focused instanceof Blockly.BlockSvg && shouldDuplicateOnDrag(focused)) {
                    return !workspace.isReadOnly() && !workspace.isDragging();
                }
                return disconnectShortcut.preconditionFn!(workspace, scope);
            },
            callback: (workspace, e, shortcut, scope) => {
                const focused = Blockly.getFocusManager().getFocusedNode();
                if (focused instanceof Blockly.BlockSvg && shouldDuplicateOnDrag(focused)) {
                    Blockly.Events.setGroup(true);
                    try {
                        cloneDuplicateOnDragBlock(workspace, focused);
                    } finally {
                        Blockly.Events.setGroup(false);
                    }
                    return true;
                }

                return disconnectShortcut.callback!(workspace, e, shortcut, scope);
            }
        });

        // Route Blockly's built-in screenreader toggle (Alt/Option+Shift+A) through
        // MakeCode's persistent setting so the keyboard shortcut, the Settings
        // menu checkbox, and the stored preference all stay in sync.
        const toggleScreenreader = Blockly.ShortcutRegistry.registry.getRegistry()[Blockly.ShortcutItems.names.TOGGLE_SCREENREADER];
        if (toggleScreenreader) {
            Blockly.ShortcutRegistry.registry.unregister(toggleScreenreader.name);
            Blockly.ShortcutRegistry.registry.register({
                ...toggleScreenreader,
                callback: (workspace, e) => {
                    this.parent.toggleScreenReaderModeAsync("shortcut");
                    e.preventDefault();
                    return true;
                }
            });
        }

        Blockly.ShortcutRegistry.registry.register({
            name: "toggle_simulator",
            keyCodes: [Blockly.ShortcutRegistry.registry.createSerializedKey(Blockly.utils.KeyCodes.S, null)],
            preconditionFn: (workspace, scope) => {
                if (workspace.isFlyout || !scope.focusedNode) {
                    return false
                }
                return true;
            },
            callback: () => {
                this.parent.startStopSimulator({ clickTrigger: true });
                return true
            }
        });

        Blockly.ShortcutRegistry.registry.register({
            name: "download",
            keyCodes: [Blockly.ShortcutRegistry.registry.createSerializedKey(Blockly.utils.KeyCodes.L, null)],
            preconditionFn: (workspace, scope) => {
                if (workspace.isFlyout || !scope.focusedNode) {
                    return false
                }
                return true;
            },
            callback: () => {
                if (pxt.commands.onDownloadButtonClick) {
                    pxt.commands.onDownloadButtonClick();
                } else {
                    if (this.parent.shouldShowPairingDialogOnDownload()
                        && !pxt.packetio.isConnected()
                        && !pxt.packetio.isConnecting()
                    ) {
                        cmds.pairAsync(true).then(() => this.parent.compile());
                    } else {
                        this.parent.compile();
                    }
                }
                return true
            }
        });
        this.keyboardControlsInitialized = true;
    }

    private initWorkspaceSearch() {
        if (pxt.appTarget.appTheme.workspaceSearch && !this.workspaceSearch) {
            this.workspaceSearch = new pxtblockly.PxtWorkspaceSearch(this.editor);
            this.workspaceSearch.init();
            pxtblockly.external.setOpenWorkspaceSearch(() => {
                this.workspaceSearch.open();
            });
        }
    }

    private reportDeprecatedBlocks() {
        const deprecatedMap: pxt.Map<number> = {};
        let deprecatedBlocksFound = false;

        this.blockInfo.blocks.forEach(symbolInfo => {
            if (symbolInfo.attributes.deprecated) {
                deprecatedMap[symbolInfo.attributes.blockId] = 0;
            }
        });

        this.editor.getAllBlocks(false).forEach(block => {
            if (deprecatedMap[block.type] >= 0) {
                deprecatedMap[block.type]++;
                deprecatedBlocksFound = true;
            }
        });

        for (const block in deprecatedMap) {
            if (deprecatedMap[block] !== 0) {
                pxt.tickEvent("blocks.usingDeprecated", { block: block, count: deprecatedMap[block] });
            }
        }
    }

    public contentSize(): { height: number; width: number } {
        return this.editor ? pxtblockly.blocksMetrics(this.editor) : undefined;
    }

    private markIncomplete = false;
    isIncomplete() {
        // first check to see if we're still in the process of loading a file
        if (!this.typeScriptSaveable) return true;

        const incomplete = this.editor?.isDragging();
        if (incomplete) this.markIncomplete = true;
        return incomplete;
    }

    prepare() {
        this.isReady = true
    }

    private prepareBlockly(forceHasCategories?: boolean) {
        pxt.perf.measureStart(Measurements.PrepareBlockly)
        let blocklyDiv = document.getElementById('blocksEditor');
        if (!blocklyDiv)
            return;
        this.disposeBackpackWorkspace?.();
        this.disposeBackpackEditor?.();
        pxsim.U.clear(blocklyDiv);

        // Increase the Blockly connection radius
        Blockly.config.snapRadius = 28;
        Blockly.config.connectingSnapRadius = 96;
        this.editor = Blockly.inject(blocklyDiv, this.getBlocklyOptions(forceHasCategories)) as Blockly.WorkspaceSvg;
        pxtblockly.contextMenu.setupWorkspaceContextMenu(this.editor);
        this.disposeBackpackWorkspace = pxtblockly.registerBackpackWorkspace(this.editor, {
            isEnabled: () => this.backpackAvailable("code") || this.backpackAvailable("asset"),
            canSave: block => this.backpackAvailable(pxtblockly.getBackpackCaptureKind(block)),
            save: block => { void this.saveBlockToBackpackAsync(block); },
            open: () => backpack.requestBackpackOpen(this.parent.state.header.id, false),
            dragTargets: getBackpackDragTargets(),
            hoverClass: BACKPACK_DRAG_OVER_CLASS
        });
        this.disposeBackpackEditor = backpack.setBackpackEditor({
            headerId: () => this.parent.state.header?.id,
            canImport: kind => this.backpackAvailable(kind),
            canDrop: target => target instanceof Element && !target.closest(".blocklyFlyout")
                && target.closest(".blocklyWorkspace") === this.editor.getSvgGroup(),
            assetEditorContext: () => ({ blocksInfo: this.blockInfo, gallery: pxt.react.getTilemapProject().saveGallerySnapshot(),
                palette: pxt.appTarget.runtime.palette.slice() }),
            importAsync: (item, position) => this.importFromBackpackAsync(item, position)
        });

        (this.editor.getSvgGroup() as SVGElement).addEventListener("focusin", this.onWorkspaceFocus);

        // set Blockly Colors
        (async () => {
            await Blockly.renderManagement.finishQueuedRenders();
            const blocklyColors = pxt.appTarget.appTheme.blocklyColors;
            if (blocklyColors) {
                const theme = this.editor.getTheme();
                for (const key of Object.keys(blocklyColors)) {
                    theme.setComponentStyle(key, blocklyColors[key]);
                }
                this.editor.setTheme(theme);
            }
        })();

        let shouldRestartSim = false;

        this.editor.addChangeListener((ev: Blockly.Events.Abstract) => {
            this.onBlockDrag(ev);
            Blockly.Events.disableOrphans(ev);

            if (ev.type === Blockly.Events.VIEWPORT_CHANGE && !this.editor.getToolbox()) {
                const viewport = ev as Blockly.Events.ViewportChange;
                if (viewport.scale !== viewport.oldScale) this.parent.forceUpdate();
            }

            const ignoredChanges = [
                Blockly.Events.UI,
                Blockly.Events.SELECTED,
                Blockly.Events.CLICK,
                Blockly.Events.VIEWPORT_CHANGE,
                Blockly.Events.BUBBLE_OPEN,
                Blockly.Events.THEME_CHANGE,
                pxtblockly.FIELD_EDITOR_OPEN_EVENT_TYPE
            ];

            if (shouldEventHideFlyout(ev)) {
                this.hideFlyout();
            }

            if (ev.type === "var_create") {
                if (this.currentFlyoutKey === "variables" && this.editor.getFlyout()?.isVisible()) {
                    // Prevents toolbox selection from clearing when creating a variable via keyboard
                    // inside workspace onTreeBlur.
                    this.setFlyoutForceOpen(true);
                    // refresh the flyout when a new variable is created
                    this.showVariablesFlyout();
                    // Workspace onTreeBlur is not called if the var is created via mouse, so reset state.
                    this.setFlyoutForceOpen(false);
                }
            }

            if ((ignoredChanges.indexOf(ev.type) === -1)
                || this.markIncomplete) {
                this.changeCallback();
                this.markIncomplete = false;
            }
            if (ev.type == Blockly.Events.BLOCK_CREATE) {
                const ws = ev.getEventWorkspace_();
                const block = ws?.getBlockById((ev as Blockly.Events.BlockCreate).blockId)
                let blockType = block?.type;
                if (blockType == "variables_set") {
                    // Need to bump suffix in flyout
                    this.clearFlyoutCaches();
                }
                if (blockType === pxtc.TS_STATEMENT_TYPE || blockType === pxtc.TS_OUTPUT_TYPE) {
                    this.updateGrayBlocks();
                }
                pxt.tickEvent("blocks.create", { "block": blockType }, { interactiveConsent: true });
                if (block?.isShadow())
                    this.cleanUpShadowBlocks();
                if (!this.parent.state.tutorialOptions || !this.parent.state.tutorialOptions.metadata || !this.parent.state.tutorialOptions.metadata.flyoutOnly)
                    this.parent.setState({ hideEditorFloats: false });
                workspace.fireEvent({ type: 'create', editor: 'blocks', blockId: blockType } as pxt.editor.CreateEvent);
            }
            else if (ev.type == Blockly.Events.VAR_CREATE || ev.type == Blockly.Events.VAR_RENAME || ev.type == Blockly.Events.VAR_DELETE) {
                // a new variable name is used or blocks were removed,
                // clear the toolbox caches as some blocks may need to be recomputed
                this.clearFlyoutCaches();
            }
            if (ev.type === Blockly.Events.TOOLBOX_ITEM_SELECT) {
                let toolboxVisible = !!(ev as Blockly.Events.ToolboxItemSelect).newItem;
                if (toolboxVisible) pxt.setInteractiveConsent(true);
                this.parent.setState({ hideEditorFloats: toolboxVisible });
            }
            else if (ev.type === pxtblockly.FIELD_EDITOR_OPEN_EVENT_TYPE) {
                const openEvent = ev as pxtblockly.FieldEditorOpenEvent;
                if (openEvent.isOpen) {
                    shouldRestartSim = this.parent.state.simState != SimState.Stopped;
                    this.parent.stopSimulator();
                }
                else {
                    if (shouldRestartSim) {
                        this.parent.startSimulator({background: true});
                    }
                }
            }

            // reset tutorial hint animation on any blockly event
            if (this.parent.state.tutorialOptions != undefined) {
                this.parent.pokeUserActivity();
            }
        })

        this.editor.addChangeListener((e) => {
            if (e.type === Blockly.Events.BLOCK_MOVE && e.recordUndo) {
                const parent = this.editor.getBlockById((e as Blockly.Events.BlockMove).newParentId);
                const child = this.editor.getBlockById((e as Blockly.Events.BlockMove).blockId);
                // Nested shadows change during picker format switches; only promote real inputs.
                if (parent?.isShadow() && parent.outputConnection?.targetConnection
                    && child && !child.isShadow() && child.getParent() === parent) {
                    Blockly.Events.setGroup(e.group)
                    const json = Blockly.serialization.blocks.save(parent);
                    // Dispose of the original block so it doesn't get saved in the parent connection's shadow state.
                    child.dispose();
                    const dupe = Blockly.serialization.blocks.append(json, this.editor, { recordUndo: true });
                    parent.outputConnection.targetConnection.connect(dupe.outputConnection);
                    Blockly.Events.setGroup(false);
                }
            }
        })


        if (this.shouldShowCategories()) {
            this.renderToolbox();
        }
        this.hideFlyout();
        this.initPrompts();
        this.initBlocklyToolbox();
        this.initWorkspaceSounds();
        initContextMenu();
        initCopyPaste();
        this.initKeyboardControls();
        this.initWorkspaceSearch();
        this.setScreenReaderMode(data.getData<boolean>(auth.SCREEN_READER_MODE));
        this.setupIntersectionObserver();
        this.resize();

        pxt.perf.measureEnd(Measurements.PrepareBlockly)
    }

    protected setupIntersectionObserver() {
        if (!('IntersectionObserver' in window) || this.intersectionObserver) return;

        this.intersectionObserver = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.intersectionRatio > 0) {
                    this.intersectionObserver.unobserve(entry.target);
                    this.editor.refreshTheme();
                    const flyoutWorkspace = this.editor.getFlyout()?.getWorkspace();
                    if (flyoutWorkspace) {
                        flyoutWorkspace.refreshTheme();
                    }
                }
            })
        });
        const blocklyDiv = document.getElementById('blocksEditor');
        this.intersectionObserver.observe(blocklyDiv);
    }

    resize(e?: Event) {
        const blocklyArea = this.getBlocksAreaDiv();
        if (!blocklyArea) return;

        const blocklyDiv = this.getBlocksEditorDiv();
        // Position blocklyDiv over blocklyArea.
        if (blocklyDiv && this.editor) {
            // A pinned flyout's scrollbars can shift the workspace origin underneath a drag.
            if (!this.editor.options.hasCategories && this.editor.isDragging()
                && this.editor.getAllBlocks(false).some(block => block.isDragging())) {
                this.pendingResize = true;
                return;
            }
            this.pendingResize = false;
            Blockly.svgResize(this.editor);
            this.resizeToolbox();
            this.resizeFieldEditorView();
        }
    }

    private onBlockDrag(event: Blockly.Events.Abstract): void {
        if (this.pendingResize && event.type === Blockly.Events.BLOCK_DRAG
            && (event as Blockly.Events.BlockDrag).isStart === false) {
            this.resize();
        }
    }

    resizeToolbox() {
        const blocklyDiv = this.getBlocksEditorDiv();
        if (!blocklyDiv) return;

        const blocklyToolboxDiv = this.getBlocklyToolboxDiv();
        if (!blocklyToolboxDiv) return;
        if (this.parent.isBlocksActive()) this.parent.updateEditorLogo(blocklyToolboxDiv.offsetWidth);

        const blocklyOptions = this.getBlocklyOptions(this.showCategories);
        if (!(blocklyOptions as any).horizontalLayout) blocklyToolboxDiv.style.height = `100%`;
    }

    protected resizeFieldEditorView() {
        if (!window) return;
        const blocklyDiv = this.getBlocksEditorDiv();
        const containerRect = blocklyDiv?.getBoundingClientRect();
        if (containerRect && this.parent.isTutorial() && containerRect.width > pxt.BREAKPOINT_TABLET) {
            blocklyFieldView.setEditorBounds({
                top: containerRect.top,
                left: containerRect.left,
                width: containerRect.width,
                height: containerRect.height
            });
        } else {
            // Full-screen editor
            blocklyFieldView.setEditorBounds({
                top: 0,
                left: 0,
                width: window.innerWidth,
                height: window.innerHeight
            });
        }
    }

    focusWorkspace() {
        (this.editor.getSvgGroup() as SVGElement).focus();
        Blockly.hideChaff();
    }

    // Screen reader mode is the MakeCode-persisted equivalent of Blockly's
    // built-in screenreader toggle: it disables navigation looping (so screen
    // reader users hit a clear start/end) and enables audio cues when keyboard
    // navigation changes nesting level.
    setScreenReaderMode(enabled: boolean, hintStyle?: "shortcut" | "menu") {
        if (!this.editor) return;
        Blockly.keyboardNavigationController.setScopeChangeAudioCuesEnabled(enabled);
        this.editor.getNavigator().setNavigationLoops(!enabled);
        (this.editor.getToolbox() as Blockly.Toolbox)?.getNavigator()?.setNavigationLoops(!enabled);
        this.editor.getFlyout()?.getWorkspace().getNavigator().setNavigationLoops(!enabled);
        if (hintStyle) this.showScreenReaderModeHint(enabled, hintStyle);
    }

    private showScreenReaderModeHint(enabled: boolean, hintStyle: "shortcut" | "menu") {
        if (!this.editor) return;
        let message: string;
        if (hintStyle === "shortcut") {
            const template = enabled
                ? Blockly.Msg["SCREENREADER_MODE_ENABLED"]
                : Blockly.Msg["SCREENREADER_MODE_DISABLED"];
            if (!template) return;
            const shortcut = getShortcutKeysShort(Blockly.ShortcutItems.names.TOGGLE_SCREENREADER);
            message = shortcut ? template.replace("%1", shortcut) : template;
        } else {
            message = enabled
                ? lf("Screen reader mode on")
                : lf("Screen reader mode off");
        }
        Blockly.Toast.show(this.editor, {
            message,
            duration: 7,
            id: "screenreaderModeHint",
        });
    }

    private workspaceHasBeenFocused = false;
    private onWorkspaceFocus = () => {
        if (this.workspaceHasBeenFocused) return;
        this.workspaceHasBeenFocused = true;
        if (this.lastInputModality === "keyboard") {
            this.showKeyboardControlsHint();
        }
    };

    showKeyboardControlsHint() {
        if (!this.editor || !Blockly.Msg["HELP_PROMPT"]) return;
        const shortcut = getShortcutKeysShort(LIST_SHORTCUTS_SHORTCUT);
        if (!shortcut) return;
        Blockly.Toast.show(this.editor, {
            message: Blockly.Msg["HELP_PROMPT"].replace("%1", shortcut),
            id: "helpHint",
            oncePerSession: true,
        });
    }

    hasUndo() {
        const undoStack = this.editor?.getUndoStack();
        const redoStack = this.editor?.getRedoStack();
        // undo is true if undoStack has items, or if both undo and redo are empty (first project load)
        return this.editor ? undoStack.length != 0
            || (undoStack.length == 0 && redoStack.length == 0) : false;
    }

    undo() {
        if (!this.editor) return;
        this.editor.undo(false);
        Blockly.hideChaff();
        this.parent.forceUpdate();
    }

    hasRedo() {
        return this.editor ? this.editor.getRedoStack().length != 0 : false;
    }

    redo() {
        if (!this.editor) return;
        this.editor.undo(true);
        Blockly.hideChaff();
        this.parent.forceUpdate();
    }

    zoomIn() {
        if (!this.editor) return;
        this.editor.zoomCenter(5);
    }

    zoomOut() {
        if (!this.editor) return;
        this.editor.zoomCenter(-5);
    }

    setScale(scale: number) {
        if (!this.editor) return;
        if (scale != this.editor.scale) {
            this.editor.setScale(scale);
        }
    }

    closeFlyout() {
        if (!this.editor) return;
        // E.g. a context menu on a flyout block.
        Blockly.hideChaff(true);
        this.hideFlyout();
    }

    getId() {
        return "blocksArea"
    }

    startDebugger() {
        pxt.tickEvent('errorList.startDebugger', {lang: "blocks"}, { interactiveConsent: true })
        this.parent.toggleDebugging()
    }

    display(): JSX.Element {
        let flyoutOnly = this.parent.state.editorState && this.parent.state.editorState.hasCategories === false;
        let showErrorList = pxt.Util.isFeatureEnabled("blocksErrorList") && !pxt.shell.isTimeMachineEmbed() && !this.parent.state.debugging;
        return (
            <div className="blocksAndErrorList">
                <div className="blocksEditorOuter">
                    <div id="blocksEditor"></div>
                    <toolbox.ToolboxTrashIcon flyoutOnly={flyoutOnly} />
                </div>
                {showErrorList && (
                    <ErrorList
                        errors={this.errors}
                        onSizeChange={this.onErrorListResize}
                        collapsedByUser={this.parent.state.errorListCollapsed}
                        onUserCollapse={this.setErrorListCollapsePreference}
                        getErrorHelp={this.getErrorHelp}
                        showLoginDialog={this.parent.showLoginDialog}
                        startDebugger={this.startDebugger}
                    />
                )}
            </div>
        )
    }

    onErrorListResize() {
        this.parent.fireResize();
    }

    protected setErrorListCollapsePreference = (collapsed: boolean) => {
        this.parent.setState({
            errorListCollapsed: collapsed
        });
    }

    onExceptionDetected(exception: pxsim.DebuggerBreakpointMessage) {
        const displayInfo: ErrorDisplayInfo = this.getDisplayInfoForException(exception);
        this.errors = [displayInfo];
    }

    private onBlockErrorChanges(errors: ErrorDisplayInfo[]) {
        this.errors = errors;
    }

    private getDisplayInfoForBlockError(blockId: string, message: string, preventsRunning: boolean): ErrorDisplayInfo {
        return {
            message: message,
            preventsRunning: preventsRunning,
            onClick: () => {
                this.clearHighlightedStatements();
                this.editor.highlightBlock(blockId);
                this.editor.centerOnBlock(blockId, true);
            },
            metadata: {
                blockId: blockId
            }
        }
    }

    private getDisplayInfoForException(exception: pxsim.DebuggerBreakpointMessage): ErrorDisplayInfo {
        const message = pxt.Util.rlf(exception.exceptionMessage);
        const stackFrames: StackFrameDisplayInfo[] = exception.stackframes?.map(frame => {
            const locInfo = frame.funcInfo as pxtc.FunctionLocationInfo;
            if (!locInfo?.functionName) {
                return undefined;
            }

            const blockId = locInfo.functionName === "<main>" /* Root JS function, therefore On Start block */ ?
                this.editor.getBlocksByType(ts.pxtc.ON_START_TYPE)?.[0]?.id :
                (this.compilationResult ? pxtblockly.findBlockIdByLine(this.compilationResult.sourceMap, { start: locInfo.line, length: locInfo.endLine - locInfo.line }) : undefined);

            if (!blockId) {
                return undefined;
            }

            // Get human-readable block text
            const block = this.editor.getBlockById(blockId);
            if (!block) {
                return undefined;
            }

            let blockText = pxtblockly.getBlockText(block);
            if (blockText.length > 100) {
                blockText = blockText.substring(0, 97) + "...";
            }

            return {
                message: blockText ? lf("at the '{0}' block", blockText) : lf("at {0}", locInfo.functionName),
                onClick: () => {
                    this.clearHighlightedStatements();
                    this.editor.highlightBlock(blockId);
                    this.editor.centerOnBlock(blockId, true);
                },
                metadata: {
                    blockId: blockId
                }
            };
        }).filter(f => !!f) ?? undefined;

        return {
            message,
            stackFrames
        };
    }

    /**
     * Provides a user-facing explanation of the errors in the error list.
     */
    async getErrorHelp() {
        const code = this.serializeBlocks(false, true /* forceKeepIds */);
        try {
            const helpResponse = await getErrorHelpAsTour(this.errors, "blocks", code);
            const tour = this.createTourFromResponse(helpResponse);
            this.parent.showTour(tour);
        } catch (e) {
            pxt.reportException(e);

            if (e instanceof ErrorHelpException) {
                core.errorNotification(e.getUserFacingMessage());
            } else {
                core.errorNotification(lf("Something went wrong. Please try again later."));
            }
        }
    }

    /**
     * Converts an ErrorHelpTourRespone into an actual tour, which mostly involves
     * ensuring all provided ids are valid and setting up the corresponding target queries.
     */
    private createTourFromResponse = (response: ErrorHelpTourResponse): pxt.tour.TourConfig => {
        const tourSteps: pxt.tour.BubbleStep[] = [];
        let invalidBlockIdCount = 0;
        for (const step of response.explanationSteps) {
            const tourStep = {
                title: lf("Error Explanation"),
                description: step.message,
                location: pxt.tour.BubbleLocation.Center,
                bubbleStyle: "yellow",
            } as pxt.tour.BubbleStep;

            if (step.elementId) {
                const targetBlock = this.editor?.getBlockById(step.elementId);
                if (targetBlock) {
                    const targetBlockRoot = targetBlock.getRootBlock();
                    const isInsideCollapsedBlock = targetBlockRoot.isCollapsed() && targetBlockRoot.id !== step.elementId;
                    tourStep.targetQuery = `g[data-id="${step.elementId}"]:not(.blocklyFlyout g)`;
                    tourStep.location = pxt.tour.BubbleLocation.Right;

                    tourStep.onStepBegin = () => {
                        if (isInsideCollapsedBlock) {
                            targetBlockRoot.setCollapsed(false);
                            targetBlockRoot.bringToFront();
                            targetBlockRoot.render();
                        }
                        this.editor.centerOnBlock(step.elementId, true);
                    };
                    if (isInsideCollapsedBlock) {
                        tourStep.onStepEnd = () => targetBlockRoot.setCollapsed(true);
                    }
                } else {
                    // Do not add the tour target, but keep the step in case it's still helpful.
                    pxt.tickEvent("errorHelp.invalidBlockId");
                    invalidBlockIdCount++;
                }
            }

            tourSteps.push(tourStep);
        }
        return {
            steps: tourSteps,
            showConfetti: false,
            numberFinalStep: true,
            footer: <AIFooter onFeedbackSelected={positive => this.handleErrorHelpFeedback(positive, {
                    type: "tour",
                    tourStepCount: response.explanationSteps.length,
                    errorCount: this.errors.length,
                    invalidBlockIdCount: invalidBlockIdCount,
                })} />
        };
    }

    private getVisibleBlockAncestorId(blockId: string): string | undefined {
        const block = this.editor?.getBlockById(blockId) as Blockly.BlockSvg;
        const rootBlock = block?.getRootBlock() as Blockly.BlockSvg;
        if (!block || !rootBlock) {
            return undefined;
        }
        return rootBlock.isCollapsed() ? rootBlock.id : blockId;
    }

    private handleErrorHelpFeedback(positive: boolean, responseData: any) {
        pxt.tickEvent("errorHelp.feedback", { ...responseData, positive: positive + "" });
    }

    getBlocksAreaDiv() {
        return document.getElementById('blocksArea');
    }

    getBlocksEditorDiv() {
        const blocksArea = this.getBlocksAreaDiv();
        return blocksArea ? document.getElementById('blocksEditor') : undefined;
    }

    getBlocklyToolboxDiv(): HTMLDivElement {
        const blocksArea = this.getBlocksAreaDiv();
        return blocksArea ? blocksArea.getElementsByClassName('blocklyToolbox')[0] as HTMLDivElement : undefined;
    }

    getToolboxDiv(): HTMLDivElement {
        return this.getBlocklyToolboxDiv();
    }

    getEditorAreaDiv(): HTMLElement {
        return this.getBlocksAreaDiv();
    }

    handleToolboxRef = (c: toolbox.Toolbox) => {
        this.toolbox = c;
    }

    handleDebuggerToolboxRef = (c: DebuggerToolbox) => {
        this.debuggerToolbox = c;
    }

    public moveFocusToFlyout() {
        // It's the nested workspace focus tree that takes focus for navigation.
        Blockly.FocusManager.getFocusManager().focusTree(this.editor.getFlyout().getWorkspace())
    }

    // Modified from blockly-keyboard-experimentation plugin
    // https://github.com/google/blockly-keyboard-experimentation/blob/main/src/navigation.ts
    // This modification is required to workaround the fact that cached blocks are not disposed in MakeCode.
    private isFlyoutItemDisposed(
        node: Blockly.IFocusableNode,
        sourceBlock: Blockly.BlockSvg | null,
    ) {
        if (sourceBlock?.disposed || sourceBlock?.hasDisabledReason(HIDDEN_CLASS_NAME)) {
            return true;
        }
        if (node instanceof FlyoutButton) {
            return node.isDisposed();
        }
        if (!sourceBlock) {
            return true;
        }
        return false;
    }

    renderToolbox(immediate?: boolean) {
        if (pxt.shell.isReadOnly()) return;
        const blocklyToolboxDiv = this.getBlocklyToolboxDiv();
        const blocklyToolbox = <div className="blocklyToolboxCategoryGroup" tabIndex={-1} onFocus={this.handleToolboxContentsFocusCapture}>
            <toolbox.Toolbox ref={this.handleToolboxRef} editorname="blocks" parent={this} />
            {<div id="debuggerToolbox"></div>}
        </div>;
        Util.assert(!!blocklyToolboxDiv);
        ReactDOM.render(blocklyToolbox, blocklyToolboxDiv);

        if (!immediate) this.toolbox.showLoading();
    }

    private handleToolboxContentsFocusCapture = (e: React.FocusEvent) => {
        if (e.target === e.currentTarget) {
            (this.getBlocklyToolboxDiv().querySelector("[role=tree]") as HTMLElement).focus()
        }
    }

    updateToolbox() {
        const container = document.getElementById('debuggerToolbox');
        if (!container) return;

        pxt.perf.measureStart(Measurements.UpdateToolbox)
        const debugging = !!this.parent.state.debugging;
        let debuggerToolbox = debugging ? <DebuggerToolbox
                ref={this.handleDebuggerToolboxRef}
                parent={this.parent}
                apis={this.blockInfo.apis.byQName}
                showCallStack={experiments.isEnabled("advancedBlockDebugger")}
            /> : <div />;

        if (debugging) {
            this.toolbox.hide();
            // unselect any highlighted block
            (Blockly.getSelected() as Blockly.BlockSvg)?.unselect();
        } else {
            this.debuggerToolbox = null;
            this.toolbox.show();
        }
        ReactDOM.render(debuggerToolbox, container);
        pxt.perf.measureEnd(Measurements.UpdateToolbox)
    }

    focusToolbox(itemToFocus?: string): void {
        if (this.debuggerToolbox) {
            this.debuggerToolbox.focus();
        } else if (this.toolbox) {
            this.toolbox.focus(itemToFocus);
        } else if (this.editor.getFlyout()) {
            this.moveFocusToFlyout();
        }
    }

    showPackageDialog() {
        pxt.tickEvent("blocks.addpackage");
        if (this.editor.getToolbox()) this.editor.getToolbox().clearSelection();
        this.parent.showPackageDialog(true);
    }

    showVariablesFlyout() {
        this.showFlyoutInternal_(pxtblockly.createVariablesFlyoutCategory(this.editor), "variables");
        this.setFlyoutLabel(lf("Variables"));
    }

    showFunctionsFlyout() {
        this.showFlyoutInternal_(pxtblockly.createFunctionsFlyoutCategory(this.editor), "functions", true);
        this.setFlyoutLabel(lf("Functions"));
    }

    getViewState() {
        // ZOOM etc
        return {}
    }

    setViewState(pos: {}) { }

    getCurrentSource() {
        return this.editor && !this.delayLoadXml ? this.saveBlockly() : this.currSource;
    }

    acceptsFile(file: pkg.File) {
        return file.getExtension() == "blocks"
    }

    overrideFile(content: string) {
        if (this.delayLoadXml) {
            this.delayLoadXml = content;
            this.currSource = content;
        } else {
            this.loadBlockly(content);
        }
    }

    // TODO: remove this, we won't use it anymore
    insertBreakpoint() {
        if (!this.editor) return;
        const b = this.editor.newBlock(pxtc.TS_DEBUGGER_TYPE) as Blockly.BlockSvg;
        // move block roughly to the center of the screen
        const m = this.editor.getMetrics();
        b.moveBy(m.viewWidth / 2, m.viewHeight / 3);
        b.initSvg();
        b.queueRender();
    }

    private _loadBlocklyPromise: Promise<void>;
    loadBlocklyAsync() {
        if (!this._loadBlocklyPromise) {
            pxt.perf.measureStart(Measurements.LoadBlockly)
            pxtblockly.applyMonkeyPatches();
            pxtblockly.registerFlyoutInflaters();
            this._loadBlocklyPromise = pxt.BrowserUtils.loadBlocklyAsync()
                .then(() => {
                    // Initialize the "Make a function" button
                    pxtblockly.FunctionManager.getInstance().setEditFunctionExternal((mutation: Element, cb: (mutation: Element) => void) => {
                        Util.delay(10)
                            .then(() => {
                                if (!this.functionsDialog) {
                                    const wrapper = document.body.appendChild(document.createElement('div'));
                                    this.functionsDialog = ReactDOM.render(React.createElement(CreateFunctionDialog, { parent: this.parent }), wrapper) as CreateFunctionDialog;
                                }
                                this.functionsDialog.show(mutation, cb, this.editor);
                            });
                    })

                    pxtblockly.external.setOpenHelpUrl((url: string) => {
                        pxt.tickEvent("blocks.help", { url }, { interactiveConsent: true });
                        const m = /^\/pkg\/([^#]+)#(.+)$/.exec(url);
                        if (m) {
                            const dep = pkg.mainPkg.deps[m[1]];
                            if (dep && dep.verProtocol() == "github") {
                                // rewrite url to point to current endpoint
                                url = `/pkg/${dep.verArgument().replace(/#.*$/, '')}#${m[2]}`;
                                window.open(url, m[1]);
                                return; // TODO support serving package docs in docs frame.
                            }
                        };
                        if (/^github:/.test(url)) {
                            // strip 'github:', add '.md' file extension if necessary
                            url = url.replace(/^github:\/?/, '') + (/\.md$/i.test(url) ? "" : ".md");
                            const content = resolveLocalizedMarkdown(url);
                            if (content) {
                                this.parent.setSideMarkdown(content);
                                this.parent.setSideDocCollapsed(false);
                            }
                        } else if (/^\//.test(url)) {
                            this.parent.setSideDoc(url);
                        } else {
                            window.open(url, 'docs');
                        }
                    });

                    this.prepareBlockly();
                })
                .then(() => initEditorExtensionsAsync())
                .then(() => pxt.perf.measureEnd(Measurements.LoadBlockly));
        }
        return this._loadBlocklyPromise;
    }

    loadFileAsync(file: pkg.File): Promise<void> {
        Util.assert(!this.delayLoadXml);
        const init = this.loadingXmlPromise || Promise.resolve();

        this.typeScriptSaveable = false;

        return init
            .then(() => this.loadBlocklyAsync())
            .then(() => {
                pxtblockly.cleanBlocks();

                if (this.toolbox) this.toolbox.showLoading();
                this.blockInfo = undefined;
                this.currSource = file.content;
                this.typeScriptSaveable = false;
                this.setDiagnostics(file)
                this.delayLoadXml = file.content;
                // serial editor is more like an overlay than a custom editor, so preserve blocks undo stack
                if (!this.parent.shouldPreserveUndoStack()) pxtblockly.clearWithoutEvents(this.editor);
                this.closeFlyout();

                this.filterToolbox();
                if (this.parent.state.editorState && this.parent.state.editorState.hasCategories != undefined) {
                    this.showCategories = this.parent.state.editorState.hasCategories;
                } else {
                    this.showCategories = true;
                }
                this.currFile = file;
                // Clear the search field if a value exists
                let searchField = document.querySelector("input.blocklySearchInput") as HTMLInputElement;
                if (searchField && searchField.value) {
                    searchField.value = '';
                }
                // Get extension packages
                this.extensions = (!!pxt.appTarget.appTheme.allowPackageExtensions
                    && pkg.allEditorPkgs()
                        .map(ep => ep.getKsPkg())
                        // Make sure the package has extensions enabled.
                        .filter(p => !!p?.config?.extension))
                    || [];
            })
    }

    unloadFileAsync(unloadToHome?: boolean): Promise<void> {
        this.delayLoadXml = undefined;
        this.errors = [];
        if (this.toolbox) this.toolbox.clearSearch();
        if (unloadToHome) this.shouldFocusWorkspace = false;
        return Promise.resolve();
    }

    public switchToTypeScript() {
        pxt.tickEvent("blocks.switchjavascript");
        this.parent.closeFlyout();
        this.parent.switchTypeScript();
    }

    setDiagnostics(file: pkg.File) {
        Util.assert(this.editor != undefined); // Guarded
        if (!this.compilationResult || this.delayLoadXml || this.loadingXml)
            return;

        // clear previous warnings on non-disabled blocks
        this.editor.getAllBlocks(false).filter(b => b.isEnabled()).forEach((b: Blockly.BlockSvg) => {
            b.setWarningText(null, pxtblockly.PXT_WARNING_ID);
            setHighlightWarningAsync(b, false);
        });
        let tsfile = file && file.epkg && file.epkg.files[file.getVirtualFileName(pxt.JAVASCRIPT_PROJECT_NAME)];
        if (!tsfile || !tsfile.diagnostics) return;

        // only show errors
        const errorDisplayInfo: ErrorDisplayInfo[] = [];
        let diags = tsfile.diagnostics.filter(d => d.category == ts.pxtc.DiagnosticCategory.Error);
        let sourceMap = this.compilationResult.sourceMap;

        diags.filter(diag => diag.category == ts.pxtc.DiagnosticCategory.Error).forEach(diag => {
            let bid = pxtblockly.findBlockIdByLine(sourceMap, { start: diag.line, length: 0 });
            if (bid) {
                let b = this.editor.getBlockById(bid) as Blockly.BlockSvg;
                if (b) {
                    let txt = ts.pxtc.flattenDiagnosticMessageText(diag.messageText, "\n");
                    b.setWarningText(txt, pxtblockly.PXT_WARNING_ID);
                    setHighlightWarningAsync(b, true);
                    errorDisplayInfo.push(this.getDisplayInfoForBlockError(bid, txt, true));
                }
            }
        })
        this.compilationResult.diagnostics.forEach(d => {
            if (d.blockId) {

                let b = this.editor.getBlockById(d.blockId) as Blockly.BlockSvg;

                if (b) {
                    b.setWarningText(d.message, pxtblockly.PXT_WARNING_ID);
                    setHighlightWarningAsync(b, true);
                    errorDisplayInfo.push(this.getDisplayInfoForBlockError(d.blockId, d.message, false));
                }
            }
        })
        this.onBlockErrorChanges(errorDisplayInfo);
        this.setBreakpointsFromBlocks();
    }

    highlightStatement(stmt: pxtc.LocationInfo, brk?: pxsim.DebuggerBreakpointMessage): boolean {
        if (!this.compilationResult || this.delayLoadXml || this.loadingXml)
            return false;
        this.updateDebuggerVariables(brk);
        this.highlightedStatement = stmt;
        if (stmt) {
            let bid = pxtblockly.findBlockIdByLine(this.compilationResult.sourceMap, { start: stmt.line, length: stmt.endLine - stmt.line });
            if (bid) {
                const parent = this.editor.getBlockById(bid).getRootBlock();
                bid = parent?.isCollapsed() ? parent.id : bid;
                this.editor.highlightBlock(bid);
                if (brk) {
                    const b = this.editor.getBlockById(bid) as Blockly.BlockSvg;
                    b.setWarningText(brk ? brk.exceptionMessage : undefined, pxtblockly.PXT_WARNING_ID);

                    // scroll the workspace so that the block is visible. if the block is too tall or too wide
                    // to fit in the workspace view, then try to align it with the left/top edge of the block
                    const xy = b.getRelativeToSurfaceXY();
                    const scale = this.editor.scale;
                    const metrics = this.editor.getMetrics();

                    // this margin is in screen pixels
                    const margin = 20;

                    let scrollX = metrics.viewLeft;
                    let scrollY = metrics.viewTop;

                    const blockWidth = b.width * scale + margin * 2;
                    const blockHeight = b.height * scale + margin * 2;

                    // in RTL workspaces, the x coordinate for the block is the right side
                    const blockLeftEdge = this.editor.RTL ? (xy.x - b.width) * scale - margin : xy.x * scale - margin;
                    const blockRightEdge = blockLeftEdge + blockWidth;

                    const blockTopEdge = xy.y * scale - margin;
                    const blockBottomEdge = blockTopEdge + blockHeight;

                    const viewBottom = metrics.viewTop + metrics.viewHeight;
                    const viewRight = metrics.viewLeft + metrics.viewWidth;

                    if (metrics.viewTop > blockTopEdge) {
                        scrollY = blockTopEdge;
                    }
                    else if (viewBottom < blockBottomEdge) {
                        if (blockHeight > metrics.viewHeight) {
                            scrollY = blockTopEdge;
                        }
                        else {
                            scrollY = blockBottomEdge - metrics.viewHeight;
                        }
                    }

                    if (this.editor.RTL) {
                        // for RTL, we want to align to the right edge
                        if (viewRight < blockRightEdge) {
                            scrollX = blockRightEdge - metrics.viewWidth;
                        }
                        else if (metrics.viewLeft > blockLeftEdge) {
                            if (blockWidth > metrics.viewWidth) {
                                scrollX = blockRightEdge - metrics.viewWidth;
                            }
                            else {
                                scrollX = blockLeftEdge;
                            }
                        }
                    }
                    else if (metrics.viewLeft > blockLeftEdge) {
                        scrollX = blockLeftEdge;
                    }
                    else if (viewRight < blockRightEdge) {
                        if (blockWidth > metrics.viewWidth) {
                            scrollX = blockLeftEdge;
                        }
                        else {
                            scrollX = blockRightEdge - metrics.viewWidth;
                        }
                    }

                    if (scrollX !== metrics.viewLeft || scrollY !== metrics.scrollTop) {
                        // scroll coordinates are negative
                        this.editor.scroll(-scrollX, -scrollY);
                    }
                }
                return true;
            }
        } else {
            this.editor.highlightBlock(null);
            return false;
        }
        return false;
    }

    updateDebuggerVariables(brk: pxsim.DebuggerBreakpointMessage) {
        if (!this.parent.state.debugging) return;

        if (this.debuggerToolbox) {
            const visibleVars = Blockly.Variables.allUsedVarModels(this.editor)
                .map((variable: Blockly.VariableModel) => pxtc.escapeIdentifier(variable.getName()));

            this.debuggerToolbox.setBreakpoint(brk, visibleVars);
        }
    }

    clearHighlightedStatements() {
        this.editor.highlightBlock(null);
        if (this.debuggerToolbox) this.debuggerToolbox.setBreakpoint(null);
    }

    openTypeScript() {
        pxt.tickEvent("blocks.showjavascript");
        this.parent.closeFlyout();
        this.parent.openTypeScriptAsync();
    }

    openPython() {
        pxt.tickEvent("blocks.showpython");
        this.parent.closeFlyout();
        this.parent.openPythonAsync();
    }

    private cleanUpShadowBlocks() {
        const blocks = this.editor.getTopBlocks(false);
        blocks.filter(b => b.isShadow()).forEach(b => b.dispose(false));
    }

    private getBlocklyOptions(forceHasCategories?: boolean) {
        let blocklyOptions = { ...this.getDefaultOptions() };
        Util.jsonMergeFrom(blocklyOptions, pxt.appTarget.appTheme.blocklyOptions || {});
        const hasCategories = (forceHasCategories != undefined) ? forceHasCategories :
            this.showCategories

        blocklyOptions.renderer = "pxt";
        if (!hasCategories) {
            this.showCategories = false;
            delete blocklyOptions.plugins["flyoutsVerticalToolbox"];
        }
        // If we're using categories, show the category toolbox, otherwise show the flyout toolbox
        const toolbox = hasCategories ?
            document.getElementById('blocklyToolboxDefinitionCategory')
            : document.getElementById('blocklyToolboxDefinitionFlyout');
        blocklyOptions['toolbox'] = blocklyOptions.toolbox != undefined ?
            blocklyOptions.toolbox : blocklyOptions.readOnly ? undefined : toolbox;
        return blocklyOptions;
    }

    private blocklyOptionsCache: Blockly.BlocklyOptions;
    private getDefaultOptions() {
        if (this.blocklyOptionsCache) return this.blocklyOptionsCache;
        const readOnly = pxt.shell.isReadOnly();
        const theme = pxt.appTarget.appTheme;
        const blocklyOptions: Blockly.BlocklyOptions = {
            media: pxt.webConfig.commitCdnUrl + "blockly/media/",
            sounds: true,
            trashcan: false,
            collapse: !!theme.blocksCollapsing,
            comments: true,
            disable: false,
            readOnly: readOnly,
            plugins: {
                'blockDragger': pxtblockly.BlockDragger,
                'connectionChecker': DuplicateOnDragConnectionChecker,
                'flyoutsVerticalToolbox': pxtblockly.CachingFlyout,
                'connectionPreviewer': pxtblockly.ConnectionPreviewer
            },
            move: {
                scrollbars: true,
                wheel: true
            },
            zoom: {
                controls: false,
                maxScale: 2.5,
                minScale: .2,
                scaleSpeed: 1.08,
                startScale: pxt.BrowserUtils.isMobile() ? 0.7 : 0.9,
                pinch: true,
                wheel: true
            },
            rtl: Util.isUserLanguageRtl()
        };
        this.blocklyOptionsCache = blocklyOptions;
        return blocklyOptions;
    }

    private refreshToolbox() {
        if (!this.blockInfo) return;
        pxt.perf.measureStart(Measurements.RefreshToolbox)
        // no toolbox when readonly
        if (pxt.shell.isReadOnly()) return;

        // Dont show toolbox if we're in tutorial mode and we're not ready
        if (this.parent.state.tutorialOptions != undefined &&
            !this.parent.state.tutorialOptions.tutorialReady) {
            return;
        }

        this.clearCaches();

        const forceFlyoutOnly = this.parent.state.editorState && this.parent.state.editorState.hasCategories === false;
        const hasCategories = this.shouldShowCategories(!forceFlyoutOnly);

        // We might need to switch the toolbox type
        if (this.editor.options.hasCategories === hasCategories) {
            // Toolbox is consistent with current mode, safe to update
            if (hasCategories) {
                const allCategories = this.getAllCategories()
                this.toolbox.setState({ loading: false, categories: allCategories, showSearchBox: this.shouldShowSearch() });
                // To include the toolbox category in the Blockly 'where am I' screen reader shortcuts (i and shift + i),
                // the Blockly toolbox must be populated with categories that include their color and name.
                const allCategoriesToToolboxItemInfo = allCategories.map(c => ({
                    kind: "category",
                    name: c.name ? c.name : Util.capitalize(c.nameid),
                    colour: c.color,
                    contents: [] as Blockly.utils.toolbox.ToolboxItemInfo[]
                }));
                this.editor.getToolbox().render({contents: allCategoriesToToolboxItemInfo});
            } else {
                this.showFlyoutOnlyToolbox();
            }
        } else {
            // Toolbox mode is different, need to refresh.
            if (!hasCategories) {
                // If we're switching from a toolbox to no toolbox, unmount node
                ReactDOM.unmountComponentAtNode(this.getBlocklyToolboxDiv());
            }

            const refreshBlockly = () => {
                this.delayLoadXml = this.getCurrentSource();
                this.prepareBlockly(hasCategories);
                this.domUpdate();
                this.editor.scrollCenter();
                if (hasCategories) {
                    // If we're switching from no toolbox to a toolbox, mount node
                    this.renderToolbox(true);
                }
            };

            if (this.loadingXmlPromise) {
                // enqueue refresh if currently loading
                this.loadingXmlPromise
                    .then(refreshBlockly);
            } else {
                refreshBlockly();
            }
        }
        pxt.perf.measureEnd(Measurements.RefreshToolbox)
    }

    filterToolbox(showCategories?: boolean) {
        this.showCategories = showCategories;
        this.refreshToolbox();
    }

    private async openExtension(extensionName: string) {
        const pkg = this.extensions.filter(c => c.config.name === extensionName)[0];
        if (!pkg?.config.extension)
            return;
        pxt.tickEvent('blocks.extensions.open', { extension: extensionName })

        const { name, url, trusted } = await resolveExtensionUrl(pkg);

        // should never happen
        if (!trusted) {
            core.errorNotification(lf("Sorry, this extension is not allowed."))
            pxt.tickEvent('blocks.extensions.untrusted', { extension: extensionName })
            return;
        }

        pxt.tickEvent('blocks.extensions.trusted', { extension: extensionName })
        this.parent.openExtension(name, url);
    }

    private partitionBlocks() {
        const res: pxt.Map<toolbox.BlockDefinition[]> = {};
        this.topBlocks = [];

        const that = this;
        function setSubcategory(ns: string, subcat: string) {
            if (!that.subcategoryMap[ns]) that.subcategoryMap[ns] = {};
            that.subcategoryMap[ns][subcat] = true;
        }

        pxtblockly.injectBlocks(this.blockInfo).forEach(fn => {
            let ns = (fn.attributes.blockNamespace || fn.namespace).split('.')[0];

            if (!res[ns]) {
                res[ns] = [];
            }
            res[ns].push(fn);

            const subcat = fn.attributes.subcategory;
            const advanced = fn.attributes.advanced;

            if (advanced) {
                // More subcategory
                setSubcategory(ns, lf("more"));
            } else if (subcat) {
                setSubcategory(ns, subcat);
            }

            if (fn.attributes.topblock) {
                this.topBlocks.push(fn);
            }
        });

        return res;
    }

    public setFlyoutLabel(categoryName: string) {
        const blockCanvas = this.editor.getFlyout().getWorkspace().getBlockCanvas();
        blockCanvas.ariaLabel = lf("{0} blocks", categoryName);
    }

    public hideFlyout() {
        if (this.editor.getToolbox()) {
            this.ignoreFlyoutPreviousNode = true;
            this.editor.getFlyout().hide();
        }
        if (this.toolbox) this.toolbox.clear();
    }

    public isFlyoutVisible(): boolean {
        return !!this.editor?.getFlyout()?.isVisible();
    }

    public setFlyoutForceOpen(forceOpen: boolean) {
        const flyout = this.editor.getFlyout() as pxtblockly.CachingFlyout
        if (flyout && typeof flyout.setForceOpen === 'function') {
            flyout.setForceOpen(forceOpen);
        }
    }

    ///////////////////////////////////////////////////////////
    ////////////         Toolbox methods          /////////////
    ///////////////////////////////////////////////////////////

    clearCaches() {
        super.clearCaches();
        this.clearFlyoutCaches();
        snippets.clearBuiltinBlockCache();
        // note that we don't need to clear the flyout SVG cache since those
        // will regenerate themselves more precisely based on the hash of the
        // input blocks xml.

        // Avoid the focus manager remembering prior workspace node selections.
        const focusManager = Blockly.getFocusManager();
        if (focusManager.isRegistered(this.editor)) {
            focusManager.unregisterTree(this.editor);
            focusManager.registerTree(this.editor, true);
        }
    }

    clearFlyoutCaches() {
        this.flyoutBlockXmlCache = {};
    }

    shouldShowSearch() {
        if (this.parent.state.editorState && this.parent.state.editorState.searchBar != undefined) {
            return this.parent.state.editorState.searchBar;
        }
        return true;
    }

    shouldShowCategories(forceHasCategories?: boolean) {
        if (this.parent.state.editorState && this.parent.state.editorState.hasCategories != undefined) {
            return this.parent.state.editorState.hasCategories;
        }
        return true;
    }

    getBuiltinCategory(ns: string): toolbox.ToolboxCategory {
        return snippets.getBuiltinCategory(ns);
    }

    isBuiltIn(ns: string): boolean {
        return snippets.isBuiltin(ns);
    }

    getNamespaceAttrs(ns: string) {
        const builtin = snippets.getBuiltinCategory(ns);
        if (builtin) {
            builtin.attributes.color = pxt.toolbox.getNamespaceColor(builtin.nameid);
            return builtin.attributes;
        }
        if (!this.blockInfo) return undefined;

        return super.getNamespaceAttrs(ns);
    }

    getNamespaces() {
        const namespaces = Object.keys(this.nsMap)
            .filter(ns => !snippets.isBuiltin(ns) && !!this.getNamespaceAttrs(ns));

        function isRemoved(ns: string): boolean {
            return snippets.getBuiltinCategory(ns).removed;
        }

        let config = pxt.appTarget.runtime || {};
        if (config.loopsBlocks && !isRemoved(toolbox.CategoryNameID.Loops)) namespaces.push(toolbox.CategoryNameID.Loops);
        if (config.logicBlocks && !isRemoved(toolbox.CategoryNameID.Logic)) namespaces.push(toolbox.CategoryNameID.Logic);
        if (config.variablesBlocks && !isRemoved(toolbox.CategoryNameID.Variables)) namespaces.push(toolbox.CategoryNameID.Variables);
        if (config.mathBlocks && !isRemoved(toolbox.CategoryNameID.Maths)) namespaces.push(toolbox.CategoryNameID.Maths);
        if (config.functionBlocks && !isRemoved(toolbox.CategoryNameID.Functions)) namespaces.push(toolbox.CategoryNameID.Functions);
        if (config.listsBlocks && !isRemoved(toolbox.CategoryNameID.Arrays)) namespaces.push(toolbox.CategoryNameID.Arrays);
        if (config.textBlocks && !isRemoved(toolbox.CategoryNameID.Text)) namespaces.push(toolbox.CategoryNameID.Text);

        if (pxt.appTarget.cloud && pxt.appTarget.cloud.packages) {
            namespaces.push(toolbox.CategoryNameID.Extensions);
        }

        return namespaces.concat(super.getNamespaces());
    }

    ///////////////////////////////////////////////////////////
    ////////////         Flyout methods           /////////////
    ///////////////////////////////////////////////////////////

    public getBlocksForCategory(ns: string, subns?: string): (toolbox.BlockDefinition | toolbox.ButtonDefinition)[] {
        if (!snippets.isBuiltin(ns)) {
            return this.getNonBuiltInBlocks(ns, subns).concat(this.getExtraBlocks(ns, subns));
        } else {
            return this.getBuiltInBlocks(ns, subns).concat(this.getExtraBlocks(ns, subns));
        }
    }

    private filterBlocks(subns: string, blocks: toolbox.BlockDefinition[]) {
        if (!blocks) return [];
        return blocks.filter((block => !(block.attributes.blockHidden)
            && !(block.attributes.deprecated && !this.parent.isTutorial())
            && ((!subns && !block.attributes.subcategory && !block.attributes.advanced)
                || (subns && ((block.attributes.advanced && subns == lf("more"))
                    || (block.attributes.subcategory && subns == block.attributes.subcategory))))));
    }

    private getBuiltInBlocks(ns: string, subns: string) {
        let cat = snippets.getBuiltinCategory(ns);
        let blocks: toolbox.BlockDefinition[] = cat.blocks || [];
        if (!cat.custom && this.nsMap[ns]) {
            blocks = this.filterBlocks(subns, blocks.concat(this.nsMap[ns]));
        }
        return blocks;
    }

    private getNonBuiltInBlocks(ns: string, subns: string) {
        return this.filterBlocks(subns, this.nsMap[ns]) || [];
    }

    private getExtraBlocks(ns: string, subns: string) {
        if (subns) return [];
        let extraBlocks: (toolbox.BlockDefinition | toolbox.ButtonDefinition)[] = [];
        const onStartNamespace = pxt.appTarget.runtime.onStartNamespace || "loops";
        if (ns == onStartNamespace) {
            extraBlocks.push({
                name: ts.pxtc.ON_START_TYPE,
                snippetName: "on start",
                attributes: {
                    blockId: ts.pxtc.ON_START_TYPE,
                    weight: pxt.appTarget.runtime.onStartWeight || 10,
                    group: pxt.appTarget.runtime.onStartGroup || undefined
                },
                blockXml: `<block type="pxt-on-start"></block>`
            });
        }

        // Inject pause until block
        const pauseUntil = snippets.getPauseUntil();
        if (pauseUntil && ns == pauseUntil.attributes.blockNamespace) {
            extraBlocks.push(pauseUntil);
        }
        // Add extension buttons
        if (!subns) {
            this.extensions.forEach(extension => {
                const config = extension.config;
                const name = config.name;
                const namespace = config.extension.namespace || name;
                if (ns == namespace) {
                    extraBlocks.push({
                        name: `EXT${name}_BUTTON`,
                        type: "button",
                        attributes: {
                            blockId: `EXT${name}_BUTTON`,
                            label: config.extension.label ? Util.rlf(config.extension.label) : Util.lf("Editor"),
                            weight: 101,
                            group: config.extension.group
                        },
                        callback: () => {
                            this.openExtension(name);
                        }
                    });
                }
            })
        }

        if (pxt.appTarget.appTheme.snippetBuilder) {
            // Push snippet extension into extraBlocks
            initializeSnippetExtensions(ns, extraBlocks, this.editor, this.parent);
        }

        return extraBlocks;
    }

    private flyoutBlockXmlCache: pxt.Map<Element[]> = {};
    private flyoutXmlList: Element[] = [];
    public showFlyout(treeRow: toolbox.ToolboxCategory) {
        const { nameid: ns, subns } = treeRow;

        if (ns == 'search') {
            this.showSearchFlyout();
            return;
        }

        if (ns == 'topblocks') {
            this.showTopBlocksFlyout();
            return;
        }

        const currTutorialStep = this.parent.state.tutorialOptions?.tutorialStep;
        const currTutorialStepInfo = currTutorialStep !== undefined ? this.parent.state.tutorialOptions.tutorialStepInfo[currTutorialStep] : undefined;
        const tutorialStepIsDynamic = currTutorialStepInfo?.localBlockConfig?.blocks?.length > 0;

        // Dont cache flyout xml for tutorial steps with blockconfig.local sections (because they introduce dynamic blocks), or when translating.
        const cachable = !tutorialStepIsDynamic && !pxt.Util.isTranslationMode();

        this.flyoutXmlList = [];
        const cacheKey = ns + subns + (currTutorialStepInfo ? "tutorialexpanded" : "");
        if (cachable && this.flyoutBlockXmlCache[cacheKey]) {
            pxt.debug("showing flyout with blocks from flyout blocks xml cache");
            this.flyoutXmlList = this.flyoutBlockXmlCache[cacheKey];
            this.showFlyoutInternal_(this.flyoutXmlList, cacheKey);
            return;
        }

        if (this.abstractShowFlyout(treeRow)) {
            if (cachable) {
                // Cache blocks xml list for later
                this.flyoutBlockXmlCache[cacheKey] = this.flyoutXmlList;
            }
            this.showFlyoutInternal_(this.flyoutXmlList, cachable && cacheKey, !cachable);
        }
    }

    protected showFlyoutHeadingLabel(ns: string, name: string, subns: string, icon: string, color: string) {
        const categoryName = name || Util.capitalize(subns || ns);
        const iconClass = `blocklyTreeIcon${icon ? ns.toLowerCase() : 'Default'}`.replace(/\s/g, '');
        let headingLabel = pxtblockly.createFlyoutHeadingLabel(categoryName, color, icon, iconClass);
        this.flyoutXmlList.push(headingLabel);
    }

    protected showFlyoutGroupLabel(group: string, groupicon: string, labelLineWidth: string, helpCallback: string) {
        let groupLabel = pxtblockly.createFlyoutGroupLabel(pxt.Util.rlf(`{id:group}${group}`),
            groupicon, labelLineWidth, helpCallback ? `GROUP_HELP_${group}` : undefined);
        if (helpCallback) {
            this.editor.registerButtonCallback(`GROUP_HELP_${group}`, (/*btn*/) => {
                this.helpButtonCallback(group);
            })
        }
        this.flyoutXmlList.push(pxtblockly.createFlyoutGap(30));
        this.flyoutXmlList.push(groupLabel);
        this.flyoutXmlList.push(pxtblockly.createFlyoutGap(30));
    }

    protected helpButtonCallback(group?: string) {
        pxt.debug(`${group} help icon clicked.`);
        workspace.fireEvent({ type: 'ui', editor: 'blocks', action: 'groupHelpClicked', data: { group } } as pxt.editor.UIEvent);
    }

    protected showFlyoutBlocks(ns: string, color: string, blocks: toolbox.BlockDefinition[]) {
        const filters = this.parent.state.editorState ? this.parent.state.editorState.filters : undefined;
        let configBlocksShown = new Set<string>();
        blocks.sort((f1, f2) => {
            // Sort the blocks
            return (f2.attributes.weight != undefined ? f2.attributes.weight : 50)
                - (f1.attributes.weight != undefined ? f1.attributes.weight : 50);
        }).forEach((block) => {
            let blockXmlList: Element[];
            if (block.type == "button") {
                blockXmlList = this.getButtonXml(block as toolbox.ButtonDefinition);
            } else {
                blockXmlList = this.getBlockXml(block as toolbox.BlockDefinition);

                if (blockXmlList?.some(element => element?.getAttribute("data-isBlockConfigOverride") === "true")) {
                    // Some builtin blocks appear in the toolbox multiple times, for example the if/else
                    // and lists_create_with blocks. If one of those has its XML overridden by a block config,
                    // we need to make sure we only show it once since all of the snippets will have the same
                    // overridden XML.
                    if (configBlocksShown.has(block.attributes.blockId)) {
                        blockXmlList = undefined;
                    }
                    else {
                        configBlocksShown.add(block.attributes.blockId);
                    }
                }
            }
            if (blockXmlList) this.flyoutXmlList = this.flyoutXmlList.concat(blockXmlList);
        })
    }

    private showSearchFlyout() {
        this.flyoutXmlList = [];
        const searchBlocks = this.toolbox.getSearchBlocks();

        searchBlocks.forEach((block) => {
            const blockXmlList = this.getBlockXml(block, true);
            if (blockXmlList) this.flyoutXmlList = this.flyoutXmlList.concat(blockXmlList);
        })

        if (this.flyoutXmlList.length == 0) {
            let label = Blockly.utils.xml.createElement('label');
            label.setAttribute('text', lf("No search results..."));
            this.flyoutXmlList.push(label);
        }
        this.showFlyoutInternal_(this.flyoutXmlList, "search");
    }

    private showTopBlocksFlyout() {
        this.flyoutXmlList = [];
        const topBlocks = this.getTopBlocks();
        if (topBlocks.length == 0) {
            let label = Blockly.utils.xml.createElement('label');
            label.setAttribute('text', lf("No basic blocks..."));
            this.flyoutXmlList.push(label);
        } else {
            // Show a heading
            this.showFlyoutHeadingLabel('topblocks', lf("{id:category}Basic"), null,
                pxt.toolbox.getNamespaceIcon('topblocks'), pxt.toolbox.getNamespaceColor('topblocks'));

            topBlocks.forEach((block) => {
                const blockXmlList = this.getBlockXml(block, true);
                if (blockXmlList) this.flyoutXmlList = this.flyoutXmlList.concat(blockXmlList);
            })
        }
        this.showFlyoutInternal_(this.flyoutXmlList);
    }

    private showFlyoutInternal_(xmlList: Element[], flyoutName: string = "default", skipCache = false) {
        // Blockly does this in Toolbox.onClick_ but the React toolbox doesn't trigger
        // that as there's no valid Blockly toolbox item.
        Blockly.hideChaff(true);

        this.currentFlyoutKey = flyoutName;
        const flyout = this.editor.getFlyout();
        const overrides = xmlList.filter(block => block?.getAttribute("data-isBlockConfigOverride") === "true");
        flyout.show(overrides.length ? xmlList.filter(block => !isShownByBlockConfig(block, overrides)) : xmlList);
        flyout.scrollToStart();
    }

    // For editors that have no toolbox
    showFlyoutOnlyToolbox() {
        // Show a Flyout only with all the blocks
        this.injectCategoryStyles();

        let allBlocks = this.getAllBlocks();
        let xmlList: Element[] = [];
        allBlocks.forEach((block) => {
            const blockXmlList = this.getBlockXml(block);
            if (blockXmlList) xmlList = xmlList.concat(blockXmlList);
        })
        this.showFlyoutInternal_(xmlList);
        this.parent.forceUpdate();
    }

    protected updateGrayBlocks() {
        if (this.editor) {
            const pythonEnabled = pxt.shell.isPyLangPref();
            this.editor.getAllBlocks(false).forEach(b => {
                if (b.type === pxtc.TS_STATEMENT_TYPE || b.type === pxtc.TS_OUTPUT_TYPE) {
                    (b as unknown as pxtblockly.GrayBlock).setPythonEnabled(pythonEnabled);
                }
            })
        }
    }

    ///////////////////////////////////////////////////////////
    ////////////          Block methods           /////////////
    ///////////////////////////////////////////////////////////

    private getBlockXml(block: toolbox.BlockDefinition, ignoregap?: boolean, shadow?: boolean): Element[] {
        const that = this;
        let blockXml: Element;

        // Check for custom config in scope of the current tutorial step.
        const currTutorialStep = this.parent.state.tutorialOptions?.tutorialStep;
        const currTutorialStepInfo = currTutorialStep !== undefined ? this.parent.state.tutorialOptions.tutorialStepInfo[currTutorialStep] : undefined;
        if (currTutorialStepInfo?.localBlockConfig?.blocks) {
            blockXml = getBlockConfigXml(block, currTutorialStepInfo.localBlockConfig);
        }

        // Check for custom config in the tutorial's global scope.
        if (!blockXml && this.parent.state.tutorialOptions?.globalBlockConfig?.blocks) {
            blockXml = getBlockConfigXml(block, this.parent.state.tutorialOptions.globalBlockConfig);
        }

        if (blockXml) {
            blockXml.setAttribute("data-isBlockConfigOverride", "true");
        }

        // Check if the block is built in, ignore it as it's already defined in snippets
        if (block.attributes.blockBuiltin) {
            pxt.log("ignoring built in block: " + block.attributes.blockId);
            return undefined;
        }
        if (block.builtinBlock && !blockXml) {
            // function_return is conditionally added to the toolbox, so it needs a special case
            if (block.attributes.blockId === "function_return") {
                return [pxtblockly.mkReturnStatementBlock()];
            }
            // Find the block XML for this built in block.
            const builtin = snippets.allBuiltinBlocks()[block.attributes.blockId];
            if (builtin && builtin.blockXml && block.builtinField && block.builtinField.length == 2) {
                // Likley a built in block with a mutatation, check the fields.
                const field = block.builtinField[0];
                const value = block.builtinField[1];
                const regExp = new RegExp(`<field name="${field}">(.*)<\/field>`, 'i');
                builtin.blockXml = builtin.blockXml.replace(regExp, () => {
                    return `<field name="${field}">${value}<\/field>`;
                });
            }
            return builtin ? this.getBlockXml(builtin, ignoregap) : undefined;
        }
        if (!block.blockXml) {
            let fn = pxtblockly.blockSymbol(block.attributes.blockId);
            if (fn) {
                if (!shouldShowBlock(fn)) return undefined;
                let comp = pxt.blocks.compileInfo(fn);

                // Create the block XML from block definition.
                if (!blockXml) {
                    blockXml = pxtblockly.createToolboxBlock(this.blockInfo, fn, comp, shadow);

                    if (fn.attributes.optionalVariableArgs && fn.attributes.toolboxVariableArgs) {
                        const handlerArgs = comp.handlerArgs;
                        const mutationValues = fn.attributes.toolboxVariableArgs.split(";")
                            .map(v => parseInt(v))
                            .filter(v => v <= handlerArgs.length && v >= 0);

                        mutationValues.forEach(v => {
                            const mutation = document.createElement("mutation");
                            mutation.setAttribute("numargs", v.toString());
                            for (let i = 0; i < v; i++) {
                                mutation.setAttribute("arg" + i, handlerArgs[i].name)
                            }
                            blockXml.appendChild(mutation);
                        });
                    } else if (fn.attributes.mutateDefaults) {
                        const mutationValues = fn.attributes.mutateDefaults.split(";");
                        const mutatedBlocks: Element[] = [];
                        mutationValues.forEach(mutation => {
                            const mutatedBlock = blockXml.cloneNode(true) as HTMLElement;
                            pxtblockly.mutateToolboxBlock(mutatedBlock, fn.attributes.mutate, mutation);
                            mutatedBlocks.push(mutatedBlock);
                        });
                        return mutatedBlocks;
                    } else if (fn.attributes.blockSetVariable != undefined && fn.retType && !shadow) {
                        // if requested, wrap block into a "set variable block"
                        const rawName = fn.attributes.blockSetVariable;

                        let varName: string;

                        // By default if the API author does not put any value for blockSetVariable
                        // then our comment parser will fill in the string "true". This gets caught
                        // by isReservedWord() so no need to do a separate check.
                        if (!rawName || pxt.blocks.isReservedWord(rawName)) {
                            varName = Util.htmlEscape(fn.retType.toLowerCase());
                        }
                        else {
                            varName = Util.htmlEscape(rawName);
                        }
                        // since we are creating variable, generate a new name that does not
                        // clash with existing variable names
                        let varNameUnique = varName;
                        let index = 2;
                        while (variableIsAssigned(varNameUnique, this.editor)) {
                            varNameUnique = varName + index++;
                        }
                        varName = varNameUnique;

                        const setblock = Blockly.utils.xml.textToDom(`
                            <block type="variables_set" gap="${Util.htmlEscape((fn.attributes.blockGap || 8) + "")}">
                            <field name="VAR" variabletype="">${varName}</field>
                            </block>`);
                        {
                            let value = document.createElement('value');
                            value.setAttribute('name', 'VALUE');
                            value.appendChild(blockXml);
                            value.appendChild(pxtblockly.mkFieldBlock("math_number", "NUM", "0", true));
                            setblock.appendChild(value);
                        }
                        blockXml = setblock;
                    } else if (fn.attributes.duplicateWithToolboxParent) {
                        const blockWithParentFn = { ...fn, attributes: { ...fn.attributes, toolboxParent: fn.attributes.duplicateWithToolboxParent, toolboxParentArgument: fn.attributes.duplicateWithToolboxParentArgument } };
                        const duplicatedBlock = pxtblockly.createToolboxBlock(this.blockInfo, blockWithParentFn, comp);
                        return [duplicatedBlock, blockXml];
                    }
                }
            } else {
                pxt.log("Couldn't find block for: " + block.attributes.blockId);
                pxt.log(block);
            }
        } else if (!blockXml) {
            blockXml = Blockly.utils.xml.textToDom(block.blockXml);
        }
        if (blockXml) {
            if (ignoregap) {
                blockXml.setAttribute("gap", `${pxt.appTarget.appTheme
                    && pxt.appTarget.appTheme.defaultBlockGap && pxt.appTarget.appTheme.defaultBlockGap.toString() || 8}`);
            }
            pxt.Util.toArray(blockXml.querySelectorAll('shadow'))
                .filter(shadow => !shadow.innerHTML)
                .forEach((shadow, i) => {
                    let type = shadow.getAttribute('type');
                    if (type === block.type || type === block.attributes.blockId) return;
                    const builtin = snippets.allBuiltinBlocks()[type];
                    const info = this.blockInfo.blocksById[type];

                    const shadowType = info?.attributes?.builtinBlockId || type;
                    let b = this.getBlockXml(builtin || info || { name: type, type: type, attributes: { blockId: type } }, ignoregap, true);
                    // Note: we're setting one innerHTML to another
                    if (b && b.length > 0 && b[0] && b[0].getAttribute("type") === shadowType) {
                        // eslint-disable-next-line @microsoft/sdl/no-inner-html
                        shadow.innerHTML = b[0].innerHTML;
                        shadow.setAttribute("type", shadowType);
                    }
                })
        }
        return [blockXml];
        function shouldShowBlock(fn: pxtc.SymbolInfo) {
            if (fn.attributes.debug && !pxt.options.debug) return false;
            if (!shadow && fn.attributes.blockHidden) return false;
            if (fn.attributes.deprecated && !that.parent.isTutorial()) return false;
            let ns = (fn.attributes.blockNamespace || fn.namespace).split('.')[0];
            return that.shouldShowBlock(fn.attributes.blockId, ns, shadow);
        }

        function variableIsAssigned(name: string, editor: Blockly.WorkspaceSvg) {
            const varModel = editor.getVariableMap().getVariable(name);
            const varUses = varModel && Blockly.Variables.getVariableUsesById(editor, varModel.getId());
            return varUses && varUses.some(b => b.type == "variables_set" || b.type == "variables_change");
        }
    }

    private getButtonXml(button: toolbox.ButtonDefinition): Element[] {
        this.editor.registerButtonCallback(button.attributes.blockId, (btn) => {
            button.callback();
        })
        return [pxtblockly.createFlyoutButton(button.attributes.blockId, button.attributes.label)];
    }

    updateBreakpoints() {
        if (!this.editor) return; // not loaded yet

        const debugging = !!this.parent.state.debugging;
        const blocks = this.editor.getAllBlocks(false);
        blocks.forEach(block => {
            if (block.previousConnection) {
                this.enableBreakpoint(block, debugging);
            }
        });

        this.editor.setIsReadOnly(debugging || pxt.shell.isReadOnly());
    }

    protected enableBreakpoint(block: Blockly.Block, enabled: boolean) {
        const existing = block.getIcon(pxtblockly.BreakpointIcon.type);
        if (enabled) {
            if (existing) return;
            block.addIcon(new pxtblockly.BreakpointIcon(block, this.onBreakpointClick));
        }
        else if (existing) {
            block.removeIcon(pxtblockly.BreakpointIcon.type);
        }
    }

    protected onBreakpointClick = (block: Blockly.Block, enabled: boolean) => {
        if (enabled) {
            this.addBreakpointFromEvent(block.id);
        }
        else {
            this.removeBreakpointFromEvent(block.id)
        }
    }

    private backpackAvailable(kind: pxt.auth.BackpackKind = "code"): boolean {
        const header = this.parent.state.header;
        return backpack.isBackpackEnabled() && !!header && !header.temporary
            && (kind !== "asset" || backpack.isBackpackAssetsEnabled())
            && (kind === "asset" || !header.tutorial && !this.parent.isTutorial())
            && !pxt.shell.isReadOnly() && !pxt.appTarget.appTheme.lockedEditor
            && this.isVisible && this.parent.isBlocksActive() && !!this.blockInfo
            && !this.loadingXml && !this.delayLoadXml && !!document.getElementById(projectToolTabId("backpack"));
    }

    private async saveBlockToBackpackAsync(block: Blockly.BlockSvg): Promise<void> {
        const kind = pxtblockly.getBackpackCaptureKind(block);
        if (this.choosingBackpackAsset || !this.backpackAvailable(kind)) return;
        const headerId = this.parent.state.header.id;
        const signedIn = auth.loggedIn();
        const userId = auth.userProfile()?.id;
        const targetId = pxt.appTarget.id;
        const isCurrentCapture = (): boolean => pxt.appTarget.id === targetId && auth.loggedIn() === signedIn
            && (!signedIn || auth.userProfile()?.id === userId);
        let item: pxt.auth.BackpackItem;
        try {
            let capture: { code: string; blockText: string; name?: string };
            if (kind === "asset" && !pxtblockly.getBackpackAssetField(block)) {
                const fields = pxtblockly.getBackpackAssetFields(block);
                let field = fields[0];
                if (fields.length > 1) {
                    const symbol = this.blockInfo.blocksById[block.type];
                    const parameters = symbol && pxt.blocks.compileInfo(symbol).definitionNameToParam;
                    const choices: BackpackAssetChoice[] = fields.map(field => {
                        const parameter = parameters?.[field.name];
                        let asset: pxt.Asset;
                        if (field instanceof pxtblockly.FieldAssetEditor) {
                            asset = field.getAsset();
                        } else if (field instanceof pxtblockly.FieldTileset) {
                            const saved = field.saveState(true);
                            const project = pxt.react.getTilemapProject();
                            asset = typeof saved === "string"
                                ? project.lookupAsset(pxt.AssetType.Tile, saved) || pxt.lookupProjectAssetByTSReference(saved, project)
                                : project.lookupAsset(pxt.AssetType.Tile, saved.assetId);
                        }
                        const preview = asset && assetToGalleryItem(pxt.cloneAsset(asset, true));
                        return {
                            fieldName: field.name,
                            label: (parameter?.labelLocalizationKey && pxtc.getBlockTranslationsCacheKey(parameter.labelLocalizationKey))
                                || parameter?.label || parameter?.actualName || field.name,
                            name: asset?.meta?.displayName,
                            previewURI: preview?.previewURI
                        };
                    });
                    this.choosingBackpackAsset = true;
                    let selected: string;
                    try {
                        selected = await chooseBackpackAssetAsync(choices);
                    } finally {
                        this.choosingBackpackAsset = false;
                    }
                    if (!selected) return;
                    if (!isCurrentCapture() || this.parent.state.header?.id !== headerId
                        || block.isDisposed() || block.workspace !== this.editor || !this.backpackAvailable(kind)) return;
                    field = fields.find(candidate => candidate.name === selected);
                    if (!field) throw new Error("The selected Backpack asset field is unavailable.");
                }
                capture = pxtblockly.captureBackpackAsset(field, this.blockInfo);
            } else {
                capture = pxtblockly.captureBackpackBlock(block);
            }
            const { code, blockText } = capture;
            const requirements = getBackpackRequirements(code, this.blockInfo, pkg.mainPkg);
            item = {
                id: pxt.U.guidGen(), name: (capture.name || pxtblockly.getBlockText(block)).replace(/\s+/g, " ").trim().slice(0, 100) || lf("Snippet"),
                kind,
                versions: { target: pxt.appTarget.versions.target, pxt: pxt.appTarget.versions.pxt },
                code, blockText, ...requirements, createdAt: Date.now(),
                ...(kind === "code" ? await backpackPreviewAsync(block) : {})
            };
            if (!isCurrentCapture()) return;
            backpack.validateBackpackItem(item);
        } catch (error) {
            if (!isCurrentCapture()) return;
            await core.confirmAsync({ header: lf("Cannot save this snippet"),
                body: backpackUserErrorMessage(error, lf("This block could not be saved to your backpack.")),
                hideCancel: true, agreeLbl: lf("OK") });
            return;
        }
        // Retain the captured item/ID for an explicit retry after a failed local save or upload.
        while (isCurrentCapture()) {
            try {
                await backpack.saveBackpackItemAsync(item);
                if (!isCurrentCapture()) return;
                core.infoNotification(lf("Added {0} to Backpack.", item.name));
                if (this.parent.state.header?.id === headerId) backpack.requestBackpackOpen(headerId, false, item.kind);
                return;
            } catch (error) {
                if (!isCurrentCapture()) return;
                const retry = await core.confirmAsync({ header: lf("Backpack was not saved"),
                    body: backpackUserErrorMessage(error, lf("Could not save your backpack. Please try again.")),
                    agreeLbl: lf("Retry") });
                if (!retry) return;
            }
        }
    }

    private async importFromBackpackAsync(item: pxt.auth.BackpackItem, position?: backpack.BackpackImportPosition): Promise<boolean> {
        if (!this.backpackAvailable(item.kind)) throw new BackpackUserError(lf("Open an editable Blocks project to add this snippet."));
        const host = this.createSnippetHost();
        return addBackpackToProjectAsync(item, { ...host, isCurrent: () => host.isCurrent()
            && backpack.isBackpackEnabled() && (item.kind !== "asset" || backpack.isBackpackAssetsEnabled())
            && (item.kind === "asset" || !this.parent.state.header?.tutorial && !this.parent.isTutorial()) }, position);
    }

    private createSnippetHost(): BackpackProjectHost {
        const headerId = this.parent.state.header.id;
        const signedIn = auth.loggedIn();
        const userId = auth.userProfile()?.id;
        const targetId = pxt.appTarget.id;
        return {
            headerId,
            // Loading the same project is expected while adding extensions; changing accounts or projects is not.
            isCurrent: () => auth.loggedIn() === signedIn && (!signedIn || auth.userProfile()?.id === userId)
                && pxt.appTarget.id === targetId && this.parent.state.header?.id === headerId
                && this.parent.isBlocksActive() && !pxt.shell.isReadOnly(),
            getWorkspace: () => this.editor,
            getBlocksInfo: () => this.blockInfo,
            saveAsync: () => this.parent.saveProjectAsync(),
            reloadAsync: async () => {
                await this.parent.reloadHeaderAsync();
                this.domUpdate();
                if (this.loadingXmlPromise) await this.loadingXmlPromise;
            }
        };
    }

    protected pasteCallback = (workspace: Blockly.Workspace, ev: Event) => {
        const data = getCopyData();
        if (!data?.data || !this.editor || !this.canPasteData(data)) return false;

        // Prevent a clipboard API paste event which can result in a file load
        // or confusing error about unsupported file types.
        ev.preventDefault();

        void this.pasteAsync(data, ev.type === "pointerdown" ? ev as PointerEvent : undefined);
        return true;
    }

    protected async pasteAsync(data: CopyDataEntry, ev?: PointerEvent): Promise<void> {
        if (this.pasteInProgress || !this.editor || this.editor.isReadOnly() || !this.canPasteData(data)
            || this.loadingXml || this.delayLoadXml) return;
        const copyData = data.data;
        const host = this.createSnippetHost();
        const isCurrent = (): boolean => host.isCurrent() && this.canPasteData(data)
            && !!this.editor && !this.editor.isReadOnly();
        const pointer = ev && { x: ev.clientX, y: ev.clientY };

        clearPasteHints(this.editor);

        const doPaste = () => {
            // Adding extensions can recreate the workspace. Resolve it only after reload.
            const copyWorkspace = this.editor;
            return !!pxtblockly.pasteClipboardData(copyData, copyWorkspace, {
                originalPosition: copyWorkspace.id === data.workspaceId ? data.coord : undefined,
                screenPosition: pointer
            });
        };

        this.pasteInProgress = true;
        try {
            if (!isCurrent()) return;
            if (data.version !== 1) {
                await core.confirmAsync({
                    header: lf("Paste Error"),
                    body: lf("The code you are pasting comes from an incompatible version of the editor."),
                    hideCancel: true
                });
                return;
            }

            if (data.targetVersion !== pxt.appTarget.versions.target) {
                const result = await core.confirmAsync({
                    header: lf("Paste Warning"),
                    body: lf("The code you're trying to paste is from a different version of Microsoft MakeCode. Pasting it may cause issues with your current project. Are you sure you want to continue?"),
                    agreeLbl: lf("Paste Anyway"),
                    agreeClass: "red"
                });
                if (result !== 1 || !isCurrent()) return;
            }

            if (copyData.paster === Blockly.clipboard.BlockPaster.TYPE) {
                const types = getBlockSnippetTypes([(copyData as Blockly.clipboard.BlockCopyData).blockState]);
                if (!await ensureBlockSnippetAsync(data.requirements, types, { ...host, isCurrent })) return;
            }
            if (!isCurrent()) return;
            doPaste();
        } catch (error) {
            if (!isCurrent()) return;
            await core.confirmAsync({
                header: lf("Paste Error"),
                body: backpackUserErrorMessage(error, lf("The blocks could not be pasted. Please try again.")),
                hideCancel: true, agreeLbl: lf("OK")
            }).catch(pxt.reportException);
        } finally {
            this.pasteInProgress = false;
        }
    }

    protected copyPrecondition = (scope: Blockly.ContextMenuRegistry.Scope) => {
        const workspace = scope.block?.workspace || scope.comment?.workspace;

        if (!workspace || workspace !== this.editor) {
            return "hidden";
        }

        return "enabled";
    }

    protected pastePrecondition = (scope: Blockly.ContextMenuRegistry.Scope) => {
        if (
            (scope.workspace && scope.workspace !== this.editor) ||
            (scope.block && scope.block.workspace !== this.editor)
        )
            return "hidden";


        const data = getCopyData();

        if (!data || !this.canPasteData(data)) {
            return "disabled";
        }

        return "enabled";
    }

    protected canPasteData(data: CopyDataEntry): boolean {
        const header = pkg.mainEditorPkg().header;

        if (!header) {
            return false;
        }
        else if (data.headerId === header.id) {
            return true;
        }
        else if (header.tutorial && !header.tutorialCompleted) {
            return false;
        }

        return true;
    }
}

function forEachImageField(workspace: Blockly.Workspace, cb: (asset: pxtblockly.FieldAssetEditor<any, any>) => void) {
    const blocks = workspace.getAllBlocks(false);

    for (const block of blocks) {
        for (const input of block.inputList) {
            for (const field of input.fieldRow) {
                // No need to check for tilemap editor because those are never temporary
                if (field instanceof pxtblockly.FieldSpriteEditor || field instanceof pxtblockly.FieldAnimationEditor) {
                    cb(field)
                }
            }
        }
    }
}

function disposeOfTemporaryAssets(workspace: Blockly.Workspace) {
    forEachImageField(workspace, field => field.disposeOfTemporaryAsset());
}

function clearTemporaryAssetBlockData(workspace: Blockly.Workspace) {
    forEachImageField(workspace, field => field.clearTemporaryAssetData());
}

async function setHighlightWarningAsync(block: Blockly.BlockSvg, enabled: boolean) {
    (block.pathObject as PathObject).setHasError(enabled);
    block.setHighlighted(enabled);
    if (enabled) {
        await Blockly.renderManagement.finishQueuedRenders();
    }
}

function isBreakpointSet(block: Blockly.BlockSvg) {
    const existing = block.getIcon(pxtblockly.BreakpointIcon.type) as pxtblockly.BreakpointIcon;
    return !!existing?.isEnabled();
}

function shouldEventHideFlyout(ev: Blockly.Events.Abstract) {
    if (
        ev.type === Blockly.Events.VAR_CREATE ||
        ev.type === Blockly.Events.TOOLBOX_ITEM_SELECT ||
        ev.type === Blockly.Events.BLOCK_DRAG ||
        // Selected events are fired late when using 'T' to open the toolbox during a keyboard-driven block move.
        ev.type === Blockly.Events.SELECTED ||
        ev.type === Blockly.Events.BLOCK_MOVE ||
        // Prevent melody editor -> category click closing newly opened flyout.
        ev.type === pxtblockly.FIELD_EDITOR_OPEN_EVENT_TYPE ||
        (ev.type === Blockly.Events.BLOCK_CHANGE && (ev as Blockly.Events.BlockChange).element === "field")
    ) {
        return false;
    }

    return true;
}

function resolveLocalizedMarkdown(url: string) {
    const editorPackage = pkg.getEditorPkg(pkg.mainPkg);

    const splitPath = url.split("/");
    const fileName = splitPath.pop();
    const dirName = splitPath.join("/");

    const [initialLang, baseLang, initialLangLowerCase] = pxt.Util.normalizeLanguageCode(pxt.Util.userLanguage());
    const priorityOrder = [initialLang, initialLangLowerCase, baseLang].filter((lang) => typeof lang === "string")
    const pathsToTest = [
        ...priorityOrder.map(lang =>`${dirName}/_locales/${lang}/${fileName}`),
        url
    ]

    for (const path of pathsToTest) {
        const file = editorPackage.lookupFile(path);
        const content = file?.content?.trim();

        if (content) {
            return content;
        }
    }

    return undefined;
}

// Toast id constants match Blockly's internal hints.ts so the same toast slots
// are reused — paste dismissing the toast via clearPasteHints works either way.
const COPIED_HINT_ID = "copiedHint";
const CUT_HINT_ID = "cutHint";

function showCopiedHint(workspace: Blockly.WorkspaceSvg) {
    showPasteAvailableHint(workspace, Blockly.Msg["KEYBOARD_NAV_COPIED_HINT"], COPIED_HINT_ID);
}

function showCutHint(workspace: Blockly.WorkspaceSvg) {
    showPasteAvailableHint(workspace, Blockly.Msg["KEYBOARD_NAV_CUT_HINT"], CUT_HINT_ID);
}

function showPasteAvailableHint(workspace: Blockly.WorkspaceSvg, template: string, id: string) {
    if (!template) return;
    const pasteKey = getShortcutKeysShort(Blockly.ShortcutItems.names.PASTE);
    if (!pasteKey) return;
    Blockly.Toast.show(workspace, {
        message: template.replace("%1", pasteKey),
        duration: 7,
        id,
    });
}

function clearPasteHints(workspace: Blockly.WorkspaceSvg) {
    Blockly.Toast.hide(workspace, COPIED_HINT_ID);
    Blockly.Toast.hide(workspace, CUT_HINT_ID);
}

// adapted from Blockly/core/shortcut_items.ts
function copy(workspace: Blockly.WorkspaceSvg, e: Event, _shortcut: Blockly.ShortcutRegistry.KeyboardShortcut,
    scope: Blockly.ContextMenuRegistry.Scope, blockInfo: pxtc.BlocksInfo): boolean {
    // Prevent the default copy behavior, which may beep or otherwise indicate
    // an error due to the lack of a selection.
    e.preventDefault();
    const focused = scope.focusedNode;
    if (!focused || !Blockly.isCopyable(focused)) return false;

    // Don't hideChaff when copying from the flyout, so the flyout stays open.
    if (!focused.workspace.isFlyout) {
        workspace.hideChaff();
    }

    const copyData = focused instanceof Blockly.BlockSvg ? pxtblockly.copyBlock(focused) : focused.toCopyData();
    const copyWorkspace =
        focused.workspace instanceof Blockly.WorkspaceSvg
            ? focused.workspace
            : workspace;
    const copyCoords = Blockly.isDraggable(focused)
        ? focused.getRelativeToSurfaceXY()
        : null;

    const copied = !!copyData && saveCopyData(
        copyData,
        copyCoords,
        copyWorkspace,
        pkg.mainEditorPkg().header.id,
        blockInfo
    );
    if (copied && e instanceof KeyboardEvent) {
        showCopiedHint(workspace);
    }

    return copied;
}

// adapted from Blockly/core/shortcut_items.ts
function cut(workspace: Blockly.WorkspaceSvg, e: Event, _shortcut: Blockly.ShortcutRegistry.KeyboardShortcut,
    scope: Blockly.ContextMenuRegistry.Scope, blockInfo: pxtc.BlocksInfo): boolean {
    const focused = scope.focusedNode;
    let copied = false;

    if (focused instanceof Blockly.BlockSvg) {
        e.preventDefault();
        const copyData = pxtblockly.copyBlock(focused);
        if (!saveCopyData(
            copyData,
            focused.getRelativeToSurfaceXY(),
            workspace,
            pkg.mainEditorPkg().header.id,
            blockInfo
        )) return false;
        if (!shouldDuplicateOnDrag(focused)) {
            focused.checkAndDelete();
        }
        e.preventDefault();
        copied = true;
    } else if (
        Blockly.isDeletable(focused) &&
        focused.isDeletable() &&
        Blockly.isCopyable(focused)
    ) {
        e.preventDefault();
        const copyData = focused.toCopyData();
        const copyCoords = Blockly.isDraggable(focused)
            ? focused.getRelativeToSurfaceXY()
            : null;
        if (!saveCopyData(
            copyData,
            copyCoords,
            workspace,
            pkg.mainEditorPkg().header.id,
            blockInfo
        )) return false;
        focused.dispose();
        workspace.getAudioManager().play("delete");
        e.preventDefault();
        copied = true;
    }

    if (copied && e instanceof KeyboardEvent) {
        showCutHint(workspace);
    }
    return copied;
}

function saveCopyData(
    data: Blockly.ICopyData,
    coord: Blockly.utils.Coordinate,
    workspace: Blockly.Workspace,
    headerId: string,
    blockInfo: pxtc.BlocksInfo
): boolean {
    if (!data) return false;
    try {
        const entry: CopyDataEntry = {
            version: 1,
            data,
            coord,
            workspaceId: workspace.id,
            targetVersion: pxt.appTarget.versions.target,
            headerId
        };
        if (data.paster === Blockly.clipboard.BlockPaster.TYPE) {
            if (!blockInfo) throw new BackpackUserError(lf("The blocks are still loading. Please try copying again."));
            entry.requirements = getBlockSnippetRequirements([(data as Blockly.clipboard.BlockCopyData).blockState], blockInfo, pkg.mainPkg);
        }
        pxt.storage.setLocal(copyDataKey(), JSON.stringify(entry));
        return true;
    } catch (error) {
        // A failed metadata capture or storage write must never delete cut blocks.
        void core.confirmAsync({
            header: lf("Copy Error"),
            body: backpackUserErrorMessage(error, lf("The blocks could not be copied. Please try again.")),
            hideCancel: true, agreeLbl: lf("OK")
        }).catch(pxt.reportException);
        return false;
    }
}

function getCopyData(): CopyDataEntry | undefined {
    const data = pxt.storage.getLocal(copyDataKey());

    if (data) {
        return pxt.U.jsonTryParse(data);
    }
    return undefined;
}

function copyDataKey() {
    return "copyData";
}

function maybeCloneBlockForMove(workspace: Blockly.WorkspaceSvg) {
    const block = Blockly.getFocusManager().getFocusedNode();
    if (!(block instanceof Blockly.BlockSvg)) return;
    if (block && shouldDuplicateOnDrag(block)) {
        // Open a group and deliberately leave it open: the keyboard mover's
        // dragger adopts an already-open group (Dragger.onDragStart) so the
        // clone and the subsequent move become a single undo step, and the
        // dragger closes the group when the move ends.
        Blockly.Events.setGroup(true);
        cloneDuplicateOnDragBlock(workspace, block);
    }
}

function cloneDuplicateOnDragBlock(workspace: Blockly.WorkspaceSvg, block: Blockly.BlockSvg): Blockly.BlockSvg {
    const state = Blockly.serialization.blocks.save(block, { saveIds: false });
    const clone = Blockly.serialization.blocks.append(state, workspace, { recordUndo: true }) as Blockly.BlockSvg;

    const position = block.getRelativeToSurfaceXY();
    const snapRadius = Blockly.config.snapRadius;

    clone.moveBy(
        position.x + snapRadius,
        position.y + snapRadius,
    );

    Blockly.getFocusManager().focusNode(clone);
    return clone;
}

function getBlockConfigXml(block: toolbox.BlockDefinition, blockConfig: pxt.tutorial.TutorialBlockConfig): Element | undefined {
    const entry = blockConfig.blocks.find(entry => entry.blockId === block.attributes.blockId);
    if (entry) {
        const xml = Blockly.utils.xml.textToDom(entry.xml);
        xml.setAttribute("gap", `${pxt.appTarget.appTheme
            && pxt.appTarget.appTheme.defaultBlockGap && pxt.appTarget.appTheme.defaultBlockGap.toString() || 8}`);
        return xml;
    }
    return undefined;
}

function isShownByBlockConfig(block: Element, overrides: Element[]) {
    const childType = block?.getAttribute("data-toolboxParentChild");
    if (!childType) return false;

    const inputName = block.getAttribute("data-toolboxParentInput");
    const selector = `[type="${block.getAttribute("type")}"] > value[name="${inputName}"] > [type="${childType}"]`;
    return overrides.some(override => Array.from(override.querySelectorAll(selector)).some(child =>
        // Decompiled configs keep the default shadow next to the real block, so only count the shadow when it's alone
        child.localName === "block" || !Array.from(child.parentElement.children).some(sibling => sibling.localName === "block")
    ));
}
