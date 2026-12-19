import { failStartup } from "./startup";
import { wireFx } from "./fx";
import { installMorph } from "./morph";

// Keep the HTML loading screen usable even when an app module fails to load.
document.querySelector("#startup-retry")?.addEventListener("click", () => location.reload());
installMorph();
void import("./main").then(() => { wireFx(); void import("./backdrop").then((m) => m.initBackdrop()); void import("./blobedge").then((m) => m.initBlobEdges()); void import("./dock").then((m) => m.initDock()); void import("./nav").then((m) => m.initNav()); }).catch(failStartup);
