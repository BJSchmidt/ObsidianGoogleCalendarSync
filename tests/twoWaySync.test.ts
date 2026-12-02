import { test } from "node:test";
import * as assert from "node:assert/strict";
import { fmAllDay, fmAllDayOverridden, timedEnd } from "../twoWaySync";

test("fmAllDay: explicit true is all-day", () => {
	assert.equal(fmAllDay({ allDay: true, startTime: "10:00" }), true);
	assert.equal(fmAllDay({ allDay: "true" }), true);
});

test("fmAllDay: no start time is all-day (issue #3: no time → all-day)", () => {
	assert.equal(fmAllDay({ date: "2026-12-03" }), true);
	assert.equal(fmAllDay({ date: "2026-12-03", allDay: null, startTime: null }), true);
	assert.equal(fmAllDay({ date: "2026-12-03", allDay: false, startTime: "" }), true);
});

test("fmAllDay: a start time makes it timed", () => {
	assert.equal(fmAllDay({ allDay: false, startTime: "10:00" }), false);
	assert.equal(fmAllDay({ startTime: 600 }), false); // YAML 1.1 sexagesimal 10:00
});

test("fmAllDayOverridden: only allDay false with no start time", () => {
	assert.equal(fmAllDayOverridden({ allDay: false, startTime: null }), true);
	assert.equal(fmAllDayOverridden({ allDay: "false", startTime: "" }), true);
	assert.equal(fmAllDayOverridden({ allDay: false, startTime: "10:00" }), false);
	assert.equal(fmAllDayOverridden({ allDay: null, startTime: null }), false);
	assert.equal(fmAllDayOverridden({ allDay: true }), false);
	assert.equal(fmAllDayOverridden(undefined), false);
});

test("timedEnd: uses endTime and endDate when given", () => {
	assert.deepEqual(timedEnd("2026-12-03", "10:00", "11:30", null), { date: "2026-12-03", time: "11:30" });
	assert.deepEqual(timedEnd("2026-12-03", "23:00", "00:30", "2026-12-04"), { date: "2026-12-04", time: "00:30" });
	// a stale endDate before the start day is ignored
	assert.deepEqual(timedEnd("2026-12-03", "10:00", "11:00", "2026-11-01"), { date: "2026-12-03", time: "11:00" });
});

test("timedEnd: missing endTime is start + 1 hour (issue #3)", () => {
	assert.deepEqual(timedEnd("2026-12-03", "10:00", null, null), { date: "2026-12-03", time: "11:00" });
	assert.deepEqual(timedEnd("2026-12-03", "09:45", undefined, null), { date: "2026-12-03", time: "10:45" });
	// rolls into the next day
	assert.deepEqual(timedEnd("2026-12-31", "23:30", null, null), { date: "2027-01-01", time: "00:30" });
});
