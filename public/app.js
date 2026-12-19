const params = new URLSearchParams(window.location.search);
let authToken = params.get('t') || sessionStorage.getItem('jukebox_token') || '';
if (params.get('t')) {
  sessionStorage.setItem('jukebox_token', authToken);
}

let guestId = localStorage.getItem('jukebox_guest_id');
if (!guestId) {
  guestId = 'guest_' + Math.random().toString(36).slice(2, 10);
  localStorage.setItem('jukebox_guest_id', guestId);
}
let guestName = localStorage.getItem('jukebox_guest_name') || 'Guest';

const initialTab = params.get('tab') === 'aux' ? 'aux' : 'jukebox';

let currentUser = { id: guestId, name: guestName, avatar: '', isMod: false, verified: false };
let currentGuildId = '';
let currentState = null;
let stateSyncedAt = Date.now();
let ws = null;
let activeTab = initialTab;
let queueSubtab = 'queue';
let dragFromIndex = null;

let auxActiveLocal = false;
let auxMediaStream = null;
let auxAudioCtx = null;
let auxWorkletNode = null;
let auxGainNode = null;
let auxAnalyser = null;
let auxEncoder = null;
let auxRafId = null;
let auxSampleTimestamp = 0;

const el = {
  ambientBg: document.getElementById('ambientBg'),
  guildName: document.getElementById('guildName'),
  vcBadge: document.getElementById('vcBadge'),
  vcSelect: document.getElementById('vcSelect'),
  vcLeaveBtn: document.getElementById('vcLeaveBtn'),
  tabJukebox: document.getElementById('tabJukebox'),
  tabAux: document.getElementById('tabAux'),
  auxLiveDot: document.getElementById('auxLiveDot'),
  userAvatar: document.getElementById('userAvatar'),
  userInitial: document.getElementById('userInitial'),
  userName: document.getElementById('userName'),
  jukeboxView: document.getElementById('jukeboxView'),
  auxView: document.getElementById('auxView'),
  searchForm: document.getElementById('searchForm'),
  searchInput: document.getElementById('searchInput'),
  searchSubmit: document.getElementById('searchSubmit'),
  searchDropdown: document.getElementById('searchDropdown'),
  auxBanner: document.getElementById('auxBanner'),
  auxBannerText: document.getElementById('auxBannerText'),
  switchToJukeboxBtn: document.getElementById('switchToJukeboxBtn'),
  goAuxBannerBtn: document.getElementById('goAuxBannerBtn'),
  coverArt: document.getElementById('coverArt'),
  coverPlaceholder: document.getElementById('coverPlaceholder'),
  trackTitle: document.getElementById('trackTitle'),
  trackArtist: document.getElementById('trackArtist'),
  requesterRow: document.getElementById('requesterRow'),
  requesterAvatar: document.getElementById('requesterAvatar'),
  requesterName: document.getElementById('requesterName'),
  progressBar: document.getElementById('progressBar'),
  progressFill: document.getElementById('progressFill'),
  progressThumb: document.getElementById('progressThumb'),
  elapsedTime: document.getElementById('elapsedTime'),
  totalTime: document.getElementById('totalTime'),
  shuffleBtn: document.getElementById('shuffleBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  playIcon: document.getElementById('playIcon'),
  pauseIcon: document.getElementById('pauseIcon'),
  skipBtn: document.getElementById('skipBtn'),
  loopBtn: document.getElementById('loopBtn'),
  loopBadge: document.getElementById('loopBadge'),
  volumeSlider: document.getElementById('volumeSlider'),
  volumeLabel: document.getElementById('volumeLabel'),
  subQueueBtn: document.getElementById('subQueueBtn'),
  subHistoryBtn: document.getElementById('subHistoryBtn'),
  queueCount: document.getElementById('queueCount'),
  clearQueueBtn: document.getElementById('clearQueueBtn'),
  queueList: document.getElementById('queueList'),
  historyList: document.getElementById('historyList'),
  auxStatusPill: document.getElementById('auxStatusPill'),
  auxHeadline: document.getElementById('auxHeadline'),
  auxSubtext: document.getElementById('auxSubtext'),
  auxCanvas: document.getElementById('auxCanvas'),
  auxMeterLabel: document.getElementById('auxMeterLabel'),
  auxSuppressLocal: document.getElementById('auxSuppressLocal'),
  auxStartBtn: document.getElementById('auxStartBtn'),
  auxStopBtn: document.getElementById('auxStopBtn'),
  auxWaitlistBtn: document.getElementById('auxWaitlistBtn'),
  auxLeaveWaitBtn: document.getElementById('auxLeaveWaitBtn'),
  auxForceStopBtn: document.getElementById('auxForceStopBtn'),
  auxGainRow: document.getElementById('auxGainRow'),
  auxGainSlider: document.getElementById('auxGainSlider'),
  auxGainLabel: document.getElementById('auxGainLabel'),
  auxWaitlistCard: document.getElementById('auxWaitlistCard'),
  auxWaitlistItems: document.getElementById('auxWaitlistItems'),
  toastContainer: document.getElementById('toastContainer'),
};

function toast(msg, isError = false) {
  const div = document.createElement('div');
  div.className = `toast${isError ? ' error' : ''}`;
  div.textContent = msg;
  el.toastContainer.appendChild(div);
  setTimeout(() => div.remove(), 3600);
}

function formatTime(sec) {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '0:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function apiHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (authToken) headers['x-jukebox-token'] = authToken;
  if (currentGuildId) headers['x-guild-id'] = currentGuildId;
  headers['x-guest-id'] = guestId;
  headers['x-guest-name'] = guestName;
  return headers;
}

async function apiGet(url) {
  const res = await fetch(url, { headers: apiHeaders() });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function apiPost(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: apiHeaders(),
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function switchTab(tab, refresh = true) {
  activeTab = tab;
  el.tabJukebox.classList.toggle('active', tab === 'jukebox');
  el.tabAux.classList.toggle('active', tab === 'aux');
  el.jukeboxView.classList.toggle('hidden', tab !== 'jukebox');
  el.auxView.classList.toggle('hidden', tab !== 'aux');
  try {
    const nextUrl = new URL(window.location.href);
    if (tab === 'aux') {
      nextUrl.searchParams.set('tab', 'aux');
    } else {
      nextUrl.searchParams.delete('tab');
    }
    window.history.replaceState({}, '', nextUrl.toString());
  } catch {}
  if (refresh && currentGuildId) {
    apiGet('/api/state')
      .then((data) => {
        if (data.state) applyState(data.state);
      })
      .catch(() => {});
  }
}

function renderUser() {
  el.userName.textContent = currentUser.name;
  if (currentUser.avatar) {
    el.userAvatar.src = currentUser.avatar;
    el.userAvatar.classList.remove('hidden');
    el.userInitial.classList.add('hidden');
  } else {
    el.userAvatar.classList.add('hidden');
    el.userInitial.classList.remove('hidden');
    el.userInitial.textContent = (currentUser.name || 'G')[0].toUpperCase();
  }
}

function renderState() {
  const s = currentState;
  if (!s) return;

  el.guildName.textContent = s.guildName || 'Jukebox';
  el.vcBadge.textContent = s.connected ? `Connected • ${s.voiceChannelName}` : 'Not in voice';
  el.vcBadge.classList.toggle('connected', Boolean(s.connected));
  el.vcLeaveBtn.classList.toggle('hidden', !s.connected);

  const prevVal = el.vcSelect.value;
  el.vcSelect.innerHTML = `<option value="">${s.connected ? s.voiceChannelName : 'Join Voice Channel...'}</option>`;
  for (const ch of s.voiceChannels || []) {
    const opt = document.createElement('option');
    opt.value = ch.id;
    opt.textContent = `${ch.name}${ch.memberCount > 0 ? ` (${ch.memberCount})` : ''}`;
    if (ch.id === s.voiceChannelId) opt.selected = true;
    el.vcSelect.appendChild(opt);
  }
  if (!s.voiceChannelId && prevVal) {
    el.vcSelect.value = '';
  }

  const isAux = s.mode === 'aux' && Boolean(s.auxDj);
  el.auxLiveDot.classList.toggle('hidden', !isAux);
  el.auxBanner.classList.toggle('hidden', !isAux);
  if (isAux) {
    el.auxBannerText.textContent = `${s.auxDj.name} is live on Aux (${s.auxDj.label})`;
    const canSwitch = s.auxDj.id === currentUser.id || currentUser.isMod;
    el.switchToJukeboxBtn.classList.toggle('hidden', !canSwitch);
  } else {
    el.switchToJukeboxBtn.classList.add('hidden');
  }

  const track = s.mode === 'jukebox' ? s.currentTrack : null;
  if (track) {
    el.trackTitle.textContent = track.title;
    el.trackArtist.textContent = track.artist;
    if (track.thumbnail) {
      el.coverArt.src = track.thumbnail;
      el.coverArt.classList.remove('hidden');
      el.coverPlaceholder.classList.add('hidden');
      el.ambientBg.style.backgroundImage = `url("${track.thumbnail}")`;
      el.ambientBg.style.opacity = '0.32';
    } else {
      el.coverArt.classList.add('hidden');
      el.coverPlaceholder.classList.remove('hidden');
    }
    el.requesterRow.classList.remove('hidden');
    el.requesterName.textContent = `Added by ${track.requestedBy?.name || 'Guest'}`;
    if (track.requestedBy?.avatar) {
      el.requesterAvatar.src = track.requestedBy.avatar;
      el.requesterAvatar.classList.remove('hidden');
    } else {
      el.requesterAvatar.classList.add('hidden');
    }
    el.totalTime.textContent = track.duration > 0 ? formatTime(track.duration) : 'Live';
  } else {
    el.trackTitle.textContent = isAux ? `Live Aux • ${s.auxDj.name}` : 'Nothing playing';
    el.trackArtist.textContent = isAux
      ? `Streaming ${s.auxDj.label}`
      : 'Search above or paste a YouTube, Spotify, or SoundCloud link';
    el.coverArt.classList.add('hidden');
    el.coverPlaceholder.classList.remove('hidden');
    el.requesterRow.classList.add('hidden');
    el.ambientBg.style.backgroundImage = '';
    el.ambientBg.style.opacity = '0.18';
    el.totalTime.textContent = '0:00';
    el.elapsedTime.textContent = '0:00';
    el.progressFill.style.width = '0%';
    el.progressThumb.style.left = '0%';
  }

  const playing = Boolean(track && !s.isPaused);
  el.playIcon.classList.toggle('hidden', playing);
  el.pauseIcon.classList.toggle('hidden', !playing);

  el.loopBtn.classList.toggle('active', s.loopMode !== 'off');
  el.loopBadge.classList.toggle('hidden', s.loopMode !== 'track');

  const volPct = Math.round((s.volume ?? 0.85) * 100);
  if (document.activeElement !== el.volumeSlider) {
    el.volumeSlider.value = String(volPct);
  }
  el.volumeLabel.textContent = `${volPct}%`;

  el.queueCount.textContent = String((s.queue || []).length);
  el.clearQueueBtn.classList.toggle('hidden', !(s.queue && s.queue.length > 0 && queueSubtab === 'queue'));

  renderQueueList(s.queue || []);
  renderHistoryList(s.history || []);
  renderAuxView(s);
}

function renderQueueList(queue) {
  if (!queue.length) {
    el.queueList.innerHTML =
      '<div class="empty-state"><span>Queue is empty</span><span>Search a song or paste a playlist link above.</span></div>';
    return;
  }

  el.queueList.innerHTML = '';
  queue.forEach((item, index) => {
    const row = document.createElement('div');
    row.className = 'queue-item';
    row.draggable = true;
    row.dataset.index = String(index);

    const avatarHtml = item.requestedBy?.avatar
      ? `<img class="mini-avatar" src="${escapeHtml(item.requestedBy.avatar)}" alt="" />`
      : '';

    row.innerHTML = `
      <span class="drag-handle" title="Drag to reorder">⋮⋮</span>
      <img class="q-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="" />
      <div class="q-info">
        <div class="q-title">${escapeHtml(item.title)}</div>
        <div class="q-meta">${avatarHtml}<span>${escapeHtml(item.artist)} • ${escapeHtml(item.requestedBy?.name || 'Guest')}</span></div>
      </div>
      <span class="q-dur">${item.duration > 0 ? formatTime(item.duration) : ''}</span>
      <button class="q-remove" title="Remove">✕</button>
    `;

    row.querySelector('.q-remove').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/queue/remove', { uid: item.uid });
        applyState(res.state);
      } catch (err) {
        toast(err.message, true);
      }
    });

    row.addEventListener('dragstart', () => {
      dragFromIndex = index;
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      dragFromIndex = null;
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drag-over');
    });
    row.addEventListener('drop', async (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (dragFromIndex === null || dragFromIndex === index) return;
      try {
        const res = await apiPost('/api/queue/reorder', {
          fromIndex: dragFromIndex,
          toIndex: index,
        });
        applyState(res.state);
      } catch (err) {
        toast(err.message, true);
      }
    });

    el.queueList.appendChild(row);
  });
}

