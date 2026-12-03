/// <reference path="../../built/pxtlib.d.ts" />

import * as React from "react";
import * as ReactDOM from "react-dom";
import * as data from "./data";
import * as sui from "./sui";
import * as core from "./core";
import * as auth from "./auth";
import * as codecard from "./codecard"
import * as carousel from "./carousel";
import * as compiler from "./compiler";
import { showAboutDialogAsync } from "./dialogs";
import { fireClickOnEnter } from "./util";
import { sendUpdateFeedbackTheme } from "../../react-common/components/controls/Feedback/FeedbackEventListener";
import { ThemeManager } from "../../react-common/components/theming/themeManager";
import { ShareLinkDialog } from "../../react-common/components/share/ShareLinkDialog";
import { EditorToggle } from "../../react-common/components/controls/EditorToggle";
import { Button } from "../../react-common/components/controls/Button";
import { Input } from "../../react-common/components/controls/Input";
import { Link } from "../../react-common/components/controls/Link";

import IProjectView = pxt.editor.IProjectView;
import ISettingsProps = pxt.editor.ISettingsProps;
import UserInfo = pxt.editor.UserInfo;
import { Dropdown, DropdownItem } from "../../react-common/components/controls/Dropdown";
import { MenuDropdown, MenuItem } from "../../react-common/components/controls/MenuDropdown";
import {
    filterHomeSearchCards,
    getAvailableHomeSearchFilters,
    getHomeSearchFilterOptionCounts,
    hasActiveHomeSearchFilters,
    HomeSearchFilterDefinition,
    HomeSearchFilterOptionCounts,
    HomeSearchFilterSelection,
} from "./homeSearchFilters";


// This Component overrides shouldComponentUpdate, be sure to update that if the state is updated
interface ProjectsState {
    visible?: boolean;
    selectedCategory?: string;
    selectedIndex?: number;
    searchMode?: boolean;
    searchQuery?: string;
    searchCandidates?: SearchCard[];
    searchResults?: SearchCard[];
    searchFilters?: HomeSearchFilterSelection;
}

const SEARCH_CATEGORY = "__search__";
type SearchCard = pxt.CodeCard & { projectHeader?: pxt.workspace.Header };
interface SearchEntry {
    id: string;
    name: string;
    description?: string;
    tags?: string;
    searchTerms?: string;
}
interface SearchGallerySource {
    path: string;
    result?: pxt.gallery.Gallery[] | Error;
}
interface SearchEntrySources {
    language: string;
    galleries: SearchGallerySource[];
    headers: pxt.workspace.Header[];
}
interface SearchEntries {
    cards: SearchCard[];
    entries: SearchEntry[];
    cardMap: pxt.Map<SearchCard>;
}

const EMPTY_SEARCH_CARDS: SearchCard[] = [];
const EMPTY_SEARCH_FILTERS: HomeSearchFilterSelection = {};
const EMPTY_SEARCH_FILTER_COUNTS: HomeSearchFilterOptionCounts = {};
const EMPTY_PROJECT_HEADERS: pxt.workspace.Header[] = [];

function haveSameSearchEntrySources(left: SearchEntrySources, right: SearchEntrySources): boolean {
    return left.language === right.language
        && left.headers === right.headers
        && left.galleries.length === right.galleries.length
        && left.galleries.every((source, index) =>
            source.path === right.galleries[index].path
            && source.result === right.galleries[index].result);
}

function focusCard(card?: HTMLElement) {
    if (card) card.focus();
}

function shouldRestoreFocusAfterClose(e: React.MouseEvent<HTMLElement>) {
    return e.detail === 0;
}

function getPreviousSiblingCard(element: HTMLElement): HTMLElement | undefined {
    const detailView = element.closest(".detailview");
    const sourceCard = detailView?.previousElementSibling;
    return sourceCard instanceof HTMLElement ? sourceCard : undefined;
}

function getProjectDescriptionFromConfig(configText: string): string {
    const config = pxt.Util.jsonTryParse(configText) as pxt.PackageConfig;
    const description = config?.description?.trim();
    return description || undefined;
}

export class Projects extends auth.Component<ISettingsProps, ProjectsState> {
    protected searchRequestId = 0;
    protected searchButton: HTMLElement;
    protected restoreSearchButtonFocusAfterClose = false;
    private searchEntriesCache: { sources: SearchEntrySources; result: SearchEntries; };
    private availableSearchFiltersCache: {
        cards: SearchCard[];
        language: string;
        result: HomeSearchFilterDefinition[];
    };
    private searchFilterOptionCountsCache: {
        cards: SearchCard[];
        filters: HomeSearchFilterSelection;
        result: HomeSearchFilterOptionCounts;
    };

    constructor(props: ISettingsProps) {
        super(props)
        this.state = {
            visible: false
        }

        this.showLanguagePicker = this.showLanguagePicker.bind(this);
        this.showAboutDialog = this.showAboutDialog.bind(this);
        this.chgHeader = this.chgHeader.bind(this);
        this.chgGallery = this.chgGallery.bind(this);
        this.importProject = this.importProject.bind(this);
        this.showScriptManager = this.showScriptManager.bind(this);
        this.setSelected = this.setSelected.bind(this);
        this.openSearch = this.openSearch.bind(this);
        this.closeSearch = this.closeSearch.bind(this);
        this.handleCloseSearchButtonKeydown = this.handleCloseSearchButtonKeydown.bind(this);
        this.handleSearchButtonRef = this.handleSearchButtonRef.bind(this);
        this.closeSearchDetail = this.closeSearchDetail.bind(this);
        this.handleSearchCardClick = this.handleSearchCardClick.bind(this);
        this.handleSearchDetailClick = this.handleSearchDetailClick.bind(this);
    }

    shouldComponentUpdate(nextProps: ISettingsProps, nextState: ProjectsState, nextContext: any): boolean {
        return this.state.visible != nextState.visible
            || this.state.selectedCategory != nextState.selectedCategory
            || this.state.selectedIndex != nextState.selectedIndex
            || this.state.searchMode != nextState.searchMode
            || this.state.searchQuery != nextState.searchQuery
            || this.state.searchCandidates != nextState.searchCandidates
            || this.state.searchResults != nextState.searchResults
            || this.state.searchFilters != nextState.searchFilters;
    }

    setSelected(category: string, index?: number) {
        if (index == undefined || this.state.selectedCategory == category && this.state.selectedIndex == index) {
            this.setState({ selectedCategory: undefined, selectedIndex: undefined });
        } else {
            this.setState({ selectedCategory: category, selectedIndex: index });
        }
    }

    componentDidUpdate(prevProps: ISettingsProps, prevState: ProjectsState) {
        if (this.state.selectedCategory !== prevState.selectedCategory) {
            this.ensureSelectedItemVisible();
        }
    }

    ensureSelectedItemVisible() {
        let activeCarousel = this.refs['activeCarousel'];
        if (activeCarousel) {
            let domNode = (activeCarousel as ProjectsCarousel).getCarouselDOM() as Element;
            this.scrollElementIntoViewIfNeeded(domNode);
        }
    }

    private getHomeGalleries(): pxt.Map<string | pxt.GalleryProps> {
        const targetConfig = this.getData("target-config:") as pxt.TargetConfig;
        const lang = pxt.Util.userLanguage();
        let galleries: pxt.Map<string | pxt.GalleryProps> = {};
        if (targetConfig && targetConfig.localizedGalleries && targetConfig.localizedGalleries[lang])
            pxt.Util.jsonCopyFrom(galleries, targetConfig.localizedGalleries[lang]);
        if (targetConfig && targetConfig.galleries)
            pxt.Util.jsonCopyFrom(galleries, targetConfig.galleries);
        return galleries;
    }

    private getSearchGalleries(): pxt.Map<string | pxt.GalleryProps> {
        const targetConfig = this.getData("target-config:") as pxt.TargetConfig;
        const galleries = this.getHomeGalleries();
        if (targetConfig?.searchGalleries)
            pxt.Util.jsonCopyFrom(galleries, targetConfig.searchGalleries);
        return galleries;
    }

    private getSearchEntrySources(): SearchEntrySources {
        const galleries = this.getSearchGalleries();
        const gallerySources: SearchGallerySource[] = [];

        Object.keys(galleries).forEach(galleryName => {
            const galProps = galleries[galleryName] as pxt.GalleryProps | string;
            const path = typeof galProps === "string" ? galProps : galProps.url;
            if (!path) return;

            gallerySources.push({
                path,
                result: this.getData(`gallery:${encodeURIComponent(path)}`) as pxt.gallery.Gallery[] | Error
            });
        });

        return {
            language: pxt.Util.userLanguage(),
            galleries: gallerySources,
            headers: (this.getData("headers:") as pxt.workspace.Header[]) || EMPTY_PROJECT_HEADERS,
        };
    }

    private collectGallerySearchEntries(sources: SearchGallerySource[]): SearchEntries {
        const cards: SearchCard[] = [];
        const entries: SearchEntry[] = [];
        const cardMap: pxt.Map<SearchCard> = {};
        const seen = new Set<string>();
        const localizedTerms = (terms?: string[]) => Array.isArray(terms) ? terms.map(term => {
            const translated = pxt.Util.rlf(term);
            return translated === term ? term : `${term} ${translated}`;
        }).join(" ") : "";

        sources.forEach(source => {
            const res = source.result;
            if (!res || res instanceof Error) return;

            res.forEach(gal => gal.cards?.forEach(card => {
                if (card.hideFromSearch) return;

                const key = (card.url || card.name || "") + (card.cardType || "");
                if (seen.has(key)) return;
                seen.add(key);
                cards.push(card);
                cardMap[key] = card;
                entries.push({
                    id: key,
                    name: card.name || "",
                    description: card.description || "",
                    tags: localizedTerms(card.tags),
                    searchTerms: localizedTerms(card.searchTerms)
                });
            }));
        });

        return { cards, entries, cardMap };
    }

    private getLocalProjectHeaders(headers: pxt.workspace.Header[]): pxt.workspace.Header[] {
        return headers.filter(h => !pxt.tutorial.shouldFilterProject(h.tutorial?.metadata));
    }

    private projectHeaderToSearchCard(header: pxt.workspace.Header): SearchCard {
        const tutorialStep =
            header.tutorial ? header.tutorial.tutorialStep
                : header.tutorialCompleted ? header.tutorialCompleted.steps - 1
                    : undefined;
        const tutorialLength =
            header.tutorial ? header.tutorial.tutorialStepInfo.length
                : header.tutorialCompleted ? header.tutorialCompleted.steps
                    : undefined;
        const ghid = pxt.github.parseRepoId(header.githubId);

        return {
            projectHeader: header,
            cardType: "file",
            editor: header.editor === pxt.BLOCKS_PROJECT_NAME ? "blocks"
                : header.editor === pxt.PYTHON_PROJECT_NAME ? "py"
                    : header.editor === pxt.JAVASCRIPT_PROJECT_NAME ? "js"
                        : undefined,
            name: (ghid && pxt.github.join(ghid.project, ghid.fileName)) || header.name,
            time: header.modificationTime,
            tutorialStep,
            tutorialLength,
            projectId: header.id
        };
    }

    private collectSearchEntries(sources: SearchEntrySources): SearchEntries {
        const { cards, entries, cardMap } = this.collectGallerySearchEntries(sources.galleries);
        const seen = new Set(Object.keys(cardMap));

        this.getLocalProjectHeaders(sources.headers).forEach(header => {
            const key = `project:${header.id}`;
            if (seen.has(key)) return;
            seen.add(key);

            const card = this.projectHeaderToSearchCard(header);
            const ghid = pxt.github.parseRepoId(header.githubId);
            const searchTerms = [
                header.name,
                ghid?.project,
                ghid?.fileName,
                header.githubId,
                header.editor
            ].filter(term => !!term).join(" ");

            cards.push(card);
            cardMap[key] = card;
            entries.push({
                id: key,
                name: card.name || "",
                description: "",
                tags: "",
                searchTerms
            });
        });

        return { cards, entries, cardMap };
    }

    private getSearchEntries(): SearchEntries {
        const sources = this.getSearchEntrySources();
        if (this.searchEntriesCache && haveSameSearchEntrySources(this.searchEntriesCache.sources, sources))
            return this.searchEntriesCache.result;

        const result = this.collectSearchEntries(sources);
        this.searchEntriesCache = { sources, result };
        return result;
    }

    private getAvailableSearchFilters(cards: SearchCard[]): HomeSearchFilterDefinition[] {
        const language = pxt.Util.userLanguage();
        if (this.availableSearchFiltersCache?.cards === cards
            && this.availableSearchFiltersCache.language === language)
            return this.availableSearchFiltersCache.result;

        const result = getAvailableHomeSearchFilters(cards);
        this.availableSearchFiltersCache = { cards, language, result };
        return result;
    }

