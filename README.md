# Horizyx

*by Lykai*

A universal stream overlay editor that runs in your browser. You get an infinite canvas with your stream in the middle. Anything you place on the stream frame shows up at exactly the same pixel in OBS.

## Start

Requires Node.js 18 or newer. There are no dependencies to install.

```powershell
node server.js
```

Or double-click `start.bat`. Then open http://localhost:7070.

## Add it to OBS

Click **OBS setup** in the top bar. It walks you through it:

1. **Drag into OBS**: drag the button into your OBS scene and OBS creates the browser source at your stream size by itself. Or copy the URL and add it by hand (**Sources → + → Browser**).
2. Browser source settings: width and height = your stream size (1920 × 1080 by default, which must match **Settings → Video → Base (Canvas) Resolution**), **Control audio via OBS** on, **Shutdown source when not visible** and **Refresh browser when scene becomes active** off.
3. Put the source above your game and camera sources and fit it to the screen.
4. Optional: to hear Studio sounds yourself, set its **Audio Monitoring** to **Monitor and Output** (Edit → Advanced Audio Properties).

The window shows live when OBS connects, and warns if the browser source has the wrong size or runs an old version. Only the canvas owner sees the overlay link; keep it private.

**Stream check** (next to it, with a number when something needs a look) checks: OBS overlay connected, up to date, right size, allowed to play sound; images and videos that don't load (in the editor or in OBS); empty browser sources on stream; the New media zone overlapping the stream; zones with their own overlay that aren't open in OBS; Twitch chat connected; follows and channel points connected when your alerts, goals or triggers use them; triggers with missing parts; storage almost full. Most entries have a button that takes you to the fix.

Edits show up in OBS right away, even while you are still dragging. The editor sends about 30 updates a second while you drag or resize; the overlay glides from one to the next (over the time between them, at most 120 ms), so moves look smooth on stream instead of stepping. A single change still lands at once. After you deploy a new version, the overlay in OBS reloads itself as soon as the server is back, so it always runs the same code as the editor. If an OBS overlay still runs an old version (for example one loaded before this feature existed), the Studio shows a red warning: right-click the browser source in OBS → **Refresh** once. The status bar shows which version the server runs ("server aa763b0" = the git commit); if it isn't the latest commit on GitHub, the server hasn't been redeployed yet.

## Deploy on Render

