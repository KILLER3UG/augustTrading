/** Reads the fields of a change that an agent sends. Agents write names both ways, `alertSound` and `alert_sound`. */

export type Patch = Record<string, unknown>;

type FieldType = 'string' | 'number' | 'boolean';
type ValueOf<T extends FieldType> = T extends 'string' ? string : T extends 'number' ? number : boolean;

const snakeCase = (name: string): string => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

/** The first of these fields that holds the right type. Another type counts as not given. */
const fieldOf = <T extends FieldType>(type: T) => (patch: Patch, ...names: string[]): ValueOf<T> | undefined =>
    names
        .flatMap(name => [name, snakeCase(name)])
        .map(key => patch[key])
        .find((value): value is ValueOf<T> => typeof value === type && (type !== 'number' || Number.isFinite(value)));

export const textField = fieldOf('string');
export const numberField = fieldOf('number');
export const booleanField = fieldOf('boolean');

const FIELD_READERS = { string: textField, number: numberField, boolean: booleanField };

/** Only the listed fields, each under its own name and only when it was given. */
export const pickFields = <Shape extends Record<string, FieldType>>(
    patch: Patch,
    shape: Shape,
): { [Name in keyof Shape]?: ValueOf<Shape[Name]> } =>
    Object.fromEntries(Object.entries(shape).flatMap(([name, type]) => {
        const value = FIELD_READERS[type](patch, name);
        return value === undefined ? [] : [[name, value]];
    })) as { [Name in keyof Shape]?: ValueOf<Shape[Name]> };

export const trimmedField = (patch: Patch, ...names: string[]): string => (textField(patch, ...names) ?? '').trim();

export const objectFrom = (value: unknown): Patch =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Patch : {};

export const textList = (value: unknown): string[] | undefined =>
    Array.isArray(value) ? value.map(String).filter(Boolean) : undefined;
