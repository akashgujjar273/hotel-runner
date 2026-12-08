// Small, careful client for the hotel API.
// - Sends the key from the HOTEL_KEY environment variable (never stored in code).
// - Stays under the 5 requests/second limit (default 4/s, shared by every caller).
// - Retries network errors, 429 and 5xx with backoff ("it is an old system").
//   Other 4xx answers are returned, not retried, so a refused action is never sent twice.
// - Remembers the latest hotel_time from any answer.

export const BASE = (process.env.HOTEL_URL ||
  "https://ai-interview.azzurrohotels.com:3007/api/hotel/v1").replace(/\/$/, "");

export class DayNotRunning extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HotelAPI {
  constructor({ key = process.env.HOTEL_KEY, perSecond = 4 } = {}) {
    if (!key) {
      console.error("Set your key first:  export HOTEL_KEY=hotel_...");
      process.exit(1);
    }
    this.key = key;
    this.gap = 1000 / perSecond;
    this.lastSent = 0;
    this.queue = Promise.resolve();
    this.hotelTime = null;
    this.calls = 0;
  }

  // Every request waits its turn, so callers can never exceed the rate limit.
  waitTurn() {
    this.queue = this.queue.then(async () => {
      const delay = this.lastSent + this.gap - Date.now();
      if (delay > 0) await sleep(delay);
      this.lastSent = Date.now();
    });
    return this.queue;
  }

  // Returns the JSON answer, or { _error, error } when it failed.
  async call(method, path, body, retries = 4) {
    let problem = "";
    let status = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      await this.waitTurn();
      this.calls++;
      try {
        const res = await fetch(BASE + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.key}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(10000),
        });
        status = res.status;
        const text = await res.text();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          data = { error: text.slice(0, 300) };
        }
        if (data === null || typeof data !== "object" || Array.isArray(data)) data = { data };
        if (data.hotel_time) this.hotelTime = data.hotel_time;
        if (status < 400) return data;
        const err = String(data.error || "").toLowerCase();
        if (status === 410 || err.includes("no hotel day") || err.includes("day is over")) {
          throw new DayNotRunning(data.error);
        }
        if (status !== 429 && status < 500) return { _error: status, ...data };
        problem = `HTTP ${status}: ${JSON.stringify(data).slice(0, 200)}`;
      } catch (e) {
        if (e instanceof DayNotRunning) throw e;
        problem = `network: ${e.name}: ${e.message}`;
        status = null;
      }
      await sleep(Math.min(500 * 2 ** attempt, 4000));
    }
    return { _error: status || "network", error: problem };
  }

  get(path) {
    return this.call("GET", path);
  }

  post(path, body) {
    return this.call("POST", path, body);
  }
}
