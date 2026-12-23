/** Checks that can also say what they check for, as JSON Schema. No server imports: the console runs them too. */

export type Schema = { readonly [key: string]: unknown };

export interface Check<T> {
	/** Returns the value with only the fields it knows, or throws {@link BadInput} naming `at`. */
	(value: unknown, at?: string): T;
	readonly schema: Schema;
	/** A field this checks may be left out. */
	readonly optional?: true;
}

export type Infer<C> = C extends Check<infer T> ? T : never;

export type Shape = Record<string, Check<unknown>>;
type Fields<S extends Shape> = { [K in keyof S as undefined extends Infer<S[K]> ? never : K]: Infer<S[K]> } & {
	[K in keyof S as undefined extends Infer<S[K]> ? K : never]?: Infer<S[K]>;
};
/** The same object type, written out, so that an editor shows its fields. */
export type Checked<S extends Shape> = { [K in keyof Fields<S>]: Fields<S>[K] };

export interface ObjectCheck<S extends Shape> extends Check<Checked<S>> {
	readonly shape: S;
}

export class BadInput extends Error {}

function check<T>(schema: Schema, run: (value: unknown, at: string) => T): Check<T> {
	return Object.assign((value: unknown, at = "value") => run(value, at), { schema });
}

export function text(options: { pattern?: RegExp; max?: number; format?: string; test?: (value: string) => boolean } = {}): Check<string> {
	const { pattern, max = pattern ? undefined : 512, format, test } = options;
	const schema: Schema = {
		type: "string",
		...(pattern && { pattern: pattern.source }),
		...(max !== undefined && { maxLength: max }),
		...(format && { format }),
	};
	return check(schema, (value, at) => {
		if (typeof value !== "string" || (max !== undefined && value.length > max) || (pattern && !pattern.test(value)) || (test && !test(value))) {
			throw new BadInput(`${at} is not valid`);
		}
		return value;
	});
}

export function int(min = 0, max = Number.MAX_SAFE_INTEGER): Check<number> {
	return check({ type: "integer", minimum: min, ...(max !== Number.MAX_SAFE_INTEGER && { maximum: max }) }, (value, at) => {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new BadInput(`${at} must be a whole number from ${min} to ${max}`);
		return value;
	});
}

export const bool: Check<boolean> = check({ type: "boolean" }, (value, at) => {
	if (typeof value !== "boolean") throw new BadInput(`${at} must be true or false`);
	return value;
});

export function choice<const T extends string | number>(...values: T[]): Check<T> & { readonly values: readonly T[] } {
	const run = check({ type: typeof values[0] === "number" ? "integer" : "string", enum: values }, (value, at) => {
		const found = values.find(item => item === value);
		if (found === undefined) throw new BadInput(`${at} must be one of ${values.join(", ")}`);
		return found;
	});
	return Object.assign(run, { values });
}

export function optional<T>(inner: Check<T>): Check<T | undefined> {
	const run = check(inner.schema, (value, at) => (value === undefined || value === null ? undefined : inner(value, at)));
	return Object.assign(run, { optional: true as const });
}

export function list<T>(item: Check<T>, max?: number): Check<T[]> {
	return check({ type: "array", items: item.schema, ...(max !== undefined && { maxItems: max }) }, (value, at) => {
		if (!Array.isArray(value) || (max !== undefined && value.length > max)) throw new BadInput(`${at} must be a list${max === undefined ? "" : ` of at most ${max}`}`);
		return value.map((each, i) => item(each, `${at}[${i}]`));
	});
}

export function object<S extends Shape>(shape: S): ObjectCheck<S> {
	const fields = Object.entries(shape);
	const required = fields.filter(([, field]) => !field.optional).map(([name]) => name);
	const run = check(
		{
			type: "object",
			properties: Object.fromEntries(fields.map(([name, field]) => [name, field.schema])),
			...(required.length > 0 && { required }),
			additionalProperties: false,
		},
		(value, at) => {
			if (typeof value !== "object" || value === null || Array.isArray(value)) throw new BadInput(`${at} must be an object`);
			const out: Record<string, unknown> = {};
			for (const [name, field] of fields) {
				const found = field(Reflect.get(value, name), name);
				if (found !== undefined) out[name] = found;
			}
			// The mapped type is what the loop builds, which the compiler cannot follow.
			return out as Checked<S>;
		},
	);
	return Object.assign(run, { shape });
}

/** A string that stands for the whole output, such as lines of JSON. */
export const raw: Check<string> = check({ type: "string" }, (value, at) => {
	if (typeof value !== "string") throw new BadInput(`${at} must be text`);
	return value;
});
