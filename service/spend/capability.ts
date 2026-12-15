// The pinned capability for unpaid OpenRouter key reads (`health-models` and
// `key-limit-read`): one purpose, method GET, one exact URL, no body, a
// monotonic expiry and a single use, committed synchronously immediately
// before the key is revealed and the request leaves.

/** Fixed OpenRouter key-limit read URL (design §§2.2, 4.6, 4.7, 16). */
export const OPENROUTER_KEY_LIMIT_URL = "https://openrouter.ai/api/v1/key";

/** Maximum response size accepted for a `key-limit-read` response (16 KiB, design §2.2). */
export const KEY_LIMIT_MAX_BYTES = 16 * 1024;

export type KeyReadPurpose = "health-models" | "key-limit-read";

export interface KeyReadCapabilityTerms {
  readonly purpose: KeyReadPurpose;
  readonly url: string;
  /** Monotonic expiry in milliseconds, against `performance.now()`. */
  readonly expiresAt: number;
}

/**
 * Single-use pinned capability for unpaid model key-read probes (`health-models`
 * and `key-limit-read`, design §§2.2, 4.6, 4.7). Binds one purpose, method `GET`,
 * one exact URL, zero request body, and a monotonic expiry.
 */
export class KeyReadCapability {
  readonly purpose: KeyReadPurpose;
  readonly method = "GET" as const;
  readonly url: string;
  readonly expiresAt: number;
  #used = false;
  #void = false;

  constructor(terms: KeyReadCapabilityTerms) {
    let parsed: URL;
    try {
      parsed = new URL(terms.url);
    } catch {
      throw new Error("key-read-destination-refused");
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      throw new Error("key-read-destination-refused");
    }
    if (terms.purpose === "key-limit-read") {
      if (parsed.href !== OPENROUTER_KEY_LIMIT_URL) throw new Error("key-read-destination-refused");
    } else {
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.pathname.endsWith("/models")) {
        throw new Error("key-read-destination-refused");
      }
    }
    if (!Number.isFinite(terms.expiresAt)) {
      throw new Error("key-read-capability-expired");
    }
    this.purpose = terms.purpose;
    this.url = parsed.href;
    this.expiresAt = terms.expiresAt;
  }

  /**
   * Synchronous single-use commit immediately before key reveal / inner fetch.
   * Refuses any method other than GET, any request body, any URL/purpose
   * mismatch, expiry, or reuse.
   */
  commit(request: {
    readonly purpose: string;
    readonly method: string;
    readonly url: string;
    readonly hasBody: boolean;
    readonly now?: number;
  }): void {
    const refuse = (reason: string): never => {
      this.#void = true;
      throw new Error(reason);
    };
    if (this.#used || this.#void) refuse("key-read-capability-used");
    if (request.purpose !== this.purpose) refuse("key-read-purpose-mismatch");
    if (request.method.toUpperCase() !== "GET") refuse("key-read-method-refused");
    if (request.hasBody) refuse("key-read-body-refused");
    if (request.url !== this.url) refuse("key-read-destination-refused");
    const now = request.now ?? performance.now();
    if (now >= this.expiresAt) refuse("key-read-capability-expired");
    this.#used = true;
  }

  void(): void { this.#void = true; }
  get used(): boolean { return this.#used; }
  get voided(): boolean { return this.#void; }
}
