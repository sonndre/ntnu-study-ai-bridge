import { mkdir } from "node:fs/promises";
import { openStudyApp } from "../../dist/app.js";
import { StudyService } from "../../dist/service.js";
import { serveStudyMcp } from "../../dist/mcp.js";

// Only the browser boundary is simulated. No test switches in the installed server.
const origin = "https://canvas.example.edu";
const old = { id: "101", course_code: "ZZZ1001", name: "Synthetic Systems", term: { name: "Sample A" } };
const added = { id: "202", course_code: "ZZZ2002", name: "Reservoir Lab", term: { name: "Sample B" } };
const repeated = { ...old, id: "303", term: { name: "Sample C" } };
let refreshes = 0;
const page = {
  async evaluate(_operation, { target, requestMethod }) {
    const url = new URL(target);
    if (url.origin !== origin || requestMethod !== "GET") throw new Error("Unexpected demo request");
    const headers = { "content-type": "application/json" };
    let data = [];
    if (url.pathname === "/api/v1/courses") {
      if (url.searchParams.has("page")) {
        data = [added];
        if (refreshes >= 3) data.push(repeated);
      } else {
        data = [old];
        if (++refreshes > 1) headers.link = '<' + origin + '/api/v1/courses?page=second>; rel="next"';
      }
    } else if (url.pathname === "/api/v1/courses/202") {
      data = added;
    } else if (url.pathname === "/api/v1/courses/303") {
      data = repeated;
    } else if (url.pathname === "/api/v1/courses/303/files") {
      return { status: 403, url: target, headers, text: "{}", redirected: false };
    } else if (url.pathname === "/api/v1/courses/303/front_page") {
      data = {
        title: "Synthetic Systems lab",
        html_url: origin + "/courses/303/pages/lab",
        body: "<p>For this simulation, calibrate the sensor before each trial.</p>"
      };
    } else if (url.pathname === "/api/v1/courses/202/front_page") {
      data = {
        title: "Synthetic dispatch note",
        html_url: origin + "/courses/202/pages/dispatch",
        body: "<h2>Trial 7</h2><p>In this synthetic example the reservoir target is 42 cubic metres. Record inflow at noon.</p>"
      };
    }
    return { status: 200, url: target, headers, text: JSON.stringify(data), redirected: false };
  }
};
const home = process.argv[2];
if (!home || !home.includes("bridge-demo-")) throw new Error("Use npm run demo.");
globalThis.fetch = async () => { throw new Error("Network disabled in demo"); };
const app = await openStudyApp({ home, quiet: true });
await mkdir(app.paths.browserProfile, { recursive: true });
const config = { ...app.service.config, canvasBaseUrl: origin, crawlCourseWebsites: false, downloadFiles: false };
app.service = new StudyService(app.database, config, app.paths, app.logger, async (_paths, _url, _logger, run) => run({}, page));
serveStudyMcp(app);
process.stdin.once("end", () => app.close());
