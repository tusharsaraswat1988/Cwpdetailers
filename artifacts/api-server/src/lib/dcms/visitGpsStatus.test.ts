import { describe, expect, it } from "vitest";
import { visitGpsStatus } from "./visitGpsStatus";
describe("DCC GPS evidence", () => {
  it("reads persisted visit coordinates", () => expect(visitGpsStatus({ latitude: 25.3, longitude: 83 })).toBe("recorded"));
  it("does not treat zero or absent coordinates as GPS", () => {
    expect(visitGpsStatus({ latitude: 0, longitude: 0 })).toBe("missing");
    expect(visitGpsStatus({ latitude: null, longitude: 83 })).toBe("missing");
    expect(visitGpsStatus({ latitude: 100, longitude: 83 })).toBe("missing");
  });
  it("preserves audited basement fallback", () => expect(visitGpsStatus({ latitude: 0, longitude: 0, exifJson: { requiresAudit: true, auditReason: "underground_basement_no_signal" } })).toBe("basement_fallback"));
});
