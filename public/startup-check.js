// Says why Sidelight stopped instead of leaving an empty window. It runs before the app's own
// scripts and is written for old WebViews, so it relies on nothing they might lack.
(function () {
  var shown = false;

  function show(error) {
    var root = document.getElementById("root");
    if (shown || !root) return;
    shown = true;
    var detail = String((error && (error.stack || error.message)) || error || "Unknown error");
    root.innerHTML = "";
    var box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText =
      "color-scheme:light dark;position:fixed;inset:0;overflow:auto;padding:48px;" +
      "background:Canvas;color:CanvasText;font:15px/1.5 -apple-system,system-ui,sans-serif;";
    var title = document.createElement("h1");
    title.textContent = "Sidelight stopped";
    title.style.cssText = "font-size:22px;margin:0 0 12px;";
    var text = document.createElement("p");
    text.textContent =
      "Something it needs failed. On an older Mac this usually means the system's web engine " +
      "is too old for this version: updating macOS or Safari can fix it. Please report it at " +
      "github.com/uncrayon/sidelight/issues with the details below.";
    text.style.cssText = "max-width:640px;margin:0 0 16px;";
    var pre = document.createElement("pre");
    pre.textContent = detail + "\n\n" + navigator.userAgent;
    pre.style.cssText =
      "white-space:pre-wrap;user-select:text;-webkit-user-select:text;font:12px/1.4 ui-monospace,monospace;" +
      "padding:12px;border-radius:8px;background:rgba(127,127,127,.15);max-width:900px;";
    box.appendChild(title);
    box.appendChild(text);
    box.appendChild(pre);
    root.appendChild(box);
  }

  // Before the app draws anything, any error is fatal; afterwards the app handles its own.
  function early(error) {
    var root = document.getElementById("root");
    if (root && root.childElementCount === 0) show(error);
  }
  window.addEventListener("error", function (e) {
    early(e.error || e.message);
  });
  window.addEventListener("unhandledrejection", function (e) {
    early(e.reason);
  });
  // main.tsx calls this for an error that would otherwise unmount the whole app.
  window.sidelightFailed = show;
})();
