/**
 * Canonical boundary guards for untrusted JSON (ACP params, MCP requests, env scope).
 *
 * This is the package's single type-guard module; do not recreate these checks at
 * individual call sites. Values narrow to `Record<string, unknown>`; fields remain
 * unknown and are validated by the caller.
 */

/** Thrown when a boundary value has the wrong shape. */
export class BoundaryError extends Error {
	constructor(label: string, detail: string) {
		super(`${label}: ${detail}`);
		this.name = "BoundaryError";
	}
}

/** Returns a non-null, non-array object, or `undefined` for other values. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

/** Requires a non-null, non-array object. */
export function expectObject(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new BoundaryError(label, "expected an object");
	}
	return value as Record<string, unknown>;
}

/** Requires a string. */
export function expectString(value: unknown, label: string): string {
	if (typeof value !== "string") throw new BoundaryError(label, "expected a string");
	return value;
}

/** Requires an array. */
export function expectArray(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) throw new BoundaryError(label, "expected an array");
	return value;
}

/** Requires an array of strings. */
export function expectStringArray(value: unknown, label: string): string[] {
	const array = expectArray(value, label);
	if (array.some(item => typeof item !== "string")) {
		throw new BoundaryError(label, "expected an array of strings");
	}
	return array as string[];
}

/** Reads an optional string field from a validated object. */
export function optionalStringField(
	object: Record<string, unknown>,
	key: string,
	label: string,
): string | undefined {
	const value = object[key];
	if (value === undefined) return undefined;
	return expectString(value, `${label}.${key}`);
}

/** Reads an optional non-negative integer field. */
export function optionalNonNegativeIntField(
	object: Record<string, unknown>,
	key: string,
	label: string,
): number | undefined {
	const value = object[key];
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new BoundaryError(`${label}.${key}`, "expected a non-negative integer");
	}
	return value;
}

/** Reads an optional boolean field. */
export function optionalBooleanField(
	object: Record<string, unknown>,
	key: string,
	label: string,
): boolean | undefined {
	const value = object[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new BoundaryError(`${label}.${key}`, "expected a boolean");
	return value;
}
