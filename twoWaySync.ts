import { App, Notice, TFile, normalizePath } from 'obsidian';
import { calendar_v3 } from 'googleapis';
import { GoogleCalendarAPI } from './googleCalendarAPI';
import { NoteManager } from './noteManager';
import { CalendarEventNote, FrontmatterSnapshot, GoogleCalendarSyncSettings } from './types';
import { isSyncEnabledOnDevice } from './deviceOwnership';

// Frontmatter fields that, when changed, trigger a push to Google Calendar
const WATCHED_FIELDS: (keyof FrontmatterSnapshot)[] = [
	'title', 'date', 'startTime', 'endTime', 'allDay', 'endDate', 'location', 'description',
];

// Extract wall-clock HH:MM in a given IANA timezone from a Google dateTime string.
function wallClockTime(dateTimeStr: string, timeZone: string): string {
	const dt = new Date(dateTimeStr);
	const parts = new Intl.DateTimeFormat('en-US', {
		hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
	}).formatToParts(dt);
	const h = parts.find(p => p.type === 'hour')?.value ?? '00';
	const m = parts.find(p => p.type === 'minute')?.value ?? '00';
	return `${h}:${m}`;
}

// Extract YYYY-MM-DD in a given IANA timezone from a Google dateTime string.
function wallClockDate(dateTimeStr: string, timeZone: string): string {
	const dt = new Date(dateTimeStr);
	return new Intl.DateTimeFormat('en-CA', {
		year: 'numeric', month: '2-digit', day: '2-digit', timeZone,
	}).format(dt);
}

// Build a valid ISO datetime string, zero-padding the hour if needed
function toDateTime(date: string, time: string): string {
	const [h = '00', m = '00'] = time.split(':');
	return `${date}T${h.padStart(2, '0')}:${m.padStart(2, '0')}:00`;
}

// Normalize a frontmatter date value to "YYYY-MM-DD" string.
// Obsidian's YAML 1.1 parser reads bare dates like "2026-03-02" as JavaScript Date objects.
function fmDate(val: unknown): string {
	if (!val) return '';
	if (val instanceof Date) return val.toISOString().slice(0, 10);
	const s = String(val).trim();
	// If it somehow arrived as a full ISO timestamp, extract just the date part
	if (s.length > 10 && (s.includes('T') || s.includes(' '))) return s.slice(0, 10);
	return s;
}

// Normalize a frontmatter time value to 24hr "HH:MM" string for the Google API.
// Handles:
//   - Strings in 24hr format ("09:00", "13:30") — returned as-is
//   - Strings in 12hr format ("9:00 AM", "1:30 PM") — converted to 24hr
//   - Numbers: Obsidian's YAML 1.1 parser reads unquoted "10:00" as integer 600 (sexagesimal)
function fmTime(val: unknown): string | null {
	if (val === null || val === undefined) return null;
	if (typeof val === 'string') {
		const s = val.trim();
		if (!s) return null;
		// 12hr format: "9:00 AM", "12:30 PM", etc.
		const match12 = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
		if (match12) {
			let h = parseInt(match12[1], 10);
			const m = match12[2];
			const period = match12[3].toUpperCase();
			if (period === 'AM') {
				if (h === 12) h = 0;
			} else {
				if (h !== 12) h += 12;
			}
			return `${String(h).padStart(2, '0')}:${m}`;
		}
		return s;
	}
	if (typeof val === 'number' && val >= 0) {
		const h = Math.floor(val / 60);
		const m = val % 60;
		return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
	}
	return null;
}

// Convert a raw Google Calendar API event to snapshot-comparable fields
function googleEventToSnapshot(raw: calendar_v3.Schema$Event): Partial<FrontmatterSnapshot> {
	const isAllDay = !raw.start?.dateTime;
	// Convert times to the user's local zone so the snapshot matches what
	// calendarFetcher writes into the note (local wall-clock, regardless of
	// the event's source timezone like "UTC").
	const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const dateStr = raw.start?.date
		?? (raw.start?.dateTime ? wallClockDate(raw.start.dateTime, timezone) : '');
	let startTimeStr: string | null = null;
	let endTimeStr: string | null = null;
	if (!isAllDay && raw.start?.dateTime) startTimeStr = wallClockTime(raw.start.dateTime, timezone);
	if (!isAllDay && raw.end?.dateTime) endTimeStr = wallClockTime(raw.end.dateTime, timezone);

	let endDate: string | null = null;
	if (isAllDay && raw.end?.date) {
		const adjusted = addDaysYmd(raw.end.date, -1);
		if (adjusted !== dateStr) endDate = adjusted;
	} else if (!isAllDay && raw.end?.dateTime) {
		// Timed events can end on a later day; record it so the note round-trips.
		const endDay = wallClockDate(raw.end.dateTime, timezone);
		if (endDay !== dateStr) endDate = endDay;
	}

	return {
		title: raw.summary || '',
		date: dateStr,
		startTime: startTimeStr,
		endTime: endTimeStr,
		allDay: isAllDay,
		endDate,
		location: raw.location || '',
		description: raw.description || '',
		updated: raw.updated || '',
	};
}

