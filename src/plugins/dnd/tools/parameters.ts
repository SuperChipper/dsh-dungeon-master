/** 同一套工具参数在 0.2 与 0.4 宿主上均发布为普通 JSON Schema。 */
function describe<T extends object>(field: T, description?: string) {
  return description === undefined ? field : { ...field, description };
}

export const text = (description?: string) => describe({ type: 'string' }, description);
export const integer = (description?: string) => describe({ type: 'integer' }, description);
export const flag = (description?: string) => describe({ type: 'boolean' }, description);
export const object = (description?: string) => describe({ type: 'object' }, description);
export const strings = (description?: string) => describe({ type: 'array', items: text() }, description);
export const choice = (values: readonly string[], description?: string) => describe({ type: 'string', enum: values }, description);

export function map(values: object, description: string) {
  return { type: 'object', additionalProperties: values, description };
}

export function rows(description: string, required: string[], properties: Record<string, unknown>) {
  return { type: 'array', description, items: { type: 'object', properties, required, additionalProperties: false } };
}