    private getSearchFilterOptionCounts(
        cards: SearchCard[],
        filters: HomeSearchFilterSelection
    ): HomeSearchFilterOptionCounts {
        if (this.searchFilterOptionCountsCache?.cards === cards
            && this.searchFilterOptionCountsCache.filters === filters)
            return this.searchFilterOptionCountsCache.result;

        const result = getHomeSearchFilterOptionCounts(cards, filters);
        this.searchFilterOptionCountsCache = { cards, filters, result };
        return result;
    }

    private runSearch(query: string, filters = this.state.searchFilters || {}) {
        const normalized = (query || "").trim();
        const requestId = ++this.searchRequestId;
        const hasFilters = hasActiveHomeSearchFilters(filters);

        if (!normalized && !hasFilters) {
            const resetCategory = this.state.selectedCategory === SEARCH_CATEGORY ? undefined : this.state.selectedCategory;
            const resetIndex = this.state.selectedCategory === SEARCH_CATEGORY ? undefined : this.state.selectedIndex;
            compiler.homeSearchClear();
            this.setState({ searchCandidates: undefined, searchResults: undefined, selectedCategory: resetCategory, selectedIndex: resetIndex });
            return;
        }

        const { cards, entries, cardMap } = this.getSearchEntries();
        if (!entries.length) {
            this.setState({ searchCandidates: [], searchResults: [] });
            return;
        }

        if (!normalized) {
            this.setState({
                searchCandidates: undefined,
                searchResults: filterHomeSearchCards(cards, filters),
                selectedCategory: SEARCH_CATEGORY,
                selectedIndex: undefined
            });
            return;
        }

        compiler.homeSearchAsync({ term: normalized, entries })
            .then(results => {
                if (requestId !== this.searchRequestId) return;

                const candidates = results
                    .map(result => cardMap[result.id])
                    .filter(card => !!card);
                const matches = filterHomeSearchCards(candidates, filters);

                this.setState({
                    searchCandidates: candidates,
                    searchResults: matches,
                    selectedCategory: SEARCH_CATEGORY,
                    selectedIndex: undefined
                });
            })
            .catch(e => {
                if (requestId !== this.searchRequestId) return;
                pxt.reportException(e);
                this.setState({
                    searchCandidates: [],
                    searchResults: [],
                    selectedCategory: SEARCH_CATEGORY,
                    selectedIndex: undefined
                });
            });
    }

    public setSearchQuery(query: string) {
        this.setState({ searchQuery: query, searchCandidates: undefined });
        this.runSearch(query);
    }

    private setSearchFilter(filterId: string, optionId: string, selected: boolean) {
        const searchFilters = { ...(this.state.searchFilters || {}) };
        const values = (searchFilters[filterId] || []).filter(value => value !== optionId);
        if (selected) values.push(optionId);

        if (values.length) searchFilters[filterId] = values;
        else delete searchFilters[filterId];

        this.setState({ searchFilters });
        this.runSearch(this.state.searchQuery || "", searchFilters);
    }

    private clearSearchFilters = () => {
        const searchFilters = {};
        this.setState({ searchFilters }, () => {
            const filterButton = document.querySelector(".projectsdialog .home-search-filter > .menu-button") as HTMLElement;
            (filterButton || document.getElementById("homescreen-search"))?.focus();
        });
        this.runSearch(this.state.searchQuery || "", searchFilters);
    }

    private renderSearchFilter(definition: HomeSearchFilterDefinition, optionCounts: pxt.Map<number>) {
        const selectedValues = this.state.searchFilters?.[definition.id] || [];
        const selectedCount = selectedValues.length;
        const label = selectedCount ? lf("{0} ({1})", definition.label, selectedCount) : definition.label;
        const ariaLabel = selectedCount
            ? lf("{0} filter, {1} selected", definition.label, selectedCount)
            : lf("{0} filter", definition.label);
        const items: MenuItem[] = definition.options.map(option => ({
            role: "menuitemcheckbox",
            label: lf("{0} ({1})", option.label, optionCounts[option.id] || 0),
            isChecked: selectedValues.indexOf(option.id) !== -1,
            onChange: selected => this.setSearchFilter(definition.id, option.id, selected),
        }));

        return <MenuDropdown
            key={definition.id}
            id={`home-search-filter-${definition.id}`}
            className="home-search-filter"
            label={label}
            title={ariaLabel}
            ariaLabel={ariaLabel}
            showChevron={true}
            items={items}
            keepOpenOnCheckboxChange={true}
        />;
    }

    public getSearchQuery() {
        return this.state.searchQuery || "";
    }

    private warmSearchIndex() {
        const { entries } = this.getSearchEntries();
        if (!entries.length) return;

        // warm search index so that users get instant results when they start typing
        compiler.homeSearchAsync({ term: "", entries })
            .catch(() => { });
    }

    private openSearch() {
        pxt.tickEvent("projects.searchmode.open", undefined, { interactiveConsent: true });
        this.warmSearchIndex();
        this.setState({
            searchMode: true,
            searchFilters: {},
            selectedCategory: this.state.selectedCategory === SEARCH_CATEGORY ? undefined : this.state.selectedCategory,
            selectedIndex: this.state.selectedCategory === SEARCH_CATEGORY ? undefined : this.state.selectedIndex,
        });
    }

    private closeSearch() {
        const restoreFocus = this.restoreSearchButtonFocusAfterClose;
        this.restoreSearchButtonFocusAfterClose = false;

        pxt.tickEvent("projects.searchmode.close", undefined, { interactiveConsent: true });
        this.searchRequestId++;
        compiler.homeSearchClear();
        this.setState({
            searchMode: false,
            searchQuery: "",
            searchCandidates: undefined,
            searchResults: undefined,
            searchFilters: undefined,
            selectedCategory: undefined,
            selectedIndex: undefined,
        }, () => {
            if (restoreFocus) this.searchButton?.focus();
        });
    }

    private handleCloseSearchButtonKeydown(e: React.KeyboardEvent<HTMLElement>) {
        const charCode = (typeof e.which == "number") ? e.which : e.keyCode;
        if (charCode === 13 || charCode === 32) this.restoreSearchButtonFocusAfterClose = true;
        fireClickOnEnter(e);
    }

    private handleSearchButtonRef(ref: HTMLElement) {
        this.searchButton = ref;
    }

    private closeSearchDetail(e: React.MouseEvent<HTMLElement>) {
        const sourceCard = getPreviousSiblingCard(e.currentTarget);
        this.setSelected(SEARCH_CATEGORY, undefined);
        if (shouldRestoreFocusAfterClose(e)) focusCard(sourceCard);
    }

    private handleSearchCardClick(e: any, scr: SearchCard, index?: number) {
        const header = scr.projectHeader;
        if (header) {
            this.chgHeader(header);
            return;
        }

        if (index == undefined) {
            this.chgGallery(scr);
            return;
        }
        this.setSelected(SEARCH_CATEGORY, index);
    }

    private handleSearchDetailClick(scr: SearchCard, action?: pxt.CodeCardAction) {
        const header = scr.projectHeader;
        if (header && !action) {
            this.chgHeader(header);
            return;
        }

        this.chgGallery(scr, action);
    }

    private getLocalProjectDescription(header: pxt.workspace.Header): string {
        const configText = this.getData(`text:${header.id}/${pxt.CONFIG_NAME}`) as string;
        return getProjectDescriptionFromConfig(configText);
    }

    scrollElementIntoViewIfNeeded(domNode: Element) {
        let containerDomNode = ReactDOM.findDOMNode(this.refs['homeContainer']);
        // Determine if `domNode` fully fits inside `containerDomNode`.
        // If not, set the container's scrollTop appropriately.
        const domTop = (domNode as HTMLElement).getBoundingClientRect().top;
        const delta = domTop;
        const offset = 30;
        containerDomNode.parentElement.scrollTop = containerDomNode.parentElement.scrollTop + delta - offset;
    }

    private showLanguagePicker() {
        pxt.tickEvent("projects.langpicker");
        this.props.parent.showLanguagePicker();
    }

    private showAboutDialog() {
        showAboutDialogAsync(this.props.parent);
    }

    chgHeader(hdr: pxt.workspace.Header) {
        pxt.tickEvent("projects.header", { projectHeaderId: hdr?.id });
        core.showLoading("changeheader", lf("loading..."));
        this.props.parent.loadHeaderAsync(hdr)
            .catch(e => {
                core.warningNotification(lf("Sorry, we could not load this project."));
                pxt.reportException(e);
                this.props.parent.openHome();
                return Promise.reject(e);
            })
            .finally(() => {
                core.hideLoading("changeheader");
            })
    }

    chgGallery(scr: pxt.CodeCard, action?: pxt.CodeCardAction) {
        applyCodeCardAction(this.props.parent, "projects", scr, action);
    }


    importProject() {
        pxt.tickEvent("projects.importdialog", undefined, { interactiveConsent: true });
        this.props.parent.importProjectDialog();
    }

    showScriptManager() {
        pxt.tickEvent("projects.showall.header", undefined, { interactiveConsent: true });
        this.props.parent.showScriptManager();
    }