function renderHistoryList(history) {
  if (!history.length) {
    el.historyList.innerHTML = '<div class="empty-state"><span>No recently played tracks yet</span></div>';
    return;
  }

  el.historyList.innerHTML = '';
  for (const item of history) {
    const row = document.createElement('div');
    row.className = 'queue-item';
    row.innerHTML = `
      <img class="q-thumb" src="${escapeHtml(item.thumbnail || '')}" alt="" />
      <div class="q-info">
        <div class="q-title">${escapeHtml(item.title)}</div>
        <div class="q-meta"><span>${escapeHtml(item.artist)}</span></div>
      </div>
      <button class="mini-btn">Replay</button>
    `;
    row.querySelector('.mini-btn').addEventListener('click', async () => {
      try {
        const res = await apiPost('/api/replay', { uid: item.uid });
        applyState(res.state);
        toast(`Re-queued ${item.title}`);
      } catch (err) {
        toast(err.message, true);
      }
    });
    el.historyList.appendChild(row);
  }
}

function renderAuxView(s) {
  const isLive = s.mode === 'aux' && Boolean(s.auxDj);
  const amDj = isLive && s.auxDj.id === currentUser.id;
  const inWaitlistIdx = (s.auxWaitlist || []).findIndex((w) => w.id === currentUser.id);
  const inWaitlist = inWaitlistIdx >= 0;

  if (amDj) {
    el.auxStatusPill.textContent = 'You Are Live';
    el.auxStatusPill.classList.add('live');
    el.auxHeadline.textContent = `Streaming ${s.auxDj.label} to ${s.voiceChannelName || 'Voice'}`;
    el.auxSubtext.textContent =
      s.auxWaitlist.length > 0
        ? `${s.auxWaitlist[0].name} is waiting for the aux. Click Pass Aux whenever you're ready.`
        : 'Only audio from your chosen browser tab is being sent to Discord.';
    el.auxStartBtn.classList.add('hidden');
    el.auxStopBtn.classList.remove('hidden');
    el.auxStopBtn.textContent =
      s.auxWaitlist.length > 0 ? `Pass Aux to ${s.auxWaitlist[0].name}` : 'Stop Live Aux';
    el.auxWaitlistBtn.classList.add('hidden');
    el.auxLeaveWaitBtn.classList.add('hidden');
    el.auxForceStopBtn.classList.add('hidden');
    el.auxGainRow.classList.remove('hidden');
  } else if (isLive) {
    el.auxStatusPill.textContent = 'Live Aux Active';
    el.auxStatusPill.classList.add('live');
    el.auxHeadline.textContent = `${s.auxDj.name} holds the aux`;
    el.auxSubtext.textContent = inWaitlist
      ? `You're #${inWaitlistIdx + 1} in line. We'll notify you as soon as they pass the aux.`
      : `Currently streaming ${s.auxDj.label}. Hop in the waitlist so you're next without cutting them off.`;
    el.auxStartBtn.classList.add('hidden');
    el.auxStopBtn.classList.add('hidden');
    el.auxWaitlistBtn.classList.toggle('hidden', inWaitlist);
    el.auxLeaveWaitBtn.classList.toggle('hidden', !inWaitlist);
    el.auxForceStopBtn.classList.toggle('hidden', !currentUser.isMod);
    el.auxGainRow.classList.add('hidden');
  } else {
    el.auxStatusPill.textContent = 'Aux Open';
    el.auxStatusPill.classList.remove('live');
    el.auxHeadline.textContent = 'Stream directly from any browser tab';
    el.auxSubtext.textContent =
      'Pick a Chrome or Edge tab playing YouTube Music, Spotify Web, or SoundCloud. Only that tab’s audio streams into Discord—never your whole PC.';
    el.auxStartBtn.classList.remove('hidden');
    el.auxStopBtn.classList.add('hidden');
    el.auxWaitlistBtn.classList.add('hidden');
    el.auxLeaveWaitBtn.classList.add('hidden');
    el.auxForceStopBtn.classList.add('hidden');
    el.auxGainRow.classList.add('hidden');
  }

  const waitlist = s.auxWaitlist || [];
  el.auxWaitlistCard.classList.toggle('hidden', waitlist.length === 0);
  el.auxWaitlistItems.innerHTML = waitlist
    .map(
      (w, i) =>
        `<div class="waitlist-row"><strong>#${i + 1}</strong>${
          w.avatar ? `<img class="mini-avatar" src="${escapeHtml(w.avatar)}" alt="" />` : ''
        }<span>${escapeHtml(w.name)}</span></div>`
    )
    .join('');

  if (!amDj && auxActiveLocal) {
    stopLocalAuxCapture(false);
  }
}