// An event with no start time is all-day, whether or not the note bothers to
// say so. Notes synced down from Google always carry an explicit `allDay`, but
// user-authored ones (ticket/task notes) routinely have `date` and nothing
// else. handleNewEvent has always inferred it this way; everything that
// compares or validates frontmatter must agree, or the create path and the
// update path disagree about the same note.
export function fmAllDay(fm: Record<string, unknown> | undefined): boolean {
	if (!fm) return false;
	if (fm['allDay'] === true || fm['allDay'] === 'true') return true;
	return !fmTime(fm['startTime']);
}

// True when the note says `allDay: false` but has no start time. fmAllDay()
// still treats it as all-day (no time → all-day), but the note contradicts
// itself, so the push paths warn about it instead of overriding it silently.
export function fmAllDayOverridden(fm: Record<string, unknown> | undefined): boolean {
	if (!fm) return false;
	return (fm['allDay'] === false || fm['allDay'] === 'false') && !fmTime(fm['startTime']);
}

// How long a timed event lasts when the note has a start time but no end time.
export const DEFAULT_EVENT_MINUTES = 60;

// The end of a timed event as a day and an HH:MM time. With an endTime, that
// is endTime on the effective end day. Without one, it is start + 1 hour,
// which can roll over into the next day (23:30 → 00:30).
export function timedEnd(
	date: string,
	startTime: string,
	endTime: string | null | undefined,
	endDate: string | null | undefined,
): { date: string; time: string } {
	if (endTime) return { date: effectiveEndDate(date, endDate), time: endTime };
	const [h = 0, m = 0] = startTime.split(':').map(Number);
	const total = h * 60 + m + DEFAULT_EVENT_MINUTES;
	const mins = total % 1440;
	return {
		date: addDaysYmd(date, Math.floor(total / 1440)),
		time: `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`,
	};
}

// The day an event ends on. endDate only counts when it falls after `date`.
// Other tools (the ticketing plugin, a hand edit) often move `date` and leave
// endDate behind, so an event "ends" weeks before it starts — Google rejects
// that with "The specified time range is empty". A stale endDate is treated
// as absent: the event ends on its start day.
export function effectiveEndDate(date: string, endDate: string | null | undefined): string {
	const e = (endDate ?? '').slice(0, 10);
	return e && e > date ? e : date;
}

