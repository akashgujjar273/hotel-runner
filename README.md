# Hotel runner

A Node.js program (no dependencies) that runs the pretend hotel for a day through the hotel API.

## Run it

```bash
export HOTEL_KEY=your_key_here     # never commit the key
node runner.mjs                    # waits until you press Start, then runs the day
```

Optional: read guest comments and messages with Claude instead of keyword rules.

```bash
npm install                        # installs @anthropic-ai/sdk
ant auth login                     # or: export ANTHROPIC_API_KEY=...
node runner.mjs
```

If Claude isn't installed, fails, or takes longer than 12 seconds, the keyword rules answer instead.
`node runner.mjs --no-claude` forces the rules.

## How it works

Every second (one tick) it:

1. **Reads events** (`/events?after=`), each once, in order: bookings, changes, cancellations,
   arrivals, check-outs, messages, finished cleaning and repairs, and the notice.
2. **Reads `/rooms`**. This is the live truth. The booking report is only refreshed hourly,
   so events always win over it.
3. **Reads `overrides.json`**, which you can edit while the day runs (see Notice below).
4. **Replies to messages**: topics, escalate, a reply that never promises money, and a repair if
   something is broken.
5. **Gives every waiting guest a room**:
   - *Hard rules*: free, clean, no cleaner inside, not broken, big enough, and floor 1 for
     step-free guests or a comment like "wheelchair" or "can't do stairs".
   - *Soft wishes, scored*: the smallest room that fits (keep big rooms free), the floor or room
     asked for, and floor 1 kept for guests who need it.
   - Hardest-to-place guests go first.
6. **Sends free cleaners** to the most urgent dirty room. That means a room that a guest who is
   arriving or waiting can't get otherwise, then the room closest to its 4-hour deadline.
   A cleaner is never sent into an occupied room.
7. **Sends the repair person** to one room at a time, safety jobs first, then the oldest
   (each job takes 45 min).

Rules from the brief that are enforced in code:

- `escalate` is true exactly when the topics include `refund` or `safety`.
- A reply that seems to promise money back is replaced by a safe template.
- Guests are only moved when their booking changes so their room no longer fits, or when the
  overrides say to clear a room.
- API calls stay under 4 per second, and network errors, 429 and 5xx are retried.
  Other errors are not retried, so nothing is sent twice.

## The notice (around the middle of the day)

The runner prints a loud banner and saves it to `logs/notices.txt`. React without stopping the
program: edit `overrides.json` and it reloads within a second.

| Field | Effect |
|---|---|
| `blocked_rooms` / `blocked_floors` | never give out or clean these rooms |
| `evacuate_rooms` / `evacuate_floors` | move current guests out to suitable rooms, keep new guests out, but still clean them |
| `cleaners` | how many cleaners are working |
| `pause_cleaning` | stop sending cleaners |
| `release_at` | hotel time (e.g. `"18:05"`) after which all blocks and clearings end |

Example: "Rooms 102 and 103 must be empty and clean at 17:05 for one hour" means
`"evacuate_rooms": [102, 103], "release_at": "18:05"`.

Or act by hand:

```bash
node hotelctl.mjs rooms
node hotelctl.mjs bookings
node hotelctl.mjs assign B6124 105
node hotelctl.mjs clean 201
node hotelctl.mjs repair 304
node hotelctl.mjs reply M12 "Text" --topics noise --escalate
```

## After the run

Every decision and its reason is in `logs/run-*.jsonl`, together with every raw event.
Use it to explain the run.
