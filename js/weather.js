/* ============================================================
   WeatherNow — js/weather.js
   ------------------------------------------------------------
   THE DATA LAYER. Talks to Open-Meteo and nothing else.

   Rules for this file:
     • No DOM. No document.*, no innerHTML, no element access.
     • Every failure throws a WeatherError with a stable `code`,
       so the UI can decide what message to show.
     • Functions return plain JavaScript objects with friendly
       property names, never raw API JSON.

   APIs used (both free, no API key required):
     Geocoding : https://geocoding-api.open-meteo.com/v1/search
     Forecast  : https://api.open-meteo.com/v1/forecast

   Public surface (window.WeatherAPI is NOT needed — these are
   top-level bindings shared by the other scripts):
     WeatherAPI.geocodeCity(name, options)
     WeatherAPI.fetchForecast(lat, lon, options)
     WeatherAPI.describeWeatherCode(code, isDay)
     WeatherAPI.degreesToCompass(degrees)
     WeatherAPI.WMO_CODES
     WeatherAPI.WeatherError
   ============================================================ */

const WeatherAPI = (() => {
  "use strict";

  /* ----------------------------------------------------------
     1. CONFIGURATION
     Endpoints and query fields live in one place. If Open-Meteo
     changes a field name, this is the only block to edit.
     ---------------------------------------------------------- */

  const GEOCODING_ENDPOINT = "https://geocoding-api.open-meteo.com/v1/search";
  const FORECAST_ENDPOINT = "https://api.open-meteo.com/v1/forecast";

  /** Cancel a request that takes longer than this many milliseconds. */
  const DEFAULT_TIMEOUT_MS = 10000;

  /** Ask for a handful of matches so small towns are still found. */
  const GEOCODE_RESULT_LIMIT = 5;

  // `current=` fields: right now, at the requested coordinates.
  const CURRENT_FIELDS = [
    "temperature_2m",
    "relative_humidity_2m",
    "apparent_temperature",
    "is_day",
    "precipitation",
    "weather_code",
    "wind_speed_10m",
    "wind_direction_10m",
  ];

  // `daily=` fields: one entry per day, for 7 days.
  const DAILY_FIELDS = [
    "weather_code",
    "temperature_2m_max",
    "temperature_2m_min",
    "sunrise",
    "sunset",
    "precipitation_probability_max",
  ];

  /* ----------------------------------------------------------
     2. ERROR TYPE
     A custom error lets the UI check `error.code` instead of
     matching on message text.
     ---------------------------------------------------------- */

  class WeatherError extends Error {
    /**
     * @param {string} message  Human-readable, safe to show to the user.
     * @param {{ code?: string, status?: number, cause?: unknown }} [details]
     */
    constructor(message, details = {}) {
      super(message);
      this.name = "WeatherError";

      /**
       * Possible values:
       *   "empty-input"       - search box was blank
       *   "city-not-found"    - geocoding returned zero matches
       *   "invalid-coordinates" - bad latitude/longitude passed in
       *   "timeout"           - request exceeded the time limit
       *   "aborted"           - caller cancelled it (e.g. new search)
       *   "network"           - offline / DNS / connection refused
       *   "http"              - server replied with a non-2xx status
       *   "invalid-data"      - response was not the shape we expect
       */
      this.code = details.code || "unknown";
      this.status = details.status || 0;
      this.cause = details.cause;
    }
  }

  /* ----------------------------------------------------------
     3. SMALL VALIDATION HELPERS
     `JSON.parse` gives us `unknown`. These functions check the
     shape before the rest of the app trusts it.
     ---------------------------------------------------------- */

  function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
  }

  function assertNumber(value, fieldName) {
    if (!isFiniteNumber(value)) {
      throw new WeatherError(
        "The weather service sent an unexpected response. Please try again.",
        { code: "invalid-data" }
      );
    }
  }

  function assertString(value, fieldName) {
    if (typeof value !== "string" || value.length === 0) {
      throw new WeatherError(
        "The weather service sent an unexpected response. Please try again.",
        { code: "invalid-data" }
      );
    }
  }

  /* ----------------------------------------------------------
     4. requestJSON — the single network entry point
     ----------------------------------------------------------
     Responsibilities:
       • one AbortController for the timeout,
       • one AbortController to honour a caller's cancel signal,
       • convert every failure mode into a WeatherError,
       • parse JSON safely.

     @param {string} url
     @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
     @returns {Promise<any>} parsed JSON
     ---------------------------------------------------------- */
  async function requestJSON(url, options = {}) {
    const { signal: callerSignal, timeoutMs = DEFAULT_TIMEOUT_MS } = options;

    // Already cancelled before we started — do not touch the network.
    if (callerSignal && callerSignal.aborted) {
      throw new WeatherError("The request was cancelled.", { code: "aborted" });
    }

    // `controller` is our internal brake: the timeout pulls it, and
    // we forward the caller's cancel into it as well. Aborting it
    // makes fetch() reject with an AbortError.
    const controller = new AbortController();
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const forwardAbort = () => controller.abort();
    if (callerSignal) {
      callerSignal.addEventListener("abort", forwardAbort, { once: true });
    }

    try {
      let response;

      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: { Accept: "application/json" },
        });
      } catch (error) {
        // fetch() throws the same way for every abort/network problem,
        // so we distinguish them with the flags we control.
        if (timedOut) {
          throw new WeatherError(
            "The weather service took too long to respond. Please try again.",
            { code: "timeout", cause: error }
          );
        }
        if (callerSignal && callerSignal.aborted) {
          throw new WeatherError("The request was cancelled.", {
            code: "aborted",
            cause: error,
          });
        }
        throw new WeatherError(
          "Could not reach the weather service. Check your internet connection.",
          { code: "network", cause: error }
        );
      }

      if (!response.ok) {
        throw new WeatherError(
          `The weather service returned an error (HTTP ${response.status}). Please try again later.`,
          { code: "http", status: response.status }
        );
      }

      try {
        return await response.json();
      } catch (error) {
        if (timedOut) {
          throw new WeatherError(
            "The weather service took too long to respond. Please try again.",
            { code: "timeout", cause: error }
          );
        }
        if (callerSignal && callerSignal.aborted) {
          throw new WeatherError("The request was cancelled.", {
            code: "aborted",
            cause: error,
          });
        }
        throw new WeatherError(
          "The weather service sent a response we could not read.",
          { code: "invalid-data", cause: error }
        );
      }
    } finally {
      // Always clean up, whatever happened above.
      clearTimeout(timeoutId);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", forwardAbort);
      }
    }
  }

  /* ----------------------------------------------------------
     5. geocodeCity
     ----------------------------------------------------------
     Turns "mumbai" into coordinates + timezone.

     @param {string} cityName
     @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
     @returns {Promise<{
       name: string, country: string, countryCode: string,
       region: string, latitude: number, longitude: number,
       timezone: string, population: number
     }>}
     @throws {WeatherError} empty-input | city-not-found | network…
     ---------------------------------------------------------- */
  async function geocodeCity(cityName, options = {}) {
    // Normalise: trim edges, collapse repeated spaces.
    const query = typeof cityName === "string"
      ? cityName.trim().replace(/\s+/g, " ")
      : "";

    if (query.length === 0) {
      throw new WeatherError("Please enter a city name to search.", {
        code: "empty-input",
      });
    }

    const params = new URLSearchParams({
      name: query,
      count: String(GEOCODE_RESULT_LIMIT),
      language: "en",
      format: "json",
    });

    const data = await requestJSON(`${GEOCODING_ENDPOINT}?${params}`, options);

    // The API omits `results` entirely when nothing matches.
    const results = isPlainObject(data) && Array.isArray(data.results)
      ? data.results
      : [];

    if (results.length === 0) {
      throw new WeatherError(
        `We could not find a city called “${query}”. Check the spelling and try again.`,
        { code: "city-not-found" }
      );
    }

    // Prefer the first result that has usable coordinates.
    const place = results.find(
      (item) =>
        isPlainObject(item) &&
        typeof item.name === "string" &&
        isFiniteNumber(item.latitude) &&
        isFiniteNumber(item.longitude)
    );

    if (!place) {
      throw new WeatherError(
        "The city search returned incomplete data. Please try another city.",
        { code: "invalid-data" }
      );
    }

    return {
      name: place.name,
      country: place.country || "",
      countryCode: place.country_code || "",
      region: place.admin1 || "",          // state / province, when available
      latitude: place.latitude,
      longitude: place.longitude,
      timezone: typeof place.timezone === "string" ? place.timezone : "UTC",
      population: isFiniteNumber(place.population) ? place.population : 0,
    };
  }

  /* ----------------------------------------------------------
     6. fetchForecast
     ----------------------------------------------------------
     Fetches current conditions + 7 daily summaries and returns a
     normalised object. The UI never sees Open-Meteo's raw names
     like `temperature_2m_max`, so the API can change in one spot.

     @param {number} latitude
     @param {number} longitude
     @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
     @returns {Promise<{
       timezone: string,
       timezoneAbbreviation: string,
       utcOffsetSeconds: number,
       fetchedAt: string,
       current: {
         time: string, isDay: boolean, temperature: number,
         feelsLike: number, humidity: number, precipitation: number,
         weatherCode: number, windSpeed: number, windDirection: number
       },
       daily: Array<{
         date: string, weatherCode: number,
         maxTemperature: number, minTemperature: number,
         sunrise: string, sunset: string,
         sunriseTime: string, sunsetTime: string,
         precipitationProbability: number
       }>
     }>}
     @throws {WeatherError} invalid-coordinates | network | http…
     ---------------------------------------------------------- */
  async function fetchForecast(latitude, longitude, options = {}) {
    // Accept numbers or numeric strings, then range-check.
    const lat = Number(latitude);
    const lon = Number(longitude);

    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new WeatherError("Latitude must be a number between -90 and 90.", {
        code: "invalid-coordinates",
      });
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new WeatherError("Longitude must be a number between -180 and 180.", {
        code: "invalid-coordinates",
      });
    }

    const params = new URLSearchParams({
      latitude: lat.toFixed(4),
      longitude: lon.toFixed(4),
      current: CURRENT_FIELDS.join(","),
      daily: DAILY_FIELDS.join(","),
      timezone: "auto",        // times come back in the city's local time
      forecast_days: "7",
      temperature_unit: "celsius",
      wind_speed_unit: "kmh",
      precipitation_unit: "mm",
    });

    const data = await requestJSON(`${FORECAST_ENDPOINT}?${params}`, options);

    validateForecastPayload(data);

    const current = data.current;
    const daily = data.daily;

    // Optional field: if Open-Meteo omits it, we list days with 0%.
    const probabilities = Array.isArray(daily.precipitation_probability_max)
      ? daily.precipitation_probability_max
      : [];

    return {
      timezone: data.timezone,
      timezoneAbbreviation:
        typeof data.timezone_abbreviation === "string"
          ? data.timezone_abbreviation
          : "",
      utcOffsetSeconds: isFiniteNumber(data.utc_offset_seconds)
        ? data.utc_offset_seconds
        : 0,
      fetchedAt: new Date().toISOString(),

      current: {
        time: current.time,
        isDay: current.is_day === 1,
        temperature: current.temperature_2m,
        feelsLike: current.apparent_temperature,
        humidity: current.relative_humidity_2m,
        precipitation: current.precipitation,
        weatherCode: current.weather_code,
        windSpeed: current.wind_speed_10m,
        windDirection: current.wind_direction_10m,
      },

      daily: daily.time.map((date, index) => ({
        date,
        weatherCode: daily.weather_code[index],
        maxTemperature: daily.temperature_2m_max[index],
        minTemperature: daily.temperature_2m_min[index],
        sunrise: daily.sunrise[index],
        sunset: daily.sunset[index],
        // "2026-12-13T06:52" -> "06:52". Open-Meteo returns wall-clock
        // time for the city; parsing it with `new Date()` would wrongly
        // re-interpret it in the browser's timezone, so we slice it.
        sunriseTime: toClockTime(daily.sunrise[index]),
        sunsetTime: toClockTime(daily.sunset[index]),
        precipitationProbability: probabilities[index] ?? 0,
      })),
    };
  }

  /**
   * Throws if the forecast payload is missing anything we rely on.
   * Called before any property is read, so the mapping below is safe.
   */
  function validateForecastPayload(data) {
    if (!isPlainObject(data)) {
      throw new WeatherError(
        "The weather service sent an unexpected response.",
        { code: "invalid-data" }
      );
    }

    assertString(data.timezone, "timezone");

    if (!isPlainObject(data.current)) {
      throw new WeatherError(
        "Current conditions are missing from the response.",
        { code: "invalid-data" }
      );
    }

    const requiredCurrentNumbers = [
      "temperature_2m",
      "apparent_temperature",
      "relative_humidity_2m",
      "precipitation",
      "weather_code",
      "wind_speed_10m",
      "wind_direction_10m",
    ];

    requiredCurrentNumbers.forEach((field) => {
      assertNumber(data.current[field], `current.${field}`);
    });
    assertString(data.current.time, "current.time");

    if (!isPlainObject(data.daily)) {
      throw new WeatherError(
        "The daily forecast is missing from the response.",
        { code: "invalid-data" }
      );
    }

    if (!Array.isArray(data.daily.time) || data.daily.time.length === 0) {
      throw new WeatherError(
        "The daily forecast is empty.",
        { code: "invalid-data" }
      );
    }

    // Every daily array must be the same length as `time`, otherwise
    // index-based pairing below would read undefined values.
    ["weather_code", "temperature_2m_max", "temperature_2m_min", "sunrise", "sunset"]
      .forEach((field) => {
        const series = data.daily[field];
        if (!Array.isArray(series) || series.length !== data.daily.time.length) {
          throw new WeatherError(
            "The daily forecast is incomplete.",
            { code: "invalid-data" }
          );
        }
      });
  }

  /** "2026-12-13T06:52" -> "06:52" (empty string if malformed). */
  function toClockTime(localDateTime) {
    if (typeof localDateTime !== "string") return "";
    const timePart = localDateTime.split("T")[1] || "";
    return timePart.slice(0, 5);
  }

  /* ----------------------------------------------------------
     7. WMO WEATHER CODES
     ----------------------------------------------------------
     The WMO 4677 table maps a numeric code to a condition.
     `day` / `night` hold the emoji; text stays the same.
     Codes not listed here fall back to UNKNOWN_WEATHER.
     ---------------------------------------------------------- */
  const WMO_CODES = {
    // Clear / cloud
    0:  { label: "Clear sky", day: "☀️", night: "🌙" },
    1:  { label: "Mainly clear", day: "🌤️", night: "🌙" },
    2:  { label: "Partly cloudy", day: "⛅", night: "☁️" },
    3:  { label: "Overcast", day: "☁️", night: "☁️" },

    // Fog
    45: { label: "Fog", day: "🌫️", night: "🌫️" },
    48: { label: "Freezing fog", day: "🌫️", night: "🌫️" },

    // Drizzle
    51: { label: "Light drizzle", day: "🌦️", night: "🌧️" },
    53: { label: "Moderate drizzle", day: "🌦️", night: "🌧️" },
    55: { label: "Heavy drizzle", day: "🌧️", night: "🌧️" },
    56: { label: "Light freezing drizzle", day: "🌧️", night: "🌧️" },
    57: { label: "Heavy freezing drizzle", day: "🌧️", night: "🌧️" },

    // Rain
    61: { label: "Light rain", day: "🌦️", night: "🌧️" },
    63: { label: "Moderate rain", day: "🌧️", night: "🌧️" },
    65: { label: "Heavy rain", day: "🌧️", night: "🌧️" },
    66: { label: "Light freezing rain", day: "🌧️", night: "🌧️" },
    67: { label: "Heavy freezing rain", day: "🌧️", night: "🌧️" },

    // Snow
    71: { label: "Light snow", day: "🌨️", night: "🌨️" },
    73: { label: "Moderate snow", day: "🌨️", night: "🌨️" },
    75: { label: "Heavy snow", day: "🌨️", night: "🌨️" },
    77: { label: "Snow grains", day: "❄️", night: "❄️" },

    // Rain showers
    80: { label: "Light rain showers", day: "🌦️", night: "🌧️" },
    81: { label: "Moderate rain showers", day: "🌦️", night: "🌧️" },
    82: { label: "Heavy rain showers", day: "🌧️", night: "🌧️" },

    // Snow showers
    85: { label: "Light snow showers", day: "🌨️", night: "🌨️" },
    86: { label: "Heavy snow showers", day: "🌨️", night: "🌨️" },

    // Thunderstorms
    95: { label: "Thunderstorm", day: "⛈️", night: "⛈️" },
    96: { label: "Thunderstorm with light hail", day: "⛈️", night: "⛈️" },
    99: { label: "Thunderstorm with heavy hail", day: "⛈️", night: "⛈️" },
  };

  const UNKNOWN_WEATHER = {
    label: "Unknown conditions",
    day: "🌡️",
    night: "🌡️",
  };

  /**
   * Translate a WMO code into what the UI needs.
   *
   * @param {number} code   e.g. 61
   * @param {boolean} [isDay=true]  false picks the night emoji
   * @returns {{ code: number, label: string, icon: string }}
   */
  function describeWeatherCode(code, isDay = true) {
    const numericCode = Number(code);
    const entry = WMO_CODES[numericCode] || UNKNOWN_WEATHER;

    return {
      code: numericCode,
      label: entry.label,
      icon: isDay ? entry.day : entry.night,
    };
  }

  /* ----------------------------------------------------------
     8. degreesToCompass
     ----------------------------------------------------------
     202 -> "SSW". Turns wind direction into a readable arrow label.
     ---------------------------------------------------------- */
  const COMPASS_POINTS = [
    "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
    "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
  ];

  /**
   * @param {number} degrees  0 = north, 90 = east
   * @returns {string} compass label, or "" for invalid input
   */
  function degreesToCompass(degrees) {
    const value = Number(degrees);
    if (!Number.isFinite(value)) return "";

    // Wrap negatives and values above 360 back into 0–359.
    const normalised = ((value % 360) + 360) % 360;

    // 16 points = 22.5° each.
    return COMPASS_POINTS[Math.round(normalised / 22.5) % 16];
  }

  /* ----------------------------------------------------------
     9. PUBLIC API
     ----------------------------------------------------------
     Only these names are exposed to ui.js / app.js. Everything
     else (helpers, endpoints) stays private to this IIFE.
     ---------------------------------------------------------- */
  return Object.freeze({
    geocodeCity,
    fetchForecast,
    describeWeatherCode,
    degreesToCompass,
    WMO_CODES,
    WeatherError,
    DEFAULT_TIMEOUT_MS,
  });
})();
