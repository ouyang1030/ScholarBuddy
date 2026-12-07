// The parts of macOS the Bridge drives through osascript: Calendar, Mail, and
// the folder picker.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { repoRoot } from "./config.mjs";
import { httpError, requireText, requireIsoDate } from "./http.mjs";
import { t } from "./i18n.mjs";

const calendarScript = path.join(repoRoot, "bridge", "calendar.jxa");

const mailScript = path.join(repoRoot, "bridge", "mail.jxa");

const execFileAsync = promisify(execFile);

// Asking whether Calendar answers is one round trip; listing walks every event
// it holds; a change may first search every calendar for the event.
const SCRIPT_TIMEOUTS = { probe: 15_000, list: 20_000 };

async function osascriptCalendar(action, payload, signal) {
  const { stdout } = await execFileAsync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", calendarScript, action, JSON.stringify(payload)],
    {
      timeout: SCRIPT_TIMEOUTS[action] ?? 60_000,
      maxBuffer: 2_000_000,
      ...(signal ? { signal } : {}),
    },
  );
  return JSON.parse(stdout.trim() || "{}");
}

// The reminder helper is an app of its own, with its own Calendar permission,
// and reads through EventKit, which answers from Calendar's index in about a
// second and returns every occurrence of a repeating event. Calendar's scripting
// interface takes some milliseconds for each event in each calendar: on a Mac
// with a few large or subscribed calendars, longer than a request may wait.
//
// Loaded on first use, as the Bridge's entry point loads it: the helper's build
// script lives outside bridge/, which is all some installs carry.
let helperRequests;
async function calendarHelper(action, payload) {
  helperRequests ??= import("./reminder-native.mjs").then(({ nativeReminders }) =>
    nativeReminders(path.join(repoRoot, "bridge", ".notifications", "state")),
  );
  return (await helperRequests)(action, payload);
}

// Reading goes through the helper when it can: it is set up, up to date, and
// allowed to read Calendar. Otherwise, and for every change to an event, it is
// scripting, as before.
export function calendarAdapter({ helper, script }) {
  return async (action, payload, signal) => {
    if (action === "list") {
      try {
        const result = await helper("events", {
          start: Date.parse(payload.start),
          end: Date.parse(payload.end),
        });
        if (Array.isArray(result?.events) && Array.isArray(result?.calendars)) return result;
      } catch {
        /* read through scripting below */
      }
    }
    return script(action, payload, signal);
  };
}

const systemCalendar = calendarAdapter({ helper: calendarHelper, script: osascriptCalendar });

// What Calendar answered when it turned a request down, and how the Bridge says it.
const REFUSALS = {
  eventMissing: [404, "calendar.eventMissing"],
  recurring: [409, "calendar.recurring"],
  readOnly: [409, "calendar.readOnly"],
  calendarMissing: [404, "calendar.calendarMissing"],
  noWritable: [409, "calendar.noWritable"],
};

// osascript fails the same way whether Calendar refused the Bridge, took too
// long, or broke, and only the first two are something a person can act on.
function calendarFailure(cause) {
  const detail = `${cause?.stderr || ""} ${cause?.message || ""}`;
  if (/-1743|not authori[sz]ed to send apple events/i.test(detail))
    return httpError(503, t("calendar.automationDenied"), "calendar_permission");
  if (cause?.killed || cause?.code === "ETIMEDOUT")
    return httpError(504, t("calendar.timeout"), "calendar_timeout");
  const error = new Error(t("calendar.unavailable"), { cause });
  error.status = 503;
  error.code = "calendar_unavailable";
  return error;
}

// The adapter is swappable in process so the tests can exercise the calendar
// paths without reaching the researcher's real Calendar. It has to *be* a
// function, which a value read out of the settings file never is.
export async function runCalendar(config, action, payload, signal) {
  const adapter =
    typeof config?._calendarRunner === "function" ? config._calendarRunner : systemCalendar;
  let result;
  try {
    result = await adapter(action, payload, signal);
  } catch (cause) {
    // A caller that went away has not broken Calendar, and reporting it as such
    // would fail a whole AI run over a cancelled request.
    if (cause?.name === "AbortError" || cause?.code === "ABORT_ERR") throw cause;
    const error = calendarFailure(cause);
    // The Bridge's log is the one place the underlying reason is kept.
    if (error.code === "calendar_unavailable")
      process.stderr.write(
        `Calendar ${action} failed: ${String(cause?.stderr || cause?.message || cause)
          .trim()
          .slice(0, 300)}\n`,
      );
    throw error;
  }
  const refusal = REFUSALS[result?.refused];
  if (refusal) throw httpError(refusal[0], t(refusal[1]), `calendar_${result.refused}`);
  if (result?.refused) throw calendarFailure(new Error(`Calendar refused: ${result.refused}`));
  return result;
}

// The Setup page's Calendar test makes the fast way to read available: it sets
// up the helper if needed and lets macOS ask for its Calendar permission once.
// Answers "granted", "denied", "notDetermined" or "unavailable".
export async function prepareCalendarReading(config) {
  if (typeof config?._calendarReading === "function") return config._calendarReading();
  if (process.platform !== "darwin") return "unavailable";
  try {
    const { buildReminderHelper } = await import("../scripts/build-reminder-helper.mjs");
    await buildReminderHelper();
    const { calendarPermission } = await calendarHelper("calendarAccess");
    return ["granted", "denied", "notDetermined"].includes(calendarPermission)
      ? calendarPermission
      : "unavailable";
  } catch {
    return "unavailable";
  }
}

async function osascriptMail(action, payload) {
  const { stdout } = await execFileAsync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", mailScript, action, JSON.stringify(payload)],
    { timeout: 30_000, maxBuffer: 4_000_000 },
  );
  return JSON.parse(stdout.trim() || "{}");
}

// Swappable in process for the same reason the Calendar adapter is: the tests
// must never read the researcher's real inbox.
export function runMail(config, action, payload) {
  const adapter = typeof config?._mailRunner === "function" ? config._mailRunner : osascriptMail;
  return adapter(action, payload);
}

export function validateCalendar(payload, updating = false) {
  if (updating) requireText(payload.id, "Calendar event id", 300);
  requireText(payload.title, "Event title", 1000);
  if (payload.externalId !== undefined) {
    const externalId = requireText(payload.externalId, "External event id", 200);
    if (!/^[A-Za-z0-9._:-]+$/.test(externalId)) {
      throw httpError(422, "External event id contains unsupported characters.");
    }
  }
  const start = requireIsoDate(payload.start, "Event start");
  const end = requireIsoDate(payload.end, "Event end");
  if (end <= start) {
    throw httpError(422, "Event end must be after its start.");
  }
  return payload;
}

export async function chooseVault() {
  if (process.platform !== "darwin") {
    throw httpError(501, t("setupErrors.folderMacOnly"));
  }
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      ["-e", 'POSIX path of (choose folder with prompt "Choose your Obsidian vault")'],
      { timeout: 120_000, maxBuffer: 20_000 },
    );
    return stdout.trim().replace(/\/$/, "");
  } catch (cause) {
    const error = new Error(t("setupErrors.noFolder"), { cause });
    error.status = 400;
    throw error;
  }
}
