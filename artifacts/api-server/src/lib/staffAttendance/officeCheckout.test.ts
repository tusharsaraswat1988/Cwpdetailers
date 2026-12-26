import { describe, expect, it } from "vitest";
import { validateOfficeCheckout } from "./officeCheckout";

describe("two-punch attendance office checkout", () => {
  it("accepts a check-out at the assigned office", () => {
    expect(validateOfficeCheckout(25.3176, 83.0062, 25.3176, 83.0062, 150).distanceMeters).toBe(0);
  });
  it("rejects a check-out away from the assigned office", () => {
    expect(() => validateOfficeCheckout(25.35, 83.03, 25.3176, 83.0062, 150))
      .toThrow(/assigned office/);
  });
});
