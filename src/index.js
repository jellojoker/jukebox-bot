import 'dotenv/config';
import { JukeboxManager } from './discordBot.js';
import { createWebServer } from './server.js';
import { ensureYtDlp } from './ytdlp.js';

const PORT = Number(process.env.PORT || 3456);
const TOKEN = (process.env.DISCORD_TOKEN || '').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).trim();

async function main() {
  ensureYtDlp().catch((err) => {
    console.error('yt-dlp initialization warning:', err.message);
  });

  const manager = new JukeboxManager({
    token: TOKEN,
    publicUrl: PUBLIC_URL,
  });

  const web = createWebServer(manager, { port: PORT });
  await web.start();

  if (!TOKEN) {
    console.log('DISCORD_TOKEN is not set in .env yet. Web preview is running, Discord bot is paused.');
    return;
  }

  let shuttingDown = false;
  async function handleShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    await manager.cleanupStaleLinks(true);
    process.exit(0);
  }
  process.on('SIGINT', handleShutdown);
  process.on('SIGTERM', handleShutdown);

  try {
    await manager.start();
  } catch (err) {
    console.error('Discord login failed:', err.message);
    process.exitCode = 1;
  }
}

main();
