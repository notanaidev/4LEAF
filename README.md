# 4leaf
My FYP website

## DMs live in 4dm, at /dm/

4dm (private, end-to-end encrypted chats) is part of this site at `/dm/`. `functions/dm/[[path]].js`, a Cloudflare
Pages Function, serves it from 4dm's own deployment (4dm.pages.dev, repo notanaidev/4dm); the rest of 4leaf is served
as before. The DMs buttons (the sidebar, the Inbox tabs, the DM button on profiles) go there, with the same sign-in.
The DMs badge counts unread 4dm messages too. Earlier 4leaf DMs are still under Inbox, Older DMs (`#/dms`).
