export const NAMES_SHOWN = 5;

export const conjunction = new Intl.ListFormat("en-GB");

/** "a, b and c", or the first five "and 3 more". `names` can stop at five if `total` says how many there are. */
export function nameList(names: string[], total = names.length): string {
	const more = total - NAMES_SHOWN;
	return conjunction.format(more > 0 ? [...names.slice(0, NAMES_SHOWN), `${more} more`] : names);
}