function updateProgressLoop() {
  if (currentState && currentState.mode === 'jukebox' && currentState.currentTrack) {
    const dur = currentState.currentTrack.duration || 0;
    const base = currentState.elapsedSec || 0;
    const extra = currentState.isPaused ? 0 : (Date.now() - stateSyncedAt) / 1000;
    const nowSec = dur > 0 ? Math.min(dur, base + extra) : base + extra;
    el.elapsedTime.textContent = formatTime(nowSec);
    if (dur > 0) {
      const pct = Math.max(0, Math.min(100, (nowSec / dur) * 100));
      el.progressFill.style.width = `${pct}%`;
      el.progressThumb.style.left = `${pct}%`;
    }
  }
  requestAnimationFrame(updateProgressLoop);
}

function applyState(state) {
  if (!state) return;
  currentState = state;
  stateSyncedAt = Date.now();
  renderState();
}

function connectWs() {
  if (ws) {
    try {
      ws.close();
    } catch {}
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const qs = new URLSearchParams();
  if (authToken) qs.set('t', authToken);
  if (currentGuildId) qs.set('guildId', currentGuildId);
  qs.set('guestId', guestId);
  qs.set('guestName', guestName);

  ws = new WebSocket(`${proto}//${window.location.host}/ws?${qs.toString()}`);
  ws.binaryType = 'arraybuffer';

  ws.onmessage = (event) => {
    if (typeof event.data !== 'string') return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'state' && msg.state) {
        applyState(msg.state);
      } else if (msg.type === 'auxPassed' && msg.toUser?.id === currentUser.id) {
        toast("It's your turn on Aux! Click Pick Tab & Go Live.");
        switchTab('aux');
      }
    } catch {}
  };

  ws.onclose = () => {
    if (auxActiveLocal) {
      stopLocalAuxCapture(false);
    }
    setTimeout(connectWs, 2500);
  };
}