    renderCore() {
        const { selectedCategory, selectedIndex } = this.state;

        const targetTheme = pxt.appTarget.appTheme;
        const { scriptManager } = targetTheme;
        const galleries = this.getHomeGalleries();
        const searchMode = !!this.state.searchMode;
        const searchQuery = this.state.searchQuery || "";
        const searchFilters = this.state.searchFilters || EMPTY_SEARCH_FILTERS;
        const hasSearchFilters = hasActiveHomeSearchFilters(searchFilters);
        const hasSearchCriteria = !!searchQuery.trim() || hasSearchFilters;
        const searchResults = this.state.searchResults || [];
        const allSearchCards = searchMode
            ? this.getSearchEntries().cards
            : EMPTY_SEARCH_CARDS;
        const availableSearchFilters = searchMode
            ? this.getAvailableSearchFilters(allSearchCards)
            : [];
        const searchFilterCandidates = searchQuery.trim()
            ? this.state.searchCandidates || EMPTY_SEARCH_CARDS
            : allSearchCards;
        const searchFilterOptionCounts = searchMode
            ? this.getSearchFilterOptionCounts(searchFilterCandidates, searchFilters)
            : EMPTY_SEARCH_FILTER_COUNTS;
        const searchSelectedIndex = this.state.selectedCategory === SEARCH_CATEGORY ? this.state.selectedIndex : undefined;
        const selectedSearchCard = searchSelectedIndex !== undefined ? searchResults[searchSelectedIndex] : undefined;
        const selectedSearchProjectHeader = selectedSearchCard?.projectHeader;
        const selectedSearchDescription = selectedSearchProjectHeader
            ? this.getLocalProjectDescription(selectedSearchProjectHeader) || selectedSearchCard?.description
            : selectedSearchCard?.description;
        const canImport = !!(pxt.appTarget.compile || (pxt.appTarget.cloud && pxt.appTarget.cloud.sharing && pxt.appTarget.cloud.importing)) && !searchMode;
        const searchResultsContent = hasSearchCriteria
            ? searchResults.length
                ? searchResults.map((scr, index) =>
                    <React.Fragment key={`search-${scr.youTubeId || scr.name || scr.url}-${index}`}>
                        <ProjectsCodeCard
                            className={`${scr.projectHeader ? "" : "example"} ${searchSelectedIndex === index ? "selected" : ""}`.trim()}
                            { ...scr }
                            description="" // the description would show up below the card in the view; remove it, shows up in details.
                            scr={scr.projectHeader || scr} index={index}
                            onCardClick={this.handleSearchCardClick}
                            selected={!scr.directOpen ? searchSelectedIndex === index : undefined}
                        />
                        {selectedSearchCard && searchSelectedIndex === index && <div ref="searchDetailView" className="detailview search-detailview">
                            <ProjectsDetail parent={this.props.parent}
                                { ...selectedSearchCard }
                                name={selectedSearchCard.name}
                                cardType={selectedSearchCard.cardType}
                                key={'detailsearch' + selectedSearchCard.name}
                                description={selectedSearchDescription}
                                scr={selectedSearchCard}
                                onClick={this.handleSearchDetailClick}
                            />
                            <sui.CloseButton onClick={this.closeSearchDetail} />
                        </div>}
                    </React.Fragment>)
                : <p className="ui grey inverted segment">{lf("No search results found.")}</p>
            : null;

        // lf("Make")
        // lf("Code")
        // lf("Projects")
        // lf("Examples")
        // lf("Tutorials")

        const tabClasses = sui.cx([
            'ui segment bottom attached tab active tabsegment'
        ]);

        return <div ref="homeContainer" className={tabClasses} role="main">
            <h1 className="accessible-hidden">{lf("MakeCode Home")}</h1>
            <HeroBanner parent={this.props.parent} />
            <div key={`mystuff_gallerysegment`} className={sui.cx(["ui segment gallerysegment mystuff-segment", searchMode && "search-mode"])} role="region" aria-label={searchMode ? lf("Search home content") : lf("My Projects")}>
                <div className="ui heading">
                    <div className="column gallery-heading-column">
                        {searchMode ?
                            <Button
                                key="go-back"
                                leftIcon="icon chevron left"
                                className="go-back-btn neutral large button"
                                label={lf("Go Back")}
                                title={lf("Go back")}
                                onClick={this.closeSearch}
                                onKeydown={this.handleCloseSearchButtonKeydown}
                            />
                            : scriptManager ? <h2 className="ui header myproject-header"
                                onClick={this.showScriptManager}
                                onKeyDown={fireClickOnEnter}
                            >
                                {lf("My Projects")}
                                <span className="view-all-button" tabIndex={0} title={lf("View all projects")} role="button">
                                    {lf("View All")}
                                </span>
                            </h2> : <h2 className="ui header">{lf("My Projects")}</h2>}
                    </div>
                    {searchMode && <h2 className="ui header search-mode-title">{lf("Search")}</h2>}
                    <div className="column right aligned gallery-actions">
                        {!searchMode &&
                            <Button
                                key="search"
                                leftIcon="icon search"
                                className="home-search-btn neutral large button"
                                label={lf("Search")}
                                labelClassName="landscape only"
                                title={lf("Search home content")}
                                onClick={this.openSearch}
                                buttonRef={this.handleSearchButtonRef}
                            />}
                        {canImport ?
                            <Button
                                key="import"
                                leftIcon="icon upload"
                                className="import-dialog-btn neutral large button"
                                labelClassName="landscape only"
                                label={lf("Import")}
                                title={lf("Import a project")}
                                onClick={this.importProject}
                            /> : undefined}
                    </div>
                </div>
                {searchMode && <div className="content homescreen-search-box" role="search">
                    <label className="accessible-hidden" htmlFor="homescreen-search">{lf("Search home content")}</label>
                    <Input
                        id="homescreen-search"
                        className="ui fluid search-input"
                        groupClassName="icon input search-input"
                        type="text"
                        placeholder={lf("Search tutorials, examples, projects")}
                        initialValue={searchQuery}
                        onChange={query => this.setSearchQuery(query)}
                        autoFocus={true}
                        icon="search icon"
                        ariaLabel={lf("Search tutorials, examples, and projects")}
                    />
                    {!!availableSearchFilters.length && <div className="home-search-filters" role="group" aria-label={lf("Filter search results")}>
                        <span className="home-search-filters-label">{lf("Filter by")}</span>
                        <div className="home-search-filter-menus">
                            {availableSearchFilters.map(definition =>
                                this.renderSearchFilter(definition, searchFilterOptionCounts[definition.id]))}
                        </div>
                        {hasSearchFilters && <Button
                            className="home-search-clear-filters neutral button"
                            label={lf("Clear filters")}
                            title={lf("Clear all search filters")}
                            onClick={this.clearSearchFilters}
                        />}
                    </div>}
                </div>}
                {!searchMode && <div className="content">
                    <ProjectsCarousel key={`mystuff_carousel`} parent={this.props.parent} name={'recent'} onClick={this.chgHeader} />
                </div>}
            </div>
            {searchMode && <div key={`search_gallerysegment`} className="ui segment gallerysegment search-segment" role="region" aria-label={lf("Search results")}>
                <div className="content search-results-grid">
                    {searchResultsContent}
                </div>
            </div>}
            {!searchMode && <>
                {Object.keys(galleries)
                    .filter(galleryName => {
                        // hide galleries that are part of an experiment and that experiment is
                        // not enabled
                        const galProps = galleries[galleryName] as pxt.GalleryProps | string
                        if (typeof galProps === "string")
                            return true
                        // filter categories by experiment
                        const exp = galProps.experimentName;
                        if (exp && !(pxt.appTarget.appTheme as any)[exp])
                            return false; // experiment not enabled
                        const locales = galProps.locales;
                        if (locales && locales.indexOf(pxt.Util.userLanguage()) < 0)
                            return false; // locale not supported
                        // test if blocked
                        const testUrl = galProps.testUrl || (!!galProps.youTube && "https://www.youtube.com/favicon.ico");
                        if (testUrl) {
                            const ping = this.getData(`ping:${testUrl.replace('@random@', Math.random().toString())}`);
                            if (ping !== true) // still loading or can't ping
                                return false;
                        }
                        // show the gallery
                        return true;
                    })
                    .map(galleryName => {
                        const galProps = galleries[galleryName] as pxt.GalleryProps | string
                        const url = typeof galProps === "string" ? galProps : galProps.url
                        const shuffle: pxt.GalleryShuffle = typeof galProps === "string" ? undefined : galProps.shuffle;
                        return <div key={`${galleryName}_gallerysegment`} className="ui segment gallerysegment" role="region" aria-label={pxt.Util.rlf(galleryName)}>
                            <h2 className="ui header heading">{pxt.Util.rlf(galleryName)} </h2>
                            <div className="content">
                                <ProjectsCarousel ref={`${selectedCategory == galleryName ? 'activeCarousel' : ''}`}
                                    key={`${galleryName}_carousel`} parent={this.props.parent}
                                    name={galleryName}
                                    path={url}
                                    onClick={this.chgGallery} setSelected={this.setSelected}
                                    shuffle={shuffle}
                                    selectedIndex={selectedCategory == galleryName ? selectedIndex : undefined} />
                            </div>
                        </div>
                    }
                    )}
            </>}
            {targetTheme.organizationUrl || targetTheme.organizationUrl || targetTheme.privacyUrl || targetTheme.copyrightText ? <div className="ui horizontal small divided link list homefooter" role="contentinfo">
                {targetTheme.organizationUrl && targetTheme.organization ? <a className="item" target="_blank" rel="noopener noreferrer" href={targetTheme.organizationUrl}>{targetTheme.organization}</a> : undefined}
                {targetTheme.selectLanguage ? <sui.Link className="item" icon="xicon globe" text={lf("Language")} onClick={this.showLanguagePicker} onKeyDown={fireClickOnEnter} role="button" /> : undefined}
                {targetTheme.termsOfUseUrl ? <a target="_blank" className="item" href={targetTheme.termsOfUseUrl} rel="noopener noreferrer">{lf("Terms of Use")}</a> : undefined}
                {targetTheme.privacyUrl ? <a target="_blank" className="item" href={targetTheme.privacyUrl} rel="noopener noreferrer">{lf("Privacy")}</a> : undefined}
                {pxt.appTarget.versions ? <sui.Link className="item" text={`v${pxt.appTarget.versions.target}`} onClick={this.showAboutDialog} onKeyDown={fireClickOnEnter} role="button" /> : undefined}
                {targetTheme.copyrightText ? <div className="ui item copyright">{targetTheme.copyrightText}</div> : undefined}
            </div> : undefined}
        </div>;
    }
}

// This Component overrides shouldComponentUpdate, be sure to update that if the state is updated
export interface ProjectSettingsMenuProps extends ISettingsProps {
}
export interface ProjectSettingsMenuState {
}

export class ProjectSettingsMenu extends data.Component<ProjectSettingsMenuProps, ProjectSettingsMenuState> {
    dropdown: sui.DropdownMenu;

    constructor(props: ProjectSettingsMenuProps) {
        super(props);
        this.state = {}

        this.showLanguagePicker = this.showLanguagePicker.bind(this);
        this.toggleHighContrast = this.toggleHighContrast.bind(this);
        this.showThemePicker = this.showThemePicker.bind(this);
        this.showResetDialog = this.showResetDialog.bind(this);
        this.showReportAbuse = this.showReportAbuse.bind(this);
        this.showAboutDialog = this.showAboutDialog.bind(this);
        this.showFeedbackDialog = this.showFeedbackDialog.bind(this);
        this.signOutGithub = this.signOutGithub.bind(this);
    }

    showLanguagePicker() {
        pxt.tickEvent("home.langpicker", undefined, { interactiveConsent: true });
        this.props.parent.showLanguagePicker();
    }

    toggleHighContrast() {
        pxt.tickEvent("home.togglecontrast", undefined, { interactiveConsent: true });
        this.props.parent.toggleHighContrast();
    }

    showThemePicker() {
        pxt.tickEvent("home.showthemepicker", undefined, { interactiveConsent: true });
        this.props.parent.showThemePicker();
    }

    toggleGreenScreen() {
        pxt.tickEvent("home.togglegreenscreen", undefined, { interactiveConsent: true });
        this.props.parent.toggleGreenScreen();
    }

    showResetDialog() {
        pxt.tickEvent("home.reset", undefined, { interactiveConsent: true });
        this.props.parent.showResetDialog();
    }

    showReportAbuse() {
        pxt.tickEvent("home.reportabuse", undefined, { interactiveConsent: true });
        this.props.parent.showReportAbuse();
    }

    showAboutDialog() {
        pxt.tickEvent("home.about");
        this.props.parent.showAboutDialog();
    }

    showFeedbackDialog() {
        pxt.tickEvent("home.feedback");
        this.props.parent.showFeedbackDialog("generic");
    }

    signOutGithub() {
        pxt.tickEvent("home.github.signout");
        this.props.parent.signOutGithub();
    }

    hide() {
        this.dropdown?.hide();
    }

    renderCore() {
        const hasIdentity = pxt.auth.hasIdentity();
        const highContrast = ThemeManager.isCurrentThemeHighContrast()
        const targetTheme = pxt.appTarget.appTheme;
        // Targets with identity show github user on the profile screen.
        const githubUser = !hasIdentity && this.getData("github:user") as UserInfo;
        const reportAbuse = pxt.appTarget.cloud && pxt.appTarget.cloud.sharing && pxt.appTarget.cloud.importing;
        const showDivider = targetTheme.selectLanguage || targetTheme.highContrast || githubUser;
        const showFeedbackOption = pxt.U.ocvEnabled();
        sendUpdateFeedbackTheme(highContrast);

        const items: MenuItem[] = [];
        if (targetTheme.selectLanguage) {
            items.push({
                role: "menuitem",
                leftIcon: "xicon globe",
                label: lf("Language"),
                title: lf("Language"),
                onClick: this.showLanguagePicker
            });
        }

        items.push({
            role: "menuitem",
            leftIcon: "icon paint brush",
            label: lf("Theme"),
            title: lf("Theme"),
            onClick: this.showThemePicker
        });

        if (githubUser) {
            items.push({ role: "separator" });
            items.push({
                role: "menuitem",
                className: "github-menuitem",
                title: lf("Unlink {0} from GitHub", githubUser.name),
                onClick: this.signOutGithub,
                children: <>
                    <div className="avatar" role="presentation">
                        <img src={githubUser.photo} alt={lf("User picture")} />
                    </div>
                    {lf("Disconnect GitHub")}
                </>
            });
        }

        if (showDivider) {
            items.push({ role: "separator" });
        }

        if (reportAbuse) {
            items.push({
                role: "menuitem",
                leftIcon: "icon warning circle",
                label: lf("Report Abuse..."),
                title: lf("Report Abuse..."),
                onClick: this.showReportAbuse
            });
        }

        items.push({
            role: "menuitem",
            leftIcon: "icon sign out",
            label: lf("Reset"),
            title: lf("Reset"),
            onClick: this.showResetDialog
        });

        items.push({
            role: "menuitem",
            leftIcon: "icon info circle",
            label: lf("About..."),
            title: lf("About..."),
            onClick: this.showAboutDialog
        });

       if (showFeedbackOption) {
            items.push({
                role: "menuitem",
                leftIcon: "icon comment",
                label: lf("Feedback"),
                title: lf("Feedback"),
                onClick: this.showFeedbackDialog
            });
        }

        return (
            <MenuDropdown
                id="settings-menuitem"
                className="settings-menuitem"
                title={lf("Settings")}
                icon="icon setting large"
                items={items}
            />
        );
    }
}

interface HeroBannerState {
    cardIndex: number;
    paused?: boolean;
}

const HERO_BANNER_DELAY = 9000; // 9 seconds per card
class HeroBanner extends data.Component<ISettingsProps, HeroBannerState> {
    protected prevGalleries: pxt.CodeCard[];
    protected static fetchedImages: pxt.Map<HTMLImageElement> = {};
    protected carouselTimeout: ReturnType<typeof setTimeout> = undefined;
    protected dragStartX: number;

