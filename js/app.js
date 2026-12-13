/* ============================================================
   WeatherNow — js/app.js
   ------------------------------------------------------------
   THE CONTROLLER. The only file that knows the full story:
   read the search box -> cancel old work -> fetch -> render.

   It owns:
     • event wiring (submit + suggestion chips), registered once
     • one AbortController per search, so a new search cancels the
       previous one and stale responses can never paint the UI
     • user-facing error messages

   It owns nothing else: no fetch logic (weather.js), no DOM
   writing (ui.js), no styles.

   Load order (already set in index.html):
     weather.js -> ui.js -> app.js
   ============================================================ */

const App = (() => {
  "use strict";

  if (typeof WeatherAPI === "undefined" || typeof UI === "undefined") {
    throw new Error(
      "WeatherNow: load js/weather.js and js/ui.js before js/app.js."
    );
  }

  /* ----------------------------------------------------------
     1. ELEMENTS + STATE
     app.js only needs the elements it attaches listeners to.
     Every piece of weather markup stays inside ui.js.
     ---------------------------------------------------------- */
  const form = document.getElementById("search-form");
  const emptyState = document.getElementById("empty-state");

  if (!form || !emptyState) {
    throw new Error("WeatherNow: expected #search-form and #empty-state in the page.");
  }

  /** AbortController of the search currently in flight (or null). */
  let activeController = null;

  /** Guards against registering the same listeners twice. */
  let initialized = false;

  /**
   * Last-resort wording if an error ever arrives without a message.
   * WeatherError already carries good text, so this is only a net.
   */
  const FALLBACK_MESSAGES = {
    "empty-input": "Please enter a city name to search.",
    "city-not-found": "We could not find that city. Check the spelling and try again.",
    "network": "Could not reach the weather service. Check your internet connection.",
    "timeout": "The weather service took too long to respond. Please try again.",
    "http": "The weather service is unavailable right now. Please try again later.",
    "invalid-data": "The weather service sent an unexpected response. Please try again.",
  };

  /* ----------------------------------------------------------
     2. BOOTSTRAP
     ---------------------------------------------------------- */

  /**
   * Wire everything up exactly once.
   * Deferred scripts usually run with readyState === "interactive",
   * but this also works if the file is ever loaded early.
   */
  function init() {
    if (initialized) return;
    initialized = true;

    // First visit: no city chosen yet.
    UI.showEmpty();

    form.addEventListener("submit", handleSubmit);

    // One delegated listener instead of one per chip: it keeps
    // working if the suggestion list ever changes.
    emptyState.addEventListener("click", handleSuggestionClick);
  }

  /* ----------------------------------------------------------
     3. EVENT HANDLERS
     ---------------------------------------------------------- */

  /** Form submit: Enter key or the Search button. */
  async function handleSubmit(event) {
    event.preventDefault();

    const query = UI.getCityQuery();

    if (!query) {
      UI.showError("Please enter a city name to search.");
      UI.focusCityInput();
      return;
    }

    await searchCity(query);
  }

  /** Suggestion chip click: fill the input, then search. */
  async function handleSuggestionClick(event) {
    const chip = event.target.closest(".chip");
    if (!chip) return;

    const city = chip.dataset.city;
    if (!city) return;

    UI.setCityQuery(city);
    await searchCity(city);
  }

  /* ----------------------------------------------------------
     4. THE SEARCH FLOW
     ---------------------------------------------------------- */

  /**
   * Geocode a city name, then load its forecast and render it.
   *
   * @param {string} cityName
   * @returns {Promise<void>} resolves even on failure — errors are
   *          shown in the UI rather than thrown at the caller.
   */
  async function searchCity(cityName) {
    const query = typeof cityName === "string" ? cityName.trim() : "";

    if (!query) {
      UI.showError("Please enter a city name to search.");
      UI.focusCityInput();
      return;
    }

    // Any previous search is now obsolete.
    cancelActiveSearch();

    // A fresh controller per search. Aborting it cancels both the
    // geocoding and the forecast request that follows.
    const controller = new AbortController();
    activeController = controller;

    UI.showLoading();

    try {
      const place = await WeatherAPI.geocodeCity(query, {
        signal: controller.signal,
      });

      const forecast = await WeatherAPI.fetchForecast(
        place.latitude,
        place.longitude,
        { signal: controller.signal }
      );

      // Abort is not instantaneous: a response can finish between
      // two `await`s. If this search is no longer the active one,
      // drop the data instead of overwriting newer results.
      if (isStale(controller)) return;

      UI.renderWeather(place, forecast);
    } catch (error) {
      // "aborted" is expected (the user searched again). Stay silent.
      if (isAbortError(error) || isStale(controller)) return;

      UI.showError(describeError(error));

      // Unexpected breakage (a bug, not a network condition) is
      // worth a console message for whoever is debugging.
      if (!(error instanceof WeatherAPI.WeatherError)) {
        console.error("WeatherNow: unexpected error", error);
      }
    } finally {
      // Only clear the shared slot if it still points at this search.
      if (activeController === controller) {
        activeController = null;
      }
    }
  }

  /* ----------------------------------------------------------
     5. SMALL HELPERS
     ---------------------------------------------------------- */

  /** Abort whatever is in flight and forget about it. */
  function cancelActiveSearch() {
    if (!activeController) return;
    activeController.abort();
    activeController = null;
  }

  /**
   * True when this search was cancelled or replaced by a newer one.
   * Two checks on purpose: the signal catches real cancellations,
   * the identity check catches a response that beat the abort.
   */
  function isStale(controller) {
    return controller.signal.aborted || controller !== activeController;
  }

  /** Our own cancellation error, or a raw DOMException from fetch. */
  function isAbortError(error) {
    return Boolean(error) && (error.code === "aborted" || error.name === "AbortError");
  }

  /**
   * Turn any thrown value into a sentence a visitor should read.
   *
   * Only WeatherError messages are trusted: they are written for
   * humans in weather.js. A raw TypeError ("boom", "Cannot read
   * properties of undefined") is a bug, not a weather condition, so
   * it gets a neutral message instead.
   */
  function describeError(error) {
    const isWeatherError = error instanceof WeatherAPI.WeatherError;

    const message =
      isWeatherError && typeof error.message === "string"
        ? error.message.trim()
        : "";

    if (message) return message;

    const code = error && error.code;
    return FALLBACK_MESSAGES[code] || "Something went wrong while loading the weather. Please try again.";
  }

  /* ----------------------------------------------------------
     6. PUBLIC API (useful for debugging in the console)
     ---------------------------------------------------------- */
  return Object.freeze({
    init,
    searchCity,
  });
})();

/* ------------------------------------------------------------
   7. START
   `defer` means the DOM is already parsed here, so init() runs
   immediately. The listener is a safety net for other setups.
   ------------------------------------------------------------ */
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", App.init, { once: true });
} else {
  App.init();
}
