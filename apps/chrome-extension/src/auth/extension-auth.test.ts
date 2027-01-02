import { RelayError } from "@exterioragentprotocol/sdk/client";
import { describe, expect, it } from "vitest";
import { formatAuthError, isUnauthorizedRelayError } from "./extension-auth";

describe("extension auth error formatting", () => {
  it("explains 401 unauthorized relay errors clearly", () => {
    const err = new RelayError("unauthorized", 401, "Sign in again.");
    expect(isUnauthorizedRelayError(err)).toBe(true);
    expect(formatAuthError(err)).toContain("session expired or was revoked");
  });

  it("unwraps opaque Sign in again errors using OAuth cause details", () => {
    const cause = Object.assign(new Error("response error"), {
      error: "invalid_grant",
      error_description: "Authorization code expired",
    });
    const wrapped = new Error("Sign in again.", { cause });
    expect(formatAuthError(wrapped)).toBe("Authorization code expired (invalid_grant).");
  });

  it("surfaces underlying cause message when OAuth fields are absent", () => {
    const wrapped = new Error("Sign in again.", {
      cause: new Error("unexpected iss parameter"),
    });
    expect(formatAuthError(wrapped)).toBe("unexpected iss parameter");
  });
});
