// Runs before the first paint: marks the page with the chosen design and its colour, so the right look is there
// from the start. "light" is the Clean design's first name, kept for people who chose it then.
(function () {
  var root = document.documentElement;
  var design = "dark";
  var tone = "white";
  var cursor = null;
  try {
    var saved = localStorage.getItem("appDesign");
    if (saved === "clean" || saved === "light") design = "clean";
    if (localStorage.getItem("appTone") === "black") tone = "black";
    cursor = localStorage.getItem("appCursor");
  } catch (error) {
    /* no storage: the Classic design */
  }
  root.dataset.design = design;
  root.dataset.tone = tone;
  // League cursors (cursor.css, the main window only).
  if (cursor === "new" || cursor === "legacy") root.dataset.cursor = cursor;
})();