function isUrl(text) {
  return /^https?:\/\//i.test(text.trim());
}

async function handleSearchOrPaste(e) {
  e.preventDefault();
  const value = el.searchInput.value.trim();
  if (!value) return;

  if (isUrl(value)) {
    el.searchSubmit.textContent = 'Adding...';
    el.searchSubmit.disabled = true;
    try {
      const res = await apiPost('/api/queue/add', { input: value });
      applyState(res.state);
      el.searchInput.value = '';
      el.searchDropdown.classList.add('hidden');
      const count = res.added?.length || 1;
      toast(count > 1 ? `Added ${count} tracks to queue` : `Queued ${res.added[0].title}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      el.searchSubmit.textContent = 'Search';
      el.searchSubmit.disabled = false;
    }
    return;
  }

  el.searchSubmit.textContent = 'Searching...';
  el.searchSubmit.disabled = true;
  try {
    const data = await apiGet(`/api/search?q=${encodeURIComponent(value)}`);
    renderSearchResults(data.results || []);
  } catch (err) {
    toast(err.message, true);
  } finally {
    el.searchSubmit.textContent = 'Search';
    el.searchSubmit.disabled = false;
  }
}

function renderSearchResults(results) {
  if (!results.length) {
    el.searchDropdown.innerHTML = '<div class="empty-state" style="padding:24px;">No results found</div>';
    el.searchDropdown.classList.remove('hidden');
    return;
  }

  el.searchDropdown.innerHTML = '';
  for (const track of results) {
    const row = document.createElement('div');
    row.className = 'search-item';
    row.innerHTML = `
      <img class="search-thumb" src="${escapeHtml(track.thumbnail || '')}" alt="" />
      <div class="search-info">
        <div class="search-title">${escapeHtml(track.title)}</div>
        <div class="search-sub">${escapeHtml(track.artist)}${track.duration > 0 ? ` • ${formatTime(track.duration)}` : ''}</div>
      </div>
      <div class="search-actions">
        <button class="mini-btn" data-mode="next">Play Next</button>
        <button class="mini-btn primary" data-mode="end">+ Queue</button>
      </div>
    `;

    row.querySelector('[data-mode="end"]').addEventListener('click', () => queueSearchTrack(track, false));
    row.querySelector('[data-mode="next"]').addEventListener('click', () => queueSearchTrack(track, true));
    el.searchDropdown.appendChild(row);
  }

  el.searchDropdown.classList.remove('hidden');
}

async function queueSearchTrack(track, playNext) {
  try {
    const res = await apiPost('/api/queue/add', { track, playNext });
    applyState(res.state);
    el.searchDropdown.classList.add('hidden');
    el.searchInput.value = '';
    toast(playNext ? `Playing next: ${track.title}` : `Added ${track.title}`);
  } catch (err) {
    toast(err.message, true);
  }
}

const WORKLET_CODE = `
class AuxFrameProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frameSize = 960;
    this.left = new Float32Array(this.frameSize);
    this.right = new Float32Array(this.frameSize);
    this.offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const ch0 = input[0];
    const ch1 = input[1] || input[0];
    if (!ch0) return true;
    for (let i = 0; i < ch0.length; i++) {
      this.left[this.offset] = ch0[i];
      this.right[this.offset] = ch1[i];
      this.offset++;
      if (this.offset === this.frameSize) {
        const planar = new Float32Array(this.frameSize * 2);
        planar.set(this.left, 0);
        planar.set(this.right, this.frameSize);
        this.port.postMessage(planar, [planar.buffer]);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('aux-frame-processor', AuxFrameProcessor);
`;

function drawAuxMeter() {
  const canvas = el.auxCanvas;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const barCount = 40;
  const gap = 5;
  const barW = (w - gap * (barCount - 1)) / barCount;

  if (!auxActiveLocal || !auxAnalyser) {
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    for (let i = 0; i < barCount; i++) {
      const bh = 6;
      ctx.beginPath();
      ctx.roundRect(i * (barW + gap), (h - bh) / 2, barW, bh, 4);
      ctx.fill();
    }
    return;
  }

  const freq = new Uint8Array(auxAnalyser.frequencyBinCount);
  auxAnalyser.getByteFrequencyData(freq);
  const step = Math.max(1, Math.floor(freq.length / barCount));

  for (let i = 0; i < barCount; i++) {
    const val = freq[i * step] / 255;
    const bh = Math.max(8, val * (h - 10));
    const grad = ctx.createLinearGradient(0, h - bh, 0, h);
    grad.addColorStop(0, '#4ade80');
    grad.addColorStop(1, '#8b74ff');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(i * (barW + gap), (h - bh) / 2, barW, bh, 4);
    ctx.fill();
  }

  auxRafId = requestAnimationFrame(drawAuxMeter);
}

async function startLiveAux() {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    toast('Live Aux requires desktop Chrome or Edge over HTTPS (or localhost).', true);
    return;
  }
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    toast('Your browser does not support WebCodecs Opus encoding. Use Chrome or Edge.', true);
    return;
  }

  try {
    const suppressLocal = Boolean(el.auxSuppressLocal?.checked);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48000,
        suppressLocalAudioPlayback: suppressLocal,
      },
    });

    for (const vTrack of stream.getVideoTracks()) {
      vTrack.stop();
    }

    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) {
      toast("No audio captured — make sure 'Share tab audio' is checked!", true);
      return;
    }

    const label = audioTracks[0].label || 'Browser Tab';
    const claim = await apiPost('/api/aux/claim', { label });
    applyState(claim.state);

    if (claim.status !== 'active') {
      for (const t of audioTracks) t.stop();
      toast(`Added to Aux Waitlist (#${claim.position})`);
      return;
    }

    auxMediaStream = new MediaStream(audioTracks);
    audioTracks[0].addEventListener('ended', () => {
      stopLocalAuxCapture(true);
    });

    const audioCtx = new AudioContext({ sampleRate: 48000 });
    await audioCtx.resume();
    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }));
    await audioCtx.audioWorklet.addModule(blobUrl);
    URL.revokeObjectURL(blobUrl);

    const source = audioCtx.createMediaStreamSource(auxMediaStream);
    const gain = audioCtx.createGain();
    gain.gain.value = Number(el.auxGainSlider.value) / 100;
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    const worklet = new AudioWorkletNode(audioCtx, 'aux-frame-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 2,
      channelCountMode: 'explicit',
    });

    source.connect(gain);
    gain.connect(analyser);
    gain.connect(worklet);

    const encoder = new AudioEncoder({
      output: (chunk) => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const out = new Uint8Array(chunk.byteLength);
        chunk.copyTo(out);
        ws.send(out.buffer);
      },
      error: (err) => {
        console.error('Opus encoder error:', err);
      },
    });

    encoder.configure({
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: 2,
      bitrate: 128000,
      opus: {
        application: 'audio',
        frameDuration: 20000,
      },
    });

    auxSampleTimestamp = 0;
    worklet.port.onmessage = (event) => {
      if (!auxActiveLocal || encoder.state !== 'configured') return;
      const planar = event.data;
      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: 48000,
        numberOfFrames: 960,
        numberOfChannels: 2,
        timestamp: auxSampleTimestamp,
        data: planar,
      });
      auxSampleTimestamp += 20000;
      encoder.encode(audioData);
      audioData.close();
    };

    auxAudioCtx = audioCtx;
    auxGainNode = gain;
    auxAnalyser = analyser;
    auxWorkletNode = worklet;
    auxEncoder = encoder;
    auxActiveLocal = true;
    el.auxMeterLabel.textContent = `Streaming • ${label}`;
    drawAuxMeter();
    toast('Live Aux is now streaming to Discord!');
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      toast(err.message || 'Could not start Live Aux', true);
    }
  }
}