    constructor(props: ProjectsCarouselProps) {
        super(props);
        this.state = {
            cardIndex: 0,
        };
    }

    protected handleRefreshCard = (backwards?: boolean) => {
        pxt.debug(`next hero carousel`);

        if (this.prevGalleries?.length) {
            const cardIndex = this.state.cardIndex;
            const nextOffset = backwards ? this.prevGalleries.length - 1 : 1;
            this.setState({
                cardIndex: (cardIndex + nextOffset) % this.prevGalleries.length
            });
        }
        this.scheduleRefresh();
    }

    protected handleSetCardIndex = (index: number) => {
        this.clearRefresh();
        this.setState({ cardIndex: index, paused: true });
    }

    protected onPointerDown = (e: React.PointerEvent) => {
        this.dragStartX = e.clientX;
    }

    protected onTouchstart = (e: React.TouchEvent) => {
        if (e.touches?.length) {
            this.dragStartX = e.touches[0].clientX;
        }
    }

    protected onPointerUp = (e: React.PointerEvent) => {
        this.handleRelease(e.clientX, e);
    }

    protected onTouchEnd = (e: React.TouchEvent) => {
        this.handleRelease(e.changedTouches?.[0]?.clientX, e);
    }

    protected handleRelease(xPos: number, e: React.TouchEvent | React.PointerEvent) {
        if (this.dragStartX !== undefined && xPos !== undefined) {
            const diff = this.dragStartX - xPos;
            this.dragStartX = undefined;

            if (Math.abs(diff) > 30) {
                e.stopPropagation();
                e.preventDefault();
                this.handleRefreshCard(diff < 0);
            }
        }
    }

    protected onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
        const key = core.keyCodeFromEvent(e);
        switch (key) {
            case 37: /** left **/
                this.handleRefreshCard(true /** backwards **/);
                e.stopPropagation();
                break;
            case 39: /** right */
                this.handleRefreshCard();
                e.stopPropagation();
                break;
        }
    }

    protected handleCardClick = () => {
        const card = this.state.cardIndex !== undefined
            && this.prevGalleries[this.state.cardIndex];
        if (card) {
            pxt.tickEvent("hero.card.click", {
                gallery: pxt.appTarget.appTheme.homeScreenHeroGallery,
                card: card.name,
                cardIndex: this.state.cardIndex
            })

            applyCodeCardAction(this.props.parent, "herobanner", card);
        }
    }

    protected scheduleRefresh = () => {
        const { paused } = this.state;
        if (!paused) {
            this.clearRefresh();
            this.carouselTimeout = setTimeout(this.handleRefreshCard, HERO_BANNER_DELAY);
        } else {
            this.clearRefresh();
        }
    }

    protected clearRefresh() {
        if (this.carouselTimeout) {
            clearTimeout(this.carouselTimeout);
            this.carouselTimeout = undefined;
        }
    }

    componentDidMount() {
        this.scheduleRefresh();
    }

    componentWillUnmount() {
        this.clearRefresh();
    }

    fetchGallery(): pxt.CodeCard[] {
        const targetTheme = pxt.appTarget.appTheme;
        const path = targetTheme.homeScreenHeroGallery;

        let heroCard: pxt.CodeCard;
        let heroBannerImg: string;
        if (typeof targetTheme.homeScreenHero == "string") {
            heroBannerImg = targetTheme.homeScreenHero;
        } else if (targetTheme.homeScreenHero) {
            heroCard = targetTheme.homeScreenHero;
        }

        const heroBanner: pxt.CodeCard = targetTheme.homeScreenHero && {
            ...(heroCard ?? {}),
            imageUrl: heroBannerImg || heroCard?.imageUrl,
            description: heroCard?.description && pxt.U.rlf(heroCard.description),
            name: heroCard?.name && pxt.U.rlf(heroCard.name),
            buttonLabel: heroCard?.buttonLabel && pxt.U.rlf(heroCard.buttonLabel),
        };

        if (!this.prevGalleries) {
            this.prevGalleries = [];
            if (heroBanner) {
                this.prevGalleries.push(heroBanner);
            }
        }

        if (!path) {
            return this.prevGalleries;
        }

        // fetch gallery
        let res = this.getData(`gallery:${encodeURIComponent(path)}`) as pxt.gallery.Gallery[];
        if (res) {
            if (res instanceof Error) {
                // ignore;
            } else {
                this.prevGalleries = pxt.Util.concat(res.map(g => g.cards))
                    .slice(0, 5); // max 5 cards
                if (heroBanner) {
                    this.prevGalleries.unshift(heroBanner);
                }

                this.prevGalleries.forEach(card => {
                    const bkgd = encodeURI(card.largeImageUrl || card.imageUrl);
                    if (!HeroBanner.fetchedImages[bkgd]) {
                        const img = new Image();
                        img.src = bkgd;
                        HeroBanner.fetchedImages[bkgd] = img;
                    }
                });

                this.scheduleRefresh();
            }
        }
        return this.prevGalleries;
    }

    pause = () => {
        this.setState({ paused: true });
    }

    resume = () => {
        this.setState({ paused: false });
    }

    renderCore() {
        const targetTheme = pxt.appTarget.appTheme;
        const { cardIndex } = this.state;
        const isGallery = !!targetTheme.homeScreenHeroGallery;

        const cards = this.fetchGallery();
        const card = cards[cardIndex];
        if (!card)
            return null; // nothing to see here

        const handleSetCard = (i: number) => () => this.handleSetCardIndex(i)
        const url = card.url;

        const description = card.description || card.name;
        const encodedBkgd = `url(${encodeURI(card.largeImageUrl || card.imageUrl)})`;

        const label = card.buttonLabel || codeCardButtonLabel(card.cardType, card.youTubeId, card.youTubePlaylistId);
        const hasAction = !!url || !!card.youTubeId || !!card.youTubePlaylistId;

        return <div className="ui segment getting-started-segment hero"
            style={{ backgroundImage: encodedBkgd }}
            onKeyDown={this.onKeyDown}
            role="region"
            aria-label={lf("Banner")}
            onPointerDown={this.onPointerDown} onTouchStart={this.onTouchstart}
            onPointerUp={this.onPointerUp} onTouchEnd={this.onTouchEnd}
            onFocus={this.pause}
            onBlur={this.resume}
            onMouseOver={this.pause}
            onMouseLeave={this.resume}
        >
            {(!!description || hasAction || isGallery) && <div className="gradient-overlay" />}
            <div className="hero-banner-contents">
                {!!description && <div className="description">
                    <p>{description}</p>
                </div>}
                {hasAction && <div className="action">
                    {cardActionButton(
                        {
                            url: url,
                            youTubeId: card.youTubeId,
                            youTubePlaylistId: card.youTubePlaylistId,
                            scr: card,
                        },
                        "large blue button",
                        label,
                        card.cardType,
                        this.handleCardClick
                    )}
                </div>}
                {isGallery && <div key="cards" className="dots" tabIndex={0} role="group" aria-label={lf("Carousel controls")}>
                    {cards.map((card, i) => <button key={"dot" + i} className={`ui button empty circular label  clear ${i === cardIndex && "active"}`}
                        onClick={handleSetCard(i)} aria-label={lf("View {0} hero image", card.title || card.name)} tabIndex={-1} title={lf("View {0} hero image", card.title || card.name)}>
                    </button>)}
                </div>}
            </div>
        </div>
    }
}

interface ProjectsCarouselProps extends ISettingsProps {
    name: string;
    path?: string;
    cardWidth?: number;
    onClick: (src: any, action?: pxt.CodeCardAction) => void;
    selectedIndex?: number;
    setSelected?: (name: string, index?: number) => void;
    shuffle?: pxt.GalleryShuffle;
}

interface ProjectsCarouselState {
}

export class ProjectsCarousel extends data.Component<ProjectsCarouselProps, ProjectsCarouselState> {
    private prevGalleries: pxt.CodeCard[] = [];
    private hasFetchErrors = false;
    private latestProject: codecard.CodeCardView;

    private static NUM_PROJECTS_HOMESCREEN = 8;

    constructor(props: ProjectsCarouselProps) {
        super(props)
        this.state = {
        }

        this.closeDetail = this.closeDetail.bind(this);
        this.closeDetailFromCloseButton = this.closeDetailFromCloseButton.bind(this);
        this.closeDetailOnEscape = this.closeDetailOnEscape.bind(this);
        this.reload = this.reload.bind(this);
        this.showScriptManager = this.showScriptManager.bind(this);
        this.handleCardClick = this.handleCardClick.bind(this);
    }

    componentDidMount() {
        if (this.props.parent.state.header) {
            if (this.latestProject && this.latestProject.element) {
                this.latestProject.element.focus()
            }
        }
    }

    fetchGallery(path: string): pxt.CodeCard[] {
        let res = this.getData(`gallery:${encodeURIComponent(path)}`) as pxt.gallery.Gallery[];
        if (res) {
            if (res instanceof Error) {
                this.hasFetchErrors = true;
            } else {
                this.prevGalleries = pxt.Util.concat(res.map(g => g.cards));
                const shuffle = this.props.shuffle
                if (shuffle) {
                    // keep last one
                    const last = this.prevGalleries.pop();
                    // shuffle array
                    const now = new Date();
                    const seed = now.toDateString();
                    this.prevGalleries.sort((l, r) =>
                        ts.pxtc.Util.codalHash16(l.name + seed)
                        - ts.pxtc.Util.codalHash16(r.name + seed)
                    );
                    // add last back
                    if (last)
                        this.prevGalleries.push(last);
                }
            }
        }
        return this.prevGalleries || [];
    }

    fetchLocalData(): pxt.workspace.Header[] {
        const headers = this.getData(`headers:`) || [];
        return headers;
    }

    showScriptManager() {
        pxt.tickEvent("projects.showscriptmanager", undefined, { interactiveConsent: true });
        this.props.parent.showScriptManager();
    }

    closeDetail(restoreFocus?: boolean) {
        const { name } = this.props;
        const sourceCard = restoreFocus ? this.getSelectedCardDOM() : undefined;
        pxt.tickEvent("projects.detail.close");
        this.props.setSelected(name, undefined);
        if (restoreFocus) focusCard(sourceCard);
    }

    closeDetailFromCloseButton(e: React.MouseEvent<HTMLElement>) {
        this.closeDetail(shouldRestoreFocusAfterClose(e));
    }

    getCarouselDOM() {
        let carouselDom = ReactDOM.findDOMNode(this.refs["carousel"]);
        return carouselDom;
    }

    private getSelectedCardDOM(): HTMLElement | undefined {
        const carouselDom = this.getCarouselDOM() as Element;
        return carouselDom?.querySelector(".carouselitem.selected > .ui.card") as HTMLElement;
    }

    getDetailDOM() {
        let detailDom = ReactDOM.findDOMNode(this.refs["detailView"]);
        return detailDom;
    }

    closeDetailOnEscape(e: KeyboardEvent) {
        const charCode = core.keyCodeFromEvent(e);
        if (charCode != core.ESC_KEY) return;
        this.closeDetail(true);

        document.removeEventListener('keydown', this.closeDetailOnEscape);
        e.preventDefault();
    }

    UNSAFE_componentWillReceiveProps(nextProps?: ProjectsCarouselProps) {
        if (nextProps.selectedIndex != undefined) {
            document.addEventListener('keydown', this.closeDetailOnEscape);
        }
    }

    reload() {
        this.setState({})
    }

    handleCardClick(e: Event, scr: pxt.CodeCard, index?: number) {
        e.preventDefault();
        const { name } = this.props;
        if (this.props.setSelected && !(scr && scr.directOpen)) {
            // Set this item as selected
            pxt.tickEvent("projects.detail.open", {
                name: scr?.name, url: scr?.url, cardType: scr?.cardType, editor: scr?.editor
            }, { interactiveConsent: true });
            this.props.setSelected(name, index);
        } else {
            this.props.onClick(scr);
        }
    }

