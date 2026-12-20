# 4leaf
My FYP website

## DMs live in 4dm

The DMs buttons (the sidebar, the Inbox tabs, the DM button on profiles) open [4dm](https://4dm.pages.dev),
the private-chat app on the same accounts, already signed in: `open4dm()` in `index.html` gets a one-time code
from 4dm's `dm-handoff` function (one use, 60 seconds) and opens 4dm with it. The DMs badge counts unread 4dm
messages too. Earlier 4leaf DMs are still under Inbox → Older DMs (`#/dms`).
