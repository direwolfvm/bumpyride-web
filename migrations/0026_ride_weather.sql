-- Ride weather: the WeatherKit readings iOS saves while recording
-- (Ride.weatherSamples, bumpy-ride/docs/WEATHER_IOS_HANDOFF.md), and
-- per-ride weather stats for the weather achievements
-- (src/lib/weather.ts).
--
-- Purely additive. Rides from apps that don't send weather have no
-- readings and no stats row; nothing else about them changes.

-- Three-state, like close_calls_supported / other_events_supported:
--   FALSE  no upload has ever carried weatherSamples (older app, or
--          the ride predates the feature). Export omits the key.
--   TRUE   an upload carried the array; the rows below are its
--          contents (possibly none).
ALTER TABLE rides
  ADD COLUMN IF NOT EXISTS weather_samples_supported BOOLEAN NOT NULL DEFAULT FALSE;

-- Stored as sent, for round-trip on restore. Units are the wire units.
CREATE TABLE IF NOT EXISTS ride_weather_samples (
  ride_uuid              UUID             NOT NULL REFERENCES rides(ride_uuid) ON DELETE CASCADE,
  idx                    INTEGER          NOT NULL,
  timestamp              TIMESTAMPTZ      NOT NULL,
  temperature_c          DOUBLE PRECISION NOT NULL,
  apparent_temperature_c DOUBLE PRECISION NOT NULL,
  wind_speed_mps         DOUBLE PRECISION NOT NULL,
  wind_direction_deg     DOUBLE PRECISION NOT NULL,
  wind_gust_mps          DOUBLE PRECISION,
  -- WeatherKit WeatherCondition raw value, verbatim. Open set: never
  -- an enum, so a newer app's new case can't be rejected.
  condition              TEXT             NOT NULL CHECK (char_length(condition) BETWEEN 1 AND 64),
  PRIMARY KEY (ride_uuid, idx)
);

-- Distance (meters) the ride covered in each band. A row exists only
-- when at least one moving stretch had a usable reading. Recomputed on
-- every upload of the ride from its points and stored readings.
CREATE TABLE IF NOT EXISTS ride_weather_stats (
  ride_uuid   UUID             PRIMARY KEY REFERENCES rides(ride_uuid) ON DELETE CASCADE,
  cold_m      DOUBLE PRECISION NOT NULL,  -- feels-like <= 40 F
  heat_m      DOUBLE PRECISION NOT NULL,  -- feels-like 86-100 F
  head6_m     DOUBLE PRECISION NOT NULL,  -- head-on wind >= 6 mph
  head8_m     DOUBLE PRECISION NOT NULL,  -- >= 8 mph
  head10_m    DOUBLE PRECISION NOT NULL,  -- >= 10 mph
  tail8_m     DOUBLE PRECISION NOT NULL,  -- tailwind >= 8 mph
  covered_m   DOUBLE PRECISION NOT NULL,  -- moving distance with a reading
  computed_at TIMESTAMPTZ      NOT NULL DEFAULT now()
);