    renderCore() {
        const { name, path, selectedIndex } = this.props;
        const targetTheme = pxt.appTarget.appTheme;

        if (path) {
            // Fetch the gallery
            this.hasFetchErrors = false;

            const cards = this.fetchGallery(path);
            if (this.hasFetchErrors) {
                return <div className="ui carouselouter">
                    <div role="button" className="carouselcontainer" tabIndex={0} onClick={this.reload}>
                        <p className="ui grey inverted segment">{lf("Oops, please connect to the Internet and try again.")}</p>
                    </div>
                </div>
            } else {
                const selectedElement = cards[selectedIndex];
                const hasTags = cards.some(c => c.tags && c.tags.length != 0)
                return <div>
                    <carousel.Carousel ref="carousel" tickId={path} bleedPercent={20} selectedIndex={selectedIndex}>
                        {cards.map((scr, index) =>
                            <ProjectsCodeCard
                                className="example"
                                key={path + (scr.youTubeId || scr.name || scr.url)}
                                name={scr.name}
                                url={scr.url}
                                imageUrl={scr.imageUrl}
                                youTubeId={scr.youTubeId}
                                youTubePlaylistId={scr.youTubePlaylistId}
                                buttonLabel={scr.buttonLabel}
                                label={scr.label}
                                labelClass={scr.labelClass}
                                tags={scr.tags}
                                scr={scr} index={index}
                                onCardClick={this.handleCardClick}
                                cardType={scr.cardType}
                                tallCard={hasTags}
                                tutorialStep={scr.tutorialStep}
                                tutorialLength={scr.tutorialLength}
                                selected={!scr.directOpen ? selectedIndex === index : undefined}
                            />
                        )}
                    </carousel.Carousel>
                    {selectedElement && <div ref="detailView" className={`detailview`}>
                        <ProjectsDetail parent={this.props.parent}
                            name={selectedElement.name}
                            key={'detail' + selectedElement.name}
                            description={selectedElement.description}
                            url={selectedElement.url}
                            imageUrl={selectedElement.imageUrl}
                            largeImageUrl={selectedElement.largeImageUrl}
                            videoUrl={selectedElement.videoUrl}
                            youTubeId={selectedElement.youTubeId}
                            youTubePlaylistId={selectedElement.youTubePlaylistId}
                            buttonLabel={selectedElement.buttonLabel}
                            actionIcon={selectedElement.actionIcon}
                            scr={selectedElement}
                            onClick={this.props.onClick}
                            cardType={selectedElement.cardType}
                            tags={selectedElement.tags}
                            otherActions={selectedElement.otherActions}
                        />
                        <sui.CloseButton onClick={this.closeDetailFromCloseButton} />
                    </div>}
                </div>
            }
        } else {
            const headers = this.fetchLocalData()
            const showNewProject = pxt.appTarget.appTheme && !pxt.appTarget.appTheme.hideNewProjectButton;
            const showScriptManagerCard = targetTheme.scriptManager && headers.length > ProjectsCarousel.NUM_PROJECTS_HOMESCREEN;
            const showCloudProjectsCard = auth.hasIdentity() && !auth.loggedIn() && pxt.storage.getLocal(auth.HAS_USED_CLOUD);

            const headersToShow = headers
                .filter(h => !pxt.tutorial.shouldFilterProject(h.tutorial?.metadata))
                .slice(0, ProjectsCarousel.NUM_PROJECTS_HOMESCREEN);
            const isFirstProject = (!headers || headers?.length == 0);
            return <carousel.Carousel tickId="myprojects" bleedPercent={20}>
                {showNewProject && <div role="button" className="ui card link buttoncard newprojectcard" title={lf("Creates a new empty project")}
                    onClick={() => this.props.parent.newUserCreatedProject(isFirstProject)} onKeyDown={fireClickOnEnter} >
                    <div className="content">
                        <sui.Icon icon="huge add circle" />
                        <span className="header">{lf("New Project")}</span>
                    </div>
                </div>}
                {showCloudProjectsCard && <div role="button" className="ui card link buttoncard cloudprojectscard" title={lf("Sign in to see cloud projects")}
                    onClick={e => this.props.parent.showLoginDialog()} onKeyDown={fireClickOnEnter}>
                        <div className="content">
                            <sui.Icon icon="huge xicon cloud-profile"/>
                            <span className="header">{lf("Cloud Projects")}</span>
                        </div>
                </div>}
                {headersToShow.map((scr, index) => {
                    const tutorialStep =
                        scr.tutorial ? scr.tutorial.tutorialStep
                            : scr.tutorialCompleted ? scr.tutorialCompleted.steps - 1
                                : undefined;
                    const tutoriallength =
                        scr.tutorial ? scr.tutorial.tutorialStepInfo.length
                            : scr.tutorialCompleted ? scr.tutorialCompleted.steps
                                : undefined;
                    const ghid = pxt.github.parseRepoId(scr.githubId);

                    return <ProjectsCodeCard
                        key={'local' + scr.id + scr.recentUse}
                        // ref={(view) => { if (index === 1) this.latestProject = view }}
                        cardType="file"
                        name={(ghid && pxt.github.join(ghid.project, ghid.fileName)) || scr.name}
                        time={scr.modificationTime}
                        url={scr.pubId && scr.pubCurrent ? "/" + scr.pubId : ""}
                        scr={scr} index={index}
                        onCardClick={this.handleCardClick}
                        tutorialStep={tutorialStep}
                        tutorialLength={tutoriallength}
                        projectId={scr.id}
                    />;
                })}
                {showScriptManagerCard && <div role="button" className="ui card link buttoncard scriptmanagercard" title={lf("See all projects")}
                    onClick={this.showScriptManager} onKeyDown={fireClickOnEnter} >
                    <div className="content">
                        <sui.Icon icon="huge right angle" />
                        <span className="header">{lf("See all projects")}</span>
                    </div>
                </div>}
            </carousel.Carousel>
        }
    }
}

interface ProjectsCodeCardProps extends pxt.CodeCard {
    scr: any;
    id?: string;
    index?: number;
    tallCard?: boolean;
    selected?: boolean;
    onCardClick: (e: any, scr: any, index?: number, id?: string) => void;
    onLabelClick?: (e: any, scr: any, index?: number, id?: string) => void;
}

export class ProjectsCodeCard extends sui.StatelessUIElement<ProjectsCodeCardProps> {

    constructor(props: ProjectsCodeCardProps) {
        super(props);

        this.handleClick = this.handleClick.bind(this);
        this.handleLabelClick = this.handleLabelClick.bind(this);
    }

    handleClick(e: any) {
        this.props.onCardClick(e, this.props.scr, this.props.index, this.props.id);
    }

    handleLabelClick(e: any) {
        this.props.onLabelClick(e, this.props.scr, this.props.index, this.props.id);
    }

    renderCore() {
        let { scr, onCardClick, onLabelClick, onClick, cardType, imageUrl, className, selected, ...rest } = this.props;

        className = className || "";
        // compute icon
        if (scr && cardType == "file") {
            if (scr.githubId)
                className = 'file github ' + className;
            else if (scr.extensionUnderTest)
                className = 'file test ' + className;
            else if (scr.board) {
                className = 'file board ' + className;
                imageUrl = pxt.bundledSvg(scr.board)
            } else if (scr.editor) {
                className = 'file ' + scr.editor;
            }
            else
                className = 'file ' + className;
        }
        return <codecard.CodeCardView role="button" className={className} imageUrl={imageUrl} cardType={cardType} {...rest} onClick={this.handleClick}
            onLabelClicked={onLabelClick ? this.handleLabelClick : undefined} selected={selected} />
    }
}

export interface ProjectsDetailProps extends ISettingsProps {
    name: string;
    description?: string;
    imageUrl?: string;
    largeImageUrl?: string;
    videoUrl?: string;
    youTubeId?: string;
    youTubePlaylistId?: string;
    buttonLabel?: string;
    actionIcon?: string;
    url?: string;
    scr?: pxt.CodeCard;
    onClick: (scr: any, action?: pxt.CodeCardAction) => void;
    cardType: pxt.CodeCardType;
    tags?: string[];
    otherActions?: pxt.CodeCardAction[];
}

export interface ProjectsDetailState {
    shareDialogVisible?: boolean;
    shareDialogEditor?: pxt.CodeCardEditorType;
    shareDialogActionId?: string;
    resolvedForumShareUrl?: string;
    resolvingForumShare?: boolean;
}

interface ShareActionOption {
    key: string;
    label: string;
    action?: pxt.CodeCardAction;
    cardType: pxt.CodeCardType;
}

export class ProjectsDetail extends data.Component<ProjectsDetailProps, ProjectsDetailState> {
    private linkRef: React.RefObject<HTMLAnchorElement>;

    constructor(props: ProjectsDetailProps) {
        super(props);
        this.state = {
            shareDialogVisible: false,
            shareDialogEditor: undefined
        }

        this.handleDetailClick = this.handleDetailClick.bind(this);
        this.handleOpenForumUrlInEditor = this.handleOpenForumUrlInEditor.bind(this);
        this.showShareDialog = this.showShareDialog.bind(this);
        this.hideShareDialog = this.hideShareDialog.bind(this);
        this.setShareDialogEditor = this.setShareDialogEditor.bind(this);
        this.setShareDialogAction = this.setShareDialogAction.bind(this);
        this.linkRef = React.createRef<HTMLAnchorElement>();
    }

    private showShareDialog() {
        const shareActions = this.getShareableActions();
        if (!shareActions.length) return;

        if (this.props.cardType === "forumUrl") {
            this.ensureForumShareLink();
        }

        pxt.tickEvent("projects.share.open", { cardType: this.props.cardType }, { interactiveConsent: true });

        const previousActionId = this.state.shareDialogActionId;
        const selectedAction = shareActions.find(action => action.key === previousActionId) || shareActions[0];
        const editors = this.getShareableEditors(selectedAction?.action);
        const previousEditor = this.state.shareDialogEditor;
        const selectedEditor = previousEditor && editors.indexOf(previousEditor) !== -1
            ? previousEditor
            : editors[0];
        this.setState({
            shareDialogVisible: true,
            shareDialogEditor: selectedEditor,
            shareDialogActionId: selectedAction?.key
        });
    }

    private hideShareDialog() {
        this.setState({ shareDialogVisible: false });
    }

    private setShareDialogEditor(editor: pxt.CodeCardEditorType) {
        this.setState({ shareDialogEditor: editor });
    }

    private setShareDialogAction(actionKey: string) {
        const shareActions = this.getShareableActions();
        const selectedAction = shareActions.find(action => action.key === actionKey) || shareActions[0];
        if (!selectedAction) return;

        const editors = this.getShareableEditors(selectedAction.action).filter(e => !!e) as pxt.CodeCardEditorType[];
        const previousEditor = this.state.shareDialogEditor;
        const shareDialogEditor = previousEditor && editors.indexOf(previousEditor) !== -1
            ? previousEditor
            : editors[0];

        this.setState({
            shareDialogActionId: selectedAction.key,
            shareDialogEditor
        });
    }

    private buildSharedExampleLink(raw: string): string {
        return this.getShareableLink({
            url: raw,
            cardType: "sharedExample"
        });
    }

    private getForumEditorShareLink(): string {
        const { cardType, scr, url } = this.props;
        if (cardType !== "forumUrl") return undefined;

        const shareUrl = scr?.shareUrl || (this.props as any)?.shareUrl;
        if (shareUrl) return this.buildSharedExampleLink(shareUrl);

        if (this.state?.resolvedForumShareUrl) return this.state.resolvedForumShareUrl;

        const parsed = pxt.Cloud.parseScriptId(url);
        if (parsed) return this.buildSharedExampleLink(parsed);

        return undefined;
    }

    private async ensureForumShareLink() {
        const { cardType, url } = this.props;
        if (cardType !== "forumUrl") return;
        if (this.getForumEditorShareLink() || this.state.resolvingForumShare) return;
        if (pxt.BrowserUtils.isPxtElectron()) return;

        this.setState({ resolvingForumShare: true });
        try {
            const projectId = await pxt.discourse.extractSharedIdFromPostUrl(url);
            if (projectId) {
                const link = this.buildSharedExampleLink(projectId);
                if (link) {
                    this.setState({ resolvedForumShareUrl: link, resolvingForumShare: false });
                    return;
                }
            }
        } catch (e) {
            pxt.debug("Unable to resolve optional forum share link");
        }
        this.setState({ resolvingForumShare: false });
    }

    private getShareableEditors(action?: pxt.CodeCardAction): pxt.CodeCardEditorType[] {
        const { otherActions } = this.props;

        const primaryType = this.getShareActionCardType(action);
        if (!primaryType) return [undefined];

        if (!this.isEditorShareableCardType(primaryType))
            return [undefined];

        const available: pxt.CodeCardEditorType[] = [];

        const addEditor = (editor: pxt.CodeCardEditorType) => {
            if (!editor) return;
            if (available.indexOf(editor) === -1) available.push(editor);
        }

        const addEditorFromAction = (editorAction?: pxt.CodeCardAction) => {
            const actionCardType = this.getShareActionCardType(editorAction);
            if (actionCardType !== primaryType || !this.isSameShareActionGroup(action, editorAction)) return;
            addEditor(this.getActionEditor(actionCardType, editorAction));
        }

        addEditorFromAction(action);
        if (action) addEditorFromAction(undefined);

        for (const otherAction of otherActions || []) addEditorFromAction(otherAction);

        return available;
    }