async function stopLocalAuxCapture(notifyServer = true) {
  auxActiveLocal = false;
  if (auxRafId) {
    cancelAnimationFrame(auxRafId);
    auxRafId = null;
  }
  if (auxWorkletNode) {
    try {
      auxWorkletNode.disconnect();
    } catch {}
    auxWorkletNode = null;
  }
  if (auxEncoder) {
    try {
      auxEncoder.close();
    } catch {}
    auxEncoder = null;
  }
  if (auxAudioCtx) {
    try {
      auxAudioCtx.close();
    } catch {}
    auxAudioCtx = null;
  }
  if (auxMediaStream) {
    for (const t of auxMediaStream.getTracks()) {
      try {
        t.stop();
      } catch {}
    }
    auxMediaStream = null;
  }
  auxAnalyser = null;
  auxGainNode = null;
  el.auxMeterLabel.textContent = 'Standby';
  drawAuxMeter();

  if (notifyServer) {
    try {
      const res = await apiPost('/api/aux/release', { force: false });
      applyState(res.state);
    } catch {}
  }
}

el.tabJukebox.addEventListener('click', () => switchTab('jukebox'));
el.tabAux.addEventListener('click', () => switchTab('aux'));
el.goAuxBannerBtn.addEventListener('click', () => switchTab('aux'));
el.switchToJukeboxBtn.addEventListener('click', async () => {
  if (auxActiveLocal) await stopLocalAuxCapture(false);
  try {
    const res = await apiPost('/api/controls', { action: 'switchToJukebox' });
    applyState(res.state);
    toast('Switched back to Jukebox');
  } catch (err) {
    toast(err.message, true);
  }
});

