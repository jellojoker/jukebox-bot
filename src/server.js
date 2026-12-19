import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { searchTracks } from './ytdlp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

export function createWebServer(manager, options = {}) {
  const port = Number(options.port || 3456);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(PUBLIC_DIR));

  function resolveContext(req) {
    const rawToken = req.header('x-jukebox-token') || req.query.t || '';
    const verified = manager.verifyUserToken(rawToken);
    const guilds = manager.getGuildList();
    const defaultGuildId = guilds[0]?.id || '';

    if (verified) {
      return {
        user: {
          id: verified.id,
          name: verified.name,
          avatar: verified.avatar || '',
          isMod: Boolean(verified.isMod),
          verified: true,
        },
        guildId: verified.guildId || defaultGuildId,
        guilds,
      };
    }

    const requestedGuild = req.header('x-guild-id') || req.query.guildId || defaultGuildId;
    const guestId = req.header('x-guest-id') || req.query.guestId || 'guest';
    const guestName = req.header('x-guest-name') || req.query.guestName || 'Guest';
    return {
      user: {
        id: guestId,
        name: guestName.slice(0, 32) || 'Guest',
        avatar: '',
        isMod: false,
        verified: false,
      },
      guildId: requestedGuild || defaultGuildId,
      guilds,
    };
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      botReady: manager.botReady,
      publicUrl: manager.publicUrl,
      guilds: manager.getGuildList().length,
    });
  });

  app.get('/api/bootstrap', (req, res) => {
    const ctx = resolveContext(req);
    const state = ctx.guildId ? manager.getPublicState(ctx.guildId) : null;
    res.json({
      user: ctx.user,
      guildId: ctx.guildId,
      guilds: ctx.guilds,
      state,
      publicUrl: manager.publicUrl,
    });
  });

  app.get('/api/state', (req, res) => {
    const ctx = resolveContext(req);
    if (!ctx.guildId) {
      res.json({ state: null, guilds: ctx.guilds });
      return;
    }
    res.json({ state: manager.getPublicState(ctx.guildId), guilds: ctx.guilds });
  });

  app.get('/api/search', async (req, res) => {
    try {
      const q = String(req.query.q || '').trim();
      if (!q) {
        res.json({ results: [] });
        return;
      }
      const results = await searchTracks(q, 8);
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/queue/add', async (req, res) => {
    try {
      const ctx = resolveContext(req);
      if (!ctx.guildId) {
        res.status(400).json({ error: 'Bot is not in a Discord server yet' });
        return;
      }
      const { input, track, playNext, voiceChannelId } = req.body || {};
      const added = await manager.addTracks(ctx.guildId, track || input, ctx.user, {
        playNext: Boolean(playNext),
        voiceChannelId: voiceChannelId || null,
      });
      res.json({ added, state: manager.getPublicState(ctx.guildId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/queue/reorder', (req, res) => {
    const ctx = resolveContext(req);
    if (!ctx.guildId) {
      res.status(400).json({ error: 'No active server' });
      return;
    }
    const { fromIndex, toIndex } = req.body || {};
    manager.reorderQueue(ctx.guildId, Number(fromIndex), Number(toIndex));
    res.json({ state: manager.getPublicState(ctx.guildId) });
  });

  app.post('/api/queue/remove', (req, res) => {
    const ctx = resolveContext(req);
    if (!ctx.guildId) {
      res.status(400).json({ error: 'No active server' });
      return;
    }
    const { uid } = req.body || {};
    manager.removeFromQueue(ctx.guildId, uid);
    res.json({ state: manager.getPublicState(ctx.guildId) });
  });

  app.post('/api/queue/clear', (req, res) => {
    const ctx = resolveContext(req);
    if (!ctx.guildId) {
      res.status(400).json({ error: 'No active server' });
      return;
    }
    manager.clearQueue(ctx.guildId);
    res.json({ state: manager.getPublicState(ctx.guildId) });
  });

  app.post('/api/replay', async (req, res) => {
    try {
      const ctx = resolveContext(req);
      if (!ctx.guildId) {
        res.status(400).json({ error: 'No active server' });
        return;
      }
      const { uid } = req.body || {};
      await manager.replayTrack(ctx.guildId, uid, ctx.user);
      res.json({ state: manager.getPublicState(ctx.guildId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/controls', async (req, res) => {
    try {
      const ctx = resolveContext(req);
      if (!ctx.guildId) {
        res.status(400).json({ error: 'No active server' });
        return;
      }
      const { action, value, voiceChannelId } = req.body || {};
      const session = manager.getOrCreateSession(ctx.guildId);
      if (action === 'switchToJukebox') {
        await manager.switchToJukebox(ctx.guildId, ctx.user);
      } else if (action === 'toggle') {
        if (session.mode === 'aux') {
          await manager.switchToJukebox(ctx.guildId, ctx.user);
        } else if (session.mode === 'idle' && session.queue.length > 0) {
          await manager.switchToJukebox(ctx.guildId, ctx.user);
        } else {
          manager.togglePause(ctx.guildId);
        }
      } else if (action === 'skip') {
        if (session.mode === 'aux') {
          await manager.switchToJukebox(ctx.guildId, ctx.user);
        } else {
          await manager.skip(ctx.guildId);
        }
      } else if (action === 'seek') {
        await manager.seek(ctx.guildId, Number(value));
      } else if (action === 'volume') {
        manager.setVolume(ctx.guildId, Number(value));
      } else if (action === 'loop') {
        manager.cycleLoopMode(ctx.guildId);
      } else if (action === 'shuffle') {
        manager.shuffleQueue(ctx.guildId);
      } else if (action === 'join') {
        await manager.ensureVoiceConnection(ctx.guildId, voiceChannelId || null, ctx.user.id);
      } else if (action === 'leave') {
        manager.disconnectVoice(ctx.guildId);
      }
      res.json({ state: manager.getPublicState(ctx.guildId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/aux/claim', async (req, res) => {
    try {
      const ctx = resolveContext(req);
      if (!ctx.guildId) {
        res.status(400).json({ error: 'No active server' });
        return;
      }
      const { label, voiceChannelId } = req.body || {};
      const result = await manager.claimAux(ctx.guildId, ctx.user, {
        label: label || 'Browser Tab',
        voiceChannelId: voiceChannelId || null,
      });
      res.json({ ...result, state: manager.getPublicState(ctx.guildId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/aux/release', (req, res) => {
    try {
      const ctx = resolveContext(req);
      if (!ctx.guildId) {
        res.status(400).json({ error: 'No active server' });
        return;
      }
      const { force } = req.body || {};
      manager.releaseAux(ctx.guildId, ctx.user, Boolean(force && ctx.user.isMod));
      res.json({ state: manager.getPublicState(ctx.guildId) });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/aux/leave-waitlist', (req, res) => {
    const ctx = resolveContext(req);
    if (!ctx.guildId) {
      res.status(400).json({ error: 'No active server' });
      return;
    }
    manager.leaveAuxWaitlist(ctx.guildId, ctx.user.id);
    res.json({ state: manager.getPublicState(ctx.guildId) });
  });

  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set();

  wss.on('connection', (ws, req) => {
    const parsed = new URL(req.url || '/ws', `http://localhost:${port}`);
    const rawToken = parsed.searchParams.get('t') || '';
    const verified = manager.verifyUserToken(rawToken);
    const guilds = manager.getGuildList();
    const defaultGuildId = guilds[0]?.id || '';

    const wsUser = verified
      ? {
          id: verified.id,
          name: verified.name,
          avatar: verified.avatar || '',
          isMod: Boolean(verified.isMod),
        }
      : {
          id: parsed.searchParams.get('guestId') || 'guest',
          name: (parsed.searchParams.get('guestName') || 'Guest').slice(0, 32),
          avatar: '',
          isMod: false,
        };

    const meta = {
      ws,
      user: wsUser,
      guildId: verified?.guildId || parsed.searchParams.get('guildId') || defaultGuildId,
    };
    clients.add(meta);

    if (meta.guildId) {
      ws.send(
        JSON.stringify({
          type: 'state',
          state: manager.getPublicState(meta.guildId),
        })
      );
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        if (!meta.guildId) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length > 0) {
          manager.pushAuxOpusFrame(meta.guildId, meta.user.id, buf);
        }
        return;
      }
      try {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'switchGuild' && msg.guildId && !verified) {
          meta.guildId = msg.guildId;
          ws.send(
            JSON.stringify({
              type: 'state',
              state: manager.getPublicState(meta.guildId),
            })
          );
        }
      } catch {}
    });

    ws.on('close', () => {
      clients.delete(meta);
      if (meta.guildId) {
        const session = manager.sessions.get(meta.guildId);
        if (session?.mode === 'aux' && session.auxDj?.id === meta.user.id) {
          manager.releaseAux(meta.guildId, meta.user, true);
        }
      }
    });
  });

  manager.on('stateUpdate', (guildId, state) => {
    const payload = JSON.stringify({ type: 'state', state });
    for (const c of clients) {
      if (c.guildId === guildId && c.ws.readyState === 1) {
        c.ws.send(payload);
      }
    }
  });

  manager.on('auxPassed', (guildId, detail) => {
    const payload = JSON.stringify({ type: 'auxPassed', ...detail });
    for (const c of clients) {
      if (c.guildId === guildId && c.ws.readyState === 1) {
        c.ws.send(payload);
      }
    }
  });

  manager.on('globalUpdate', () => {
    const guilds = manager.getGuildList();
    for (const c of clients) {
      if (!c.guildId && guilds[0]) {
        c.guildId = guilds[0].id;
      }
      if (c.guildId && c.ws.readyState === 1) {
        c.ws.send(
          JSON.stringify({
            type: 'state',
            state: manager.getPublicState(c.guildId),
          })
        );
      }
    }
  });

  return {
    server,
    start: () =>
      new Promise((resolve) => {
        server.listen(port, '0.0.0.0', () => {
          console.log(`Jukebox web server listening on http://localhost:${port}`);
          resolve();
        });
      }),
  };
}
