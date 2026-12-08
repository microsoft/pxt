// Pixel Art Categories -- Add new categories here!
// lf("People")
// lf("Animals")
// lf("Food")
// lf("Dungeon")
// lf("Forest")
// lf("Space")
// lf("Aquatic")
// lf("Buildings")
// lf("Furniture")
// lf("Electronics")
// lf("Transportation")
// lf("Swamp")
// lf("Sports")
// lf("Background")
// lf("tile")
// lf("dialog")

/**
 * Collects the category tags to offer in the gallery filter, sorted by the label shown to the user.
 * Tags added by packages are left out; they're for block and grid picker filters, not for people to pick.
 */
export function getGalleryFilterTags(assets: pxt.Asset[], ignoredTags: string[], getLabel: (tag: string) => string, locale?: string): string[] {
    const collectedTags: string[] = [];
    for (const asset of assets) {
        for (const tag of asset.meta.tags || []) {
            if (pxt.sprite.isPackageTag(tag)) continue;
            const sanitizedTag = (tag.indexOf("?") === 0 && tag.length > 1 ? tag.substring(1) : tag).toLowerCase();
            if (ignoredTags.indexOf(sanitizedTag) < 0 && collectedTags.indexOf(sanitizedTag) < 0) {
                collectedTags.push(sanitizedTag);
            }
        }
    }
    return sortGalleryTags(collectedTags, getLabel, locale);
}

/**
 * Returns a copy of the given gallery category tags ordered alphabetically by the
 * label shown to the user, so the filter list is stable and easy to scan in any language.
 */
export function sortGalleryTags(tags: string[], getLabel: (tag: string) => string, locale?: string): string[] {
    return tags
        .map(tag => ({ tag, label: getLabel(tag) }))
        .sort((a, b) => a.label.localeCompare(b.label, locale) || a.tag.localeCompare(b.tag))
        .map(entry => entry.tag);
}
