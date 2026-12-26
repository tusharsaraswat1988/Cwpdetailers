import { VALID_GPS_UNAVAILABLE_REASONS } from "./geoFence";

export type VisitGpsStatus = "recorded" | "basement_fallback" | "missing";

export function visitGpsStatus(visit: { latitude?: number | null; longitude?: number | null; exifJson?: unknown }): VisitGpsStatus {
  const exif = visit.exifJson as { requiresAudit?: boolean; auditReason?: string } | null | undefined;
  if (exif?.requiresAudit === true && VALID_GPS_UNAVAILABLE_REASONS.some(reason => reason === exif.auditReason)) return "basement_fallback";
  const { latitude: lat, longitude: lng } = visit;
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat !== 0 || lng !== 0) ? "recorded" : "missing";
}
