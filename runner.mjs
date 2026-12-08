#!/usr/bin/env node
// Runs the pretend hotel for one day through the hotel API.
//
//   export HOTEL_KEY=hotel_...
//   node runner.mjs              # waits for the day to start, then runs it
//   node runner.mjs --no-claude  # keyword rules only
//
// Every second (one "tick") it:
//   1. reads new events (bookings, arrivals, check-outs, messages, notices)
//   2. reads the live room list (the truth about who is where and what is clean)
//   3. reads overrides.json (edit it while the day runs to react to the notice)
//   4. replies to messages whose reading has finished, and queues repairs
//   5. moves guests out of rooms the overrides say to clear
//   6. gives waiting guests the best suitable room
//   7. sends free cleaners to the most urgent dirty rooms
//   8. sends the repair person to the most urgent broken room
//
// Every decision and its reason goes to the screen and to logs/run-*.jsonl,
// so the day can be explained afterwards.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DayNotRunning, HotelAPI } from "./api.mjs";
import { ClaudeReader, SIZES, needsFromClaude, ruleMessage, ruleNeeds } from "./reading.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WAIT_LIMIT = 30;    // a guest without a room leaves after 30 hotel minutes
const CLEAN_LIMIT = 240;  // dirty rooms must be cleaned within 4 hours
const CLEAN_TIME = 30;
const REPAIR_TIME = 45;
const LOOKAHEAD = 120;    // plan cleaning for guests arriving in the next 2 hours
const CLAUDE_WAIT = 12000; // real ms to wait for Claude before using the rules
const DEFAULT_OVERRIDES = { blocked_rooms: [], blocked_floors: [], evacuate_rooms: [],
  evacuate_floors: [], cleaners: 2, pause_cleaning: false, release_at: null,
  hold_replies_minutes: 0 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function minutes(value) {
  const m = String(value ?? "").match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function hhmm(m) {
  if (m == null) return "--:--";
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

// Follow a promise without awaiting it, so a slow reader never blocks the tick.
function track(promise) {
  const t = { done: false, value: null, error: null, started: Date.now() };
  promise.then((v) => { t.done = true; t.value = v; }, (e) => { t.done = true; t.error = e; });
  return t;
}

class Runner {
  constructor(api, claude, tickMs) {
    this.api = api;
    this.claude = claude;
    this.tickMs = tickMs;
    this.claudeFailures = 0;
    this.rooms = new Map();          // room number -> room from /rooms
    this.bookings = new Map();       // booking_id -> merged booking (+ _status)
    this.needs = new Map();          // booking_id -> what room suits them
    this.eventFields = new Map();    // booking_id -> fields set by events (newer than report)
    this.waiting = new Map();        // booking_id -> minute they arrived
    this.dirtySince = new Map();     // room -> minute it became dirty
    this.cleaning = new Map();       // room -> minute a cleaner was sent
    this.backoff = new Map();        // "action:target" -> retry after minute
    this.broken = new Set();
    this.repairQueue = [];
    this.repairInFlight = null;      // { room, at }
    this.eventAfter = 0;
    this.seenEvents = new Set();
    this.replied = new Set();
    this.replyRetry = [];
    this.pendingMsgs = [];           // { d, tracker }
    this.pendingComments = [];       // { bid, comment, tracker }
    this.commentAsked = new Map();
    this.overrides = { ...DEFAULT_OVERRIDES };
    this.overridesMtime = 0;
    this.reportHour = null;
    this.lastWaitLog = new Map();
    this.stats = {};

    fs.mkdirSync(path.join(HERE, "logs"), { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.logPath = path.join(HERE, "logs", `run-${stamp}.jsonl`);
  }

  // ---------------------------------------------------------------- utils
  get now() {
    return minutes(this.api.hotelTime) ?? 6 * 60;
  }

  log(kind, msg, data = {}) {
    console.log(`[${hhmm(this.now)}] ${kind.padEnd(9)} ${msg}`);
    this.write({ t: hhmm(this.now), kind, msg, ...data });
  }

  write(obj) {
    fs.appendFileSync(this.logPath, JSON.stringify(obj) + "\n");
  }

  count(key, n = 1) {
    this.stats[key] = (this.stats[key] || 0) + n;
  }

  ok(answer) {
    return !("_error" in answer);
  }

  // Rooms the overrides take out of use (no guests). After release_at they return.
  blocked(num) {
    const o = this.overrides;
    if (o.release_at && this.now >= minutes(o.release_at)) return false;
    const floor = Math.floor(num / 100);
    return o.blocked_rooms.includes(num) || o.blocked_floors.includes(floor) ||
      o.evacuate_rooms.includes(num) || o.evacuate_floors.includes(floor);
  }

  // Cleared (evacuated) rooms still get cleaned, e.g. "must be empty and clean";
  // only blocked rooms (e.g. flooded) are kept free of cleaners too.
  noCleaners(num) {
    const o = this.overrides;
    if (o.release_at && this.now >= minutes(o.release_at)) return false;
    return o.blocked_rooms.includes(num) || o.blocked_floors.includes(Math.floor(num / 100));
  }

  backingOff(action, target) {
    return (this.backoff.get(`${action}:${target}`) ?? -1) > this.now;
  }

  setBackoff(action, target, mins) {
    this.backoff.set(`${action}:${target}`, this.now + mins);
  }

  // ---------------------------------------------------------------- main loop
  async run() {
    for (;;) {
      await this.waitForDay();
      try {
        await this.loadReport();
        break;
      } catch (e) {
        if (!(e instanceof DayNotRunning)) throw e;
        console.log("Day not ready yet, waiting...");
        await sleep(2000);
      }
    }
    // Catch up on everything that already happened today (e.g. after a restart)
    // without re-replying to old messages or re-sending old repairs.
    this.catchingUp = true;
    await this.pollEvents();
    this.catchingUp = false;
    await this.refreshRooms();
    this.dropGoneGuests();
    this.log("START", `Claude reader: ${this.claude ? "on" : "off (keyword rules)"}; ` +
      `log file logs/${path.basename(this.logPath)}`);
    let lastStatus = Date.now();
    for (;;) {
      const started = Date.now();
      try {
        await this.tick();
      } catch (e) {
        if (e instanceof DayNotRunning) break;
        this.log("ERROR", `${e.name}: ${e.message}`, { trace: e.stack });
      }
      if (Date.now() - lastStatus > 15000) {
        lastStatus = Date.now();
        if (await this.dayFinished()) break;
      }
      await sleep(Math.max(0, this.tickMs - (Date.now() - started)));
    }
    this.summary();
  }

  async tick() {
    const seenBefore = this.seenEvents.size;
    await this.pollEvents();
    // Be gentle with the old system: re-read rooms only when something happened,
    // a guest is waiting, a cleaner is out, or every 5 seconds as a safety net.
    const quiet = this.seenEvents.size === seenBefore && this.waiting.size === 0 &&
      this.pendingMsgs.length === 0;
    if (!quiet || Date.now() - (this.lastRooms || 0) > 5000) {
      await this.refreshRooms();
      this.lastRooms = Date.now();
    }
    await this.maybeReloadReport();
    this.loadOverrides();
    await this.collectReadings();
    await this.evacuate();
    await this.assignWaiting();
    this.dropGoneGuests();
    await this.startCleaning();
    await this.startRepair();
  }

  async waitForDay() {
    let shown = 0;
    for (;;) {
      try {
        const status = await this.api.get("/status");
        if (this.ok(status) && !status.finished && (minutes(status.hotel_time) ?? 0) < 22 * 60) {
          console.log(`Day is running. Status: ${JSON.stringify(status)}`);
          return;
        }
        if (!this.ok(status)) console.log(`Status check failed: ${JSON.stringify(status)}`);
        else if (Date.now() - shown > 10000) {
          console.log("The last day has finished. Waiting for a new day (press Start on the page)...");
          shown = Date.now();
        }
      } catch (e) {
        if (!(e instanceof DayNotRunning)) throw e;
        if (Date.now() - shown > 10000) {
          console.log("Waiting for the day to start (press Start on the interview page)...");
          shown = Date.now();
        }
      }
      await sleep(2000);
    }
  }

  async dayFinished() {
    let s;
    try {
      s = await this.api.get("/status");
    } catch (e) {
      if (e instanceof DayNotRunning) return true;
      throw e;
    }
    if (!this.ok(s)) return false;
    const state = String(s.status || s.state || "").toLowerCase();
    return Boolean(s.finished || s.day_over || s.ended || s.running === false ||
      ["finished", "ended", "over", "done", "complete", "completed"].includes(state));
  }

  // ---------------------------------------------------------------- reading state
  async loadReport() {
    let page = 1;
    let pages = 1;
    while (page <= pages) {
      const data = await this.api.get(`/bookings?page=${page}`);
      if (!this.ok(data)) {
        this.log("WARN", `booking report page ${page} failed: ${JSON.stringify(data)}`);
        return;
      }
      pages = Number(data.pages || 1);
      for (const b of data.bookings || []) this.upsertBooking(b, false);
      page++;
    }
    this.reportHour = Math.floor(this.now / 60);
    this.log("REPORT", `booking report loaded: ${this.bookings.size} bookings`);
  }

  async maybeReloadReport() {
    if (Math.floor(this.now / 60) !== this.reportHour && this.now % 60 >= 2) await this.loadReport();
  }

  booking(bid, status = "expected") {
    if (!this.bookings.has(bid)) this.bookings.set(bid, { booking_id: bid, _status: status });
    return this.bookings.get(bid);
  }

  upsertBooking(data, fromEvent) {
    const bid = data.booking_id;
    if (!bid) return;
    const b = this.booking(bid);
    if (!this.eventFields.has(bid)) this.eventFields.set(bid, new Set());
    const owned = this.eventFields.get(bid);
    const keys = ["room_type", "children", "step_free", "comment"];
    const before = JSON.stringify(keys.map((k) => b[k]));
    for (const [k, v] of Object.entries(data)) {
      if (k === "booking_id") continue;
      if (!fromEvent && owned.has(k)) continue; // the report is older than the event we saw
      b[k] = v;
      if (fromEvent) owned.add(k);
    }
    if (!fromEvent && b._status === "expected") {
      const s = String(data.status || "").toLowerCase();
      if (["in_house", "checked_out", "cancelled"].includes(s)) b._status = s;
    }
    if (!this.needs.has(bid) || JSON.stringify(keys.map((k) => b[k])) !== before) this.updateNeeds(bid);
  }

  updateNeeds(bid) {
    const b = this.bookings.get(bid);
    this.needs.set(bid, ruleNeeds(b));
    const comment = String(b.comment || "").trim();
    if (this.claude && this.claudeFailures < 3 && comment && this.commentAsked.get(bid) !== comment) {
      this.commentAsked.set(bid, comment);
      this.pendingComments.push({ bid, comment, tracker: track(this.claude.readComment({ ...b })) });
    }
  }

  async refreshRooms() {
    const data = await this.api.get("/rooms");
    if (!this.ok(data)) {
      this.log("WARN", `room list failed: ${JSON.stringify(data)}`);
      return;
    }
    for (const r of data.rooms || []) {
      const num = Number(r.room);
      this.rooms.set(num, r);
      const occupant = r.occupied_by;
      if (occupant) {
        const b = this.booking(occupant, "in_house");
        b.room = num;
        b._status = "in_house";
        this.waiting.delete(occupant);
        if (!this.needs.has(occupant)) this.updateNeeds(occupant);
      }
      if (r.clean) this.dirtySince.delete(num);
      else if (!occupant && !this.dirtySince.has(num)) this.dirtySince.set(num, this.now);
      if (r.cleaner_inside) {
        if (!this.cleaning.has(num)) this.cleaning.set(num, this.now);
      } else if (this.cleaning.has(num) &&
                 (r.clean || this.now - this.cleaning.get(num) > CLEAN_TIME + 15)) {
        this.cleaning.delete(num);
      }
    }
  }

  loadOverrides() {
    const file = path.join(HERE, "overrides.json");
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.overridesMtime) return;
    this.overridesMtime = mtime;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (e) {
      this.log("WARN", `overrides.json is not valid JSON, ignored: ${e.message}`);
      return;
    }
    const next = { ...DEFAULT_OVERRIDES };
    for (const k of Object.keys(DEFAULT_OVERRIDES)) if (k in data) next[k] = data[k];
    if (JSON.stringify(next) !== JSON.stringify(this.overrides)) {
      this.overrides = next;
      this.log("OVERRIDE", `now using ${JSON.stringify(next)}`);
    }
  }

  // ---------------------------------------------------------------- events
  async pollEvents() {
    for (;;) {
      const data = await this.api.get(`/events?after=${this.eventAfter}`);
      if (!this.ok(data)) {
        this.log("WARN", `events failed: ${JSON.stringify(data)}`);
        return;
      }
      const events = data.events || [];
      for (const e of events) {
        if (this.seenEvents.has(e.event_id)) continue;
        this.seenEvents.add(e.event_id);
        this.write({ t: hhmm(this.now), kind: "EVENT", ...e });
        try {
          this.handleEvent(e);
        } catch (ex) {
          this.log("ERROR", `event ${e.event_id} ${e.type}: ${ex.message}`, { trace: ex.stack });
        }
      }
      if (data.next != null) this.eventAfter = data.next;
      if (events.length < 50) return;
    }
  }

  handleEvent(e) {
    const d = e.data || {};
    const at = minutes(e.occurred_at) ?? this.now;
    const bid = d.booking_id;
    switch (e.type) {
      case "booking.created": {
        const info = d.booking || d;
        this.upsertBooking(info, true);
        const b = this.bookings.get(info.booking_id) || {};
        this.log("BOOKED", `${info.booking_id} ${b.room_type} arrives ${b.arrival_time}; needs: ` +
          `${this.needs.get(info.booking_id)?.why}${b.comment ? `; comment "${b.comment}"` : ""}`);
        break;
      }
      case "booking.changed": {
        const changes = d.changes || Object.fromEntries(
          Object.entries(d).filter(([k]) => k !== "booking_id"));
        this.upsertBooking({ booking_id: bid, ...changes }, true);
        this.log("CHANGED", `${bid}: ${JSON.stringify(changes)}`);
        this.pendingMoves = [...(this.pendingMoves || []), bid];
        break;
      }
      case "booking.cancelled":
        this.booking(bid)._status = "cancelled";
        this.waiting.delete(bid);
        this.log("CANCELLED", bid);
        break;
      case "guest.arrived": {
        const b = this.booking(bid);
        if (!this.needs.has(bid)) this.updateNeeds(bid);
        if (b._status !== "in_house") {
          b._status = "waiting";
          this.waiting.set(bid, at);
        }
        this.count("arrivals");
        this.log("ARRIVED", `${bid} (${b.room_type}) needs: ${this.needs.get(bid).why}`);
        break;
      }
      case "guest.checked_out": {
        const b = this.booking(bid);
        const room = Number(d.room || b.room) || null;
        b._status = "checked_out";
        if (room) {
          this.dirtySince.set(room, at);
          const r = this.rooms.get(room);
          if (r) Object.assign(r, { occupied_by: null, clean: false });
        }
        this.log("CHECKOUT", `${bid} left room ${room}; clean by ${hhmm(at + CLEAN_LIMIT)}`);
        break;
      }
      case "message.received":
        this.submitMessage(d);
        break;
      case "cleaning.finished": {
        const room = Number(d.room);
        this.cleaning.delete(room);
        this.dirtySince.delete(room);
        const r = this.rooms.get(room);
        if (r) Object.assign(r, { clean: true, cleaner_inside: false });
        this.count("cleaned");
        this.log("CLEANED", `room ${room} is clean`);
        break;
      }
      case "repair.finished": {
        const room = Number(d.room);
        if (this.repairInFlight?.room === room) this.repairInFlight = null;
        this.broken.delete(room);
        this.log("REPAIRED", `room ${room}`);
        break;
      }
      case "notice":
        this.onNotice(d.text || JSON.stringify(d), at);
        break;
      default:
        this.log("EVENT?", `unknown event ${e.type}: ${JSON.stringify(d)}`);
    }
  }

  onNotice(text, at) {
    const bar = "!".repeat(78);
    console.log(`\x07\n${bar}\nNOTICE at ${hhmm(at)}:\n${text}\n${bar}\n` +
      "React by editing overrides.json (reloaded every tick) or with hotelctl.mjs.\n");
    fs.appendFileSync(path.join(HERE, "logs", "notices.txt"),
      `${new Date().toISOString()} hotel ${hhmm(at)}: ${text}\n`);
    this.log("NOTICE", text);
  }

  // ---------------------------------------------------------------- messages
  submitMessage(d) {
    const mid = d.message_id;
    if (this.replied.has(mid)) return;

    const b = this.bookings.get(d.booking_id) || {};
    this.log("MESSAGE", `${mid} from ${d.booking_id} (room ${b.room ?? "-"}): ${JSON.stringify(d.text)}`);
    const context = { booking_id: d.booking_id, room: b.room ?? null, status: b._status ?? null,
      room_type: b.room_type ?? null };
    const promise = this.claude && this.claudeFailures < 3
      ? this.claude.readMessage(d.text || "", context)
      : Promise.resolve(ruleMessage(d.text || ""));
    this.pendingMsgs.push({ d, tracker: track(promise), at: this.now });
  }

  async collectReadings() {
    for (const p of this.pendingComments.filter((x) => x.tracker.done)) {
      this.pendingComments.splice(this.pendingComments.indexOf(p), 1);
      if (p.tracker.error) {
        this.claudeFailures++;
        this.log("WARN", `Claude comment reading failed for ${p.bid}, using rules: ${p.tracker.error.message}`);
        continue;
      }
      const b = this.bookings.get(p.bid);
      if (b && String(b.comment || "").trim() === p.comment) {
        this.needs.set(p.bid, needsFromClaude(b, p.tracker.value));
        this.log("COMMENT", `${p.bid} "${p.comment}" -> ${this.needs.get(p.bid).why}`);
      }
    }

    for (const p of [...this.pendingMsgs]) {
      let result = null;
      if (p.tracker.done) {
        if (p.tracker.error) {
          this.claudeFailures++;
          this.log("WARN", `Claude message reading failed, using rules: ${p.tracker.error.message}`);
        } else {
          result = p.tracker.value;
        }
      } else if (Date.now() - p.tracker.started < CLAUDE_WAIT) {
        continue;
      } else {
        this.log("WARN", `Claude slow for ${p.d.message_id}, using rules`);
      }
      result = result || ruleMessage(p.d.text || "");
      const hold = Number(this.overrides.hold_replies_minutes || 0);
      if (hold > 0 && !result.topics.includes("safety") && this.now - p.at < hold) {
        p.tracker = { done: true, value: result, error: null, started: p.tracker.started };
        continue; // waiting for a person to answer by hand first
      }
      this.pendingMsgs.splice(this.pendingMsgs.indexOf(p), 1);
      await this.actOnMessage(p.d, result);
    }

    for (const r of [...this.replyRetry]) {
      if (!this.backingOff("reply", r.d.message_id)) {
        this.replyRetry.splice(this.replyRetry.indexOf(r), 1);
        await this.sendReply(r.d, r.result);
      }
    }

    for (const bid of this.pendingMoves || []) await this.recheckInHouse(bid);
    this.pendingMoves = [];
  }

  async actOnMessage(d, result) {
    const room = this.bookings.get(d.booking_id)?.room;
    const accepted = await this.sendReply(d, result);
    if (!accepted) return; // already answered (by hand, or before a restart)
    if (result.needsRepair) {
      if (room) this.requestRepair(Number(room), result.topics.includes("safety"), d.message_id);
      else this.log("WARN", `${d.message_id} needs a repair but ${d.booking_id} has no room`);
    }
  }

  async sendReply(d, result) {
    const mid = d.message_id;
    const body = { message_id: mid, text: result.reply, topics: result.topics, escalate: result.escalate };
    const answer = await this.api.post("/reply", body);
    if (this.ok(answer)) {
      this.replied.add(mid);
      this.count("replies");
      if (result.escalate) this.count("escalated");
      this.log("REPLY", `${mid} topics=${result.topics.join(",")} escalate=${result.escalate} ` +
        `(${result.source}): ${result.reply}`, { body });
      return true;
    } else if (typeof answer._error === "number" && answer._error < 500) {
      this.replied.add(mid); // refused (e.g. already answered): never send twice
      this.log("WARN", `reply ${mid} refused: ${JSON.stringify(answer)}`);
      return false;
    } else {
      this.setBackoff("reply", mid, 2);
      this.replyRetry.push({ d, result });
      this.log("WARN", `reply ${mid} failed, will retry: ${JSON.stringify(answer)}`);
    }
    return false;
  }

  // ---------------------------------------------------------------- choosing rooms
  roomFree(num) {
    const r = this.rooms.get(num);
    return Boolean(r && r.clean && !r.occupied_by && !r.cleaner_inside && !this.cleaning.has(num) &&
      !this.broken.has(num) && !this.blocked(num));
  }

  needFor(bid) {
    if (!this.needs.has(bid)) this.needs.set(bid, ruleNeeds(this.bookings.get(bid) || {}));
    return this.needs.get(bid);
  }

  // Hard rules: big enough, and on floor 1 if the guest can't use stairs.
  fits(bid, num) {
    const need = this.needFor(bid);
    const r = this.rooms.get(num);
    return (SIZES[r.type] ?? 0) >= SIZES[need.minType] && (!need.floor1 || r.floor === 1);
  }

  // Soft wishes: lower is better.
  cost(bid, num) {
    const need = this.needFor(bid);
    const r = this.rooms.get(num);
    const size = SIZES[r.type] ?? 0;
    const target = SIZES[need.softType || need.minType];
    let c = size >= target ? 10 * (size - target) : 7 * (target - size);
    if (need.floors.length && !need.floors.includes(r.floor)) c += 6;
    if (need.room === num) c -= 8;
    if (!need.floor1 && r.floor === 1) c += 3; // keep step-free rooms for guests who need them
    return c;
  }

  pickRoom(bid, candidates = null) {
    const pool = candidates ?? [...this.rooms.keys()].filter((n) => this.roomFree(n));
    const options = pool.filter((n) => this.fits(bid, n));
    if (!options.length) return null;
    return options.reduce((best, n) => {
      const a = [this.cost(bid, n), n];
      const b = [this.cost(bid, best), best];
      return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]) ? n : best;
    });
  }

  async assign(bid, room, kind, why) {
    if (this.backingOff("assign", `${bid}-${room}`)) return false;
    const answer = await this.api.post("/assign", { booking_id: bid, room });
    if (!this.ok(answer)) {
      this.setBackoff("assign", `${bid}-${room}`, 3);
      this.log("WARN", `assign ${bid} -> ${room} failed: ${JSON.stringify(answer)}`);
      return false;
    }
    const b = this.booking(bid);
    const old = b.room;
    if (old && old !== room && this.rooms.has(old)) {
      Object.assign(this.rooms.get(old), { occupied_by: null, clean: false });
      this.dirtySince.set(old, this.now);
    }
    this.rooms.get(room).occupied_by = bid;
    Object.assign(b, { room, _status: "in_house" });
    this.waiting.delete(bid);
    const r = this.rooms.get(room);
    this.log(kind, `${bid} -> room ${room} (${r.type}, floor ${r.floor}): ${why}`, { booking: bid, room });
    return true;
  }

  async assignWaiting() {
    // Hardest guests first: step-free, then bigger rooms, then who arrived first.
    const order = [...this.waiting.keys()].sort((a, b) => {
      const na = this.needFor(a);
      const nb = this.needFor(b);
      return (nb.floor1 - na.floor1) || (SIZES[nb.minType] - SIZES[na.minType]) ||
        (this.waiting.get(a) - this.waiting.get(b));
    });
    for (const bid of order) {
      const need = this.needFor(bid);
      const waited = this.now - this.waiting.get(bid);
      const room = this.pickRoom(bid);
      if (room == null) {
        if (this.now - (this.lastWaitLog.get(bid) ?? -99) >= 5) {
          this.lastWaitLog.set(bid, this.now);
          this.log("NO ROOM", `${bid} waiting ${waited} min; needs ${need.why} ` +
            `(${need.minType}${need.floor1 ? ", floor 1" : ""})`);
        }
        continue;
      }
      const booked = this.bookings.get(bid)?.room_type;
      const notes = [`needs ${need.why}`];
      const upgraded = this.rooms.get(room).type !== booked;
      if (upgraded) notes.push(`upgraded from ${booked}`);
      if (waited) notes.push(`waited ${waited} min`);
      if (await this.assign(bid, room, "ASSIGN", notes.join("; "))) {
        this.count("assigned");
        if (upgraded) this.count("upgrades");
      }
    }
  }

  dropGoneGuests() {
    for (const [bid, at] of this.waiting) {
      if (this.now - at > WAIT_LIMIT + 2) {
        this.waiting.delete(bid);
        this.booking(bid)._status = "left";
        this.count("left_without_room");
        this.log("LEFT", `${bid} waited over ${WAIT_LIMIT} min with no suitable room`);
      }
    }
  }

  // A changed booking may make the current room unsuitable: a good reason to move.
  async recheckInHouse(bid) {
    const b = this.bookings.get(bid);
    const room = b?.room;
    if (!b || b._status !== "in_house" || !room || !this.rooms.has(room)) return;
    if (this.fits(bid, room)) return;
    const dest = this.pickRoom(bid);
    if (dest == null) {
      this.log("WARN", `${bid} no longer fits room ${room} but no suitable room is free`);
      return;
    }
    if (await this.assign(bid, dest, "MOVE",
      `booking changed, room ${room} no longer suitable (${this.needFor(bid).why})`)) this.count("moves");
  }

  async evacuate() {
    const o = this.overrides;
    if (o.release_at && this.now >= minutes(o.release_at)) return;
    for (const num of this.rooms.keys()) {
      if (!o.evacuate_rooms.includes(num) && !o.evacuate_floors.includes(Math.floor(num / 100))) continue;
      const bid = this.rooms.get(num).occupied_by;
      if (!bid || this.backingOff("evacuate", bid)) continue;
      const dest = this.pickRoom(bid);
      if (dest == null) {
        this.setBackoff("evacuate", bid, 5);
        this.log("WARN", `cannot move ${bid} out of ${num}: no suitable free room`);
        continue;
      }
      if (await this.assign(bid, dest, "MOVE", `notice: room ${num} must be cleared`)) this.count("moves");
    }
  }

  // ---------------------------------------------------------------- cleaning
  // Guests (waiting now or arriving soon) that no free clean room can take.
  unmetDemand() {
    const demand = [...this.waiting].map(([bid, at]) => [at, bid]);
    for (const [bid, b] of this.bookings) {
      const arrive = minutes(b.arrival_time);
      if (b._status === "expected" && arrive != null &&
          arrive >= this.now - 30 && arrive <= this.now + LOOKAHEAD) demand.push([arrive, bid]);
    }
    demand.sort((a, b) => a[0] - b[0]);
    const free = [...this.rooms.keys()].filter((n) => this.roomFree(n));
    const unmet = [];
    for (const [at, bid] of demand) {
      const room = this.pickRoom(bid, free);
      if (room == null) unmet.push([at, bid]);
      else free.splice(free.indexOf(room), 1);
    }
    return unmet;
  }

  async startCleaning() {
    const o = this.overrides;
    if (o.pause_cleaning) return;
    const busy = new Set(this.cleaning.keys());
    for (const [n, r] of this.rooms) if (r.cleaner_inside) busy.add(n);
    const freeCleaners = Number(o.cleaners) - busy.size;
    if (freeCleaners <= 0) return;
    const dirty = [...this.rooms].filter(([n, r]) => !r.clean && !r.occupied_by && !busy.has(n) &&
      !this.noCleaners(n) && !this.backingOff("clean", n)).map(([n]) => n);
    if (!dirty.length) return;
    const unmet = this.unmetDemand();
    const urgency = (n) => {
      const deadline = (this.dirtySince.get(n) ?? this.now) + CLEAN_LIMIT - CLEAN_TIME;
      for (const [at, bid] of unmet) {
        if (this.fits(bid, n)) return [Math.min(at, deadline), `needed for ${bid} (arrives ${hhmm(at)})`];
      }
      return [deadline, `dirty since ${hhmm(this.dirtySince.get(n))}`];
    };
    const chosen = dirty.sort((a, b) => urgency(a)[0] - urgency(b)[0]).slice(0, freeCleaners);
    for (const n of chosen) {
      if (this.rooms.get(n).occupied_by) continue; // never send a cleaner into a room with a guest
      const answer = await this.api.post("/clean", { room: n });
      if (this.ok(answer)) {
        this.cleaning.set(n, this.now);
        this.log("CLEAN", `cleaner sent to room ${n}: ${urgency(n)[1]}`);
      } else {
        this.setBackoff("clean", n, 5);
        this.log("WARN", `clean ${n} failed: ${JSON.stringify(answer)}`);
      }
    }
  }

  // ---------------------------------------------------------------- repairs
  requestRepair(room, safety, messageId) {
    if (this.repairQueue.some((j) => j.room === room) || this.repairInFlight?.room === room) return;
    this.broken.add(room);
    this.repairQueue.push({ room, since: this.now, safety, messageId });
    this.log("BROKEN", `room ${room} needs repair (from ${messageId}${safety ? ", SAFETY" : ""}); ` +
      `send by ${hhmm(this.now + 120)}`);
  }

  async startRepair() {
    if (this.repairInFlight) {
      const { room, at } = this.repairInFlight;
      if (this.now - at < REPAIR_TIME + 30) return;
      this.log("WARN", `no repair.finished for room ${room} after ${this.now - at} min; ` +
        "treating repair person as free");
      this.repairInFlight = null;
    }
    const jobs = this.repairQueue.filter((j) => !this.backingOff("repair", j.room));
    if (!jobs.length) return;
    // Safety first, then oldest request.
    jobs.sort((a, b) => (b.safety - a.safety) || (a.since - b.since));
    const job = jobs[0];
    const answer = await this.api.post("/repair", { room: job.room });
    if (this.ok(answer)) {
      this.repairQueue.splice(this.repairQueue.indexOf(job), 1);
      this.repairInFlight = { room: job.room, at: this.now };
      this.count("repairs");
      this.log("REPAIR", `repair person sent to room ${job.room} (${this.now - job.since} min after request)`);
    } else {
      this.setBackoff("repair", job.room, 3);
      this.log("WARN", `repair ${job.room} failed: ${JSON.stringify(answer)}`);
    }
  }

  // ---------------------------------------------------------------- end
  summary() {
    this.log("SUMMARY", JSON.stringify({
      ...this.stats,
      unanswered_messages: this.pendingMsgs.length + this.replyRetry.length,
      still_waiting: this.waiting.size,
      rooms_dirty: this.dirtySince.size,
      repairs_queued: this.repairQueue.length,
      api_calls: this.api.calls,
    }));
    console.log(`\nDay over. Full log: ${this.logPath}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const tickArg = args.indexOf("--tick");
  const tickMs = tickArg >= 0 ? Number(args[tickArg + 1]) * 1000 : 1000;
  let claude = null;
  if (!args.includes("--no-claude")) {
    claude = await ClaudeReader.create();
    if (!claude) console.log("(Claude not used: @anthropic-ai/sdk is not installed. Using keyword rules.)");
  }
  const runner = new Runner(new HotelAPI(), claude, tickMs);
  process.on("SIGINT", () => {
    runner.summary();
    process.exit(130);
  });
  await runner.run();
  process.exit(0);
}

main();
