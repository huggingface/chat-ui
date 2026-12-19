/**
 * Match a concrete MIME type against an allowlist that may contain wildcards
 * ("image/*" for any subtype, or a wildcard type). Shared by every entry point
 * that accepts user files (paste, drop, programmatic attachments) so they all
 * agree on what is allowed.
 *
 * MIME types are case-insensitive and may carry parameters
 * ("image/png; charset=binary"), and allowlist entries can come from
 * configuration with stray whitespace or casing, so both sides are
 * normalized before comparing.
 */
function parseMimeType(value: string): [string | undefined, string | undefined] {
	const [type, subtype] = value.split(";")[0].trim().toLowerCase().split("/");
	return [type?.trim(), subtype?.trim()];
}

export function mimeMatchesAllowlist(mime: string, allowlist: readonly string[]): boolean {
	const [type, subtype] = parseMimeType(mime);
	return allowlist.some((allowed) => {
		const [allowedType, allowedSubtype] = parseMimeType(allowed);
		return (
			(allowedType === "*" || allowedType === type) &&
			(allowedSubtype === "*" || allowedSubtype === subtype)
		);
	});
}
