/** Counts active handshakes as well as calls. A saturated connection never queues. */
export class ConnectionCapacity {
  readonly #byPerson = new Map<string, number>();
  readonly #maxOpen: number;
  readonly #maxPerPerson: number;
  #open = 0;

  constructor(maxOpen = 50, maxPerPerson = 3) {
    if (![maxOpen, maxPerPerson].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("invalid-connection-cap");
    this.#maxOpen = maxOpen;
    this.#maxPerPerson = maxPerPerson;
  }

  acquire(person: string) {
    const count = this.#byPerson.get(person) ?? 0;
    if (this.#open >= this.#maxOpen || count >= this.#maxPerPerson) throw new Error("connection-busy");
    this.#open++;
    this.#byPerson.set(person, count + 1);
    return () => {
      const remaining = (this.#byPerson.get(person) ?? 1) - 1;
      if (remaining) this.#byPerson.set(person, remaining);
      else this.#byPerson.delete(person);
      this.#open--;
    };
  }
}
