/* ============================================================
   WeatherNow — js/ui.js
   ------------------------------------------------------------
   THE PRESENTATION LAYER. Reads a data object and paints the
   existing HTML. It never calls fetch and never changes styles.

   Principles used here:
     • Cache every element once, then only update text.
     • textContent only — user/API strings are never parsed as HTML.
     • All dates come from the API as plain strings; we slice them
       instead of using `new Date()` so no timezone shift can occur.
     • Each update function does one small job, so the composite
       renderers below read almost like a checklist.

   Public surface (called by app.js):
     Rendering : renderWeather(place, forecast), renderCurrent(forecast),
                 renderForecast(daily, todayDate), renderCity(place),
                 renderCondition(code, isDay), renderTemperature(c),
                 renderFeelsLike(c), renderTemperatureRange(max, min),
                 renderHumidity(percent), renderWind(speed, degrees),
                 renderPrecipitation(mm), renderSunTimes(sunrise, sunset),
                 renderCoordinates(lat, lon), renderUpdatedTime(localDateTime)
     States    : showLoading(), showEmpty(), showWeather(),
                 showError(message), hideError()
     Search box: getCityQuery(), setCityQuery(text), focusCityInput(),
                 setSearchBusy(isBusy)
   ============================================================ */

const UI = (() => {
  "use strict";

  // weather.js is loaded first (defer order). Fail loudly rather than
  // rendering "undefined" everywhere if that ever changes.
  if (typeof WeatherAPI === "undefined") {
    throw new Error("WeatherNow: js/weather.js must load before js/ui.js.");
  }

  /* ----------------------------------------------------------
     1. ELEMENT CACHE
     Look each node up exactly once. Ids match index.html.
     ---------------------------------------------------------- */
  const byId = (id) => document.getElementById(id);

  const els = {
    // Search area
    form: byId("search-form"),
    cityInput: byId("city-input"),
    searchButton: byId("search-button"),
    errorBanner: byId("error-banner"),
    errorMessage: byId("error-message"),

    // The three exclusive sections
    loading: byId("loading"),
    emptyState: byId("empty-state"),
    weather: byId("weather"),

    // Current conditions
    city: byId("current-city"),
    meta: byId("current-meta"),
    updated: byId("current-updated"),
    icon: byId("current-icon"),
    temperature: byId("current-temp"),
    description: byId("current-description"),
    feelsLike: byId("current-feels"),
    high: byId("current-high"),
    low: byId("current-low"),
    humidity: byId("current-humidity"),
    wind: byId("current-wind"),
    windDirection: byId("current-wind-direction"),
    precipitation: byId("current-precipitation"),
    sunrise: byId("current-sunrise"),
    sunset: byId("current-sunset"),
    coordinates: byId("current-coordinates"),

    // Forecast
    forecastList: byId("forecast-list"),
    forecastTemplate: byId("forecast-item-template"),
  };

  // The button's visible text, swapped while a request is running.
  const searchButtonLabel = els.searchButton.querySelector(".btn__label");

  /** True once a forecast has been painted — decides what an error keeps on screen. */
  let hasResults = false;

  /* ----------------------------------------------------------
     2. FORMATTING HELPERS
     Kept private: app.js deals in data, not presentation.
     ---------------------------------------------------------- */

  const WEEKDAY_NAMES = [
    "Sunday", "Monday", "Tuesday", "Wednesday",
    "Thursday", "Friday", "Saturday",
  ];

  const MONTH_NAMES = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];

  /**
   * Round a number for display and drop pointless decimals.
   *   formatNumber(23.4)      -> "23"
   *   formatNumber(0.0, 1)    -> "0"
   *   formatNumber(12.30, 1)  -> "12.3"
   *   formatNumber(null)      -> "—"
   */
  function formatNumber(value, digits = 0) {
    const number = Number(value);

    if (!Number.isFinite(number)) return "—";
    if (digits <= 0) return String(Math.round(number));

    return number
      .toFixed(digits)
      .replace(/(\.\d*?)0+$/, "$1") // "12.30" -> "12.3"
      .replace(/\.$/, "");          // "12."   -> "12"
  }

  /**
   * Split "YYYY-MM-DD" without Date parsing.
   * Returns null for anything that is not a real calendar date.
   */
  function parseISODate(isoDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate));
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);

    // Build a UTC date, then verify it did not roll over
    // (e.g. 2026-02-31 -> March 3rd).
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return null;
    }

    return { year, month, day, date };
  }

  /**
   * "2026-12-13" -> "Sunday".
   *
   * The bug this avoids: `new Date("2026-12-13")` is parsed as UTC
   * midnight, so `getDay()` in a negative-offset timezone (e.g. the
   * Americas) reports the PREVIOUS day. Reading the weekday with
   * `getUTCDay()` after a UTC construction keeps it timezone-neutral.
   */
  function weekdayFromISODate(isoDate) {
    const parsed = parseISODate(isoDate);
    if (!parsed) return "";
    return WEEKDAY_NAMES[parsed.date.getUTCDay()];
  }

  /** "2026-12-13" -> "13 Dec" (pure string work, no timezone). */
  function formatShortDate(isoDate) {
    const parsed = parseISODate(isoDate);
    if (!parsed) return "";
    return `${parsed.day} ${MONTH_NAMES[parsed.month - 1]}`;
  }

  /**
   * Pull "HH:MM" out of an Open-Meteo local timestamp.
   * "2026-12-13T20:30" -> "20:30". Never constructs a Date.
   */
  function localTimePart(localDateTime) {
    const text = String(localDateTime || "");
    const separatorIndex = text.indexOf("T");
    if (separatorIndex === -1) return "";
    return text.slice(separatorIndex + 1, separatorIndex + 6);
  }

  /**
   * "06:57" -> "6:57 AM". Invalid input returns an em dash.
   * The API already sends wall-clock time for the city, so this is
   * pure string formatting — no conversion, no drift.
   */
  function formatClockTime(time24) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(time24 || "").trim());
    if (!match) return "—";

    const hours24 = Number(match[1]);
    const minutes = match[2];

    if (hours24 > 23) return "—";

    const suffix = hours24 >= 12 ? "PM" : "AM";
    const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;

    return `${hours12}:${minutes} ${suffix}`;
  }

  /** 18.51957, 73.85535 -> "18.52°N, 73.86°E" */
  function formatCoordinates(latitude, longitude) {
    const lat = Number(latitude);
    const lon = Number(longitude);

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return "—";

    const latDirection = lat >= 0 ? "N" : "S";
    const lonDirection = lon >= 0 ? "E" : "W";

    return (
      `${Math.abs(lat).toFixed(2)}°${latDirection}, ` +
      `${Math.abs(lon).toFixed(2)}°${lonDirection}`
    );
  }

  /* ----------------------------------------------------------
     3. SEARCH BOX HELPERS
     app.js owns the form's submit listener; these only read/write
     the input and the button's busy look.
     ---------------------------------------------------------- */

  /** @returns {string} trimmed search text (possibly empty) */
  function getCityQuery() {
    return els.cityInput.value.trim();
  }

  /** Fill the search box, e.g. when a suggestion chip is clicked. */
  function setCityQuery(text) {
    els.cityInput.value = typeof text === "string" ? text : "";
  }

  function focusCityInput() {
    els.cityInput.focus();
  }

  /**
   * Swap the button between idle and "request in flight".
   * The spinner is revealed purely by the `.is-loading` class
   * already defined in style.css.
   */
  function setSearchBusy(isBusy) {
    els.searchButton.disabled = isBusy;
    els.searchButton.classList.toggle("is-loading", isBusy);
    searchButtonLabel.textContent = isBusy ? "Searching…" : "Search";
    els.form.setAttribute("aria-busy", isBusy ? "true" : "false");
  }

  /* ----------------------------------------------------------
     4. STATE SWITCHING
     Exactly one of loading / empty / weather is visible.
     ---------------------------------------------------------- */

  function hideError() {
    els.errorBanner.hidden = true;
    els.errorMessage.textContent = "";
  }

  /** Show the skeleton while a search is running. */
  function showLoading() {
    hideError();
    els.emptyState.hidden = true;
    els.weather.hidden = true;
    els.loading.hidden = false;
    setSearchBusy(true);
  }

  /** First-visit panel with example city chips. */
  function showEmpty() {
    hideError();
    els.loading.hidden = true;
    els.weather.hidden = true;
    els.emptyState.hidden = false;
    hasResults = false;
    setSearchBusy(false);
  }

  /** Reveal the populated results section. */
  function showWeather() {
    hideError();
    els.loading.hidden = true;
    els.emptyState.hidden = true;
    els.weather.hidden = false;
    hasResults = true;
    setSearchBusy(false);
  }

  /**
   * Show a readable message. Existing results stay on screen when
   * we have them, so a failed second search does not wipe the page.
   *
   * @param {string} message already human-readable
   */
  function showError(message) {
    els.loading.hidden = true;
    els.errorMessage.textContent =
      typeof message === "string" && message.trim()
        ? message.trim()
        : "Something went wrong. Please try again.";
    els.errorBanner.hidden = false;

    els.weather.hidden = !hasResults;
    els.emptyState.hidden = hasResults;

    setSearchBusy(false);
  }

  /* ----------------------------------------------------------
     5. SMALL RENDERERS — one value each
     ---------------------------------------------------------- */

  /** City name + "State, Country" subtitle. */
  function renderCity(place) {
    els.city.textContent = place.name || "—";

    const location = [place.region, place.country].filter(Boolean).join(", ");
    els.meta.textContent = location || "—";
  }

  /** Condition emoji + accessible label. */
  function renderCondition(weatherCode, isDay) {
    const condition = WeatherAPI.describeWeatherCode(weatherCode, isDay);

    els.icon.textContent = condition.icon;
    // role="img" is in the HTML, so this label is what a screen
    // reader announces instead of the emoji's unicode name.
    els.icon.setAttribute("aria-label", condition.label);
    els.description.textContent = condition.label;
  }

  function renderTemperature(celsius) {
    els.temperature.textContent = formatNumber(celsius, 0);
  }

  function renderFeelsLike(celsius) {
    els.feelsLike.textContent = formatNumber(celsius, 0);
  }

  function renderTemperatureRange(maxCelsius, minCelsius) {
    els.high.textContent = formatNumber(maxCelsius, 0);
    els.low.textContent = formatNumber(minCelsius, 0);
  }

  function renderHumidity(percent) {
    els.humidity.textContent = formatNumber(percent, 0);
  }

  /** Wind speed in the markup's km/h, plus "from SSW" underneath. */
  function renderWind(speedKmh, directionDegrees) {
    els.wind.textContent = formatNumber(speedKmh, 0);

    const compass = WeatherAPI.degreesToCompass(directionDegrees);
    els.windDirection.textContent = compass ? `from ${compass}` : "—";
  }

  function renderPrecipitation(millimetres) {
    els.precipitation.textContent = formatNumber(millimetres, 1);
  }

  /** Accepts the pre-sliced "06:57" strings from weather.js. */
  function renderSunTimes(sunriseTime, sunsetTime) {
    els.sunrise.textContent = formatClockTime(sunriseTime);
    els.sunset.textContent = formatClockTime(sunsetTime);
  }

  function renderCoordinates(latitude, longitude) {
    els.coordinates.textContent = formatCoordinates(latitude, longitude);
  }

  /** "2026-12-13T20:30" -> "Updated 8:30 PM local". */
  function renderUpdatedTime(localDateTime) {
    const clock = formatClockTime(localTimePart(localDateTime));
    els.updated.textContent = clock === "—" ? "Updated —" : `Updated ${clock} local`;
  }

  /* ----------------------------------------------------------
     6. COMPOSITE RENDERERS
     ---------------------------------------------------------- */

  /**
   * Paint every live reading from a normalised forecast object.
   * Today's high/low and sun times come from daily[0].
   */
  function renderCurrent(forecast) {
    const current = forecast.current;
    const today = forecast.daily[0];

    renderCondition(current.weatherCode, current.isDay);
    renderTemperature(current.temperature);
    renderFeelsLike(current.feelsLike);
    renderHumidity(current.humidity);
    renderWind(current.windSpeed, current.windDirection);
    renderPrecipitation(current.precipitation);

    if (today) {
      renderTemperatureRange(today.maxTemperature, today.minTemperature);
      renderSunTimes(today.sunriseTime, today.sunsetTime);
    }
  }

  /**
   * Build the 7 forecast tiles from the <template>.
   *
   * @param {Array} daily      forecast.daily from weather.js
   * @param {string} todayDate "YYYY-MM-DD" of the city's today, used
   *                           to label the first tile "Today"
   */
  function renderForecast(daily, todayDate = "") {
    if (!Array.isArray(daily) || daily.length === 0) {
      els.forecastList.replaceChildren();
      return;
    }

    const fragment = document.createDocumentFragment();

    daily.forEach((day) => {
      // Clone the template's <li>. Every clone starts empty.
      const item = els.forecastTemplate.content.firstElementChild.cloneNode(true);

      const dayName = item.querySelector(".forecast__day-name");
      const dayDate = item.querySelector(".forecast__day-date");
      const icon = item.querySelector(".forecast__icon");
      const description = item.querySelector(".forecast__description");
      const maxTemp = item.querySelector(".forecast__max");
      const minTemp = item.querySelector(".forecast__min");
      const precipValue = item.querySelector(".forecast__precip-value");

      const isToday = day.date === todayDate;
      const condition = WeatherAPI.describeWeatherCode(day.weatherCode, true);

      dayName.textContent = isToday ? "Today" : weekdayFromISODate(day.date);
      dayDate.textContent = formatShortDate(day.date);

      icon.textContent = condition.icon;
      icon.setAttribute("aria-label", condition.label);

      description.textContent = condition.label;

      // The slash makes the pair read as "high / low" on screen; the
      // forecast header already explains which is which.
      maxTemp.textContent = `${formatNumber(day.maxTemperature, 0)}°`;
      minTemp.textContent = `/ ${formatNumber(day.minTemperature, 0)}°`;

      const chance = formatNumber(day.precipitationProbability, 0);
      precipValue.textContent = `${chance}% chance`;

      fragment.append(item);
    });

    // One reflow instead of seven.
    els.forecastList.replaceChildren(fragment);
  }

  /**
   * The only function app.js needs after a successful search.
   *
   * @param {object} place     result of WeatherAPI.geocodeCity()
   * @param {object} forecast  result of WeatherAPI.fetchForecast()
   */
  function renderWeather(place, forecast) {
    renderCity(place);
    renderCoordinates(place.latitude, place.longitude);
    renderUpdatedTime(forecast.current.time);
    renderCurrent(forecast);
    renderForecast(forecast.daily, forecast.current.time.slice(0, 10));
    showWeather();
  }

  /* ----------------------------------------------------------
     7. PUBLIC API
     ---------------------------------------------------------- */
  return Object.freeze({
    // Whole-screen states
    showLoading,
    showEmpty,
    showWeather,
    showError,
    hideError,

    // Search box
    getCityQuery,
    setCityQuery,
    focusCityInput,
    setSearchBusy,

    // Composite
    renderWeather,
    renderCurrent,
    renderForecast,

    // Individual pieces (reusable on their own)
    renderCity,
    renderCondition,
    renderTemperature,
    renderFeelsLike,
    renderTemperatureRange,
    renderHumidity,
    renderWind,
    renderPrecipitation,
    renderSunTimes,
    renderCoordinates,
    renderUpdatedTime,
  });
})();
