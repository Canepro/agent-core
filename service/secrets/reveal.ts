// The weak keys let the last config, consumer or in-flight request release its value.
const values = new WeakMap<Secret, string>();
export class Secret {
  constructor(value: string) {
    values.set(this, value);
    Object.freeze(this);
  }
  toString() { return "[secret]"; }
  toJSON() { return "[secret]"; }
}
export const seal = (value: string | Secret) => typeof value === "string" ? new Secret(value) : value;
export function reveal(secret: Secret | string): string {
  if (typeof secret === "string") return secret;
  const value = values.get(secret);
  if (value === undefined) throw new Error("slot-unavailable");
  return value;
}
