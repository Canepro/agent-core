/** A schema or table name the service writes into SQL: a plain lower-case identifier, so double quotes around it need no escaping. */
export function isPlainName(name: string): boolean {
  return /^[a-z_][a-z0-9_]{0,62}$/.test(name);
}
