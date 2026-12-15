/** Release events explicitly so a test can exercise every order without sleeping. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function orders<T>(events: readonly T[]): T[][] {
  if (events.length === 0) return [[]];
  return events.flatMap((event, index) =>
    orders(events.filter((_, i) => i !== index)).map((rest) => [event, ...rest]));
}
