// Fills {placeholders} in a text block. An unknown or missing placeholder
// throws, so a typo in the wording can never reach a client as "{ownerNmae}".

export type Values = Record<string, string>;

export function fill(template: string, values: Values): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = values[key];
    if (v === undefined) throw new Error(`no value for {${key}}`);
    return v;
  });
}
