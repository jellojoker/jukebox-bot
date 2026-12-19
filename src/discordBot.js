import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
} from 'discord.js';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { createAudioPipeline, ensurePlayableUrl, resolveInput } from './ytdlp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DECKS_PATH = path.join(DATA_DIR, 'decks.json');
const SECRET_PATH = path.join(DATA_DIR, 'secret.key');
const ACTIVE_LINKS_PATH = path.join(DATA_DIR, 'active-links.json');

function loadOrCreateSecret() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(SECRET_PATH)) {
    const existing = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_PATH, secret, 'utf8');
  return secret;
}

function loadDecks() {
  try {
    if (fs.existsSync(DECKS_PATH)) {
      return JSON.parse(fs.readFileSync(DECKS_PATH, 'utf8'));
    }
  } catch {}
  return {};
}

function saveDecks(decks) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DECKS_PATH, JSON.stringify(decks, null, 2), 'utf8');
  } catch {}
}

function loadActiveLinks() {
  try {
    if (fs.existsSync(ACTIVE_LINKS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ACTIVE_LINKS_PATH, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function saveActiveLinks(links) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ACTIVE_LINKS_PATH, JSON.stringify(links, null, 2), 'utf8');
  } catch {}
}

function formatDuration(sec) {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return 'Live';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${m}:${String(r).padStart(2, '0')}`;
}

export class JukeboxManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.token = options.token || '';
    this.publicUrl = (options.publicUrl || 'http://localhost:3456').replace(/\/+$/, '');
    this.secret = loadOrCreateSecret();
    this.decks = loadDecks();
    this.sessions = new Map();
    this.deckUpdateTimers = new Map();
    this.lastLinkInteractions = new Map();
    this.savedLinks = loadActiveLinks();
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    this.botReady = false;
    this.botUser = null;
    this.bindDiscordEvents();
  }

  setPublicUrl(url) {
    if (!url) return;
    this.publicUrl = url.replace(/\/+$/, '');
    this.emit('globalUpdate');
  }

  signUserToken(payload) {
    const body = Buffer.from(
      JSON.stringify({
        ...payload,
        exp: Date.now() + 1000 * 60 * 60 * 24 * 7,
      }),
      'utf8'
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${sig}`;
  }

  verifyUserToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const expected = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (!parsed.exp || parsed.exp < Date.now()) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  getGuildList() {
    if (!this.botReady) return [];
    return [...this.client.guilds.cache.values()].map((g) => ({
      id: g.id,
      name: g.name,
      icon: g.iconURL({ size: 128 }) || '',
    }));
  }

  getOrCreateSession(guildId) {
    let session = this.sessions.get(guildId);
    if (session) return session;

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Play,
      },
    });

    session = {
      guildId,
      connection: null,
      voiceChannelId: null,
      voiceChannelName: '',
      player,
      mode: 'idle',
      currentTrack: null,
      queue: [],
      history: [],
      isPaused: false,
      volume: 0.85,
      loopMode: 'off',
      startedAtMs: 0,
      pausedElapsedSec: 0,
      activePipeline: null,
      activeResource: null,
      playbackId: 0,
      auxDj: null,
      auxWaitlist: [],
      auxStream: null,
      auxPacketsReceived: 0,
      idleDisconnectTimer: null,
      lastError: '',
    };

    player.on(AudioPlayerStatus.Idle, (oldState) => {
      const finishedId = oldState.resource?.metadata?.playbackId;
      if (session.mode === 'jukebox' && finishedId === session.playbackId) {
        this.handleTrackFinished(session);
      }
    });

    player.on('error', (err) => {
      console.error(`[AudioPlayer:${guildId}]`, err.message);
      session.lastError = err.message;
      const errId = err.resource?.metadata?.playbackId;
      if (session.mode === 'jukebox' && (errId === undefined || errId === session.playbackId)) {
        this.handleTrackFinished(session);
      } else {
        this.broadcastState(guildId);
      }
    });

    this.sessions.set(guildId, session);
    return session;
  }

  getElapsedSeconds(session) {
    if (session.mode !== 'jukebox' || !session.currentTrack) return 0;
    if (session.isPaused) return session.pausedElapsedSec;
    if (!session.startedAtMs) return session.pausedElapsedSec;
    const elapsed = session.pausedElapsedSec + (Date.now() - session.startedAtMs) / 1000;
    if (session.currentTrack.duration > 0) {
      return Math.min(elapsed, session.currentTrack.duration);
    }
    return elapsed;
  }

  getPublicState(guildId) {
    const session = this.getOrCreateSession(guildId);
    const guild = this.client.guilds.cache.get(guildId);
    const voiceChannels = guild
      ? [...guild.channels.cache.values()]
          .filter((ch) => ch.isVoiceBased())
          .sort((a, b) => a.rawPosition - b.rawPosition)
          .map((ch) => ({
            id: ch.id,
            name: ch.name,
            memberCount: ch.members.filter((m) => !m.user.bot).size,
          }))
      : [];

    return {
      guildId,
      guildName: guild?.name || 'Discord Server',
      guildIcon: guild?.iconURL({ size: 128 }) || '',
      botReady: this.botReady,
      botName: this.botUser?.username || 'Jukebox',
      mode: session.mode,
      connected: Boolean(session.connection && session.voiceChannelId),
      voiceChannelId: session.voiceChannelId,
      voiceChannelName: session.voiceChannelName,
      voiceChannels,
      currentTrack: session.currentTrack,
      elapsedSec: this.getElapsedSeconds(session),
      isPaused: session.isPaused,
      volume: session.volume,
      loopMode: session.loopMode,
      queue: session.queue,
      history: session.history.slice(0, 15),
      auxDj: session.auxDj,
      auxWaitlist: session.auxWaitlist,
      lastError: session.lastError,
      serverTimeMs: Date.now(),
    };
  }

  broadcastState(guildId) {
    const state = this.getPublicState(guildId);
    this.emit('stateUpdate', guildId, state);
    this.scheduleDeckRefresh(guildId);
  }

  cleanupPipeline(session) {
    if (session.activePipeline) {
      try {
        session.activePipeline.cleanup();
      } catch {}
      session.activePipeline = null;
    }
    session.activeResource = null;
  }

  clearIdleTimer(session) {
    if (session.idleDisconnectTimer) {
      clearTimeout(session.idleDisconnectTimer);
      session.idleDisconnectTimer = null;
    }
  }

  scheduleIdleDisconnect(session, delayMs = 120000) {
    this.clearIdleTimer(session);
    session.idleDisconnectTimer = setTimeout(() => {
      if (session.mode === 'idle' && session.connection) {
        this.disconnectVoice(session.guildId);
      }
    }, delayMs);
  }

  async ensureVoiceConnection(guildId, preferredChannelId = null, userId = null) {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild) {
      throw new Error('Bot is not connected to this Discord server yet');
    }

    let channelId = preferredChannelId;
    if (!channelId && userId) {
      const voiceState = guild.voiceStates.cache.get(userId);
      if (voiceState?.channelId) {
        channelId = voiceState.channelId;
      }
    }

    const session = this.getOrCreateSession(guildId);

    if (!channelId && session.voiceChannelId) {
      channelId = session.voiceChannelId;
    }

    if (!channelId) {
      const populated = [...guild.channels.cache.values()].find(
        (ch) => ch.isVoiceBased() && ch.members.filter((m) => !m.user.bot).size > 0
      );
      if (populated) channelId = populated.id;
    }

    if (!channelId) {
      throw new Error('Join a Discord voice channel first so the bot knows where to play');
    }

    const channel = guild.channels.cache.get(channelId);
    if (!channel || !channel.isVoiceBased()) {
      throw new Error('Selected voice channel was not found');
    }

    if (
      session.connection &&
      session.voiceChannelId === channel.id &&
      session.connection.state.status !== VoiceConnectionStatus.Destroyed &&
      session.connection.state.status !== VoiceConnectionStatus.Disconnected
    ) {
      return session;
    }

    if (session.connection) {
      try {
        session.connection.destroy();
      } catch {}
      session.connection = null;
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
    });

    session.connection = connection;
    session.voiceChannelId = channel.id;
    session.voiceChannelName = channel.name;
    this.clearIdleTimer(session);

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (session.connection === connection) {
          this.disconnectVoice(guildId);
        }
      }
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15000);
    } catch (err) {
      try {
        connection.destroy();
      } catch {}
      session.connection = null;
      session.voiceChannelId = null;
      session.voiceChannelName = '';
      throw new Error('Could not connect to the Discord voice channel');
    }

    connection.subscribe(session.player);
    this.broadcastState(guildId);
    return session;
  }

  disconnectVoice(guildId) {
    const session = this.getOrCreateSession(guildId);
    session.playbackId += 1;
    this.clearIdleTimer(session);
    this.stopAuxStreamInternal(session);
    session.player.stop(true);
    this.cleanupPipeline(session);
    session.mode = 'idle';
    session.currentTrack = null;
    session.isPaused = false;
    session.startedAtMs = 0;
    session.pausedElapsedSec = 0;
    if (session.connection) {
      try {
        session.connection.destroy();
      } catch {}
      session.connection = null;
    }
    session.voiceChannelId = null;
    session.voiceChannelName = '';
    this.broadcastState(guildId);
  }

  async addTracks(guildId, inputOrTrack, requester, options = {}) {
    const session = this.getOrCreateSession(guildId);
    session.lastError = '';

    let resolved = [];
    if (typeof inputOrTrack === 'string') {
      resolved = await resolveInput(inputOrTrack);
    } else if (inputOrTrack && typeof inputOrTrack === 'object') {
      resolved = [inputOrTrack];
    }

    if (!resolved.length) {
      throw new Error('No playable tracks found for that search or link');
    }

    const added = resolved.map((t) => ({
      uid: crypto.randomUUID(),
      title: t.title || 'Unknown Title',
      artist: t.artist || 'Unknown Artist',
      duration: t.duration || 0,
      thumbnail: t.thumbnail || '',
      url: t.url || '',
      searchQuery: t.searchQuery || '',
      source: t.source || 'youtube',
      requestedBy: {
        id: requester?.id || 'guest',
        name: requester?.name || 'Guest',
        avatar: requester?.avatar || '',
      },
    }));

    if (options.playNext) {
      session.queue.unshift(...added);
    } else {
      session.queue.push(...added);
    }

    if (session.mode !== 'aux') {
      if (!session.connection) {
        try {
          await this.ensureVoiceConnection(guildId, options.voiceChannelId, requester?.id);
        } catch (err) {
          this.broadcastState(guildId);
          throw err;
        }
      }
      if (!session.currentTrack) {
        await this.playNext(guildId);
        return added;
      }
    }

    this.broadcastState(guildId);
    return added;
  }

  async playNext(guildId) {
    const session = this.getOrCreateSession(guildId);
    session.playbackId += 1;
    if (session.mode === 'aux') {
      this.stopAuxStreamInternal(session);
    }
    session.player.stop(true);
    this.cleanupPipeline(session);

    const nextTrack = session.queue.shift();
    if (!nextTrack) {
      session.mode = 'idle';
      session.currentTrack = null;
      session.isPaused = false;
      session.startedAtMs = 0;
      session.pausedElapsedSec = 0;
      this.scheduleIdleDisconnect(session);
      this.broadcastState(guildId);
      return;
    }

    const startAt = nextTrack.resumeAt || 0;
    delete nextTrack.resumeAt;
    await this.startTrack(session, nextTrack, startAt);
  }

  async startTrack(session, track, startSeconds = 0) {
    const myPlaybackId = ++session.playbackId;
    this.clearIdleTimer(session);
    session.player.stop(true);
    this.cleanupPipeline(session);
    session.mode = 'jukebox';
    session.currentTrack = track;
    session.isPaused = false;
    session.pausedElapsedSec = Math.max(0, startSeconds);
    session.startedAtMs = 0;
    session.lastError = '';
    this.broadcastState(session.guildId);

    try {
      await ensurePlayableUrl(track);
      if (session.playbackId !== myPlaybackId || session.mode !== 'jukebox') {
        return;
      }
      const pipeline = await createAudioPipeline(track, startSeconds);
      if (session.playbackId !== myPlaybackId || session.mode !== 'jukebox') {
        pipeline.cleanup();
        return;
      }

      session.activePipeline = pipeline;
      pipeline.onError((err) => {
        console.error(`[Pipeline:${session.guildId}]`, err.message);
      });

      const resource = createAudioResource(pipeline.stream, {
        inputType: StreamType.Raw,
        inlineVolume: true,
        metadata: { playbackId: myPlaybackId },
      });
      resource.volume?.setVolume(session.volume);
      session.activeResource = resource;
      session.startedAtMs = Date.now();
      session.player.play(resource);
      this.broadcastState(session.guildId);

      if (session.queue.length > 0 && !session.queue[0].url && session.queue[0].searchQuery) {
        ensurePlayableUrl(session.queue[0]).catch(() => {});
      }
    } catch (err) {
      if (session.playbackId !== myPlaybackId) {
        return;
      }
      console.error(`[StartTrack:${session.guildId}]`, err.message);
      session.lastError = err.message;
      this.cleanupPipeline(session);
      if (session.queue.length > 0) {
        await this.playNext(session.guildId);
      } else {
        session.mode = 'idle';
        session.currentTrack = null;
        this.broadcastState(session.guildId);
      }
    }
  }

  handleTrackFinished(session) {
    const finished = session.currentTrack;
    this.cleanupPipeline(session);

    if (finished) {
      if (session.loopMode === 'track') {
        this.startTrack(session, finished, 0);
        return;
      }
      session.history = [finished, ...session.history.filter((h) => h.uid !== finished.uid)].slice(0, 25);
      if (session.loopMode === 'queue') {
        session.queue.push({ ...finished, uid: crypto.randomUUID() });
      }
    }

    this.playNext(session.guildId);
  }

  togglePause(guildId) {
    const session = this.getOrCreateSession(guildId);
    if (session.mode !== 'jukebox' || !session.currentTrack) return;
    if (session.isPaused) {
      session.player.unpause();
      session.isPaused = false;
      session.startedAtMs = Date.now();
    } else {
      session.pausedElapsedSec = this.getElapsedSeconds(session);
      session.startedAtMs = 0;
      session.player.pause(true);
      session.isPaused = true;
    }
    this.broadcastState(guildId);
  }

  async seek(guildId, seconds) {
    const session = this.getOrCreateSession(guildId);
    if (session.mode !== 'jukebox' || !session.currentTrack) return;
    const maxSec = session.currentTrack.duration > 2 ? session.currentTrack.duration - 2 : seconds;
    const clamped = Math.max(0, Math.min(Math.floor(seconds), Math.floor(maxSec)));
    await this.startTrack(session, session.currentTrack, clamped);
  }

  async skip(guildId) {
    const session = this.getOrCreateSession(guildId);
    if (session.mode !== 'jukebox') return;
    const prev = session.currentTrack;
    if (prev) {
      session.history = [prev, ...session.history.filter((h) => h.uid !== prev.uid)].slice(0, 25);
    }
    await this.playNext(guildId);
  }

  async replayTrack(guildId, trackUid, requester) {
    const session = this.getOrCreateSession(guildId);
    const found = session.history.find((t) => t.uid === trackUid);
    if (!found) throw new Error('Track not found in history');
    return await this.addTracks(guildId, found, requester);
  }

  setVolume(guildId, value) {
    const session = this.getOrCreateSession(guildId);
    const clamped = Math.max(0, Math.min(1.5, Number(value)));
    if (!Number.isFinite(clamped)) return;
    session.volume = clamped;
    if (session.activeResource?.volume) {
      session.activeResource.volume.setVolume(clamped);
    }
    this.broadcastState(guildId);
  }

  cycleLoopMode(guildId) {
    const session = this.getOrCreateSession(guildId);
    const order = ['off', 'queue', 'track'];
    const nextIdx = (order.indexOf(session.loopMode) + 1) % order.length;
    session.loopMode = order[nextIdx];
    this.broadcastState(guildId);
  }

  shuffleQueue(guildId) {
    const session = this.getOrCreateSession(guildId);
    for (let i = session.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [session.queue[i], session.queue[j]] = [session.queue[j], session.queue[i]];
    }
    this.broadcastState(guildId);
  }

  reorderQueue(guildId, fromIndex, toIndex) {
    const session = this.getOrCreateSession(guildId);
    if (
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= session.queue.length ||
      toIndex >= session.queue.length ||
      fromIndex === toIndex
    ) {
      return;
    }
    const [item] = session.queue.splice(fromIndex, 1);
    session.queue.splice(toIndex, 0, item);
    this.broadcastState(guildId);
  }

  removeFromQueue(guildId, uid) {
    const session = this.getOrCreateSession(guildId);
    session.queue = session.queue.filter((t) => t.uid !== uid);
    this.broadcastState(guildId);
  }

  clearQueue(guildId) {
    const session = this.getOrCreateSession(guildId);
    session.queue = [];
    this.broadcastState(guildId);
  }

  async claimAux(guildId, user, options = {}) {
    const session = this.getOrCreateSession(guildId);
    if (session.auxDj && session.auxDj.id !== user.id) {
      if (!session.auxWaitlist.some((w) => w.id === user.id)) {
        session.auxWaitlist.push({
          id: user.id,
          name: user.name,
          avatar: user.avatar || '',
          joinedAtMs: Date.now(),
        });
      }
      this.broadcastState(guildId);
      return {
        status: 'waitlisted',
        position: session.auxWaitlist.findIndex((w) => w.id === user.id) + 1,
      };
    }

    await this.ensureVoiceConnection(guildId, options.voiceChannelId, user.id);

    const myPlaybackId = ++session.playbackId;
    this.clearIdleTimer(session);
    session.player.stop(true);
    this.cleanupPipeline(session);
    this.stopAuxStreamInternal(session, false);

    if (session.currentTrack) {
      const held = session.currentTrack;
      const elapsed = Math.floor(this.getElapsedSeconds(session));
      if (elapsed > 1 && (!held.duration || elapsed < held.duration - 2)) {
        held.resumeAt = elapsed;
      }
      session.queue.unshift(held);
      session.currentTrack = null;
    }

    const auxStream = new PassThrough({ objectMode: true, highWaterMark: 48 });
    const resource = createAudioResource(auxStream, {
      inputType: StreamType.Opus,
      inlineVolume: false,
      silencePaddingFrames: 5,
      metadata: { playbackId: myPlaybackId },
    });

    session.mode = 'aux';
    session.isPaused = false;
    session.auxStream = auxStream;
    session.auxPacketsReceived = 0;
    session.auxDj = {
      id: user.id,
      name: user.name,
      avatar: user.avatar || '',
      startedAtMs: Date.now(),
      label: options.label || 'Browser Tab',
    };
    session.auxWaitlist = session.auxWaitlist.filter((w) => w.id !== user.id);
    session.player.play(resource);

    this.broadcastState(guildId);
    return { status: 'active' };
  }

  pushAuxOpusFrame(guildId, userId, frameBuffer) {
    const session = this.sessions.get(guildId);
    if (!session || session.mode !== 'aux' || !session.auxDj || session.auxDj.id !== userId) {
      return false;
    }
    if (!session.auxStream || session.auxStream.destroyed) return false;
    session.auxPacketsReceived += 1;
    if (session.auxStream.writableLength > 24) {
      return true;
    }
    session.auxStream.write(frameBuffer);
    return true;
  }

  stopAuxStreamInternal(session, clearDj = true) {
    if (session.auxStream) {
      try {
        session.auxStream.end();
        session.auxStream.destroy();
      } catch {}
      session.auxStream = null;
    }
    if (clearDj) {
      session.auxDj = null;
    }
  }

  releaseAux(guildId, user, force = false) {
    const session = this.getOrCreateSession(guildId);
    if (!session.auxDj) return;
    if (!force && session.auxDj.id !== user.id && !user.isMod) {
      throw new Error('Only the current Aux DJ or a server mod can stop Live Aux');
    }

    const previousDjId = session.auxDj.id;
    session.playbackId += 1;
    this.stopAuxStreamInternal(session, true);
    session.player.stop(true);
    session.mode = 'idle';

    const nextUp = session.auxWaitlist.shift() || null;
    if (nextUp) {
      this.emit('auxPassed', guildId, { fromUserId: previousDjId, toUser: nextUp });
    } else if (session.queue.length > 0 && session.connection) {
      this.playNext(guildId);
      return;
    } else {
      this.scheduleIdleDisconnect(session);
    }

    this.broadcastState(guildId);
  }

  leaveAuxWaitlist(guildId, userId) {
    const session = this.getOrCreateSession(guildId);
    session.auxWaitlist = session.auxWaitlist.filter((w) => w.id !== userId);
    this.broadcastState(guildId);
  }

  async switchToJukebox(guildId, user) {
    const session = this.getOrCreateSession(guildId);
    if (session.mode === 'aux' && session.auxDj) {
      if (session.auxDj.id !== user.id && !user.isMod) {
        throw new Error(`Only ${session.auxDj.name} or a server mod can switch away from Live Aux`);
      }
      session.playbackId += 1;
      this.stopAuxStreamInternal(session, true);
      session.player.stop(true);
      session.mode = 'idle';
    }
    if (session.queue.length > 0) {
      if (!session.connection) {
        await this.ensureVoiceConnection(guildId, null, user.id);
      }
      await this.playNext(guildId);
      return;
    }
    this.broadcastState(guildId);
  }

  buildDeckPayload(guildId) {
    const state = this.getPublicState(guildId);
    const embed = new EmbedBuilder().setColor(state.mode === 'aux' ? 0x22c55e : 0x7c5cff);

    if (state.mode === 'aux' && state.auxDj) {
      embed
        .setAuthor({
          name: `LIVE AUX  •  ${state.voiceChannelName || 'Voice'}`,
          iconURL: state.auxDj.avatar || undefined,
        })
        .setTitle(`${state.auxDj.name} is streaming live`)
        .setDescription(
          `Source: **${state.auxDj.label}**` +
            (state.auxWaitlist.length > 0
              ? `\nNext in line: ${state.auxWaitlist.map((w) => `**${w.name}**`).join(', ')}`
              : '\nClick **Open Jukebox** to view or join the Live Aux line.')
        );
    } else if (state.mode === 'jukebox' && state.currentTrack) {
      const t = state.currentTrack;
      embed
        .setAuthor({
          name: `${state.isPaused ? 'PAUSED' : 'NOW PLAYING'}  •  ${state.voiceChannelName || 'Voice'}`,
          iconURL: t.requestedBy?.avatar || undefined,
        })
        .setTitle(t.title.slice(0, 250))
        .setDescription(
          `**${t.artist}**  •  \`${formatDuration(t.duration)}\`\nAdded by **${t.requestedBy?.name || 'Guest'}**` +
            (state.queue.length > 0
              ? `\n\n**Up Next (${state.queue.length}):**\n` +
                state.queue
                  .slice(0, 3)
                  .map((q, idx) => `${idx + 1}. ${q.title.slice(0, 60)}`)
                  .join('\n')
              : '')
        );
      if (t.thumbnail) {
        embed.setThumbnail(t.thumbnail);
      }
    } else {
      embed
        .setTitle('Jukebox Deck')
        .setDescription(
          'No commands needed. Click **Open Jukebox** to search songs, paste YouTube or Spotify playlists, or switch to **Live Aux** to stream directly from a browser tab.'
        );
    }

    embed.setFooter({
      text: state.connected
        ? `Connected to ${state.voiceChannelName} • Zero ads`
        : 'Join any voice channel and click Open Jukebox',
    });

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('jukebox_open')
        .setLabel('Open Jukebox')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId('jukebox_toggle')
        .setLabel(state.isPaused ? 'Resume' : 'Pause')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(state.mode !== 'jukebox'),
      new ButtonBuilder()
        .setCustomId('jukebox_skip')
        .setLabel('Skip')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(state.mode !== 'jukebox'),
      new ButtonBuilder()
        .setCustomId('jukebox_join')
        .setLabel(state.connected ? 'Move Here' : 'Join VC')
        .setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [row] };
  }

  scheduleDeckRefresh(guildId) {
    if (!this.decks[guildId]) return;
    if (this.deckUpdateTimers.has(guildId)) return;
    const timer = setTimeout(async () => {
      this.deckUpdateTimers.delete(guildId);
      await this.refreshDeckMessage(guildId);
    }, 900);
    this.deckUpdateTimers.set(guildId, timer);
  }

  async refreshDeckMessage(guildId) {
    const info = this.decks[guildId];
    if (!info || !this.botReady) return;
    try {
      const channel = await this.client.channels.fetch(info.channelId);
      if (!channel || !channel.isTextBased()) return;
      const msg = await channel.messages.fetch(info.messageId);
      if (!msg) return;
      await msg.edit(this.buildDeckPayload(guildId));
    } catch {}
  }

  getInteractionUser(interaction) {
    const member = interaction.member;
    const perms = interaction.memberPermissions;
    const isMod = Boolean(
      perms?.has(PermissionsBitField.Flags.ManageChannels) ||
        perms?.has(PermissionsBitField.Flags.MoveMembers) ||
        perms?.has(PermissionsBitField.Flags.Administrator)
    );
    return {
      id: interaction.user.id,
      name: member?.displayName || interaction.user.globalName || interaction.user.username,
      avatar: interaction.user.displayAvatarURL({ size: 128 }),
      guildId: interaction.guildId,
      isMod,
    };
  }

  buildUserLaunchUrl(interaction, tab = 'jukebox') {
    const token = this.signUserToken(this.getInteractionUser(interaction));
    const tabParam = tab === 'aux' ? '&tab=aux' : '';
    return `${this.publicUrl}/?t=${encodeURIComponent(token)}${tabParam}`;
  }

  buildSlashCommands() {
    return [
      new SlashCommandBuilder()
        .setName('jukebox')
        .setDescription('Post the permanent Jukebox & Live Aux card in this channel')
        .toJSON(),
      new SlashCommandBuilder()
        .setName('play')
        .setDescription('Search a song or paste a YouTube, Spotify, or SoundCloud link')
        .addStringOption((opt) =>
          opt
            .setName('query')
            .setDescription('Song name, artist, or URL/playlist')
            .setRequired(true)
        )
        .addBooleanOption((opt) =>
          opt
            .setName('play_next')
            .setDescription('Put this right at the front of the queue')
            .setRequired(false)
        )
        .toJSON(),
      new SlashCommandBuilder()
        .setName('skip')
        .setDescription('Skip the currently playing song')
        .toJSON(),
      new SlashCommandBuilder()
        .setName('pause')
        .setDescription('Pause or resume playback')
        .toJSON(),
      new SlashCommandBuilder()
        .setName('queue')
        .setDescription('View the current song and upcoming queue')
        .toJSON(),
      new SlashCommandBuilder()
        .setName('volume')
        .setDescription('Set the Jukebox playback volume (0 to 150)')
        .addIntegerOption((opt) =>
          opt
            .setName('percent')
            .setDescription('Volume percentage (0 - 150)')
            .setMinValue(0)
            .setMaxValue(150)
            .setRequired(true)
        )
        .toJSON(),
      new SlashCommandBuilder()
        .setName('stop')
        .setDescription('Stop playback, clear the queue, and leave voice')
        .toJSON(),
      new SlashCommandBuilder()
        .setName('aux')
        .setDescription('Get your private 1-click Live Aux link to stream a browser tab')
        .toJSON(),
    ];
  }

  async registerSlashCommands() {
    if (!this.client.user) return;
    const commands = this.buildSlashCommands();
    const rest = new REST({ version: '10' }).setToken(this.token);
    for (const guild of this.client.guilds.cache.values()) {
      try {
        await rest.put(Routes.applicationGuildCommands(this.client.user.id, guild.id), {
          body: commands,
        });
      } catch (err) {
        console.error(`Failed registering command in ${guild.name}:`, err.message);
      }
    }
  }

  scheduleDeleteReply(interaction, delayMs = 5000) {
    setTimeout(() => {
      interaction.deleteReply().catch(() => {});
    }, delayMs);
  }

  async deleteWebhookOriginal(appId, token) {
    if (!appId || !token) return;
    try {
      const rest = new REST({ version: '10' }).setToken(this.token);
      await rest.delete(Routes.webhookMessage(appId, token, '@original'));
    } catch {}
  }

  async cleanupStaleLinks(deleteAll = false) {
    const now = Date.now();
    const maxAgeMs = 1000 * 60 * 14.5;
    const toKeep = [];
    const toDelete = [];

    for (const entry of this.savedLinks) {
      const expired = now - (entry.createdAt || 0) >= maxAgeMs;
      const staleUrl = entry.url !== this.publicUrl;
      if (deleteAll || staleUrl) {
        if (!expired) toDelete.push(entry);
      } else if (!expired) {
        toKeep.push(entry);
      }
    }

    this.savedLinks = toKeep;
    saveActiveLinks(this.savedLinks);

    await Promise.allSettled(
      toDelete.map((entry) => this.deleteWebhookOriginal(entry.appId, entry.token))
    );
  }

  async sendPersonalLinkReply(interaction, tab = 'jukebox') {
    const key = `${interaction.guildId}:${interaction.user.id}`;
    const prev = this.lastLinkInteractions.get(key);
    if (prev) {
      prev.deleteReply().catch(() => {});
    }
    const prevSaved = this.savedLinks.filter((l) => l.key === key);
    if (prevSaved.length > 0) {
      this.savedLinks = this.savedLinks.filter((l) => l.key !== key);
      for (const old of prevSaved) {
        if (!prev || old.token !== prev.token) {
          this.deleteWebhookOriginal(old.appId, old.token);
        }
      }
    }
    const launchUrl = this.buildUserLaunchUrl(interaction, tab);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel(tab === 'aux' ? 'Open Live Aux Deck' : 'Launch Visual Jukebox')
        .setStyle(ButtonStyle.Link)
        .setURL(launchUrl)
    );
    await interaction.reply({
      content:
        tab === 'aux'
          ? 'Your personal Live Aux link (stays here until a newer link replaces it):'
          : 'Your personal Jukebox link (stays here until a newer link replaces it):',
      components: [row],
      flags: MessageFlags.Ephemeral,
    });
    this.lastLinkInteractions.set(key, interaction);
    this.savedLinks.push({
      key,
      appId: interaction.applicationId,
      token: interaction.token,
      url: this.publicUrl,
      createdAt: Date.now(),
    });
    saveActiveLinks(this.savedLinks);
  }

  bindDiscordEvents() {
    this.client.on(Events.ClientReady, async () => {
      this.botReady = true;
      this.botUser = this.client.user;
      console.log(`Discord bot online as ${this.client.user.tag}`);
      await this.registerSlashCommands();
      await this.cleanupStaleLinks(false);
      for (const guildId of Object.keys(this.decks)) {
        this.refreshDeckMessage(guildId);
      }
      this.emit('globalUpdate');
    });

    this.client.on(Events.GuildCreate, async () => {
      await this.registerSlashCommands();
      this.emit('globalUpdate');
    });

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      const guildId = oldState.guild.id;
      const session = this.sessions.get(guildId);
      if (!session || !session.voiceChannelId) return;

      if (
        session.mode === 'aux' &&
        session.auxDj &&
        oldState.id === session.auxDj.id &&
        newState.channelId !== session.voiceChannelId
      ) {
        this.releaseAux(guildId, session.auxDj, true);
        return;
      }

      const channel = oldState.guild.channels.cache.get(session.voiceChannelId);
      if (channel && channel.isVoiceBased()) {
        const humans = channel.members.filter((m) => !m.user.bot).size;
        if (humans === 0) {
          this.scheduleIdleDisconnect(session, 60000);
        } else {
          this.clearIdleTimer(session);
        }
      }
      this.broadcastState(guildId);
    });

    this.client.on(Events.InteractionCreate, async (interaction) => {
      try {
        if (interaction.isChatInputCommand()) {
          const guildId = interaction.guildId;
          if (!guildId) return;
          const user = this.getInteractionUser(interaction);

          if (interaction.commandName === 'jukebox') {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const sent = await interaction.channel.send(this.buildDeckPayload(guildId));
            this.decks[guildId] = {
              channelId: interaction.channelId,
              messageId: sent.id,
            };
            saveDecks(this.decks);
            try {
              await sent.pin();
            } catch {}
            await interaction.editReply({
              content: 'Jukebox Deck posted! Anyone can use the buttons right on that card or slash commands.',
            });
            this.scheduleDeleteReply(interaction, 6000);
            return;
          }

          if (interaction.commandName === 'play') {
            await interaction.deferReply();
            const query = interaction.options.getString('query', true);
            const playNext = Boolean(interaction.options.getBoolean('play_next'));
            try {
              const added = await this.addTracks(guildId, query, user, { playNext });
              if (added.length === 1) {
                const t = added[0];
                await interaction.editReply({
                  content: `Added **${t.title}** (\`${formatDuration(t.duration)}\`)${playNext ? ' to the front of the queue' : ''}.`,
                });
              } else {
                await interaction.editReply({
                  content: `Added **${added.length} tracks** to the queue starting with **${added[0].title}**.`,
                });
              }
            } catch (err) {
              await interaction.editReply({ content: err.message });
            }
            this.scheduleDeleteReply(interaction, 5000);
            return;
          }

          if (interaction.commandName === 'skip') {
            const session = this.getOrCreateSession(guildId);
            if (session.mode !== 'jukebox' || !session.currentTrack) {
              await interaction.reply({ content: 'Nothing is playing right now.', flags: MessageFlags.Ephemeral });
              this.scheduleDeleteReply(interaction, 5000);
              return;
            }
            const skippedTitle = session.currentTrack.title;
            await interaction.deferReply();
            await this.skip(guildId);
            await interaction.editReply({ content: `Skipped **${skippedTitle}**.` });
            this.scheduleDeleteReply(interaction, 5000);
            return;
          }

          if (interaction.commandName === 'pause') {
            const session = this.getOrCreateSession(guildId);
            if (session.mode !== 'jukebox' || !session.currentTrack) {
              await interaction.reply({ content: 'Nothing is playing right now.', flags: MessageFlags.Ephemeral });
              this.scheduleDeleteReply(interaction, 5000);
              return;
            }
            this.togglePause(guildId);
            await interaction.reply({
              content: session.isPaused
                ? `Paused **${session.currentTrack.title}**.`
                : `Resumed **${session.currentTrack.title}**.`,
            });
            this.scheduleDeleteReply(interaction, 5000);
            return;
          }

          if (interaction.commandName === 'queue') {
            const state = this.getPublicState(guildId);
            const embed = new EmbedBuilder().setColor(state.mode === 'aux' ? 0x22c55e : 0x7c5cff);
            if (state.mode === 'aux' && state.auxDj) {
              embed
                .setTitle(`Live Aux — ${state.auxDj.name}`)
                .setDescription(`Streaming **${state.auxDj.label}** in **${state.voiceChannelName || 'Voice'}**.`);
            } else if (state.currentTrack) {
              const lines = [
                `**Now Playing:** ${state.currentTrack.title} (\`${formatDuration(state.currentTrack.duration)}\`) — *${state.currentTrack.requestedBy?.name || 'Guest'}*`,
              ];
              if (state.queue.length > 0) {
                lines.push('', `**Up Next (${state.queue.length}):**`);
                state.queue.slice(0, 10).forEach((q, idx) => {
                  lines.push(`${idx + 1}. ${q.title.slice(0, 70)} (\`${formatDuration(q.duration)}\`)`);
                });
                if (state.queue.length > 10) {
                  lines.push(`...and ${state.queue.length - 10} more`);
                }
              } else {
                lines.push('', 'Queue is empty.');
              }
              embed.setTitle('Jukebox Queue').setDescription(lines.join('\n'));
            } else {
              embed.setTitle('Jukebox Queue').setDescription('Nothing is playing right now.');
            }
            await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
            this.scheduleDeleteReply(interaction, 20000);
            return;
          }

          if (interaction.commandName === 'volume') {
            const pct = interaction.options.getInteger('percent', true);
            this.setVolume(guildId, pct / 100);
            await interaction.reply({ content: `Volume set to **${pct}%**.` });
            this.scheduleDeleteReply(interaction, 5000);
            return;
          }

          if (interaction.commandName === 'stop') {
            const session = this.getOrCreateSession(guildId);
            if (session.mode === 'aux' && session.auxDj) {
              try {
                this.releaseAux(guildId, user, user.isMod);
                await interaction.reply({ content: 'Stopped Live Aux.' });
              } catch (err) {
                await interaction.reply({ content: err.message, flags: MessageFlags.Ephemeral });
              }
              this.scheduleDeleteReply(interaction, 5000);
              return;
            }
            this.clearQueue(guildId);
            this.disconnectVoice(guildId);
            await interaction.reply({ content: 'Stopped playback and left the voice channel.' });
            this.scheduleDeleteReply(interaction, 5000);
            return;
          }

          if (interaction.commandName === 'aux') {
            await this.sendPersonalLinkReply(interaction, 'aux');
            return;
          }
          return;
        }

        if (!interaction.isButton()) return;
        const guildId = interaction.guildId;
        if (!guildId) return;

        if (interaction.customId === 'jukebox_open' || interaction.customId === 'jukebox_aux') {
          const tab = interaction.customId === 'jukebox_aux' ? 'aux' : 'jukebox';
          await this.sendPersonalLinkReply(interaction, tab);
          return;
        }

        if (interaction.customId === 'jukebox_toggle') {
          this.togglePause(guildId);
          await interaction.deferUpdate();
          return;
        }

        if (interaction.customId === 'jukebox_skip') {
          await interaction.deferUpdate();
          await this.skip(guildId);
          return;
        }

        if (interaction.customId === 'jukebox_join') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          try {
            await this.ensureVoiceConnection(guildId, null, interaction.user.id);
            await interaction.editReply({ content: 'Joined your voice channel!' });
          } catch (err) {
            await interaction.editReply({ content: err.message });
          }
          this.scheduleDeleteReply(interaction, 6000);
        }
      } catch (err) {
        console.error('[InteractionError]', err.message);
      }
    });
  }

  async start() {
    if (!this.token) {
      throw new Error('DISCORD_TOKEN is missing');
    }
    await this.client.login(this.token);
  }
}