Horizyx runs on [render.com](https://render.com) as a single web service. On Render it already reads `PORT` and `RENDER_EXTERNAL_URL` and listens on `0.0.0.0`.

1. Put this folder in a Git repository (GitHub or GitLab). If it isn't the repository's root folder, set **Root Directory** to it.
2. On Render: **New → Blueprint**, then pick the repository. It uses [render.yaml](render.yaml): a Node web service, a health check at `/healthz`, and a 5 GB persistent disk at `/var/data`.
3. Fill in the secrets Render asks for: `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, and `ADMIN_TWITCH_LOGINS` (your Twitch login, so you can approve canvas requests). `ALLOWED_TWITCH_LOGINS` is optional.
4. In the Twitch developer console, set the OAuth Redirect URL to `https://<your-service>.onrender.com/auth/twitch/callback`.

Things to know on Render:

- **Keep the disk.** Without one, Render wipes the filesystem on every deploy and restart, so layouts and uploads disappear. Disks need a paid instance (Starter or higher), which is why the blueprint uses Starter.
- **Free instances fall asleep** after about 15 minutes without traffic and take up to a minute to wake. That's bad for an overlay that has to be live during a stream.
- **One instance only.** Live sync and sound playback live in the server's memory, and a disk can only attach to one instance anyway. Don't scale it beyond one.
- **"Continue without an account"** is never offered on a hosted server, only on the computer running it. Log in with Twitch.
- Anyone with a Twitch account can log in, but only gets a canvas once an admin approves their request (see below). Each canvas has its own Studio and storage (2 GB by default).

## Access, requests and moderators

- **Logging in** is always with Twitch. Nobody types passwords or keys.
- **Requesting a canvas:** **Request your own canvas** on the login page logs you in with Twitch and opens the request form. A new account also lands there by itself and can send a short message. Moderators without a canvas of their own find **Request your own canvas** in the canvas switcher (next to the logo) and in the account menu, which then show "Your canvas request is waiting" until an admin decides. Admins (`ADMIN_TWITCH_LOGINS`) see requests at **/admin** (also in the account menu, with a red dot when something is waiting) and approve or decline them. Approved streamers go straight to their canvas; the request page updates by itself.
- **Landing page:** when `BASE_URL` has a path, the domain root shows `public/landing.html`. It is an overview of what you do: about you, commissions (open or closed, offers with prices, how to order, terms), examples of your work, social links, a live badge and the link to the canvas. Admins edit all of it under **Front page** in the account menu (stored in `landing.json`, pictures in `landing/`, in the data folder); parts left empty don't show. Until then it links the first name in `ADMIN_TWITCH_LOGINS`. Live status is asked from Twitch at most every 45 seconds and needs the app keys.
- **Removing a canvas:** on /admin, **Remove canvas** locks it. The layout is kept, but nobody can edit it and the OBS overlay stops until you approve the streamer again.
- **Moderators:** a canvas owner adds Twitch names under **Settings → Moderators**. A moderator logs in with Twitch and can open that canvas (switch canvases with the button next to the logo) and edit everything, including the Studio. Only the owner sees the OBS link and the moderator list. Removing a moderator kicks them out immediately. Next to each name you choose what they may do: **Everything**, **Everything except deleting** (they can still delete what they added themselves since the last server start) or **Run the show** (switch scenes, play sounds, run triggers, show and hide, timers and goal counts, but no changes to the design). The server enforces it, and it applies right away.
- **Working together live:** everyone on a canvas sees each other's cursors with names (each person in their own colour; your own pointer also turns into your coloured arrow with your name), what the others have selected, and every move, resize and change as it happens. Someone whose pointer is off the canvas shows as a faded cursor; someone outside your view is pinned to the edge with an arrow. The **online** box at the bottom-left of the canvas shows the Twitch avatar of everyone here, ringed in their colour (★ = canvas owner); hover for the name, click to jump to their cursor. **Ctrl+Z** only undoes your own changes, never someone else's.
- **Speed:** edits go out immediately over a WebSocket, also to the OBS overlay. The status bar shows the round trip to the server (for example "Saved · live · 40 ms").

## Twitch login

Running locally without any setup, you can click **Continue without an account**. This only works on the computer that runs the server.

To turn on **Log in with Twitch**:

1. Register an app at https://dev.twitch.tv/console/apps/create
   - OAuth Redirect URL: `http://localhost:7070/auth/twitch/callback` locally, or your Render address + `/auth/twitch/callback`
2. Set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` as environment variables, or copy `config.example.json` to `config.json` and fill in `twitchClientId` and `twitchClientSecret`.
3. Restart the server.

Horizyx uses the login only to read your name, avatar and channel. It requests no scopes and does not keep the token.

The same Twitch app keys also turn on Twitch emotes in the emote picker and, on Render, channel points and follows for triggers (see **Triggers** below). Nothing else needs setting up.

## Using the canvas

The whole middle of the page is the canvas. The purple frame is your stream: anything inside it shows up at exactly that spot in OBS. Everything outside the frame is storage. Zoom out and park media there until you need it; it stays until you delete it and is never shown on stream.

| Action | How |
|---|---|
| Zoom | Mouse wheel (10% per notch, change it under **Settings → Mouse and zoom**; touchpads zoom smoothly), as far out or in as you like. **F** = zoom to the stream, **Shift+F** = show everything including storage |
| Pan | Right or middle drag, or Space + drag |
| Add media | Drag and drop files, paste with Ctrl+V, use **Import**, or **From URL** for a web link. Sound files go to the Studio |
| Library | **Library** in the toolbar holds everything you ever uploaded (images, GIFs, videos, sounds), used or not. Search, filter, click to put it in New media (sounds go to the Studio) or drag it onto the canvas. Rename and delete there; deleting something that is still used asks first and removes it from the canvas too. Files are only deleted from storage in the Library |
| Twitch clips | **Twitch clip** adds a clip by its link (clips.twitch.tv/… or twitch.tv/channel/clip/…). It plays in Twitch's official clip player: silent in the editor, with sound on stream; **Play from start** (or a trigger's Show) restarts it. For a clip as a normal video file, download it from your Twitch Creator Dashboard (Content → Clips) and import it |
| Draw | **Draw** in the toolbar (or **P**) draws freehand lines wherever you drag, also right on the stream: OBS shows the line while you draw it. Pick a colour, size and opacity in the bar at the top; **Done** (or Esc) stops. Everything drawn in one go is one drawing item you can move, scale, hide or delete; select it for **Draw more**, **Remove last line** or one colour for all lines |
| Effects | Select anything and pick a **Motion** under Effect: **DVD bounce** (bounces around the stream frame, with a new colour on every bounce if you like), **Rainbow DVD bounce** (cycles through the colours on the way), spin, pulse, float, wiggle, rainbow or blink, with a speed. A group moves as one: it turns, grows and bounces around its common centre, in step. The selection box moves along with a bouncing item; dragging, resizing or rotating it stops the bounce right where it is (a click only selects it). When it bounces exactly into a corner (to the pixel: the bounce is worked out at the exact moment of each wall hit, not per frame), the corner bursts into sparks. **Corners** sets how often it heads for a corner by itself: **As rare as on TV** (never on purpose), **Now and then** (12% of side-wall bounces aim for a corner, about once every one to two minutes at normal speed) or **Often** (40%); **Corner hit** under Effect chooses what happens: **Sparks and my triggers** (default), **Sparks only**, **My triggers only** or **Nothing**. Your own reaction is a trigger with **When: DVD corner hit** (any bouncing item, or one item or group; **Make a corner trigger** under Effect sets one up): the OBS overlay reports the hit, one per second at most. Tick **Each item on its own** to have every item do it separately. Colour effects tint white, grey and black text, shapes, drawings and uploaded pictures, so a white logo changes colour too. Effects always run on stream; **Play effects in the editor** (on by default) is only about what you see while editing |
| Show and hide | Pick how something **Comes in** and **Goes out** under Show and hide: fade, pop, slide from any side, drop and bounce, or spin, with a time. It plays whenever the item is shown or hidden, by a trigger, a scene, the Stream Deck or the eye button. A group moves as one piece. Slides start and end outside the stream frame, and a video keeps playing until it is gone. **Try it** plays it only for you |
| Stream Deck | **Stream Deck** in the account menu: download the plugin (Stream Deck 7.1+), open it to install, then press **Connect**. Actions: Scene, Sound, Trigger, Show / hide and Timer, with live state on the keys. Works with the editor closed. Everyone who can edit has their own private link, which can only press these buttons; **Make a new link** cuts off the old one. The plugin's source is in `streamdeck/`; the server zips that folder for the download, so raise `Version` in its `manifest.json` when you change it |
| Backups | **Backups** in the account menu. Before a round of edits (at most every 15 minutes) the server keeps the canvas as it was: all versions for 2 hours, then one per hour for 2 days, then one per day for 30 days. Anyone who can edit may also save a named backup (up to 30, kept until deleted). The owner can **Restore** one; the current canvas is backed up first. A backup holds items, groups, scenes, zones, triggers and Studio sounds. It doesn't copy uploaded files: anything deleted from the Library since stays gone. They live on the same disk (`users/<id>/backups`), so **export** one now and then: **Export canvas to a file** (or the download button of a backup) saves the design as `.json`, or as a `.zip` with everything in the Library. **Load from a file** adds it to the list of backups, puts its media back into the Library and offers to restore it, also on another canvas. Owner only. Keep exports private: they contain your browser source links |
| Pin to top | Right-click → **Pin to top**, or the pin in **Layers**: it stays above everything, also above whatever is added later (by you, a moderator or a trigger). Bring to front and send to back still work among the pinned ones. A group is pinned as a whole. The server keeps the order too |
| Activity | The **Activity** box next to who's online lists who changed what ("Mia moved image “Logo”", "you played sound “Airhorn”"), with the time; quick repeats like a drag become one line. Click a line to show that item. Collapsed, it shows the latest change and how many new ones came in. The last 300 changes are kept |
| Emotes | **Emotes** in the toolbar shows your channel's and the global Twitch, 7TV, BetterTTV and FrankerFaceZ emotes. Search or filter by source and click one to put it in the New media zone (Shift-click to add several). They are linked, not copied. If the server can't reach 7TV, your browser loads the 7TV emotes itself; a note at the top says when a service could not be reached |
| Move, resize, rotate | Drag the item or its handles. It snaps to the stream edges and center and to other items. Hold Ctrl to stop snapping |
| Keep aspect | On by default for images and videos; hold Shift to toggle it |
| Layers panel | Optional: **Layers** in the toolbar opens a list of everything on the canvas, top layer first (it stays closed until you open it). Search by name, click to select (Ctrl/Shift for several), eye to show or hide on stream, lock on hover, double-click to rename, fold groups open and closed, and drag rows (items or whole groups) to change the order. A folder mark means the item is in storage, outside the stream frame |
| Layers | On the canvas: the toolbar under a selection has bring to front, forward, backward and to back, plus duplicate, group, lock, hide and delete. The right-click menu and **[ ]** / **Ctrl+[ ]** do the same |
| Zones | Labelled areas for organising your storage. **Zone** in the toolbar (or right-click → Add zone here) adds one. Drag its name tag to move it, together with everything inside; select it to resize, rename, recolour or delete it. Their frame and name are only visible in the editor, never on stream. **Lock** (button in its settings, or **L** with the zone selected) stops it from being moved or resized; its frame turns dashed orange |
| Zone as its own overlay | Select a zone and tick **Its own overlay** (under **In OBS**). What is in the zone (its middle is inside) then shows in a separate browser source, cropped to the zone, and no longer in the normal overlay. Drag **Drag zone into OBS** into your OBS scene, or **Copy link** (your overlay link with `?zone=…`), and place it anywhere, for example behind your camera. The zone can sit anywhere on the canvas. The source has the zone's size: after resizing the zone, set the new size in OBS too (Stream check tells you). Videos and widgets in the zone play their sound there; Studio sounds and flying chat emotes stay in the normal overlay. Not available for the New media zone |
| New media zone | One zone receives everything you import, paste, drop or create, packed next to what's already there, so nothing lands on stream by accident. Every canvas starts with one called "New media" next to the stream; tick **New media zone** on another zone to switch. If that zone ever overlaps the stream frame it turns red, and new items are added hidden from stream |
| Group / selection media | Select a group (or several videos) and use **Play** / **Stop** in the toolbar under the selection, or **Play all** / **Stop all** in the inspector. OBS follows |
| Zone media | When a zone holds videos, its name tag gets **play**, **stop** and **mute** buttons (also under **Media in this zone** in its settings). Play starts every video in the zone from the beginning, Stop pauses them at the start, Mute switches their sound on stream. A single video has the same Play / Stop in its own settings. OBS follows instantly |
| Hidden items | Disappear from the stream but stay on the canvas as faint ghosts, so you can click them and show them again |
| Locked items | Can't be moved. Clicks go through to whatever is underneath; click a spot where only the locked item is to select and unlock it |
| Properties | A floating panel appears top-right for the selection. Drag its header to move it, or collapse it |
| Groups | Every group has a faint dashed purple outline on the canvas (editor only), and while a group is selected (or you edit inside it) a soft purple panel, a bit bigger than the group, sits behind its items. Group names show in the properties panel and in Layers. Select items and press **Ctrl+G**. Click any member to select the whole group, then move, scale or rotate it as one. Double-click a member to edit it on its own. **Ctrl+Shift+G** ungroups |
| Scenes | **Add scenes** above the canvas saves layouts such as Starting soon, Gameplay and BRB. Click a scene or press **Alt+1** to **Alt+9** (while the editor has focus) and the stream switches for everyone. All scenes share the same items; each remembers which ones show, where and how big. Edits belong to the scene you are in. The pencil on a scene opens it **off air**: you edit it while the stream stays on its scene, then **Put on stream** or **Stop editing**. Off air, the server never lets an edit change the stream: items that are on stream right now can be moved, resized and hidden for this scene only; for other changes **Copy for this scene** gives it its own copy. Deleting something another scene uses only hides it here. Several people can work in different scenes at once. Hide an item to leave it out of a scene; deleting it removes it everywhere. Storage outside the frame, layer order, texts, colours and sounds are shared. Click the active scene for rename, reorder, slide on/off and delete. Triggers can switch scenes too. Layouts are kept in `scenes.json` |
| Copy & paste | **Ctrl+C / Ctrl+X / Ctrl+V** for items and whole groups, also between editor tabs. Right-click → **Paste here** puts it where you clicked. **Ctrl+D** duplicates. Ctrl+V also pastes images copied from other apps |
| Stream preview | **Preview** button toggles it (**H**); the arrow next to it picks the source: Twitch player, screen/window capture, or a camera such as OBS Virtual Camera |
| Second channel | One canvas for two Twitch channels, for example a collab partner or your second account. Type the other channel under **2nd channel** in the Preview menu (the arrow next to Preview). Its emotes (Twitch, 7TV, BetterTTV, FrankerFaceZ) are added to yours, in the emote picker and in chat on stream. A switch next to Preview picks the active channel: its stream shows in the preview, and only its chat fires triggers and fills the chat box and Live tab. Channel points, follows, polls and predictions come only from your own channel, and only while it is active |
| Player controls | **Player** next to Preview controls the Twitch preview: live or offline, play/pause, **Go live** (jump back to live), **Reload**, sound on/off with volume, and quality. Only for you: it starts muted so it doesn't echo your stream, and nothing reaches the stream |

**Help:** the **?** in the top bar opens a quick tour. **What's new** pops up once after an update (and is in the account menu). Your role on the canvas (Owner or Moderator) shows next to your name.

## Studio (right side)

A soundboard for your stream. Drop sound files (MP3, WAV, OGG, M4A, AAC, FLAC, OPUS) onto it or click **Add sounds**. Each sound has its own controls:

- **Preview**: listen to it in your browser only. It never goes out on stream, even with no headphones switch on. Click again to stop
- **Play on overlay** / **Pause overlay** and **Stop**: play it on stream; plus loop
- a progress bar you can click or drag to jump
- a volume slider and mute button
- double-click the name to rename it; the trash button removes it, with Undo in the notification
- drag the handle on the left to reorder (or focus it and press ↑ / ↓); the order is shared with your moderators

**Search sounds…** above the list filters by name (Esc clears it). Reordering is paused while a search is active.

**Master** sets the volume of all sounds on stream, and **Stop all** stops everything. Sounds are played by the OBS overlay, so they go out on stream; the top of the Studio says whether an overlay is connected.

**Browser** is your own listening volume: it sets how loud sounds and canvas videos are in your editor tab and never changes the stream. The headphones button next to it switches listening on or off; turning the slider up switches it on. It's remembered per browser, so each moderator sets their own.

### Widgets

The **Widgets** tab adds built-in widgets to your canvas. Like other new items they land in New media; drag them into the stream frame. Select one to change its look (font, size, colours, background, corners) and its settings in the properties panel; **Test** shows sample content in the editor and on stream.

| Widget | What it does |
|---|---|
| Chat box | Your Twitch chat on stream, with Twitch, 7TV, BetterTTV and FrankerFaceZ emotes as images. Zero-width emotes are stacked on the emote before them. Set the number of lines and an optional fade-out; hides !commands and bots (list them under **Hide**). Deleted messages and timed-out or banned viewers disappear |
| Alerts | Follows, subs, gift subs, raids, cheers and channel points (each can be switched off), one after another. Write your own text with {name}, {amount} and {reward}. **Set up alerts…** gives each kind its own picture, GIF or video, sound, volume and length, plus special alerts from an amount (bits, gifts, raid viewers, sub months) or for one channel point reward. The highest amount that fits wins; what a special alert leaves empty comes from the normal one. Sounds play through the overlay and follow the Studio's Master volume |
| Shoutouts | A mod or you types `!so name` (the command can be changed): the channel's avatar, name and last game appear for a few seconds |
| Goal bar | A follower, sub (gift subs count) or bits goal that fills up by itself, or a manual one with +, − and Reset |
| Timer | **Countdown** ("Starting in 5:00", length like 5:00, 1:30:00, 90s or 10m), **Until a time** (counts down to e.g. 20:00), **Stopwatch**, **Stream uptime** (starts by itself when you go live; needs the Twitch app keys) or **Subathon** (a countdown that gains time per sub, gift sub, 100 bits and follow, with an optional maximum). Start, Pause, Reset and ±1 min in its settings; a text when it is done, optionally hidden from stream then. Each timer has its own controls in **Studio → Widgets**: the time as it runs, a box to type a new length (Enter), start or pause, reset and ±1 minute. Pulling the selection box makes the numbers bigger or smaller with it; the size goes up to 500 px in the panel. |
| Now playing | The song you are listening to, with cover and artist; hides while paused. The streamer's **Stream Deck plugin** (1.1+) reads it from Windows, so it works with Spotify, Apple Music and most players without any login. It only reads while the canvas has this widget, and only the streamer's plugin counts, never a moderator's. Web browsers are ignored unless you turn them on, because any tab's video title could then show up. Windows only |
| Polls and predictions | Shows a Twitch poll or prediction while it runs, with live bars and the time left, then highlights the result and disappears after the seconds you set. Start them on Twitch as usual (`/poll`, `/prediction` or the dashboard). Optionally stays up while a prediction waits for its result. **Test** takes turns between the two |
| Bauble tree | A Christmas tree viewers decorate. Every **Bits / token** bits a viewer cheers (500 by default) and every **Gifts / token** subs they gift (5 by default; 0 turns it off) is one bauble token; smaller amounts add up, anonymous cheers and gifts don't count. With it they open the **viewer link**, log in with Twitch (only their name, no permissions) and pick a free spot and one of your baubles; it pops onto the tree on stream right away. See **Bauble tree** below |

Follows and channel points for alerts, and polls and predictions, need **Connect** in the Triggers tab. Canvases connected before polls existed show **Update** there: Twitch asks once more because of the two new read-only permissions (`channel:read:polls`, `channel:read:predictions`). Avatars and games in shoutouts need the Twitch app keys (set on Render).

### Live

The **Live** tab shows whether you are live, viewers, uptime, title, game and a thumbnail (needs the Twitch app keys), whether the OBS overlay is connected, counters for this stream (follows, subs, gift subs, bits, raids, channel points, messages, chatters; they start over when a new stream starts, or with **Reset**), and your chat.

### Triggers

The **Triggers** tab reacts to your Twitch channel: a trigger plays a Studio sound and/or shows an item or group on stream for a few seconds (videos restart from the beginning), then hides it again. Keep alert media hidden (eye button) and let a trigger show it.

| When | Notes |
|---|---|
| Chat command | e.g. `!airhorn` at the start of a message. Choose who may use it: everyone, subs, VIPs or mods |
| Word in chat | Any message containing the word or phrase |
| Channel points | A reward by name (empty = any reward). Recent redemptions show **Make trigger** |
| Cheer, Sub, Gift subs, Raid | With a minimum number of bits, gifts or raid viewers |
| Follow | Any new follower |

Each trigger has a cooldown, and chat or reward triggers also have a per-viewer cooldown. **▶** runs a trigger's actions right away; **Simulate an event** sends a fake event through all triggers to test them. **Recent events** lists redemptions, cheers, subs, raids, follows and the chat messages that fired something.

**Picking from the canvas:** the crosshair button next to a step's item or zone list lets you click what you mean on the canvas instead. Clicking an item that is in a group picks the whole group; hold **Alt** to pick just that item. For zones, click inside the zone or on its name tag. **Esc** cancels.

**Move to zone** moves an item or a whole group into the middle of a zone you drew (for example an "Alert spot" zone on the stream), sliding or jumping there, and back to where it was after the seconds you set (0 = it stays). Triggering it again while it is out keeps it out longer. With **Play its videos** (on by default) its videos and Twitch clips start from the beginning when it arrives and stop when it goes back.

Triggers run on the server, so they work while the editor is closed, as long as the OBS overlay is open. Chat is read while the editor or the OBS overlay is open. Chat, cheers, subs, gift subs and raids come from reading your chat, which needs no permission. **Channel points, follows, polls and predictions** need a one-time OK: the canvas owner clicks **Connect** in the Triggers tab (hosted version with Twitch login only, because Twitch delivers these events to a public https address). Horizyx doesn't store the token; **Disconnect** stops it again. A local account picks the channel to read under **Channel**.

### Bauble tree

Add it under Studio → **Widgets**. It starts empty: everything on it is your own design. Select it and follow the three steps it shows:

1. **Upload tree…**: your picture of a tree (a PNG with a see-through background works best). The widget takes the picture's shape. **Change tree…** swaps it later; check the spots afterwards.
2. **Edit spots**: click the tree to add a spot where a bauble can go, drag one to move it, right-click one to remove it (or take off the bauble hanging there). **Remove all** starts over. **Reserve for mods** in the bar switches to reserving: click spots to keep them for moderators (green), click again to free them. Each moderator can hang one bauble there per tree, without a token; take it off and they can hang another. Moderators are people added to your canvas, and everyone with the mod badge in your chat: Horizyx notices the badge when they write a message while it reads your chat. Spots are stored as a share of the widget's box, so they stay right when you resize it.
3. **Baubles…**: upload the baubles viewers can pick from (several at once is fine), add an emote of your channel by name, or use **From a group…**: design a bauble on the canvas from pictures, GIFs, shapes, text and drawings, group it (Ctrl+G), and pick the group. It is copied as it looks then (later changes to the group don't change the bauble; add it again for that), and GIFs keep moving. Videos, browser sources and widgets in the group are left out.

Nothing shows on stream or on the viewer page until the tree has a picture.

**Own layer, behind me** (on by default): the tree gets its own OBS browser source, so it can sit behind your camera or avatar while everything else stays in front. Drag **Drag tree layer into OBS** into your OBS scene (or **Copy link**: your overlay link with `?layer=tree`) and put it below your camera. Your normal overlay then leaves the tree out, and the tree layer plays no sounds and shows no chat emotes, so nothing doubles. Untick it to keep the tree in the normal overlay. Both layers use the same stream size, so the tree stays exactly where you placed it.

**Add a zone around it** puts your own things on the tree: pictures, text, GIFs or widgets whose middle is inside that zone show together with the tree, on the tree layer behind you. Bring them to the front to have them on top of the tree. Resize the zone as you like, and drag its name tag to move the tree and everything in it together (dragging only the tree leaves the zone behind).

Then:
- **Bauble size**, **Bits / token**, **Gifts / token** and **Viewers can hang baubles** (untick it to close the tree).
- **Viewer link** copies the link for your viewers (`…/tree/<key>`). It shows only the tree: free spots, the baubles to choose from and the viewer's tokens. Nobody's name is shown, on the page or on stream. **New link** makes the old one stop working.
- The panel shows how many viewers have tokens and the top five. **Who has tokens…** lists everyone with tokens, bits or gifted subs towards the next one, and how many baubles each hung, with a search and − / + buttons per viewer. **Give tokens…** adds or takes away tokens for any name ("name 3", "name -1"); **Take all baubles off…** clears the tree. To take one bauble off, use **Edit spots** and right-click its spot.

**Chat messages** (optional): press **Allow posting in my chat** once (Twitch asks for permission to send chat messages as you). Then Horizyx posts in your chat when someone gets a token (`@{name} you got {tokens} bauble token! Hang it on the tree: {link}`) and when someone hangs one; both texts can be changed or emptied. `!tree` (the command can be changed) answers with the viewer's tokens and the link. Messages go only into your own channel, and not while the second channel is switched on. Tokens are kept in `tree.json` in your data folder.

### Emotes on stream

The **Emotes** tab makes emotes your viewers post in chat (Twitch, 7TV, BetterTTV, FrankerFaceZ) fly across the stream: float up, rain down, bounce around, pop in place or **slide along the bottom**. Slide runs them in a line, one after the other without overlapping, right to left or left to right, at a **Height** above the bottom edge (percent of the stream); **Duration** is then how long one emote takes to cross. Set the size, duration, how many per message and the most on screen at once, and which emote sources count. **Test on stream** sends a few to the overlay even while it is switched off, with a combined emote if your channel has one.

Zero-width emotes (7TV zero-width emotes, FrankerFaceZ overlay emotes and BetterTTV's cvMask, cvHazmat, SoSnowy, IceCold, SantaHat, TopHat, ReinDeer and CandyCane) sit on top of the emote right before them, like `catJAM SnowTime`: they move as one on stream and show stacked in the chat box and the Live tab. Up to four can sit on one emote. On their own they show as a normal emote.

Content types on the canvas: images (PNG, JPG, WebP, SVG, AVIF), animated GIF/APNG/WebP, videos (MP4, WebM, including WebM with transparency; each has its own volume), text (any Google Font name works), shapes, and browser sources (alert boxes, chat widgets).

## Where the data lives

- `DATA_DIR/users/<id>/scene.json` holds the layout, the Studio sound list, triggers and emote settings.
- `DATA_DIR/secrets.json` holds the key Twitch signs channel point and follow notifications with. Keep it on the disk.
- `DATA_DIR/users/<id>/media/` holds uploaded files, and `library.json` their names for the Library.

`DATA_DIR` is `data/` next to `server.js` unless you set it (on Render: the disk, `/var/data`). Uploaded files stay in the Library until you delete them there, even when nothing on the canvas uses them.

## Settings

Set them as environment variables (Render: **Environment** tab) or in `config.json` for local use.

| Environment variable | config.json | Default | Meaning |
|---|---|---|---|
| `PORT` | `port` | 7070 | HTTP port (Render sets this itself) |
| `HOST` | `host` | 127.0.0.1, or 0.0.0.0 on Render | Network interface. Use 0.0.0.0 so OBS on another PC can load the overlay |
| `BASE_URL` | `baseUrl` | `RENDER_EXTERNAL_URL`, else http://localhost:7070 | Public address. Must match the Twitch redirect URL. May include a path, e.g. `https://lykai.dev/horizyx`: the app then lives under `/horizyx` and the domain root shows the Lykai landing page (`public/landing.html`). Old addresses without the path keep working |
| `DATA_DIR` | `dataDir` | data | Where layouts and uploads are stored |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | `twitchClientId`, `twitchClientSecret` | (empty) | Twitch app keys for login |
| `ADMIN_TWITCH_LOGINS` | `adminTwitchLogins` | (none) | Comma-separated Twitch logins who approve canvas requests (they always have a canvas) |
| `ALLOWED_TWITCH_LOGINS` | `allowedTwitchLogins` | (none) | Twitch logins that get a canvas without requesting one |
| `ALLOW_LOCAL_LOGIN` | `allowLocalLogin` | true | Offer "Continue without an account" (only ever from the server's own PC) |
| `MAX_UPLOAD_MB` | `maxUploadMB` | 500 | Largest single upload |
| `MAX_STORAGE_MB` | `maxStorageMB` | 2048 | Storage per account |