el.searchForm.addEventListener('submit', handleSearchOrPaste);
document.addEventListener('click', (e) => {
  if (!el.searchDropdown.contains(e.target) && !el.searchForm.contains(e.target)) {
    el.searchDropdown.classList.add('hidden');
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    el.searchDropdown.classList.add('hidden');
  }
});

el.vcSelect.addEventListener('change', async () => {
  const voiceChannelId = el.vcSelect.value;
  if (!voiceChannelId) return;
  try {
    const res = await apiPost('/api/controls', { action: 'join', voiceChannelId });
    applyState(res.state);
    toast(`Connected to ${res.state.voiceChannelName}`);
  } catch (err) {
    toast(err.message, true);
  }
});

el.vcLeaveBtn.addEventListener('click', async () => {
  if (auxActiveLocal) await stopLocalAuxCapture(false);
  try {
    const res = await apiPost('/api/controls', { action: 'leave' });
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});

el.playPauseBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/controls', { action: 'toggle' });
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});

el.skipBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/controls', { action: 'skip' });
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});

el.shuffleBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/controls', { action: 'shuffle' });
    applyState(res.state);
    toast('Queue shuffled');
  } catch (err) {
    toast(err.message, true);
  }
});

el.loopBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/controls', { action: 'loop' });
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});

