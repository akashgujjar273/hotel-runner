#!/usr/bin/env node
// Call the hotel API by hand while the day runs (e.g. to handle the notice).
//
//   node hotelctl.mjs status
//   node hotelctl.mjs rooms
//   node hotelctl.mjs bookings
//   node hotelctl.mjs events [after]
//   node hotelctl.mjs assign B6124 105
//   node hotelctl.mjs clean 201
//   node hotelctl.mjs repair 304
//   node hotelctl.mjs reply M123 "Text to the guest" --topics noise,question [--escalate]

import { DayNotRunning, HotelAPI } from "./api.mjs";

const api = new HotelAPI({ perSecond: 2 });
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(name);
const option = (name) => (rest.indexOf(name) >= 0 ? rest[rest.indexOf(name) + 1] : "");
const args = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1] === "--topics"));

async function showRooms() {
  const data = await api.get("/rooms");
  console.log(`hotel time ${data.hotel_time}`);
  console.log("room floor type    guest    clean  cleaner");
  for (const r of data.rooms || []) {
    console.log(`${String(r.room).padStart(4)} ${String(r.floor).padStart(5)} ${r.type.padEnd(7)} ` +
      `${String(r.occupied_by || "-").padEnd(8)} ${(r.clean ? "yes" : "NO").padEnd(6)} ` +
      `${r.cleaner_inside ? "inside" : ""}`);
  }
}

async function showBookings() {
  let page = 1;
  let pages = 1;
  while (page <= pages) {
    const data = await api.get(`/bookings?page=${page}`);
    pages = Number(data.pages || 1);
    if (page === 1) console.log(`report time ${data.report_time}, hotel time ${data.hotel_time}`);
    for (const b of data.bookings || []) {
      const when = b.arrival_time || (b.checkout_due ? `out ${b.checkout_due}` : "");
      const flags = (b.step_free ? "step_free " : "") + (b.children ? `children=${b.children} ` : "");
      console.log(`${b.booking_id.padEnd(7)} ${String(b.status || "").padEnd(11)} ` +
        `${String(b.room_type || "").padEnd(7)} room=${String(b.room || "-").padEnd(4)} ` +
        `${when.padEnd(9)} ${flags}${b.comment || ""}`);
    }
    page++;
  }
}

async function main() {
  let out;
  switch (command) {
    case "rooms": return showRooms();
    case "bookings": return showBookings();
    case "status": out = await api.get("/status"); break;
    case "events": out = await api.get(`/events?after=${args[0] || 0}`); break;
    case "assign": out = await api.post("/assign", { booking_id: args[0], room: Number(args[1]) }); break;
    case "clean":
    case "repair": out = await api.post(`/${command}`, { room: Number(args[0]) }); break;
    case "reply":
      out = await api.post("/reply", { message_id: args[0], text: args[1],
        topics: option("--topics").split(",").filter(Boolean), escalate: flag("--escalate") });
      break;
    default:
      console.log("commands: status rooms bookings events assign clean repair reply");
      return;
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => {
  if (e instanceof DayNotRunning) console.log(`Day not running: ${e.message}`);
  else throw e;
});
