// Resolves every [data-src]/[data-href] element to its real, cache-busted
// URL. index.html itself never carries the cache version baked in -- that
// would make it as expensive to serve as it was before this existed (see
// esp8266-web-interface.ino's comment on why index.html used to need
// per-request substitution). Loaded with `defer` so the fetch starts early
// but doesn't run until the full DOM (including every data-src/data-href
// element below it) actually exists.
var CACHE_VERSION = "__CACHE_VERSION__";

// Fades out via .boot-overlay-hidden (index.html) rather than an instant cut.
// Guarded against double-calls: both the load listener and its timeout
// backstop below can fire this.
function removeBootOverlay() {
  var overlay = document.getElementById("boot-overlay");
  if (!overlay || overlay.classList.contains("boot-overlay-hidden")) return;
  overlay.classList.add("boot-overlay-hidden");
  overlay.addEventListener("transitionend", function() { overlay.remove(); }, { once: true });
  setTimeout(function() { overlay.remove(); }, 400); // backstop if transitionend never fires
}

try
{
  document.querySelectorAll("[data-src]").forEach(function(el) {
    if (el.tagName === "SCRIPT") {
      // A <script> that starts life without a src and gets one assigned
      // dynamically defaults to async=true per spec -- browsers are then free
      // to execute same-priority scripts in whatever order their fetches
      // finish, not the order they appear. Several of these depend on an
      // earlier one having already run (e.g. namespace objects like `ui`/
      // `inverter` that later scripts call into), so force back to in-order
      // execution, matching classic <script src> tags' default behavior.
      el.async = false;
    }
    el.src = el.dataset.src + "?v=" + CACHE_VERSION;
  });
  document.querySelectorAll("[data-href]").forEach(function(el) {
    el.href = el.dataset.href + "?v=" + CACHE_VERSION;
  });

  // Wait for the assigned resources to actually finish (not just start) so
  // the overlay doesn't drop before style.css/instruments.css are applied.
  window.addEventListener("load", removeBootOverlay);
  setTimeout(removeBootOverlay, 8000); // backstop if 'load' never fires
}
catch (e)
{
  removeBootOverlay(); // don't get stuck behind the overlay if the above threw
}