el.progressBar.addEventListener('click', async (e) => {
  if (!currentState?.currentTrack?.duration) return;
  const rect = el.progressBar.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const targetSec = Math.floor(ratio * currentState.currentTrack.duration);
  try {
    const res = await apiPost('/api/controls', { action: 'seek', value: targetSec });
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});

let volumeDebounce = null;
el.volumeSlider.addEventListener('input', () => {
  const pct = Number(el.volumeSlider.value);
  el.volumeLabel.textContent = `${pct}%`;
  clearTimeout(volumeDebounce);
  volumeDebounce = setTimeout(async () => {
    try {
      await apiPost('/api/controls', { action: 'volume', value: pct / 100 });
    } catch {}
  }, 80);
});

el.subQueueBtn.addEventListener('click', () => {
  queueSubtab = 'queue';
  el.subQueueBtn.classList.add('active');
  el.subHistoryBtn.classList.remove('active');
  el.queueList.classList.remove('hidden');
  el.historyList.classList.add('hidden');
  renderState();
});

el.subHistoryBtn.addEventListener('click', () => {
  queueSubtab = 'history';
  el.subHistoryBtn.classList.add('active');
  el.subQueueBtn.classList.remove('active');
  el.queueList.classList.add('hidden');
  el.historyList.classList.remove('hidden');
  renderState();
});

el.clearQueueBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/queue/clear');
    applyState(res.state);
    toast('Queue cleared');
  } catch (err) {
    toast(err.message, true);
  }
});