    private getShareActionCardType(action?: pxt.CodeCardAction): pxt.CodeCardType {
        return action?.cardType || this.props.cardType;
    }

    private isEditorShareableCardType(cardType: pxt.CodeCardType): boolean {
        return cardType === "tutorial" || cardType === "example" || cardType === "codeExample" || cardType === "sharedExample";
    }

    private isSameShareActionGroup(first?: pxt.CodeCardAction, second?: pxt.CodeCardAction): boolean {
        return this.getShareActionCardType(first) === this.getShareActionCardType(second)
            && this.getActionLabel(first) === this.getActionLabel(second);
    }

    private getShareActionForEditor(action?: pxt.CodeCardAction, editor?: pxt.CodeCardEditorType): pxt.CodeCardAction | undefined {
        const primaryType = this.getShareActionCardType(action);
        if (!editor || !this.isEditorShareableCardType(primaryType)) return action;

        const candidates = [action, undefined].concat(this.props.otherActions || []);
        for (const candidate of candidates) {
            const candidateType = this.getShareActionCardType(candidate);
            if (candidateType !== primaryType || !this.isSameShareActionGroup(action, candidate)) continue;
            if (this.getActionEditor(candidateType, candidate) === editor) return candidate;
        }

        return action;
    }

    protected isLink(actionType?: pxt.CodeCardType) {
        return cardIsLink(this.props, actionType);
    }

    protected getUrl() {
        return codeCardUrl(this.props);
    }

    protected getClickLabel(cardType: string) {
        const { youTubeId, youTubePlaylistId } = this.props;
        return codeCardButtonLabel(cardType, youTubeId, youTubePlaylistId);
    }

    protected getActionEditor(type: string, action?: pxt.CodeCardAction): pxt.CodeCardEditorType {
        switch (type) {
            case "tutorial":
            case "example":
                if (action && action.editor) return action.editor;
                return "blocks";
            case "codeExample":
                if (action && action.editor) return action.editor;
                return "js";
            case "sharedExample":
                return action?.editor;
            default:
                return null;
        }
    }

    protected getActionIcon(onClick: any, type: pxt.CodeCardType, editor?: pxt.CodeCardEditorType, actionIcon?: string): JSX.Element {
        const { youTubeId, youTubePlaylistId } = this.props;
        let icon = "file text";
        let ariaLabel = lf("Open code editor");
        if (actionIcon) {
            icon = actionIcon;
        } else {
            switch (type) {
                case "tutorial":
                case "example":
                    icon = "xicon blocks"
                    if (editor) icon = `xicon ${editor}`;
                    break;
                case "codeExample":
                    icon = `xicon ${editor || "js"}`;
                    break;
                case "sharedExample":
                    icon = "pencil"
                    if (editor) icon = `xicon ${editor}`;
                    break;
                case "forumUrl":
                    icon = "comments"
                    ariaLabel = lf("Open Microsoft MakeCode forum");
                    break;
                case "forumExample":
                    icon = "pencil"
                    break;
                case "template":
                default:
                    if (youTubeId || youTubePlaylistId) {
                        icon = "youtube";
                        ariaLabel = lf("Open YouTube video");
                    } else {
                        ariaLabel = lf("Open instructions");
                    }
                    break;
            }
        }
        return this.isLink(type) && type != "forumExample" // TODO (shakao)  migrate forumurl to otherAction json in md
            ? <sui.Link role="link" className="link button attached" icon={icon} href={this.getUrl()} target="_blank" tabIndex={-1} ariaLabel={ariaLabel}/>
            : <sui.Item role="presentation" className="button attached" icon={icon} onClick={onClick} tabIndex={-1} />
    }

    protected getActionTitle(editor: pxt.CodeCardEditorType): string {
        switch (editor) {
            case "py":
                return "Python";
            case "js":
                return "JavaScript";
            case "blocks":
                return lf("Blocks");
            default:
                return null;
        }
    }

    protected getActionCard(text: string, type: pxt.CodeCardType, onClick: any, autoFocus?: boolean, action?: pxt.CodeCardAction, key?: string, actionIcon?: string): JSX.Element {
        const editor = this.getActionEditor(type, action);
        const title = this.getActionTitle(editor);

        return <div className={`card-action ui items ${editor || ""} ${actionIcon ? "custom-icon" : ""}`} key={key}>
            {this.getActionIcon(onClick, type, editor, actionIcon)}
            {title && <div className="card-action-title">{title}</div>}
            {cardActionButton(
                this.props,
                "button attached approve large",
                text,
                type,
                onClick,
                autoFocus,
                title,
                this.linkRef
            )}
        </div>
    }

    protected getActionLabel(action?: pxt.CodeCardAction): string {
        const { cardType, buttonLabel } = this.props;
        if (!action) {
            return buttonLabel ? ts.pxtc.Util.rlf(buttonLabel) : this.getClickLabel(cardType);
        }

        const candidate = (action as any)?.buttonLabel || (action as any)?.label;
        if (candidate) return ts.pxtc.Util.rlf(candidate);

        return this.getClickLabel(action.cardType || cardType);
    }

    protected getShareableActions(): ShareActionOption[] {
        const actions: ShareActionOption[] = [];
        const seen = new Set<string>();
        const seenEditorActionGroups = new Set<string>();
        const primaryType = this.props.cardType;
        const scr = this.props.scr;

        const addAction = (key: string, action?: pxt.CodeCardAction, precomputedUrl?: string) => {
            const shareUrl = precomputedUrl || this.getShareableLink(action);
            const cardType = this.getShareActionCardType(action);

            if (!cardType || !shareUrl || seen.has(shareUrl)) return;

            const actionGroup = `${cardType}:${this.getActionLabel(action)}`;
            if (action?.editor && this.isEditorShareableCardType(cardType) && seenEditorActionGroups.has(actionGroup)) return;

            seen.add(shareUrl);
            if (this.isEditorShareableCardType(cardType)) seenEditorActionGroups.add(actionGroup);

            actions.push({
                key,
                label: this.getActionLabel(action),
                action,
                cardType
            });
        };

        addAction("primary", undefined);

        const otherActions = this.props.otherActions || [];
        for (let i = 0; i < otherActions.length; i++) {
            const action = otherActions[i];
            addAction(`other-${i}-${action.cardType || primaryType}`, action);
        }

        if (primaryType === "forumUrl") {
            const shareUrl = scr?.shareUrl || (this.props as any)?.shareUrl;
            if (shareUrl) {
                const precomputed = this.buildSharedExampleLink(shareUrl);
                addAction("forum-editor", {
                    url: shareUrl,
                    cardType: "sharedExample",
                    editor: undefined,
                    buttonLabel: lf("Open in Editor")
                } as any, precomputed);
            } else {
                const forumEditorLink = this.getForumEditorShareLink();
                if (forumEditorLink) {
                    addAction("forum-editor", {
                        url: forumEditorLink,
                        cardType: "sharedExample",
                        editor: undefined,
                        buttonLabel: lf("Open in Editor")
                    } as any, forumEditorLink);
                }
            }
        }

        return actions;
    }

