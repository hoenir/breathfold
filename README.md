# Breathfold

A full-screen breathing exercise. As you breathe in, a line unfolds into nested polygons (triangle to octagon) or folds into a star, and folds back as you breathe out. Choose from research-backed patterns (coherent breathing, long exhale, cyclic sighing, box, 4·7·8) or tune inhale, hold, exhale and rest yourself.

Live app: https://sandervandecruys.be/breathfold/

## Sound

Optional, from the sound menu (or press **M**). **Duduk**: a low duduk drone with one short played note marking the start of each phase: a plain held D as you breathe in (an octave above the drone), E for a hold, C with its natural fading release as you breathe out, and a low F on the bass duduk for the rest. On a cyclic sigh the sip goes one step higher. **Duduk drone only**: just the drone, swelling with the in-breath. While heart rate is being measured at rest, only the still drone plays.

The sounds are cut from two CC0 (public domain) recordings on Freesound: [Duduk Armenian Sample Sound](https://freesound.org/s/352572/) by ethnictune and [jasmine](https://freesound.org/s/112774/) by rivv3t (bass duduk). The drone is a seamless loop made from the bass duduk's held notes. About 350 KB in all, cached for offline use.

## Heart rate

Connect any sensor that broadcasts the standard Bluetooth Heart Rate Profile (Fitbit Air via Google Health → Connections → Share heart rate, chest straps, many watches). Needs Chrome or Edge on Android, Windows or Mac; iPhone browsers have no Web Bluetooth.

- **Breath swing**: how far heart rate rises and falls within each breath. Works with bpm-only bands such as the Fitbit Air.
- **Before & after**: resting heart rate measured for 1–2 minutes before and after the session.
- **HRV (RMSSD)**: only with sensors that send beat-to-beat intervals, such as a Polar H10.

## Settle heart rate

Pick **Settle heart rate** in the pattern list (heart rate must be connected). It's for bringing a raised heart rate down, for example after activity.

1. **Your own pace.** Breathe as you are and tap the screen as each breath comes in (7 taps). The pacer starts at exactly that rate, with a slightly longer out-breath.
2. **Gentle slowing.** After a first settling-in minute, every 6 breaths the app compares heart rate with the 6 breaths before. If it held steady or fell, the pace slows by 4%. The extra time goes to the out-breath first, until the out-breath is twice the in-breath. Never slower than 6 breaths a minute, and no holds.
3. **Backing off.** If heart rate rises 3 bpm or more, the pace goes back one step and holds for a while. If the breath swing jumped at the same time (a sign of deeper breathing), it first asks for *smaller breaths*. The **Easier** button backs off by hand.
4. **Small breaths.** The figure only opens partway, and the cues say "soft in" and "slowly out".

The band's delay is allowed for. After each session the app measures how long heart rate trails the breath for that device, and uses that delay to judge each group of breaths.

**Just rest** is the comparison: the same length, no pacer, only the mountain scene. Once there are a few of each, the results card compares the typical heart-rate drop over the first 5 minutes.

## Install on a phone

- **Android (Chrome)**: open the live app, then menu → *Install app* (or *Add to Home screen*).
- **iPhone (Safari)**: Share → *Add to Home Screen*. Breathing works; heart rate does not.

## Run locally

```bash
python -m http.server 8765 --directory app
```

Open http://localhost:8765. Add `?demo=air` to simulate a bpm-only band.

`breathe.html` is the original single-file prototype.

## Breathfold Monitor (Chrome extension)

`extension/` watches your heart rate in the background while you use the computer, even when Breathfold itself is closed. It stays quiet until something drifts, then suggests a session.

- **Baseline**: 5 minutes of heart rate, taken when Chrome starts, the first time you're at the computer each new day (days start at 4 am), when you come back after 5+ minutes away (no keyboard or mouse use, or the screen locked), and when the last one is 2 hours old. The 2-hour renewal waits while your heart rate is over the alert line, so it can't hide a rise. Except for the 2-hour renewal and *New baseline from now*, the first 2 minutes are skipped (the tab shows *settling*): heart rate and variability are still coming down from walking over, which would make the baseline too high. A notification says when one starts, so you can sit back for those 5 minutes, and another gives the result. Or press *New baseline from now*. The history keeps every baseline; the day chart steps from one to the next. Movement is left out: no alerts for 4 minutes after you come back from a break, or when there has been no keyboard or mouse input in the last minute (getting up and walking off). Such an alert is held, not dropped, and comes later if the heart rate stays up while you sit; each held one is noted in the day record (`held`).
- **Alerts**: a notification when the 2-minute average heart rate is 10 bpm or more above baseline, or when 3-minute variability falls below 60% of baseline. Both limits are adjustable. At most one suggestion every 30 minutes; *Not now* silences it for an hour. Clicking starts a recovery (below) in the monitor tab.
- **Recovery**: a session made for following a suggestion. It starts at once with a fixed pattern (3 in, 4 out, 3 rest by default; change it under *Recovery breathing*) and watches whatever went out of range: heart rate (30-second average below the alert line) or variability (90-second value above its line). It ends when that has stayed in range for 2 minutes; the results card shows how long it took, where you started and ended against your baseline, and how long the same pattern took before. Every recovery is saved with its pattern, timings and a 5-second trace, and the *Recoveries* card compares patterns, so you can try another pattern and see whether it brings you back faster. The suggestion stays on screen for 10 seconds; if you miss it, the **Recover** button at the top of the monitor tab starts the same session, and is lit for half an hour after a suggestion you haven't followed (or while something is out of range). *Breathe* opens the guide as you left it.
- **Where the time goes**: every minute, the monitor notes how long you were active, how long Chrome had focus and on which sites (site names only, such as `docs.google.com`, never full addresses), how long another program had focus, tab switches, switches in and out of Chrome, and whether something was playing sound or a video call (Meet, Teams, Zoom, Whereby, Jitsi, Slack huddles) was open. Chrome and site time count while you're active or something plays, not while you're away. The day view lists time per site with the median heart rate while you were mostly on it; the CSV and the JSON export include it all. Which other program you were in comes from ActivityWatch (next).
- **Windows programs**: if [ActivityWatch](https://activitywatch.net) is running (free; it keeps its log on this computer), the monitor reads its window log once a minute from `localhost:5600` and stores seconds per program per minute (program names only, never window titles). The first time, it also reads back to the monitor's first day. The day view lists time per program with the median heart rate; the CSV has the top program per minute. Install it with `winget install ActivityWatch.ActivityWatch` and let it start with Windows.
- **Fitbit**: last night's sleep (times, minutes asleep and awake, stages, efficiency, naps), steps, resting heart rate and daily HRV, through the Google Health API (the old Fitbit Web API was switched off in November 2026). It needs your own OAuth client in Google Cloud: the *Fitbit* card in the monitor tab walks through it. Fetched every few hours, with the last 3 days fetched again each time; the first fetch goes back to the monitor's first day. Shown in the history table (sleep, resting heart rate, steps), in the trend (Fitbit resting heart rate as a third line) and on each day; the CSV repeats the day's values on every minute. The client secret and tokens stay in the browser and are left out of the JSON export.
- **Sleep and activity charts**: for the History range, each night as a bar on the clock (falling asleep to waking, coloured by sleep stage, hours asleep below), and each day's steps with active zone minutes and a dot per workout. Workouts (type, duration, distance, average heart rate, calories, minutes per heart-rate zone) and daily active zone minutes are fetched from the Google Health API too and listed in the day view.
- **Layout**: a quiet menu at the top jumps to Journal, Now, Day, History, Sleep and activity, Recoveries and Settings. Settings sit, folded away, with the card they belong to (alert limits under Now, the breathing pattern under Recoveries, the Fitbit and calendar connection under Sleep and activity); export and the test notification are at the bottom.
- **Calendar**: with the same Google Cloud project (plus the Google Calendar API enabled and the `calendar.events.readonly` scope) and its own sign-in through **Connect calendar** (Google Health refuses sign-ins that carry other permissions), the monitor fetches your primary calendar's timed events: start, end, how many other people, your answer and whether there's a video link. Never titles, descriptions or names. A meeting is an event with someone else in it that you didn't decline. The day view shows meeting time with the median heart rate in and outside meetings; the CSV marks each minute in a meeting.
- **Journal and check-in**: a card at the top of the Monitor tab is always open: three optional 1–5 ratings, tension (calm to tense), energy (drained to energetic) and mood (low to good), and a note box that grows as you write, for free journaling (meds, sleep, events, anything that might matter). What you type is kept across reloads until you save (Ctrl+Enter). At the start of a computer session (Chrome starting, or back after 45+ minutes away; adjustable or off under *Check-in settings*) the card asks how you're starting, with a short notification; if you don't touch it, it's put away after 30 minutes and counts as skipped. Each entry is kept with the heart rate at that moment, shown in the day view and added to the CSV.
- **Typing and scrolling**: a small script in every web page (`activity.js`) counts, per minute, characters typed (in text fields and editors), other keys, scroll distance, wheel turns, clicks and mouse movement. It sends only these counts, never which keys or any text, and doesn't count in password fields. A minute with 15 or more characters typed counts as typing; one with real scrolling (or paging keys) and less typing as scrolling or reading. The day view shows time typing and scrolling with the median heart rate in each. This needs the permission to read and change data on all websites, which Chrome asks for; it can't see Chrome's own pages, the Web Store, PDFs in Chrome's viewer or other programs.
- **Breathing guide in the tab**: *Breathe* lays the Breathfold app over the dashboard; *Close* (or Esc) returns to it. It is the live web app in a frame, so it always matches the site, and the monitor passes the band's heart rate straight in, so sessions measure and adapt as in the app (no second Bluetooth connection). Results cards there also show where you started and ended against the monitor's baseline. While it is open there are no suggestions and no new baselines; a baseline that was being measured starts over afterwards, and the next suggestion waits 30 minutes. Time spent breathing is shaded on the day chart.
- **Variability**: RMSSD with sensors that send beat intervals. With a bpm-only band like the Fitbit Air, it is how much heart rate moves around its own 30-second average, a rough stand-in for HRV.
- The live bpm shows on the toolbar icon. No notifications while you're away or the screen is locked.
- **History** (in the same tab): each day's baseline and median heart rate over 14, 30 or 90 days; a table with variability, time monitored, time above the alert line and suggestions (and whether you opened Breathfold); and any day minute by minute. *Download CSV* exports the minutes. Everything is kept for good, in Chrome on this computer: the per-minute days, baselines, suggestions, recoveries, and every reading from the band (heart rate and any beat intervals, about one a second). *Export all (JSON)* saves the lot for analysis elsewhere. Uninstalling the extension deletes it, so keep a backup: under *Settings and data*, *Choose backup folder…* (for example `Documents\journaling`) and the monitor writes a full JSON backup there every week (`breathfold-backup-YYYY-MM-DD.json`, the last 4 kept, older ones removed) plus the journal as readable Markdown (`breathfold-journal.md`, rewritten each time). If Chrome asks again for permission to write there, a notification says so and *Allow backup* grants it.

Chrome extensions can't use Bluetooth from their background worker, so the band is held by a small monitor page that opens as a pinned tab. Keep that tab open. The Fitbit Air serves one device at a time, so press *Release band for 2 h* before using Breathfold on your phone or tablet.

**Install**: open `chrome://extensions`, switch on *Developer mode*, click *Load unpacked* and choose the `extension` folder. In the monitor tab, press *Connect band* and pick your band.