el.auxStartBtn.addEventListener('click', startLiveAux);
el.auxStopBtn.addEventListener('click', () => stopLocalAuxCapture(true));
el.auxWaitlistBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/aux/claim', { label: 'Browser Tab' });
    applyState(res.state);
    toast('Joined the Aux Waitlist!');
  } catch (err) {
    toast(err.message, true);
  }
});
el.auxLeaveWaitBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/aux/leave-waitlist');
    applyState(res.state);
  } catch (err) {
    toast(err.message, true);
  }
});
el.auxForceStopBtn.addEventListener('click', async () => {
  try {
    const res = await apiPost('/api/aux/release', { force: true });
    applyState(res.state);
    toast('Aux cleared');
  } catch (err) {
    toast(err.message, true);
  }
});
el.auxGainSlider.addEventListener('input', () => {
  const pct = Number(el.auxGainSlider.value);
  el.auxGainLabel.textContent = `${pct}%`;
  if (auxGainNode) {
    auxGainNode.gain.value = pct / 100;
  }
});

async function bootstrap() {
  switchTab(initialTab, false);
  drawAuxMeter();
  try {
    const data = await apiGet('/api/bootstrap');
    currentUser = data.user;
    currentGuildId = data.guildId || '';
    renderUser();
    if (data.state) {
      applyState(data.state);
    }
    connectWs();
  } catch (err) {
    toast(err.message, true);
  }
  requestAnimationFrame(updateProgressLoop);
}

bootstrap();
