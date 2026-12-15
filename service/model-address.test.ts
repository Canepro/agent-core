import { describe, expect, it } from "vitest";
import { holdsAddressCredential } from "./model-address.ts";

// The one model address rule (model-address.ts): no user info, query or fragment. Every address is synthetic.

describe("a model address", () => {
  it("holds a credential with user info, an empty one included, a query or a fragment, and none without them", () => {
    const refused = [
      "https://u:k@h/v1", "https://u@h", "https://:k@h", "https://@h/v1", "https://:@h/v1",
      "https://h/v1?key=x", "https://h/v1?", "https://h/v1#x",
      // The parser removes tab, newline and carriage return anywhere, so an empty user info can hide behind one.
      "https:/\t/@h", "https:\t//@h", "https:/\n/@h", "https:\r//@h",
    ];
    for (const text of refused) expect(holdsAddressCredential(text), text).toBe(true);
    for (const text of ["https://h/v1", "http://10.0.0.5:8080/v1", "https://h/v1/@scope"]) expect(holdsAddressCredential(text), text).toBe(false);
  });
});
