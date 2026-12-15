// Both entry points import this module before any other, so from the first module that runs, library warnings and
// errors become fixed events through the one output sink (console.ts, log-line.ts). Startup routes them again once
// it knows the pinned skills.
import { routeConsole } from "./console.ts";
import { writeLog } from "./log-line.ts";

routeConsole(writeLog, []);
