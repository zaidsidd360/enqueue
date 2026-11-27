# Enqueue

![Enqueue popup showing the saved queue](docs/screenshot-queue-saved.png)

YouTube's "Add to queue" is great until you close the tab, restart, or come back tomorrow and the queue is gone. Enqueue quietly saves it and brings it back.

- **Uses YouTube's own queue.** Nothing new to learn. Keep clicking "Add to queue" as usual.
- **Notices what changed.** When you come back, it compares YouTube's queue with the saved one. Same videos: nothing happens. Videos missing: it shows you which ones and lets you restore them, keep YouTube's version, or start fresh.
- **Knows the difference between you and YouTube.** Removing a video yourself is remembered as a removal. The whole queue vanishing is never treated as a removal; that's the case Enqueue exists for.
- **Keeps your last queues.** Past queues go to history (last 10, plus any you keep). Rename, keep, restore, or delete them from the popup.
- **Looks like YouTube.** Same type, colors, snackbars and thumbnails, light and dark.
- **Private and tiny.** Only `storage` and `scripting` (the latter refreshes open YouTube tabs after an install or update, so you never have to reload them). Everything stays in your browser. No accounts, no servers, no analytics, no build step.

## Screenshots

**See what changed.** Come back to a different queue and Enqueue shows what's missing and what's new.

![Card listing missing and new videos with Restore, Keep current and Start new](docs/screenshot-what-changed.png)

**Move to another browser.** Export a backup file and import it anywhere.

![Back up and restore page](docs/screenshot-backup.png)

## Install (unpacked)

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick this folder.

Works in Chrome, Edge, Brave, Arc, and other Chromium browsers.

## How it behaves

| Situation | What Enqueue does |
| --- | --- |
| You add, remove, or reorder videos in the queue | Saved queue follows along |
| You come back and the queue is gone | YouTube-style snackbar, bottom left, with a Restore action |
| You come back and the same queue is there | Nothing. All good |
| Queue only has extra videos now | Accepts them, shows a short note |
| Some saved videos are missing | Card listing missing and new videos: **Restore**, **Keep current**, or **Start new** |
| You start a new queue | The old one moves to history |

Restoring opens the videos through YouTube's `watch_videos` link, which loads them as one temporary playlist. YouTube caps that link at about 50 videos, so very long queues restore their first 50.

## Popup

- **Current queue:** open it on YouTube, archive it, remove videos, rename it, undo removals. Removed videos are labeled with why they left: removed on YouTube, removed here, or missing when you came back.
- **Previous queues:** expand to see videos, play one (it becomes current and the current one goes to history), keep forever with the bookmark, delete.
- **Feedback:** every action confirms in a snackbar, and archive, delete and remove can be undone.

## Moving to another browser

There's no account or server, so your queues travel as a file.

1. In the old browser, open the popup and click the arrows icon (or the extension's **Options**), then **Download backup**. You get `enqueue-backup-<date>.json`.
2. In the new browser, install Enqueue, open the same page, and drop that file in.
3. You see what's in it before anything changes. Import merges: queues you already have are skipped, and if the new browser has no current queue, the backup's current queue becomes it. Import can be undone.

## How it works

YouTube keeps the queue in its playlist manager (`yt-playlist-manager`) on every page. The new miniplayer doesn't render the list, so on Home and Search the queue isn't in the page's markup at all. `src/bridge.js` runs in the page's own context (`"world": "MAIN"`), reads `getPlaylistData()` every 500 ms, and publishes a compact snapshot on `<html data-enqueue-queue>`. `src/content.js` reads that snapshot; if YouTube ever drops the manager, it falls back to reading the queue list on watch pages.

Readings are trusted only when two reads 700 ms apart agree, which skips YouTube's brief in-between states. Queues are identified by their temporary `TL...` playlist ids, so normal playlists, mixes and Watch Later are ignored.

- **Live mode:** changes between two stable readings are applied to the saved queue.
- **Reconcile mode:** the first time a queue appears on a page, it is compared against the saved queue instead, and you decide anything that would lose videos.

State lives in `chrome.storage.local` under one key (`enqueue`): the active queue plus a history array.

## Develop

```bash
npm install
npm test        # simulated YouTube pages in jsdom
npm run zip     # package for the Chrome Web Store
```

If YouTube changes things and Enqueue stops noticing your queue, start with `read()` in `src/bridge.js`, then `readFromDom()` in `src/content.js`. Requires Chrome 111+. Issues and PRs welcome.

## License

MIT