// True for a real calendar date written as YYYY-MM-DD. Rejects template
// placeholders like "{{date}}" and impossible dates like 2026-02-31.
function isValidYmd(s: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
	const [y, m, d] = s.split('-').map(Number);
	const t = new Date(Date.UTC(y, m - 1, d));
	return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// Shift a YYYY-MM-DD by whole days. Done in UTC so the result can't drift a
// day depending on the local timezone, as local-midnight + toISOString did.
function addDaysYmd(ymd: string, n: number): string {
	const [y, m, d] = ymd.split('-').map(Number);
	return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Minimum required fields to create a new Google Calendar event from a note.
// Only 'date' is strictly required — title falls back to the filename, and
// calendar falls back to the configured defaultCalendarId.
const REQUIRED_NEW_EVENT_FIELDS = ['date'];

export class TwoWaySyncHandler {
	// eventId -> last-known frontmatter values (echo-loop prevention)
	private snapshots = new Map<string, FrontmatterSnapshot>();
	// file path -> debounce timer handle
	private debounceTimers = new Map<string, number>();
	// Set true after the first G→O sync completes; O→G watching is blocked until then
	private syncReady = false;
	// Set true in destroy() to abort any async work that is still mid-flight
	private destroyed = false;
	// key -> how many times a push has been deferred because a G→O sync was running
	private syncBusyRetries = new Map<string, number>();
	private readonly MAX_SYNC_BUSY_RETRIES = 10;
	// file paths already warned about `allDay: false` with no start time
	private allDayOverrideWarned = new Set<string>();

	constructor(
		private app: App,
		private api: GoogleCalendarAPI,
		private noteManager: NoteManager,
		private getSettings: () => GoogleCalendarSyncSettings,
		private getSyncEngineIsSyncing: () => boolean
	) {}

	// Scan all existing event notes and populate the snapshot cache
	async initialize(): Promise<void> {
		this.snapshots.clear();

		for (const file of this.app.vault.getMarkdownFiles()) {
			const cache = this.app.metadataCache.getFileCache(file);
			const fm = cache?.frontmatter;
			if (!fm) continue;
			const eventId = fm['cal-event-id'];
			if (!eventId || typeof eventId !== 'string' || !eventId.trim()) continue;

			this.snapshots.set(eventId, {
				title: fm['title'] ?? '',
				date: fmDate(fm['date']),
				startTime: fmTime(fm['startTime']),
				endTime: fmTime(fm['endTime']),
				allDay: fmAllDay(fm),
				endDate: fmDate(fm['endDate']) || null,
				location: fm['cal-location'] ?? '',
				description: fm['cal-description'] ?? '',
				updated: fm['cal-updated'] ?? '',
			});
		}
	}

	// Called by SyncEngine after writing a note to prevent echo-loops
	updateSnapshot(eventId: string, snapshot: FrontmatterSnapshot): void {
		this.snapshots.set(eventId, snapshot);
	}

	removeSnapshot(eventId: string): void {
		this.snapshots.delete(eventId);
	}

	// Unblock O→G watching; called by main.ts after the first G→O sync resolves
	setSyncReady(value: boolean): void {
		this.syncReady = value;
	}

	// Scan the entire vault for notes that have 'calendar' + 'date' but no cal-event-id.
	// This catches events created before the plugin loaded or notes that the user
	// has manually tagged as calendar events.
	async scanForUnsyncedFiles(): Promise<void> {
		if (!isSyncEnabledOnDevice()) return;
		for (const file of this.app.vault.getMarkdownFiles()) {
			if (this.destroyed) return;

			const content = await this.app.vault.read(file);
			const fm = this.noteManager.parseFrontmatter(content) as Record<string, unknown>;
			if (!fm || !fm['date']) continue;
			if (!fm['calendar'] && !fm['cal-calendar']) continue;

			const eventId = fm['cal-event-id'] as string | undefined;
			if (eventId && eventId.trim()) continue; // Already synced

			// One broken note must not stop the scan for every note after it.
			try {
				await this.handleNewEvent(file, fm);
			} catch (err) {
				console.error(`[google-calendar-sync] could not create an event for ${file.path}:`, err);
			}
		}
	}

	/** Template files carry calendar/date placeholders ("{{date}}") and must
	 *  never become events. Covers the core Templates folder, Templater's
	 *  folder, and this plugin's own template settings. */
	private isTemplateFile(file: TFile): boolean {
		const app = this.app as any;
		const folders = [
			app.internalPlugins?.getPluginById?.('templates')?.instance?.options?.folder,
			app.plugins?.plugins?.['templater-obsidian']?.settings?.templates_folder,
		]
			.filter((f: unknown): f is string => typeof f === 'string' && f.trim() !== '')
			.map(f => normalizePath(f.trim()));
		if (folders.some(f => file.path.startsWith(f + '/'))) return true;

		const settings = this.getSettings();
		return [settings.newEventTemplatePath, settings.templatePath]
			.some(t => !!t && normalizePath(t) === file.path);
	}

	// Entry point for vault 'modify' events
	handleFileModify(file: TFile): void {
		if (!this.syncReady) return;
		if (!isSyncEnabledOnDevice()) return;
		if (this.noteManager.isWriting) return;
		if (file.extension !== 'md') return;

		// Don't gate on metadataCache here — when the calendar field was just
		// added by the Add-to-Calendar modal the cache is still stale and would
		// report the file as non-calendar. processModification reads the actual
		// file content and bails out cheaply if the frontmatter has nothing
		// calendar-related, so always queueing is safe.
		this.debounce(file.path, () => this.processModification(file));
	}

	// Entry point for vault 'delete' events — push deletion to Google if configured
	handleFileDelete(file: TFile, frontmatter: Record<string, unknown>): void {
		if (!this.syncReady) return;
		if (!isSyncEnabledOnDevice()) return;
		if (this.noteManager.isWriting) return;

		const behavior = this.getSettings().onNoteDeleteBehavior;
		if (behavior === 'ignore') return;

		const eventId = frontmatter['cal-event-id'] as string | undefined;
		const calendarId = frontmatter['cal-calendar-id'] as string | undefined;
		if (!eventId?.trim() || !calendarId?.trim()) return;

		const title = (frontmatter['title'] as string) ?? '(unknown)';
		this.processDelete(eventId, calendarId, title, behavior);
	}

	private async processDelete(
		eventId: string,
		calendarId: string,
		title: string,
		behavior: 'cancel' | 'delete'
	): Promise<void> {
		if (this.destroyed) return;
		const retryKey = `delete:${eventId}`;
		if (this.getSyncEngineIsSyncing()) {
			this.retryWhenSyncIdle(retryKey, () =>
				this.processDelete(eventId, calendarId, title, behavior));
			return;
		}
		this.syncBusyRetries.delete(retryKey);

		try {
			if (behavior === 'delete') {
				await this.api.deleteEvent(calendarId, eventId);
			} else {
				await this.api.cancelEvent(calendarId, eventId);
			}
			this.snapshots.delete(eventId);
			this.notify(`${behavior === 'delete' ? 'Deleted' : 'Cancelled'} "${title}" in Google Calendar.`);
		} catch (err: any) {
			this.notify(`Failed to ${behavior} "${title}" in Google Calendar: ${err?.message ?? err}`);
			console.error(`Two-way sync delete failed. calendarId:`, calendarId, 'eventId:', eventId, err);
		}
	}

	// Entry point for vault 'rename' events.
	//
	// Obsidian does not rewrite frontmatter on a rename, so a note whose `title`
	// was mirroring its filename (the common case for ticket/task notes added
	// through "Add to Calendar") kept the stale title and Google never saw the
	// new name. When the old title matched the old filename we treat the rename
	// as a title change and push it. When the user had deliberately set a
	// different title, we leave it alone.
	handleFileRename(file: TFile, oldPath: string): void {
		if (file.extension !== 'md') return;
		if (!this.syncReady) return;
		if (!isSyncEnabledOnDevice()) return;
		if (this.noteManager.isWriting) return; // the plugin's own renameIfNeeded

		const oldBasename = oldPath.split('/').pop()?.replace(/\.md$/i, '') ?? '';
		// A pure folder move leaves the basename alone — nothing to do.
		if (!oldBasename || oldBasename === file.basename) return;

		// Deliberately NOT this.debounce(): that keys on file.path, which
		// handleFileModify also uses, so Obsidian's own post-rename write (or
		// the user simply carrying on typing) would cancel the pending rename
		// handler and the title would never be updated. A short fixed delay is
		// enough to let those writes land first.
		window.setTimeout(() => {
			this.applyRenameToTitle(file, oldBasename).catch(err =>
				console.error('[google-calendar-sync] rename handling failed:', err));
		}, 1000);
	}

	/** Rewrite `title` to match a new filename, when the title had been
	 *  mirroring the old one. The write is intentionally NOT suppressed —
	 *  the resulting vault 'modify' feeds the normal debounced push path,
	 *  which is what actually sends the new title to Google. */
	private async applyRenameToTitle(file: TFile, oldBasename: string): Promise<void> {
		if (this.destroyed) return;

		// The file may have been renamed again, or deleted, while we waited.
		const live = this.app.vault.getAbstractFileByPath(file.path);
		if (!(live instanceof TFile)) return;

		const content = await this.app.vault.read(live);
		const fm = this.noteManager.parseFrontmatter(content) as Record<string, unknown>;
		if (!fm) return;
		if (!fm['cal-event-id'] && !fm['calendar'] && !fm['cal-calendar']) {
			console.log(`[google-calendar-sync] rename ignored (not a calendar note): ${live.path}`);
			return;
		}

		const currentTitle = typeof fm['title'] === 'string' ? fm['title'].trim() : '';
		if (currentTitle === live.basename) return; // already matches

		// Notes inside the sync folder are plugin-managed: their filename is
		// derived from Google's title, and can carry a date or event-id suffix
		// when two events collide. Letting the filename drive the title there
		// would write those suffixes into the event name, so only follow a
		// rename when the title really was mirroring the old filename.
		//
		// Everywhere else — ticket notes, task notes, anything the user names
		// themselves — the filename IS the name, so a rename is a rename even
		// if the title had drifted out of step with it.
		if (this.isInSyncFolder(live) && currentTitle && currentTitle !== oldBasename) {
			console.log(
				`[google-calendar-sync] rename ignored for managed note: title "${currentTitle}" was not tracking filename "${oldBasename}"`,
			);
			return;
		}

		fm['title'] = live.basename;
		const body = this.noteManager.extractBody(content);
		await this.app.vault.modify(live, this.noteManager.buildNoteContent(fm, body));

		console.log(
			`[google-calendar-sync] renamed: ${live.path} — title "${currentTitle}" → "${live.basename}" (queued for push)`,
		);
	}

	// Entry point for vault 'create' events (user-created notes without event-id)
	handleFileCreate(file: TFile): void {
		if (!this.syncReady) return;
		if (this.noteManager.isWriting) return;
		if (!this.isCalendarRelevant(file)) return;
		if (file.extension !== 'md') return;

		// Debounce: wait for user to finish filling in the template
		this.debounce(file.path, () => this.processNewFile(file));
	}

	/** Push a note to Google now, whether or not it looks changed.
	 *  Needed because the snapshot cache is rebuilt from the notes themselves on
	 *  every load: if a note was edited while the plugin was off (or a push was
	 *  dropped), note and snapshot agree on reload and the difference with
	 *  Google is invisible. Local values win outright here — the user asked. */
	async forcePushNote(file: TFile): Promise<void> {
		await this.processModification(file, true);
	}

	private async processModification(file: TFile, force = false): Promise<void> {
		if (this.destroyed) return;
		if (this.getSyncEngineIsSyncing()) {
			this.retryWhenSyncIdle(file.path, () => this.processModification(file));
			return;
		}
		this.syncBusyRetries.delete(file.path);

		// Read and parse frontmatter directly from file content rather than
		// relying on the metadata cache (which updates asynchronously).
		const content = await this.app.vault.read(file);
		const fm = this.noteManager.parseFrontmatter(content) as Record<string, unknown>;
		// Accept files that have a cal-event-id (already synced) or a calendar property
		if (!fm || (!fm['cal-event-id'] && !fm['calendar'] && !fm['cal-calendar'])) {
			return;
		}

		const eventId = fm['cal-event-id'] as string | undefined;
		if (!eventId || !eventId.trim()) {
			// No event-id — treat as a new event to push
			await this.handleNewEvent(file, fm);
			return;
		}

		const snapshot = this.snapshots.get(eventId);
		if (!snapshot) {
			console.log(
				`[google-calendar-sync] push skipped for ${file.path}: no snapshot for event ${eventId}`,
			);
			return;
		}

		// Build current state from frontmatter
		const current: FrontmatterSnapshot = {
			title: (fm['title'] as string) ?? '',
			date: fmDate(fm['date']),
			startTime: fmTime(fm['startTime']),
			endTime: fmTime(fm['endTime']),
			allDay: fmAllDay(fm),
			endDate: fmDate(fm['endDate']) || null,
			location: (fm['cal-location'] as string) ?? '',
			description: (fm['cal-description'] as string) ?? '',
			updated: (fm['cal-updated'] as string) ?? '',
		};

		// Determine which fields the user changed locally (vs last-known snapshot)
		const localChanges = force
			? [...WATCHED_FIELDS]
			: WATCHED_FIELDS.filter(
				field => String(current[field] ?? '') !== String(snapshot[field] ?? '')
			);
		if (localChanges.length === 0) return;

		// Push-validity guard: only push when the event has a date. A timed
		// event always has a start time (fmAllDay), and a missing end time
		// gets the default length, the same as in handleNewEvent.
		const incomplete = !current.date ? 'date' : '';
		if (incomplete) {
			console.log(
				`[google-calendar-sync] push skipped for ${file.path}: missing ${incomplete}` +
				` (allDay=${current.allDay}, startTime=${current.startTime ?? 'none'})`,
			);
			return;
		}

		this.warnAllDayOverride(file, fm);

		const calendarId: string = (fm['cal-calendar-id'] as string) || this.getSettings().defaultCalendarId;
		// startTime/endTime in the note are stored as LOCAL wall-clock (calendarFetcher
		// converts to the user's local zone on fetch), so push with the local zone —
		// even if the source event was created against a different zone like UTC.
		const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

		// Field-level merge: always fetch Google's current state and compare against
		// our snapshot. Catches the case where Google was updated externally (e.g.
		// an attendee accepted a proposed time in Gmail) between our last sync
		// and this local edit — otherwise the stale local time would overwrite
		// the change in Google.
		let merged = current;
		let googleStatus = '';
		try {
			const googleRaw = await this.api.getEvent(calendarId, eventId);
			googleStatus = googleRaw.status ?? '';
			const googleUpdated = googleRaw.updated ?? '';
			const googleIsNewer = !force
				&& !!(googleUpdated && snapshot.updated && googleUpdated > snapshot.updated);
			if (googleIsNewer) {
				const googleState = googleEventToSnapshot(googleRaw);

				// Determine which fields Google changed (vs our snapshot)
				const googleChanges = WATCHED_FIELDS.filter(
					field => String(googleState[field] ?? '') !== String(snapshot[field] ?? '')
				);

				// For fields changed by both sides, Google wins.
				// For fields only changed locally, keep local.
				// For fields only changed by Google, accept Google.
				const conflictFields = localChanges.filter(f => googleChanges.includes(f));
				if (conflictFields.length > 0) {
					this.notify(
						`Sync conflict on "${fm['title']}": Google wins for ${conflictFields.join(', ')}.`,
						8000
					);
				}

				// Build merged state: start from current (user's version)
				merged = { ...current };
				// Apply Google's changes for fields not locally modified, and for conflicts
				for (const field of googleChanges) {
					if (!localChanges.includes(field) || conflictFields.includes(field)) {
						(merged as any)[field] = googleState[field];
					}
				}

				// If only Google changed and no local-only changes remain, skip push
				const localOnlyChanges = localChanges.filter(f => !conflictFields.includes(f));
				if (localOnlyChanges.length === 0 && conflictFields.length === 0) {
					// Google changed but user didn't — no push needed
					this.updateSnapshot(eventId, { ...merged, updated: googleRaw.updated ?? snapshot.updated });
					return;
				}
			}
		} catch (err) {
			// Can't fetch Google state — skip this push to avoid overwriting
			// potentially newer remote data with stale local state.
			this.notify(`Sync check failed for "${fm['title']}": couldn't fetch Google version. Local change not pushed.`);
			return;
		}

		// Only an explicit push may undelete. A background push triggered by an
		// ordinary edit must not, or deleting an event on your phone and then
		// touching the note in Obsidian would silently resurrect it.
		const restoreCancelled = force && googleStatus === 'cancelled';
		if (restoreCancelled) {
			this.notify(`"${merged.title}" was deleted in Google — restoring it.`, 8000);
		}

		// A timed note with a start but no end gets the default length. Put
		// that end into the note too, so the note and Google agree.
		const filledEnd = !merged.allDay && merged.startTime && !merged.endTime
			? timedEnd(merged.date, merged.startTime, null, null)
			: null;
		if (filledEnd) {
			merged = {
				...merged,
				endTime: filledEnd.time,
				endDate: filledEnd.date !== merged.date ? filledEnd.date : null,
			};
		}

		const patch = this.buildPatch(merged, fm, timezone, restoreCancelled);

		try {
			const updated = await this.api.updateEvent(calendarId, eventId, patch);
			this.notify(`Updated "${merged.title}" in Google Calendar.`);
			this.updateSnapshot(eventId, {
				...merged,
				updated: updated.updated ?? merged.updated,
			});
			// Write the new updated timestamp (and a filled-in end) back to the note silently
			if ((updated.updated && updated.updated !== fm['cal-updated']) || filledEnd) {
				const rawContent = await this.app.vault.read(file);
				const body = this.noteManager.extractBody(rawContent);
				const fmObj = this.noteManager.parseFrontmatter(rawContent);
				if (updated.updated) fmObj['cal-updated'] = updated.updated;
				if (filledEnd) {
					fmObj['endTime'] = merged.endTime;
					fmObj['endDate'] = merged.endDate;
				}
				const newContent = this.noteManager.buildNoteContent(fmObj, body);
				this.noteManager.beginWrite();
				try {
					await this.app.vault.modify(file, newContent);
				} finally {
					this.noteManager.endWrite();
				}
			}
			// Rename the file if title or date changed — only for managed notes in the sync folder
			if ((localChanges.includes('title') || localChanges.includes('date')) && this.isInSyncFolder(file)) {
				const calendarName = (fm['calendar'] as string) ?? (fm['cal-calendar'] as string) ?? '';
				const desiredPath = this.noteManager.getNotePathForEvent({
					title: merged.title,
					date: merged.date,
					calendarName,
					eventId,
				} as any);
				if (desiredPath !== file.path) {
					const oldPath = file.path;
					const desiredFolder = desiredPath.substring(0, desiredPath.lastIndexOf('/'));
					await this.noteManager.ensureFolderExists(desiredFolder);
					this.noteManager.beginWrite();
					try {
						await this.app.fileManager.renameFile(file, desiredPath);
						this.noteManager.updateIndexPath(oldPath, desiredPath);
					} finally {
						this.noteManager.endWrite();
					}
				}
			}
		} catch (err: any) {
			const startDbg = JSON.stringify(patch.start);
			const endDbg = JSON.stringify(patch.end);
			this.notify(`Failed to update "${fm['title']}": ${err?.message ?? err} | start=${startDbg} end=${endDbg}`, 12000);
			console.error('Two-way sync update failed. calendarId:', calendarId, 'eventId:', eventId, 'patch:', patch, err);
		}
	}

	private async processNewFile(file: TFile): Promise<void> {
		if (this.destroyed) return;
		if (this.getSyncEngineIsSyncing()) {
			this.retryWhenSyncIdle(file.path, () => this.processNewFile(file));
			return;
		}
		this.syncBusyRetries.delete(file.path);

		const content = await this.app.vault.read(file);
		const fm = this.noteManager.parseFrontmatter(content) as Record<string, unknown>;
		const calendarField = fm?.['calendar'] ?? fm?.['cal-calendar'];
		if (!fm || (!calendarField && fm['cal-type'] !== 'calendar-event')) return;

		const eventId: string | undefined = fm['cal-event-id'] as string | undefined;
		if (eventId && eventId.trim()) return; // Already has event-id; not a new event

		await this.handleNewEvent(file, fm);
	}

	private async handleNewEvent(file: TFile, fm: Record<string, unknown>): Promise<void> {
		if (this.destroyed) return;

		// Validate required fields
		const missing = REQUIRED_NEW_EVENT_FIELDS.filter(f => {
			const val = fm[f];
			return !val || (typeof val === 'string' && !val.trim());
		});
		if (missing.length > 0) {
			return; // Not ready yet; will retry on next save
		}
		if (this.isTemplateFile(file)) return;

		const rawDate = fmDate(fm['date']);
		if (!isValidYmd(rawDate)) {
			console.log(`[google-calendar-sync] not creating an event for ${file.path}: date "${String(fm['date'])}" is not YYYY-MM-DD`);
			return;
		}

		const title = String(fm['title'] ?? '') || file.basename;
		const date = fmDate(fm['date']);
		const calendarFieldValue = String(fm['calendar'] ?? fm['cal-calendar'] ?? '');

		// Resolve calendar ID: match 'calendar' field against known names or IDs,
		// then fall back to the parent folder name, then to defaultCalendarId.
		let calendarId = this.getSettings().defaultCalendarId;
		if (calendarFieldValue && calendarFieldValue !== calendarId) {
			try {
				const calendars = await this.api.fetcher.listCalendars();
				const match = calendars.find(
					c => c.name === calendarFieldValue || c.id === calendarFieldValue
				);
				if (match) calendarId = match.id;
			} catch {
				// API unavailable; will try folder-name fallback below
			}
		}

		// If still unresolved, try matching the file's parent folder name to a calendar
		if (!calendarId) {
			const folderName = file.parent?.name ?? '';
			const cachedCalendars = this.getSettings().cachedCalendars ?? [];
			const folderMatch = cachedCalendars.find(c => c.name === folderName);
			if (folderMatch) calendarId = folderMatch.id;
		}

		if (!calendarId) {
			this.notify(`Cannot sync "${title}": no calendar found. Set "calendar" in the note or configure a default calendar.`);
			return;
		}
		if (this.destroyed) return;

		// Build the Google event resource
		const startTime = fmTime(fm['startTime']);
		let endTime = fmTime(fm['endTime']);
		let endDateValue = fmDate(fm['endDate']) || null;
		const allDay = fmAllDay(fm);
		this.warnAllDayOverride(file, fm);

		const event: calendar_v3.Schema$Event = {
			summary: title,
			location: (fm['cal-location'] as string) || undefined,
			description: (fm['cal-description'] as string) || undefined,
		};

		if (allDay) {
			event.start = { date };
			const endDate = effectiveEndDate(date, fmDate(fm['endDate']));
			// Google expects exclusive end date for all-day events, so add 1 day
			event.end = { date: addDaysYmd(endDate, 1) };
		} else {
			const tz = (fm['cal-timezone'] as string) || Intl.DateTimeFormat().resolvedOptions().timeZone;
			// fmAllDay() is false only when there is a start time.
			const end = timedEnd(date, startTime!, endTime, endDateValue);
			if (!endTime) {
				// No end time: default length, written back into the note below.
				endTime = end.time;
				endDateValue = end.date !== date ? end.date : null;
			}
			event.start = { dateTime: toDateTime(date, startTime!), timeZone: tz };
			event.end = { dateTime: toDateTime(end.date, end.time), timeZone: tz };
		}

		const attendees = fm['cal-attendees'];
		if (Array.isArray(attendees)) {
			event.attendees = (attendees as string[])
				.filter((e: string) => e && e.trim())
				.map((e: string) => ({ email: e }));
		}

		const created = await this.api.createEvent(calendarId, event);
		if (!created || !created.id) {
			this.notify(`Failed to create "${title}" in Google Calendar.`);
			return;
		}

		// Resolve calendar name for the note
		const cachedCalendars = this.getSettings().cachedCalendars ?? [];
		const calendarName = cachedCalendars.find(c => c.id === calendarId)?.name ?? calendarId;
		const tz = (fm['cal-timezone'] as string) || Intl.DateTimeFormat().resolvedOptions().timeZone;

		// Build a full CalendarEventNote so updateEventNote writes all cal-* properties back
		const eventNote: CalendarEventNote = {
			eventId: created.id,
			calendarId,
			calendarName,
			recurrenceMasterId: null,
			title,
			date,
			startTime: startTime ?? null,
			endTime: endTime ?? null,
			allDay,
			endDate: endDateValue,
			location: (fm['cal-location'] as string) || '',
			description: (fm['cal-description'] as string) || '',
			attendees: Array.isArray(fm['cal-attendees'])
				? (fm['cal-attendees'] as string[]).filter(e => e?.trim())
				: [],
			organizer: (fm['cal-organizer'] as string) || '',
			status: 'confirmed',
			videoLink: (fm['cal-video-link'] as string) || '',
			eventLink: created.htmlLink ?? '',
			isRecurring: false,
			timezone: tz,
			created: created.created ?? new Date().toISOString(),
			updated: created.updated ?? new Date().toISOString(),
		};

		await this.noteManager.updateEventNote(file, eventNote);

		this.updateSnapshot(created.id, {
			title,
			date,
			startTime: startTime ?? null,
			endTime: endTime ?? null,
			allDay,
			endDate: endDateValue,
			location: eventNote.location,
			description: eventNote.description,
			updated: eventNote.updated,
		});

		this.notify(`Created "${title}" in Google Calendar.`);
	}

	private buildPatch(
		current: FrontmatterSnapshot,
		fm: Record<string, unknown>,
		timezone: string,
		restoreCancelled = false,
	): calendar_v3.Schema$Event {
		const patch: calendar_v3.Schema$Event = {};

		// Deleting an event in Google does not remove it — it sets status to
		// 'cancelled', which hides it. Patching any other field leaves it
		// cancelled and therefore still invisible, which is why an ordinary
		// push appears to succeed and change nothing. Flipping status back
		// undeletes it, up until Google eventually purges the event for good.
		if (restoreCancelled) patch.status = 'confirmed';

		if (current.title) patch.summary = current.title;
		if (current.location !== undefined) patch.location = current.location || undefined;
		if (current.description !== undefined) patch.description = current.description || undefined;

		if (current.date) {
			if (current.allDay) {
				const endDate = effectiveEndDate(current.date, current.endDate);
				// Null out dateTime for timed → all-day conversions
				patch.start = { date: current.date, dateTime: null };
				patch.end = { date: addDaysYmd(endDate, 1), dateTime: null };
			} else {
				// A timed event always has a start time (fmAllDay). timedEnd honours
				// endDate so events that run past midnight keep their real end
				// instant, and gives a missing end the default length.
				const startDt = toDateTime(current.date, current.startTime!);
				const end = timedEnd(current.date, current.startTime!, current.endTime, current.endDate);
				const endDt = toDateTime(end.date, end.time);
				// Null out date for all-day → timed conversions
				patch.start = { date: null, dateTime: startDt, timeZone: timezone };
				patch.end = { date: null, dateTime: endDt, timeZone: timezone };
			}
		}

		return patch;
	}

	private isCalendarRelevant(file: TFile): boolean {
		const cache = this.app.metadataCache.getFileCache(file);
		const fm = cache?.frontmatter;
		if (fm && (fm['cal-event-id'] || fm['calendar'] || fm['cal-calendar'])) return true;
		// Fallback: sync folder files (metadata may not be ready yet for new files)
		return this.isInSyncFolder(file);
	}

	private isInSyncFolder(file: TFile): boolean {
		const syncFolder = normalizePath(this.getSettings().syncFolder);
		return file.path.startsWith(syncFolder + '/');
	}

	/** A G→O sync is mid-flight, so pushing now would race it. Re-queue the
	 *  work instead of dropping it: the debounce timer that led here has
	 *  already fired and been discarded, so nothing else would bring it back.
	 *  Bounded so a wedged sync can't retry forever. */
	private retryWhenSyncIdle(key: string, fn: () => void): void {
		const attempts = (this.syncBusyRetries.get(key) ?? 0) + 1;
		if (attempts > this.MAX_SYNC_BUSY_RETRIES) {
			this.syncBusyRetries.delete(key);
			console.warn(
				`[google-calendar-sync] sync stayed busy; gave up on the pending push for ${key}`,
			);
			return;
		}
		this.syncBusyRetries.set(key, attempts);
		console.log(
			`[google-calendar-sync] sync in progress — deferring push for ${key} (attempt ${attempts})`,
		);
		this.debounce(key, fn);
	}

	private debounce(key: string, fn: () => void): void {
		const existing = this.debounceTimers.get(key);
		if (existing !== undefined) window.clearTimeout(existing);
		const seconds = this.getSettings().twoWaySyncDebounceSeconds;
		// Clamp to sensible range — too short causes spammy half-edit pushes,
		// too long delays the round-trip past usefulness.
		const ms = Math.max(2, Math.min(120, Number.isFinite(seconds) ? seconds : 15)) * 1000;
		const handle = window.setTimeout(() => {
			this.debounceTimers.delete(key);
			fn();
		}, ms);
		this.debounceTimers.set(key, handle);
	}

	// `allDay: false` with no start time syncs as all-day. Say so once per
	// note, so the explicit `allDay: false` is not overridden silently.
	private warnAllDayOverride(file: TFile, fm: Record<string, unknown>): void {
		if (!fmAllDayOverridden(fm)) return;
		console.log(
			`[google-calendar-sync] ${file.path}: allDay is false but there is no startTime; syncing as all-day`,
		);
		if (this.allDayOverrideWarned.has(file.path)) return;
		this.allDayOverrideWarned.add(file.path);
		const title = String(fm['title'] ?? '') || file.basename;
		new Notice(
			`"${title}" has allDay: false but no start time, so it syncs as an all-day event. ` +
			`Set a start time, or set allDay: true.`,
			10000,
		);
	}

	private notify(message: string, timeout?: number): void {
		if (!this.getSettings().showPushNotifications) return;
		new Notice(message, timeout);
	}

	destroy(): void {
		this.destroyed = true;
		this.syncBusyRetries.clear();
		for (const handle of this.debounceTimers.values()) {
			window.clearTimeout(handle);
		}
		this.debounceTimers.clear();
	}
}
