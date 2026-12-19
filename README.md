# Jukebox — Visual Discord Music & Live Aux Bot

An ad-free, visual music bot for Discord with two modes built into one clean web deck:

- **Jukebox:** Search songs or paste YouTube, YouTube Music, SoundCloud, or Spotify track/playlist links. Everyone in voice gets a real-time shared queue with drag-to-reorder, progress scrubbing, volume control, and zero ads.
- **Live Aux:** Stream audio directly from any single Chrome or Edge browser tab (Spotify Web, YouTube Music, SoundCloud, etc.) into your Discord voice channel—with automatic local tab muting (no echo) and a Pass-the-Aux waitlist.
- **Optional Slash Commands:** Prefer typing commands? `/play`, `/skip`, `/pause`, `/queue`, `/volume`, `/stop`, and `/aux` all work too and auto-clean chat automatically.

---

## Requirements (Host PC Only)
Only **one person** needs to run the bot on their Windows PC—everyone else in the server just clicks **Open Jukebox** inside Discord with zero downloads.

- **Windows 10 or 11**
- **Node.js (LTS)** — free 1-minute install from [https://nodejs.org](https://nodejs.org)

*(Everything else—npm packages, FFmpeg, `yt-dlp`, and the free Cloudflare HTTPS tunnel—downloads automatically the first time you launch.)*

---

## First-Time Setup (~2 Minutes)

### Step 1: Create Your Discord Bot
1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and sign in.
2. Click **New Application** (top right), give it a name (e.g., `Jukebox`), and click **Create**.
3. Click **Bot** in the left sidebar → click **Reset Token** → click **Copy**.
   - Keep this token private (it's your bot's password).
   - You do **not** need to toggle any Privileged Gateway Intents.

### Step 2: Add the Bot to Your Discord Server
1. Click **OAuth2** in the left sidebar → scroll down to **OAuth2 URL Generator**.
2. Under **Scopes**, check these two boxes:
   - **`bot`** *(middle column)*
   - **`applications.commands`** *(right column)*
3. A **Bot Permissions** box will appear right below—check these 6 boxes:
   - `View Channels`
   - `Send Messages`
   - `Manage Messages` *(lets the bot pin the Jukebox Card)*
   - `Embed Links`
   - `Connect`
   - `Speak`
4. Scroll to **Generated URL**, click **Copy**, paste it into a new browser tab, pick your server, and click **Authorize**.

### Step 3: Launch the Bot
1. Unzip this folder anywhere on your PC.
2. Double-click **`Start Jukebox.bat`**.
   - On first run it installs packages and audio tools automatically (~15–30 seconds).
3. When asked, paste your **Discord Bot Token** and press **Enter**.
   - It saves locally in `.env` so you only ever do this once.
4. Keep the console window open while using the bot.

### Step 4: Drop the Permanent Jukebox Card in Discord
1. Go to any text channel in your Discord server and type **`/jukebox`** once.
2. The bot posts and pins your live **Jukebox Card**.
3. Join any voice channel and click **Open Jukebox** on the card!

---

## Using the Bot

### Visual Jukebox & Live Aux (Recommended)
- Click **Open Jukebox** on the pinned Discord card to get your private link (already signed in with your Discord name & avatar).
- Only **one** active link stays in your chat history at a time—if you accidentally close your browser tab, just scroll up and click it again. Requesting a new link or restarting the bot automatically cleans up old inactive links (within Discord's 15-minute window).
- Switch between **Jukebox** and **Live Aux** right at the top of the page—no new tab needed.
- In **Live Aux**, Chrome and Edge automatically mute your shared tab locally while you're streaming (so you hear zero echo) and automatically unmute it when you stop, pass the aux, or click **Switch to Jukebox**.

### Slash Commands (Optional)
- `/play <song or link>` — Search or paste any YouTube, Spotify, or SoundCloud link/playlist (optional `play_next` toggle)
- `/skip` — Skip the current track
- `/pause` — Pause or resume playback
- `/queue` — View the current song and up-next queue privately
- `/volume <0-150>` — Adjust playback volume
- `/stop` — Stop playback, clear queue, and leave voice (or stop Live Aux)
- `/aux` — Get your private Live Aux link
- `/jukebox` — Post or re-post the permanent Jukebox Card

---

## Sharing With Friends
- **Never share your `.env` file** (it contains your private Bot Token).
- **Let friends invite *your* running bot to *their* server:** Make sure **Public Bot** is toggled ON in the Discord Developer Portal (`Bot` tab), then send them your **Generated URL** from Step 2.
- **Let friends host their own copy:** Send them the repository or zip (without `.env`, `node_modules/`, `bin/`, or `data/`) and they follow Steps 1–4 with their own Bot Token.
