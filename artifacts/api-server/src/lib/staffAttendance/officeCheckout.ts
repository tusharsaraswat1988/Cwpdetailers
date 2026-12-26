import { distanceMeters, isWithinRadius } from "../dcms/geoFence";
import { LocationValidationError } from "../staffLocation/locationService";

/** Apply office geofencing only to end-of-day check-out, not morning field check-in. */
export function validateOfficeCheckout(
  staffLatitude: number, staffLongitude: number,
  officeLatitude: number, officeLongitude: number,
  radiusMeters = 150,
) {
  const distance = distanceMeters(staffLatitude, staffLongitude, officeLatitude, officeLongitude);
  if (!isWithinRadius(staffLatitude, staffLongitude, officeLatitude, officeLongitude, radiusMeters)) {
    throw new LocationValidationError(
      `Check-out must be at your assigned office (currently ${Math.round(distance)}m away).`,
      "GEOFENCE_FAILED",
      { distanceMeters: Math.round(distance), requiredRadiusMeters: radiusMeters },
    );
  }
  return {
    distanceMeters: distance,
    geoFenceRadiusMeters: radiusMeters,
    targetLatitude: officeLatitude,
    targetLongitude: officeLongitude,
  };
}
