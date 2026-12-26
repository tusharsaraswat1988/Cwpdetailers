-- Two-punch attendance: field check-in, office check-out.
-- Configure real coordinates per branch; never guess or backfill office locations.
ALTER TABLE branches ADD COLUMN IF NOT EXISTS office_latitude double precision;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS office_longitude double precision;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS office_geofence_radius_meters integer NOT NULL DEFAULT 150;
