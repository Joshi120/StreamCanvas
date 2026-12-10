# StreamCanvas

A universal stream overlay editor that runs in your browser. You get an infinite canvas with your stream in the middle. Anything you place on the stream frame shows up at exactly the same pixel in OBS.

## Start

Requires Node.js 18 or newer. There are no dependencies to install.

```powershell
node server.js
```

Or double-click `start.bat`. Then open http://localhost:7070.

## Add it to OBS

1. In the editor, click **OBS URL** (top right). This copies your overlay link.
2. In OBS: **Sources → + → Browser**, then paste the URL.
3. Set the width and height to your stream size (1920 × 1080 by default). That size must match **Settings → Video → Base (Canvas) Resolution**.
4. Put the source above your game and camera sources. Turn on **Control audio via OBS** if your videos play sound.

Edits show up in OBS right away, even while you are still dragging.

## Deploy on Render

StreamCanvas runs on [render.com](https://render.com) as a single web service. On Render it already reads `PORT` and `RENDER_EXTERNAL_URL` and listens on `0.0.0.0`.

1. Put this folder in a Git repository (GitHub or GitLab). If it isn't the repository's root folder, set **Root Directory** to it.
2. On Render: **New → Blueprint**, then pick the repository. It uses [render.yaml](render.yaml): a Node web service, a health check at `/healthz`, and a 5 GB persistent disk at `/var/data`.
3. Fill in the secrets Render asks for: `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, and `ALLOWED_TWITCH_LOGINS` to keep the server private (your Twitch login; comma-separate more).
4. In the Twitch developer console, set the OAuth Redirect URL to `https://<your-service>.onrender.com/auth/twitch/callback`.

Things to know on Render:

- **Keep the disk.** Without one, Render wipes the filesystem on every deploy and restart, so layouts and uploads disappear. Disks need a paid instance (Starter or higher), which is why the blueprint uses Starter.
- **Free instances fall asleep** after about 15 minutes without traffic and take up to a minute to wake. That's bad for an overlay that has to be live during a stream.
- **One instance only.** Live sync and sound playback live in the server's memory, and a disk can only attach to one instance anyway. Don't scale it beyond one.
- **"Continue without an account"** is never offered on a hosted server, only on the computer running it. Log in with Twitch.
- Without `ALLOWED_TWITCH_LOGINS`, anyone with a Twitch account can log in. Each account gets its own canvas, Studio and storage (2 GB by default).

## Twitch login

Running locally without any setup, you can click **Continue without an account**. This only works on the computer that runs the server.

To turn on **Log in with Twitch**:

1. Register an app at https://dev.twitch.tv/console/apps/create
   - OAuth Redirect URL: `http://localhost:7070/auth/twitch/callback` locally, or your Render address + `/auth/twitch/callback`
2. Set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` as environment variables, or copy `config.example.json` to `config.json` and fill in `twitchClientId` and `twitchClientSecret`.
3. Restart the server.

StreamCanvas uses the login only to read your name, avatar and channel. It requests no scopes and does not keep the token.

## Using the canvas

The whole middle of the page is the canvas. The purple frame is your stream: anything inside it shows up at exactly that spot in OBS. Everything outside the frame is storage. Zoom out and park media there until you need it; it stays until you delete it and is never shown on stream.

| Action | How |
|---|---|
| Zoom | Mouse wheel, as far out or in as you like. **F** = zoom to the stream, **Shift+F** = show everything including storage |
| Pan | Right or middle drag, or Space + drag |
| Add media | Drag and drop files, paste with Ctrl+V, use **Import**, or **From URL** for a web link. Sound files go to the Studio |
| Move, resize, rotate | Drag the item or its handles. It snaps to the stream edges and center and to other items. Hold Ctrl to stop snapping |
| Keep aspect | On by default for images and videos; hold Shift to toggle it |
| Layers | On the canvas: the toolbar under a selection has bring to front, forward, backward and to back, plus duplicate, group, lock, hide and delete. The right-click menu and **[ ]** / **Ctrl+[ ]** do the same |
| Hidden items | Disappear from the stream but stay on the canvas as faint ghosts, so you can click them and show them again |
| Locked items | Can't be moved. Clicks go through to whatever is underneath; click a spot where only the locked item is to select and unlock it |
| Properties | A floating panel appears top-right for the selection. Drag its header to move it, or collapse it |
| Groups | Select items and press **Ctrl+G**. Click any member to select the whole group, then move, scale or rotate it as one. Double-click a member to edit it on its own. **Ctrl+Shift+G** ungroups |
| Copy & paste | **Ctrl+C / Ctrl+X / Ctrl+V** for items and whole groups, also between editor tabs. Right-click → **Paste here** puts it where you clicked. **Ctrl+D** duplicates. Ctrl+V also pastes images copied from other apps |
| Stream preview | **Preview** button toggles it (**H**); the arrow next to it picks the source: Twitch player, screen/window capture, or a camera such as OBS Virtual Camera |

## Studio (right side)

A soundboard for your stream. Drop sound files (MP3, WAV, OGG, M4A, AAC, FLAC, OPUS) onto it or click **Add sounds**. Each sound has its own controls:

- play / pause, stop, and loop
- a progress bar you can click or drag to jump
- a volume slider and mute button
- double-click the name to rename it; the trash button removes it, with Undo in the notification

**Master** sets the volume for all sounds, and **Stop all** stops everything. Sounds are played by the OBS overlay, so they go out on stream; the top of the Studio says whether an overlay is connected. Click the headphones to also hear sounds (and canvas videos) in the editor.

Content types on the canvas: images (PNG, JPG, WebP, SVG, AVIF), animated GIF/APNG/WebP, videos (MP4, WebM, including WebM with transparency; each has its own volume), text (any Google Font name works), shapes, and browser sources (alert boxes, chat widgets).

## Where the data lives

- `DATA_DIR/users/<id>/scene.json` holds the layout and the Studio sound list.
- `DATA_DIR/users/<id>/media/` holds uploaded files.

`DATA_DIR` is `data/` next to `server.js` unless you set it (on Render: the disk, `/var/data`). Imported files stay until you delete the item. Files nothing uses any more are removed when the server starts, or when an account's storage is full.

## Settings

Set them as environment variables (Render: **Environment** tab) or in `config.json` for local use.

| Environment variable | config.json | Default | Meaning |
|---|---|---|---|
| `PORT` | `port` | 7070 | HTTP port (Render sets this itself) |
| `HOST` | `host` | 127.0.0.1, or 0.0.0.0 on Render | Network interface. Use 0.0.0.0 so OBS on another PC can load the overlay |
| `BASE_URL` | `baseUrl` | `RENDER_EXTERNAL_URL`, else http://localhost:7070 | Public address. Must match the Twitch redirect URL |
| `DATA_DIR` | `dataDir` | data | Where layouts and uploads are stored |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | `twitchClientId`, `twitchClientSecret` | (empty) | Twitch app keys for login |
| `ALLOWED_TWITCH_LOGINS` | `allowedTwitchLogins` | anyone | Comma-separated Twitch logins allowed to use the server |
| `ALLOW_LOCAL_LOGIN` | `allowLocalLogin` | true | Offer "Continue without an account" (only ever from the server's own PC) |
| `MAX_UPLOAD_MB` | `maxUploadMB` | 500 | Largest single upload |
| `MAX_STORAGE_MB` | `maxStorageMB` | 2048 | Storage per account |