    protected getShareableLink(action?: pxt.CodeCardAction, overrideEditor?: pxt.CodeCardEditorType): string {
        const editorAction = this.getShareActionForEditor(action, overrideEditor);
        const { cardType: baseCardType, url, scr } = this.props;
        const cardType = editorAction?.cardType || baseCardType;
        if (!cardType) return undefined;

        const relPrefix = (pxt.webConfig?.relprefix || "").replace(/-+$/, "");
        const liveBaseUrl = (pxt.appTarget?.appTheme?.embedUrl || pxt.appTarget?.appTheme?.homeUrl || "").replace(/\/+$/, "");
        const defaultBaseUrl = `${window.location.origin}${relPrefix}`;
        const baseUrl = pxt.BrowserUtils.isPxtElectron() && liveBaseUrl
            ? `${liveBaseUrl}${relPrefix}`
            : defaultBaseUrl;

        const cardUrl = (editorAction?.url || scr?.url || url) as string;
        const defaultEditor = this.getActionEditor(cardType, editorAction);
        const requestedEditor = overrideEditor || editorAction?.editor;
        const includeEditorPrefix = !!requestedEditor
            && (requestedEditor !== defaultEditor || editorAction?.editor === requestedEditor);
        const editorPrefix = includeEditorPrefix ? normalizeEditorPrefix(requestedEditor) : "";

        switch (cardType) {
            case "tutorial": {
                let tutorialPath = (cardUrl || "").trim();
                if (!tutorialPath) return undefined;
                return `${baseUrl}#tutorial:${editorPrefix}${tutorialPath}`;
            }
            case "example":
            case "codeExample": {
                let examplePath = (cardUrl || "").trim();
                if (!examplePath) return undefined;
                return `${baseUrl}#example:${editorPrefix}${examplePath}`;
            }
            case "sharedExample": {
                const raw = cardUrl || (editorAction as any)?.shareUrl || (scr as any)?.shareUrl;
                if (!raw) return undefined;

                const repoId = pxt.github.normalizeRepoId(raw);
                if (repoId) return `${baseUrl}#github:${repoId}`;

                const scriptId = pxt.Cloud.parseScriptId(raw);
                if (scriptId) return `${baseUrl}#pub:${scriptId}`;

                if (/^https?:\/\//i.test(raw)) return raw;
                return undefined;
            }
            default: {
                if (!cardUrl) return undefined;
                if (/^(https?:)?\/\//i.test(cardUrl)) return cardUrl;
                return new URL(cardUrl, baseUrl).toString();
            }
        }

        function normalizeEditorPrefix(editor: string): string {
            const normalized = editor.toLowerCase();
            switch (normalized) {
                case "typescript":
                case "ts":
                case "javascript":
                case "js":
                    return "js:";
                case "python":
                case "py":
                    return "py:";
                case "block":
                case "blocks":
                    return "blocks:";
                default:
                    return "";
            }
        }
    }

    handleDetailClick() {
        const { scr, onClick } = this.props;
        pxt.tickEvent('projects.actions.details', {
            name: scr.name, url: scr.url, cardType: scr.cardType, editor: scr.editor
        }, { interactiveConsent: true })
        onClick(scr);
    }

    handleActionClick(action?: pxt.CodeCardAction) {
        const { scr, onClick } = this.props;
        pxt.tickEvent('projects.actions.click', {
            name: scr.name, url: scr.url, cardType: scr.cardType, editor: scr.editor
        }, { interactiveConsent: true })
        return () => onClick(scr, action);
    }

    async handleOpenForumUrlInEditor() {
        pxt.tickEvent('projects.actions.forum', undefined, { interactiveConsent: true });
        const { url, scr } = this.props;

        let projectId: string;
        if (scr?.shareUrl) {
            projectId = pxt.Cloud.parseScriptId(scr.shareUrl);
        }

        if (!projectId) {
            try {
                projectId = await pxt.discourse.extractSharedIdFromPostUrl(url);
            }
            catch (e) {
                core.handleNetworkError(e);
                return;
            }
        }

        if (projectId) {
            window.location.hash = "pub:" + projectId; // triggers reload
        }
        else {
            core.warningNotification(lf("Oops, we could not find the program in the forum."));
        }
    }

    isYouTubeOnline(): boolean {
        const { youTubeId, youTubePlaylistId } = this.props;
        // check that youtube is reachable
        return (youTubeId || youTubePlaylistId) &&
            this.getData("ping:https://www.youtube.com/favicon.ico");
    }

    componentDidMount() {
        // autofocus on linked action
        if (this.linkRef && this.linkRef.current) {
            this.linkRef.current.focus();
        }
    }

    renderCore() {
        const { name, description, largeImageUrl, videoUrl,
            youTubeId, youTubePlaylistId, buttonLabel, actionIcon, cardType, tags, otherActions } = this.props;

        const highContrast = ThemeManager.isCurrentThemeHighContrast();
        const tagColors: pxt.Map<string> = pxt.appTarget.appTheme.tagColors || {};
        const descriptions = description && description.split("\n");
        const image = !highContrast && (largeImageUrl || (youTubeId && `https://img.youtube.com/vi/${youTubeId}/0.jpg`));
        const video = !highContrast && !pxt.BrowserUtils.isElectron() && !pxt.BrowserUtils.isIOS() && videoUrl;
        const showVideoOrImage = !pxt.appTarget.appTheme.hideHomeDetailsVideo;
        const youTubeWatchUrl = pxt.youtube.watchUrl(youTubeId, youTubePlaylistId);
        const shareActions = pxt.appTarget.appTheme.shareHomepageContent ? this.getShareableActions() : [];
        const selectedShareAction = shareActions.find(action => action.key === this.state.shareDialogActionId) || shareActions[0];
        const shareEditors = this.getShareableEditors(selectedShareAction?.action);
        const shareEditorOptions = shareEditors.filter(e => !!e) as pxt.CodeCardEditorType[];
        const shareDialogEditor = shareEditorOptions.length && shareEditorOptions.indexOf(this.state.shareDialogEditor) !== -1
            ? this.state.shareDialogEditor
            : shareEditorOptions[0];
        const shareUrlForDialog = pxt.appTarget.appTheme.shareHomepageContent && selectedShareAction
            ? this.getShareableLink(selectedShareAction.action, shareDialogEditor)
            : undefined;
        const hasShareActions = pxt.appTarget.appTheme.shareHomepageContent && shareActions.length > 0;
        const showYouTubeButton = !!cardType && !!youTubeWatchUrl && this.isYouTubeOnline();

        let clickLabel: string;
        if (buttonLabel)
            clickLabel = ts.pxtc.Util.rlf(buttonLabel);
        else
            clickLabel = this.getClickLabel(cardType);

        return <>
        <div className="ui grid stackable padded">
            {showVideoOrImage && (video || image) && <div className="imagewrapper">
                {video ? <video className="video" src={video} autoPlay={true} controls={false} loop={true} playsInline={true} />
                    : <div className="image" style={{ backgroundImage: `url("${image}")` }} />}
            </div>}
            <div className="actions column ten wide">
                <div className="segment">
                    {this.getActionCard(clickLabel, cardType, this.handleDetailClick, true, undefined, undefined, actionIcon)}
                    {otherActions && otherActions.map((el, i) => {
                        let onClick = this.handleActionClick(el);
                        let label = el.cardType ? this.getClickLabel(el.cardType) : clickLabel;
                        return this.getActionCard(label, el.cardType || cardType, onClick, false, el, `action${i}`);
                    })}
                    {cardType === "forumUrl" && (!otherActions || otherActions.length == 0) &&
                        // TODO (jwunderl) temporarily disabled in electron re: https://github.com/microsoft/pxt-arcade/issues/2346;
                        // reenable CORS issue is fixed.
                        !pxt.BrowserUtils.isPxtElectron() &&
                        // TODO (shakao) migrate forumurl to otherAction json in md
                        this.getActionCard(lf("Open in Editor"), "forumExample", this.handleOpenForumUrlInEditor)
                    }
                </div>
            </div>
            <div className="project-info column six wide">
                <div className="segment">
                    <div className="header"> {name} </div>
                    {tags && <div className="ui labels">
                        {tags.map(tag => <div className={`ui ${tagColors[tag] || ''} label`}>{pxt.Util.rlf(tag)}
                        </div>)}</div>}
                    <div className="description-container">
                        {descriptions && descriptions.map((desc, index) => {
                            return <p key={`line${index}`} className="detail">
                                {desc}
                            </p>
                        })}
                    </div>
                    {showYouTubeButton &&
                        // show youtube card
                        // thumbnail url `https://img.youtube.com/vi/${youTubeId}/default.jpg`
                        <sui.Link
                            href={youTubeWatchUrl}
                            target="_blank"
                            icon="play"
                            text={lf("Play Video Lesson")}
                            className={`yt-button button attached approve large inverted`}
                            title={lf("Open YouTube video in new window")}
                        />}
                    {hasShareActions &&
                        <Button
                            label={lf("Share")}
                            className={`home-share-button button attached approve large`}
                            onClick={this.showShareDialog}
                            title={lf("Create a link to share this content")} ariaLabel={lf("Create a link to share this content")}
                        />
                    }
                </div>
            </div>
        </div>

        <ShareLinkDialog
            visible={!!this.state.shareDialogVisible}
            shareUrl={shareUrlForDialog}
            onClose={this.hideShareDialog}
        >
            {shareActions.length > 1 &&
                <EditorToggle
                    id="homepage-share-action-toggle"
                    className="slim tablet-compact"
                    items={shareActions.map((action: ShareActionOption) => ({
                        label: action.label,
                        title: lf("Share link for {0}", action.label),
                        focusable: true,
                        onClick: () => this.setShareDialogAction(action.key)
                    }))}
                    selected={Math.max(0, shareActions.findIndex(action => action.key === selectedShareAction?.key))}
                />}
            {shareEditorOptions.length > 1 &&
                <EditorToggle
                    id="homepage-share-editor-toggle"
                    className="slim tablet-compact"
                    items={shareEditorOptions.map((e: pxt.CodeCardEditorType) => ({
                        label: e === "blocks" ? lf("Blocks") : e === "py" ? lf("Python") : lf("JavaScript"),
                        title: e === "blocks" ? lf("Share as Blocks") : e === "py" ? lf("Share as Python") : lf("Share as JavaScript"),
                        focusable: true,
                        onClick: () => this.setShareDialogEditor(e)
                    }))}
                    selected={Math.max(0, shareEditorOptions.indexOf(shareDialogEditor))}
                />}
        </ShareLinkDialog>
        </>;
    }
}

function codeCardButtonLabel(cardType: string, youTubeId?: string, youTubePlaylistId?: string) {
    if (cardType == "tutorial")
        return lf("Start Tutorial");
    else if (cardType == "codeExample" || cardType == "example")
        return lf("Open Example");
    else if (cardType == "file")
        return lf("Open Project");
    else if (cardType == "forumUrl")
        return lf("Open in Forum");
    else if (cardType == "sharedExample")
        return lf("Open in Editor");
    else if (cardType == "template")
        return lf("New Project");
    else if (youTubeId)
        return lf("Watch Video");
    else if (youTubePlaylistId)
        return lf("Watch Playlist");
    return lf("Show Instructions");
}

function cardIsLink(props: Partial<ProjectsDetailProps>, actionType?: pxt.CodeCardType) {
    const { cardType, url, youTubeId, youTubePlaylistId } = props;
    const type = actionType || cardType;

    return isCodeCardWithLink(type) && (youTubeId || youTubePlaylistId || url);

    function isCodeCardWithLink(value: pxt.CodeCardType) {
        switch (value) {
            case "file":
            case "example":
            case "codeExample":
            case "sharedExample":
            case "tutorial":
            case "side":
            case "template":
            case "package":
            case "hw":
                return false;
            case "forumUrl":
            default:
                return true;
        }
    }
}

function codeCardUrl(props: Partial<ProjectsDetailProps>) {
    const { url, youTubeId, youTubePlaylistId } = props;
    return ((youTubeId || youTubePlaylistId) && !url)
        ? pxt.youtube.watchUrl(youTubeId, youTubePlaylistId)
        : ((/^https:\/\//i.test(url)) || (/^\//i.test(url)) ? url : '');
}

function cardActionButton(props: Partial<ProjectsDetailProps>, className: string, text: string, type: pxt.CodeCardType, onClick: any, autoFocus?: boolean, actionTitle?: string, linkRef?: React.RefObject<HTMLAnchorElement>) {
    const asLink = cardIsLink(props, type) && type != "forumExample";
    const label = asLink ? lf("{0}, opens in new window", text) : lf("{0}, opens in {1}", text, actionTitle || lf("Editor"));

    // todo: Left these two specifically with the ui class from semantic
    // because messing with them too much had too many side effects
    // for a side fix (detail card buttons, etc)
    return asLink ? // TODO (shakao)  migrate forumurl to otherAction json in md
        <Link
            ref={autoFocus ? linkRef : undefined}
            href={codeCardUrl(props)}
            target={'_blank'}
            className={`ui ${className} card-action-button-link`}
            title={label} ariaLabel={label}
            tabIndex={0}
        >
            <span className="ui text">{text}</span>
        </Link>
        : <Button
            label={text}
            className={`ui ${className}`}
            onClick={onClick}
            autoFocus={autoFocus}
            title={label} ariaLabel={label}
        />
}

function applyCodeCardAction(projectView: IProjectView, ticSrc: "projects" | "herobanner", scr: pxt.CodeCard, action?: pxt.CodeCardAction) {
    let editor: string = (action && action.editor) || "blocks";
    if (editor == "js") editor = "ts";
    const url = action ? action.url : scr.url;
    const type = action?.cardType || scr.cardType
    const editorPref = editor + "prj";
    pxt.tickEvent(`${ticSrc}.gallery`, { name: scr.name, cardType: type, editor });
    switch (type) {
        case "template":
            const prj = pxt.Util.clone(pxt.appTarget.blocksprj);
            prj.config.dependencies = {}; // clear all dependencies
            chgCode(scr.name, url, true, pxt.BLOCKS_PROJECT_NAME, prj); break;
        case "example": chgCode(scr.name, url, true, editorPref); break;
        case "codeExample": chgCode(scr.name, url, false, editorPref); break;
        case "side":
            projectView.newEmptyProject(scr.name, url);
            break;
        case "tutorial":
            projectView.startActivity({
                activity: "tutorial",
                path: url,
                title: scr.name,
                editor: editorPref
            });
            break;
        case "sharedExample":
            pxt.log("shared example")
            let id = pxt.github.normalizeRepoId(url) || pxt.Cloud.parseScriptId(url);
            if (!id) {
                core.errorNotification(lf("Sorry, the project url looks invalid."));
            } else {
                window.location.hash = "pub:" + id;
            }
            break;
        case "link":
            window.open(((/^https:\/\//i.test(url)) || (/^\//i.test(url)) ? url : ''), "_blank");
            break;
        default:
            const m = /^\/#tutorial:([a-z0A-Z0-9\-\/]+)$/.exec(url); // Tutorial
            if (m) {
                projectView.startActivity({
                    activity: "tutorial",
                    path: m[1]
                });
            }
            else {
                if (scr.youTubeId && !url) // Youtube video
                    return; // Handled by href
                else if (/^https:\/\//i.test(url)) // External video
                    return; // Handled by href
                else if (url) // Docs url, open in new tab
                    if (/^\//i.test(url))
                        return; // Handled by href
                    else
                        core.errorNotification(lf("Sorry, the project url looks invalid."));
                else
                    projectView.newEmptyProject(scr.name.toLowerCase());
            }
    }

    function chgCode(name: string, path: string, loadBlocks: boolean, preferredEditor?: string, template?: pxt.ProjectTemplate) {
        return projectView.startActivity({
            activity: "example",
            path,
            title: name,
            editor: preferredEditor,
            importOptions: { path, name, loadBlocks, prj: template }
        });
    }
}

export interface ImportDialogState {
    visible?: boolean;
}

export class ImportDialog extends data.Component<ISettingsProps, ImportDialogState> {
    constructor(props: ISettingsProps) {
        super(props);
        this.state = {
            visible: false
        }

        this.close = this.close.bind(this);
        this.importHex = this.importHex.bind(this);
        this.importUrl = this.importUrl.bind(this);
        this.cloneGithub = this.cloneGithub.bind(this);
    }

    hide() {
        this.setState({ visible: false });
    }

    close() {
        this.setState({ visible: false });
    }

    show() {
        this.setState({ visible: true });
    }

    private importHex() {
        pxt.tickEvent("projects.import", undefined, { interactiveConsent: true });
        this.hide();
        this.props.parent.showImportFileDialog();
    }

    private importUrl() {
        pxt.tickEvent("projects.importurl", undefined, { interactiveConsent: true });
        this.hide();
        this.props.parent.showImportUrlDialog();
    }

    private async cloneGithub() {
        pxt.tickEvent("github.projects.clone", undefined, { interactiveConsent: true });
        this.hide();
        this.props.parent.showImportGithubDialog();
    }

    renderCore() {
        const { visible } = this.state;
        const targetTheme = pxt.appTarget.appTheme;
        const disableFileAccessinMaciOs = pxt.appTarget.appTheme.disableFileAccessinMaciOs && (pxt.BrowserUtils.isIOS() || pxt.BrowserUtils.isMac());
        const disableFileAccessinAndroid = pxt.appTarget.appTheme.disableFileAccessinAndroid && pxt.BrowserUtils.isAndroid();
        const showImport = pxt.appTarget.cloud && pxt.appTarget.cloud.sharing && pxt.appTarget.cloud.importing;
        const classes = this.props.parent.createModalClasses("importdialog");
        const showCreateGithubRepo = targetTheme.githubEditor
            && !pxt.BrowserUtils.isPxtElectron()
            && pxt.appTarget?.cloud?.cloudProviders?.github;
        const showOpenFiles = pxt.appTarget.compile && !disableFileAccessinMaciOs && !disableFileAccessinAndroid;

        let cardCount = showOpenFiles ? 1 : 0;
        cardCount += showImport ? 1 : 0;
        cardCount += showCreateGithubRepo ? 1 : 0;
        const cardClass = cardCount === 1 ? "one" : cardCount === 2 ? "two" : "three";
        return (
            <sui.Modal isOpen={visible} className={classes} size="small"
                onClose={this.close} dimmer={true}
                closeIcon={true} header={lf("Import")}
                closeOnDimmerClick closeOnDocumentClick closeOnEscape
            >
                <div className={`ui ${cardClass} stackable cards`}>
                    {showOpenFiles &&
                        <codecard.CodeCardView
                            ariaLabel={lf("Open files from your computer")}
                            role="button"
                            icon="upload"
                            iconColor="secondary"
                            name={lf("Import File...")}
                            description={lf("Open files from your computer")}
                            onClick={this.importHex}
                        />
                    }
                    {showImport &&
                        <codecard.CodeCardView
                            ariaLabel={lf("Open a shared project URL or GitHub repo")}
                            role="button"
                            icon="cloud download"
                            iconColor="secondary"
                            name={lf("Import URL...")}
                            description={lf("Open a shared project URL or GitHub repo")}
                            onClick={this.importUrl}
                        />
                    }
                    {showCreateGithubRepo &&
                        <codecard.CodeCardView
                            ariaLabel={lf("Clone or create your own GitHub repository")}
                            role="button"
                            icon="github"
                            iconColor="secondary"
                            name={lf("Your GitHub Repo...")}
                            description={lf("Clone or create your own GitHub repository")}
                            onClick={this.cloneGithub}
                        />
                    }
                </div>
            </sui.Modal>
        )
    }
}

export interface ExitAndSaveDialogState {
    visible?: boolean;
    emoji?: string;
    projectName?: string;
}

export class ExitAndSaveDialog extends data.Component<ISettingsProps, ExitAndSaveDialogState> {
    constructor(props: ISettingsProps) {
        super(props);
        this.state = {
            visible: false,
            emoji: ""
        }

        this.hide = this.hide.bind(this);
        this.handleChange = this.handleChange.bind(this);
        this.save = this.save.bind(this);
        this.skip = this.skip.bind(this);
    }

    hide() {
        this.setState({ visible: false });
    }

    show() {
        pxt.tickEvent('exitandsave.show', undefined, { interactiveConsent: false });
        this.setState({
            projectName: this.props.parent.state.projectName,
            visible: true
        });
    }

    handleChange(name: string) {
        this.setState({
            projectName: name,
            emoji: projectNameToEmoji(name)
        });
    }

    skip() {
        pxt.tickEvent("exitandsave.skip", undefined, { interactiveConsent: true });
        this.hide();
        this.props.parent.openHome();
    }

    save() {
        const { projectName: newName } = this.state;
        this.hide();
        let p = Promise.resolve();
        // save project name if valid change
        if (newName && this.props.parent.state.projectName != newName) {
            pxt.tickEvent("exitandsave.projectrename", { length: newName && newName.length }, { interactiveConsent: true });
            p = p.then(() => this.props.parent.updateHeaderNameAsync(newName));
        }
        p.then(() => {
            this.props.parent.openHome();
        })
    }

    renderCore() {
        const { visible, projectName } = this.state;

        const mobile = pxt.BrowserUtils.isMobile();
        const actions = [
            {
                label: lf("Save"),
                onclick: this.save,
                icon: 'check',
                className: 'approve positive'
            },
            {
                label: lf("Skip"),
                onclick: this.skip
            }
        ];
        const classes = this.props.parent.createModalClasses("exitandsave");
        const prompt = lf("Give your project a name.");

        return (
            <sui.Modal isOpen={visible} className={classes} size="tiny"
                onClose={this.hide} dimmer={true} buttons={actions}
                closeIcon={true} header={lf("Project has no name {0}", this.state.emoji)}
                closeOnDimmerClick closeOnDocumentClick closeOnEscape
            >
                <div>
                    <div className="ui form">
                        <sui.Input ref="filenameinput" id={"projectNameInput"}
                            label={prompt} labelWrapper="p" autoComplete={false}
                            value={projectName || ''} onChange={this.handleChange} onEnter={this.save}
                            selectOnMount={!mobile} autoFocus={!mobile} />
                    </div>
                </div>
            </sui.Modal>
        )
    }
}

export interface NewProjectDialogState {
    name?: string;
    languageRestriction?: pxt.editor.LanguageRestriction;
    emoji?: string;
    visible?: boolean;
}

export class NewProjectDialog extends data.Component<ISettingsProps, NewProjectDialogState> {
    private createProjectCb: (projectState: pxt.editor.ProjectCreationOptions) => void;

    constructor(props: ISettingsProps) {
        super(props);
        this.state = {
            visible: false,
            emoji: "",
            languageRestriction: pxt.editor.LanguageRestriction.Standard
        }
    }

    hide = () => {
        this.setState({ visible: false });
    }

    show = () => {
        pxt.tickEvent('newprojectdialog.show', undefined, { interactiveConsent: false });
        this.setState({
            name: pxt.commands.getDefaultProjectName?.() || "",
            emoji: "",
            visible: true,
            languageRestriction: pxt.editor.LanguageRestriction.Standard
        });
    }

    handleTextChange = (name: string) => {
        this.setState({
            name,
            emoji: projectNameToEmoji(name)
        });
    }

    handleLanguageChange = (lang: string) => {
        this.setState({
            languageRestriction: lang as pxt.editor.LanguageRestriction
        });
    }

    promptUserAsync() {
        this.show();
        return new Promise<pxt.editor.ProjectCreationOptions>(resolve => {
            this.createProjectCb = resolve;
        });
    }

    save = () => {
        const { name, languageRestriction } = this.state;

        this.hide();
        if (this.createProjectCb) {
            this.createProjectCb({
                name,
                languageRestriction
            });
        }

        pxt.tickEvent(
            'newprojectdialog.projectcreate',
            { language: languageRestriction },
            { interactiveConsent: true }
        );
        this.createProjectCb = null;
    }

    onExpandedMenuHide = () => {
        pxt.tickEvent('newprojectdialog.codeoptions.hide');
        // reset language restrictions when user closes the options menu;
        // it's an 'advanced' feature that we want an easy escape hatch for.
        this.setState({
            languageRestriction: pxt.editor.LanguageRestriction.Standard
        });
    }

    onExpandedMenuShow = () => {
        pxt.tickEvent('newprojectdialog.codeoptions.show');
    }

    renderCore() {
        const { visible, name, emoji } = this.state;
        const { python, chooseLanguageRestrictionOnNewProject } = pxt.appTarget.appTheme;

        const actions: sui.ModalButton[] = [
            {
                label: lf("Create"),
                onclick: this.save,
                icon: 'check',
                className: 'approve positive'
            }
        ];

        const mobile = pxt.BrowserUtils.isMobile();
        const langOpts: DropdownItem[] = [
            {
                id: pxt.editor.LanguageRestriction.Standard,
                label: python ? lf("Blocks, {0}, and {1}", "JavaScript", "Python") : lf("Blocks and {0}", "JavaScript"),
                title: python ? lf("Blocks, {0}, and {1}", "JavaScript", "Python") : lf("Blocks and {0}", "JavaScript")
            },
            python && {
                id: pxt.editor.LanguageRestriction.PythonOnly,
                label: lf("{0} Only", "Python"),
                title: lf("{0} Only", "Python")
            },
            {
                id: pxt.editor.LanguageRestriction.JavaScriptOnly,
                label: lf("{0} Only", "JavaScript"),
                title: lf("{0} Only", "JavaScript")
            }
        ];
        const classes = this.props.parent.createModalClasses("newproject");
        const prompt = lf("Give your project a name.");

        return <sui.Modal isOpen={visible} className={classes} size="tiny"
            onClose={this.hide} dimmer={true} buttons={actions}
            closeIcon={true} header={lf("Create a Project {0}", emoji)}
            closeOnDimmerClick closeOnDocumentClick closeOnEscape
        >
            <div>
                <div className="ui form">
                    <sui.Input ref="filenameinput" id={"projectNameInput"}
                        label={prompt} labelWrapper="p" autoComplete={false}
                        value={name || ''} onChange={this.handleTextChange} onEnter={this.save}
                        selectOnMount={!mobile} autoFocus={!mobile} />
                </div>
            </div>
            {chooseLanguageRestrictionOnNewProject && <div>
                <br />
                <sui.ExpandableMenu title={lf("Code options")} onShow={this.onExpandedMenuShow} onHide={this.onExpandedMenuHide}>
                    <Dropdown
                        className="language-restriction-dropdown"
                        id="language-restriction-dropdown"
                        items={langOpts}
                        selectedId={this.state.languageRestriction}
                        onItemSelected={this.handleLanguageChange}
                    />
                </sui.ExpandableMenu>
            </div>}
        </sui.Modal>
    }
}

function projectNameToEmoji(name: string) {
    const untitled = lf("Untitled");

    let emoji = "";
    if (name && untitled.indexOf(name) === -1) {
        const emojis = ["😌", "😄", "😃", "😍"];
        emoji = emojis[Math.min(name.length, emojis.length) - 1];
        const n = name.length >> 1;
        if (n > emojis.length) {
            for (let i = 0; i < Math.min(2, n - emojis.length); ++i) {
                emoji += emojis[emojis.length - 1];
            }
        }
    }

    return emoji;
}


export interface ChooseHwDialogState {
    visible?: boolean;
    skipDownload?: boolean;
}

export class ChooseHwDialog extends data.Component<ISettingsProps, ChooseHwDialogState> {
    private prevGalleries: pxt.CodeCard[] = [];

    constructor(props: ISettingsProps) {
        super(props);
        this.state = {
            visible: false,
            skipDownload: false
        }
        this.close = this.close.bind(this);
    }

    hide() {
        this.setState({ visible: false });
    }

    close() {
        this.setState({ visible: false });
    }

    show(skipDownload?: boolean) {
        this.setState({ visible: true, skipDownload: !!skipDownload });
    }

    private setHwVariant(cfg: pxt.PackageConfig, card: pxt.CodeCard) {
        pxt.tickEvent("projects.choosehwvariant", {
            hwid: cfg.name,
            card: card ? card.name : cfg.name
        }, { interactiveConsent: true });
        this.hide()

        pxt.setHwVariant(cfg.name, card ? card.name : (cfg.description || cfg.name))
        let editor = this.props.parent
        editor.reloadHeaderAsync()
            .then(() => !this.state.skipDownload && editor.compile());
    }

    renderCore() {
        const { visible } = this.state;
        if (!visible) return <div />;

        const variants = pxt.getHwVariants();
        for (const v of variants) {
            if (!v.card)
                v.card = {
                    name: v.description
                }
            const savedV = v
            v.card.onClick = () => this.setHwVariant(savedV, null)
        }

        const targetConfig = this.getData("target-config:") as pxt.TargetConfig;
        const cards = targetConfig?.hardwareOptions?.map(el => {
            const displayCard = { ...el };
            const matchingVariant = variants.find(variant => variant.name === displayCard.variant);
            if (!matchingVariant) {
                // Variant may be experimental hw, ignore this option
                return undefined;
            }

            displayCard.onClick = () => this.setHwVariant(matchingVariant, displayCard);
            return displayCard;
        }).filter(el => !!el);

        return (
            <sui.Modal isOpen={visible} className="hardwaredialog" size="large"
                onClose={this.close} dimmer={true}
                closeIcon={true} header={lf("Choose your hardware")}
                closeOnDimmerClick closeOnDocumentClick closeOnEscape
            >
                <div className="group">
                    <div className="ui cards centered" role="listbox">
                        {cards?.map(card =>
                            <codecard.CodeCardView
                                key={'card' + card.name}
                                name={card.name}
                                ariaLabel={card.name}
                                description={pxt.Util.rlf(`{id:hardware-description}${card.description}`)}
                                imageUrl={card.imageUrl}
                                learnMoreUrl={card.url}
                                onClick={card.onClick}
                            />
                        )}
                        {variants.filter(cfg => !cfg.hideHwVariantCard).map(cfg =>
                            <codecard.CodeCardView
                                key={'variant' + cfg.name}
                                name={cfg.card.name}
                                ariaLabel={cfg.card.name}
                                description={cfg.card.description}
                                imageUrl={cfg.card.imageUrl}
                                learnMoreUrl={cfg.card.learnMoreUrl}
                                onClick={cfg.card.onClick}
                            />
                        )}
                    </div>
                </div>
                <p>
                    <br /><br />
                    {lf("No hardware? Or want to add some?")}
                    {" "}
                    <a className="small" href={`/hardware`} target="_blank" rel="noopener noreferrer"
                        aria-label={lf("Learn more about hardware")}>{lf("Learn more!")}</a>
                </p>
            </sui.Modal>
        )
    }
}
