{
const $ = id => document.getElementById(id);
const PREFIX = 'beam-share-v2-';
const CHUNK = 64 * 1024;
const ACK_EVERY = 1024 * 1024;
const READ = 1024 * 1024;        // read files 1 MB at a time
const HIGH = 8 * 1024 * 1024;    // keep up to 8 MB in flight
const PROTO = 3;
const BIG = 200 * 1024 * 1024; // above this, write to disk where the browser allows
// native Android app (Capacitor) or plain browser
const CAP = window.Capacitor;
const native = !!(CAP && CAP.isNativePlatform && CAP.isNativePlatform());
// The app has no bundler, so call native plugins through the bridge directly.
const plugin = name => typeof CAP.registerPlugin === 'function' ? CAP.registerPlugin(name) : new Proxy({}, {
  get: (_, m) => m === 'addListener'
    ? (ev, cb) => Promise.resolve(CAP.addListener(name, ev, cb))
    : (opts) => { try { return Promise.resolve(CAP.nativePromise(name, m, opts || {})); } catch (e) { return Promise.reject(e); } }
});
const NB = native ? plugin('Beam') : null;
const LN = native ? plugin('LocalNotifications') : null;
const EMOJI = ['🐶','🐱','🦊','🐼','🐸','🐵','🦁','🐯','🐨','🐷','🐙','🦋','🐢','🐬','🦉','🐝','🍎','🍋','🍉','🍇','🍓','🍒','🥝','🍍','🥕','🌽','🍄','🌵','🌻','🌙','⭐','🔥','⚡','❄️','🌈','☂️','🎈','🎁','🎸','🎲','🚀','✈️','🚲','⛵','🏠','🔑','💡','📚','✏️','📷','⏰','🧲','🧩','🎯','🏀','⚽','🎾','🍩','🍕','🍔','🧁','☕','🥨','🦄'];

// ---------- storage ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('beam.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('beam.' + k, JSON.stringify(v)); } catch {} }
};
let deviceId = store.get('id');
if (!deviceId) { deviceId = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => (b % 36).toString(36)).join(''); store.set('id', deviceId); }
const guessName = () => { const u = navigator.userAgent; if (window.Capacitor) return 'Android phone'; return /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android phone' : /Mac/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows PC' : 'Computer'; };
let myName = store.get('name', guessName());
let known = store.get('known', []); // [{id,name,auto}]
const SERVER = String(store.get('server', '') || window.BEAM_SERVER || '').trim().replace(/\/+$/, '');
const apiUrl = p => SERVER ? SERVER + '/' + p : p;
const linkBase = () => native ? (SERVER ? SERVER + '/' : null) : location.origin + location.pathname;

// ---------- helpers ----------
const AVC = ['#ff4f00', '#7c5cff', '#00a3a3', '#e0458b', '#2f7df6', '#16a34a', '#d97706', '#0ea5e9'];
const avColor = id => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return AVC[h % AVC.length]; };
const initial = n => (String(n || '?').trim()[0] || '?').toUpperCase();
const avatar = (id, name) => '<span class="av" style="background:' + avColor(id) + '">' + esc(initial(name)) + '</span>';
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const size = b => b < 1e3 ? b + ' B' : b < 1e6 ? (b / 1e3).toFixed(0) + ' KB' : b < 1e9 ? (b / 1e6).toFixed(1) + ' MB' : (b / 1e9).toFixed(2) + ' GB';
const dur = s => !isFinite(s) ? '' : s < 60 ? Math.ceil(s) + 's' : Math.floor(s / 60) + 'm ' + Math.ceil(s % 60) + 's';
const rid = () => Math.random().toString(36).slice(2, 10);
const show = id => { for (const s of ['start', 'wait', 'room']) $(s).classList.toggle('hide', s !== id); if (id === 'start') pollNearby(); };
const linkify = s => esc(s).replace(/https?:\/\/[^\s<]+/g, u => '<a href="' + u + '" target="_blank" rel="noopener">' + u + '</a>');
const ext = n => (n.split('.').pop() || 'file').slice(0, 4).toUpperCase();

function modal(html, buttons) {
  return new Promise(res => {
    $('modalBody').innerHTML = html;
    $('modalActs').innerHTML = '';
    buttons.forEach(([label, val, cls]) => {
      const b = document.createElement('button'); b.textContent = label; if (cls) b.className = cls;
      b.onclick = () => { $('modal').classList.add('hide'); res(val); };
      $('modalActs').appendChild(b);
    });
    $('modal').classList.remove('hide');
  });
}

// sound + haptics
let audio;
document.addEventListener('click', () => { if (!audio) try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch {} }, { once: true });
function ding() {
  try { navigator.vibrate && navigator.vibrate(60); } catch {}
  if (!audio) return;
  try {
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = 880; o.connect(g); g.connect(audio.destination);
    g.gain.setValueAtTime(0.15, audio.currentTime); g.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
    o.start(); o.stop(audio.currentTime + 0.25);
  } catch {}
}

// keep the screen awake while transferring
let wake = null, active = 0;
async function busy(d) {
  active = Math.max(0, active + d);
  try {
    if (active && !wake && 'wakeLock' in navigator) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); }
    else if (!active && wake) { await wake.release(); wake = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && active) { active--; busy(1); } });

// ---------- network setup ----------
let serverMode = false, peerOpts = { debug: 1 };
let mainPeer, codePeer, conn = null, remote = null, joining = null;

async function detectServer() {
  try {
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 3000);
    if (native && !SERVER) throw 0;
    const r = await fetch(apiUrl('api/config'), { signal: ctl.signal, cache: 'no-store' });
    const j = await r.json();
    if (j.server) {
      serverMode = true;
      const u = new URL(j.path, SERVER ? SERVER + '/' : location.href);
      const secure = u.protocol === 'https:';
      peerOpts = { debug: 1, host: u.hostname, port: u.port ? +u.port : (secure ? 443 : 80), path: u.pathname, secure };
    }
  } catch {}
  $('netMode').textContent = serverMode ? 'Connected to your Beam server · nearby devices on' : (SERVER ? 'Could not reach that server — using the free public server' : 'Using the free public PeerJS server');
}

function startMain(tries = 0) {
  if (typeof Peer === 'undefined') { __diag('PeerJS library did not load'); return; }
  try { const sp = Peer.util && Peer.util.supports; if (sp && !sp.data) __diag('This browser reports no WebRTC data support'); } catch {}
  clearTimeout(startMain.t);
  startMain.t = setTimeout(() => { if (!mainPeer || !mainPeer.open) __diag('Still not connected to the matchmaking server after 15s (' + (peerOpts.host || '0.peerjs.com') + ')'); }, 15000);
  mainPeer = new Peer(PREFIX + 'd-' + deviceId, peerOpts);
  mainPeer.on('open', () => { $('startStatus').textContent = ''; online(true); joinFromHash(); });
  mainPeer.on('connection', c => incoming(c, false));
  mainPeer.on('disconnected', () => { online(false); setTimeout(() => { try { mainPeer.disconnected && !mainPeer.destroyed && mainPeer.reconnect(); } catch {} }, 1500); });
  mainPeer.on('error', e => {
    __diag('Server/peer error: ' + e.type + (e.message ? ' — ' + e.message : ''));
    if (e.type === 'unavailable-id' && tries < 6) { mainPeer.destroy(); $('startStatus').textContent = 'Starting…'; setTimeout(() => startMain(tries + 1), 2500); return; }
    if (e.type === 'peer-unavailable') { if (conn && !conn.open) { const c = conn; conn = null; try { c.close(); } catch {} } $('startStatus').textContent = joining === 'room' ? 'No room with that code. Check the number.' : 'That device is offline. Open Beam on it and try again.'; joining = null; show('start'); return; }
    if (e.type === 'unavailable-id') { $('startStatus').textContent = 'Beam is already open in another tab on this device.'; return; }
    online(false); $('startStatus').textContent = 'Connection problem (' + e.type + '). Check your internet.';
  });
}

function joinFromHash() {
  const h = location.hash.slice(1);
  if (!/^\d{6}$/.test(h) || conn) return;
  $('codeIn').value = h; history.replaceState(null, '', location.pathname + location.search); join(h);
}
window.addEventListener('hashchange', () => { if (mainPeer && mainPeer.open) joinFromHash(); });

function online(on) {
  $('meDot').classList.toggle('off', !on);
  const base = serverMode ? 'your Beam server' : 'the free public server';
  $('netMode').textContent = (on ? '● Online via ' : '○ Not connected to ') + base;
  $('netMode').style.color = on ? 'var(--ok)' : 'var(--bad)';
}

function join(code) {
  if (!/^\d{6}$/.test(code)) { $('startStatus').textContent = 'Enter the 6-digit code'; return; }
  if (!mainPeer || !mainPeer.open) { $('startStatus').textContent = 'Not connected to the server yet — see the red details under This device'; __diag('Join pressed but server connection is not open'); return; }
  $('startStatus').textContent = 'Connecting…'; joining = 'room';
  watch(attach(mainPeer.connect(PREFIX + 'r-' + code, { reliable: true, serialization: 'raw', metadata: { id: deviceId, name: myName } })));
}

// Give up after 25s with a clear reason instead of spinning forever.
function watch(c) {
  if (!c) return;
  const t0 = Date.now();
  const tick = setInterval(() => {
    if (conn !== c || c.open) { clearInterval(tick); return; }
    const ice = c.peerConnection ? c.peerConnection.iceConnectionState : 'waiting';
    const secs = Math.round((Date.now() - t0) / 1000);
    if (secs < 25) { $('startStatus').textContent = (ice === 'waiting' ? 'Finding the other phone…' : 'Found it — opening a direct link (' + ice + ')…') + ' ' + secs + 's'; return; }
    clearInterval(tick); conn = null; joining = null; try { c.close(); } catch {}
    $('startStatus').textContent = ice === 'waiting'
      ? 'The other phone did not answer. Check the code, and keep Beam open on its screen.'
      : 'Found the other phone but could not link up (' + ice + '). Put both phones on the same Wi-Fi and try again.';
  }, 1000);
}

function connectTo(id) {
  if (!mainPeer || !mainPeer.open) { $('startStatus').textContent = 'Still starting, try again in a second'; return; }
  $('startStatus').textContent = 'Connecting…'; joining = 'device';
  watch(attach(mainPeer.connect(PREFIX + 'd-' + id, { reliable: true, serialization: 'raw', metadata: { id: deviceId, name: myName } })));
}

function createRoom(tries = 0) {
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  $('startStatus').textContent = 'Creating room…';
  codePeer = new Peer(PREFIX + 'r-' + code, peerOpts);
  codePeer.on('open', () => {
    $('codeOut').innerHTML = code.split('').map((d, i) => '<span style="animation-delay:' + (i * 0.07) + 's">' + d + '</span>').join('');
    const base = linkBase();
    $('qr').classList.toggle('hide', !base); $('copyLink').classList.toggle('hide', !base);
    if (base) { try { const q = qrcode(0, 'M'); q.addData(base + '#' + code); q.make(); $('qr').innerHTML = q.createSvgTag({ scalable: true, margin: 2 }); } catch { $('qr').classList.add('hide'); } }
    $('startStatus').textContent = ''; show('wait');
  });
  codePeer.on('connection', c => incoming(c, true));
  codePeer.on('error', e => {
    __diag('Room error: ' + e.type + (e.message ? ' — ' + e.message : ''));
    if (e.type === 'unavailable-id' && tries < 5) { codePeer.destroy(); createRoom(tries + 1); }
    else $('startStatus').textContent = 'Could not create a room (' + e.type + ')';
  });
}
function closeRoom() { if (codePeer) { try { codePeer.destroy(); } catch {} codePeer = null; } }

async function incoming(c, invited) {
  if (conn) { c.on('open', () => { tx(c, { t: 'busy' }); setTimeout(() => c.close(), 500); }); return; }
  const m = c.metadata || {};
  const isKnown = known.some(k => k.id === m.id);
  if (!invited && !isKnown) {
    const ok = await modal('<h2>' + esc(m.name || 'A device') + ' wants to connect</h2><div class="meta">Only accept devices you recognise.</div>', [['Allow', true], ['Decline', false, 'alt']]);
    if (!ok || conn) { c.close(); return; }
  }
  attach(c);
}

function attach(c) {
  conn = c;
  if (!$('wait').classList.contains('hide')) $('waitStatus').textContent = 'Phone found — connecting…';
  c.on('open', () => {
    if (conn !== c) return;
    joining = null; if (codePeer) { try { codePeer.disconnect(); } catch {} } // free the code, keep this connection
    tx(c, { t: 'hello', v: PROTO, id: deviceId, name: myName });
    linkType(c);
    $('dot').classList.remove('off'); $('peerLabel').textContent = 'Connected'; $('beamLink').classList.remove('off');
    $('avMe').textContent = initial(myName); $('avMe').style.background = avColor(deviceId); $('avThem').textContent = '?'; $('avThem').style.background = 'var(--mut)'; $('leave').textContent = 'Leave';
    show('room'); securityCode(c);
    keepAlive(true, 'Connected');
    flushPending();
  });
  c.on('data', d => { if (conn === c) onRaw(d); });
  const lost = () => {
    if (conn !== c) return;
    conn = null; keepAlive(false);
    if ($('room').classList.contains('hide')) { if (joining) $('startStatus').textContent = 'Could not connect.'; joining = null; return; }
    $('dot').classList.add('off'); $('beamLink').classList.add('off'); $('peerLabel').textContent = (remote ? remote.name : 'The other device') + ' disconnected'; $('leave').textContent = 'Back';
    for (const o of Object.values(out)) if (o.state === 'sending' || o.state === 'waiting') failOut(o);
    for (const f of Object.values(inc)) if (!f.finished) failIn(f, 'Connection lost');
  };
  c.on('close', lost); c.on('error', lost);
  return c;
}

// Shows whether the phones talk directly or through a relay server (slower).
function linkType(c) {
  const el = $('linkType'); el.textContent = '';
  let tries = 0;
  const check = async () => {
    if (conn !== c || !c.peerConnection) return;
    try {
      const st = await c.peerConnection.getStats(); let pair = null; const cand = {};
      st.forEach(x => { if (x.type === 'local-candidate' || x.type === 'remote-candidate') cand[x.id] = x; });
      st.forEach(x => { if (x.type === 'transport' && x.selectedCandidatePairId) pair = st.get(x.selectedCandidatePairId); });
      if (!pair) st.forEach(x => { if (x.type === 'candidate-pair' && x.nominated && x.state === 'succeeded') pair = x; });
      if (pair) {
        const l = cand[pair.localCandidateId] || {}, r = cand[pair.remoteCandidateId] || {};
        const relay = l.candidateType === 'relay' || r.candidateType === 'relay';
        const local = l.candidateType === 'host' && r.candidateType === 'host';
        el.textContent = relay ? 'Relayed through a server — slower. Use the same Wi-Fi for full speed.' : local ? 'Direct link on the same network — fastest' : 'Direct link over the internet';
        el.style.color = relay ? 'var(--bad)' : 'var(--ok)';
        return;
      }
    } catch {}
    if (++tries < 10) setTimeout(check, 1000);
  };
  setTimeout(check, 800);
}

async function securityCode(c) {
  $('emoji').textContent = '…';
  try {
    const pc = c.peerConnection;
    const fp = s => ((s || '').match(/a=fingerprint:\S+ (\S+)/) || [])[1] || '';
    const a = [fp(pc.localDescription && pc.localDescription.sdp), fp(pc.remoteDescription && pc.remoteDescription.sdp)].sort().join('|');
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(a)));
    $('emoji').textContent = [0, 1, 2, 3].map(i => EMOJI[h[i] % 64]).join('');
  } catch { $('emoji').textContent = '—'; }
}

function remember(r) {
  const k = known.find(x => x.id === r.id);
  if (k) k.name = r.name; else known.unshift({ id: r.id, name: r.name, auto: false });
  store.set('known', known); renderKnown();
}

// ---------- protocol ----------
const out = {}, inc = {};
let sendQueue = [], pumping = false;
const received = [];

const tx = (c, o) => c.send(JSON.stringify(o));
let oldPeerWarned = false;
function onRaw(d) {
  if (typeof d === 'string') { let o; try { o = JSON.parse(d); } catch { return; } onData(o); return; }
  if (d instanceof ArrayBuffer) { onBin(new Uint8Array(d)); return; }
  if (ArrayBuffer.isView(d)) { onBin(new Uint8Array(d.buffer, d.byteOffset, d.byteLength)); return; }
  if (d && typeof d === 'object' && !oldPeerWarned) { oldPeerWarned = true; $('peerLabel').textContent = 'The other device has an older Beam — update it to the latest version'; }
}
function onBin(u) {
  if (u.byteLength < 4) return;
  const n = new DataView(u.buffer, u.byteOffset, 4).getUint32(0);
  const fid = byN[n]; if (fid) onChunk(fid, u.subarray(4));
}
const byN = {}; let nextN = 1;

function onData(d) {
  if (!d || typeof d !== 'object') return;
  switch (d.t) {
    case 'hello': remote = { id: String(d.id).slice(0, 20), name: String(d.name || 'Device').slice(0, 40) }; $('peerLabel').textContent = 'Connected to ' + remote.name;
      $('avThem').textContent = initial(remote.name); $('avThem').style.background = avColor(remote.id); remember(remote); keepAlive(true, 'Connected to ' + remote.name); break;
    case 'busy': $('startStatus').textContent = 'That device is busy with another connection.'; break;
    case 'offer': onOffer(d); break;
    case 'answer': for (const fid of d.fids || []) { const o = out[fid]; if (!o) continue; if (d.ok) { o.state = 'queued'; o.meta.textContent = 'Starting…'; sendQueue.push(fid); } else { o.state = 'declined'; o.meta.textContent = 'Declined'; o.bar.classList.add('fail'); } } pump(); break;
    case 'c': onChunk(d); break;
    case 'end': onEnd(d); break;
    case 'ack': onAck(d); break;
    case 'cancel': if (out[d.fid]) cancelOut(out[d.fid], false); if (inc[d.fid]) failIn(inc[d.fid], 'Cancelled by sender'); break;
    case 'text': addText('recv', String(d.s || '')); ding(); notify((remote ? remote.name : 'Beam') + ' sent a message', String(d.s || '').slice(0, 120)); break;
  }
}

function addRow(list, name, bytes, type, file) {
  const box = $(list); const e = box.querySelector('.empty'); if (e) e.remove();
  const row = document.createElement('div'); row.className = 'item';
  row.innerHTML = '<div class="thumb">' + esc(ext(name)) + '</div><div class="nm">' + esc(name) + '<div class="meta"></div><div class="bar"><i></i></div></div><div class="acts"></div>';
  if (file && (type || '').startsWith('image/')) setThumb(row, file);
  box.prepend(row);
  return { row, meta: row.querySelector('.meta'), bar: row.querySelector('.bar'), fill: row.querySelector('.bar i'), acts: row.querySelector('.acts'), size: bytes };
}
function setThumb(row, blob) { const img = document.createElement('img'); img.className = 'thumb'; img.alt = ''; img.src = URL.createObjectURL(blob); const ph = row.querySelector('.thumb'); img.onerror = () => img.replaceWith(ph); ph.replaceWith(img); }
function btn(acts, label, fn, alt) { const b = document.createElement('button'); b.className = 'sm' + (alt ? ' alt' : ''); b.textContent = label; b.onclick = fn; acts.appendChild(b); return b; }

// sending
function offerFiles(files) {
  files = Array.from(files).filter(f => f && f.size >= 0);
  if (!files.length) return;
  if (!conn || !conn.open) { pending.files.push(...files); showPending(); return; }
  const fids = [], list = [];
  for (const file of files) {
    const fid = rid();
    const ui = addRow('sent', file.name, file.size, file.type, file);
    const o = out[fid] = { fid, file, state: 'waiting', ...ui };
    o.meta.textContent = size(file.size) + ' · waiting for the other device to accept';
    btn(o.acts, 'Cancel', () => cancelOut(o, true), true);
    o.n = nextN++;
    fids.push(fid); list.push({ fid, n: o.n, name: file.name, size: file.size, type: file.type });
  }
  tx(conn, { t: 'offer', files: list });
}

function cancelOut(o, tell) {
  if (['done', 'cancelled', 'declined'].includes(o.state)) return;
  if (o.state === 'sending') busy(-1);
  o.state = 'cancelled'; o.meta.textContent = 'Cancelled'; o.bar.classList.add('fail'); o.acts.innerHTML = '';
  if (tell && conn) tx(conn, { t: 'cancel', fid: o.fid });
}
function failOut(o) {
  if (o.state === 'sending') busy(-1);
  o.state = 'failed'; o.meta.textContent = 'Not delivered'; o.bar.classList.add('fail'); o.acts.innerHTML = '';
  btn(o.acts, 'Retry', () => { if (!conn) { $('peerLabel').textContent = 'Reconnect first, then retry'; return; } o.row.remove(); delete out[o.fid]; offerFiles([o.file]); });
}

async function pump() {
  if (pumping) return; pumping = true;
  while (sendQueue.length && conn) {
    const o = out[sendQueue.shift()];
    if (!o || o.state !== 'queued') continue;
    o.state = 'sending'; o.t0 = performance.now(); o.delivered = 0; busy(1);
    o.acts.innerHTML = ''; btn(o.acts, 'Cancel', () => cancelOut(o, true), true);
    const c = conn, dc = c.dataChannel;
    if (dc) dc.bufferedAmountLowThreshold = HIGH / 4;
    const room = () => new Promise(r => { if (!dc || dc.bufferedAmount < HIGH) return r(); const done = () => { dc.removeEventListener('bufferedamountlow', done); r(); }; dc.addEventListener('bufferedamountlow', done); setTimeout(done, 250); });
    const body = CHUNK - 4;
    outer: for (let off = 0; off < o.file.size; off += READ) {
      if (o.state !== 'sending' || conn !== c) break;
      const big = new Uint8Array(await o.file.slice(off, off + READ).arrayBuffer());
      for (let i = 0; i < big.length; i += body) {
        while (dc && dc.bufferedAmount >= HIGH) { await room(); if (o.state !== 'sending' || conn !== c) break outer; }
        const part = big.subarray(i, i + body);
        const pkt = new Uint8Array(part.length + 4);
        new DataView(pkt.buffer).setUint32(0, o.n); pkt.set(part, 4);
        c.send(pkt.buffer);
      }
    }
    if (o.state === 'sending' && conn === c) tx(c, { t: 'end', fid: o.fid });
  }
  pumping = false;
}

function onAck(d) {
  const o = out[d.fid]; if (!o || o.state !== 'sending') return;
  o.delivered = d.got;
  const pct = o.size ? 100 * d.got / o.size : 100;
  o.fill.style.width = pct + '%';
  const secs = (performance.now() - o.t0) / 1000, rate = d.got / Math.max(secs, 0.001);
  if (d.done) { o.state = 'done'; busy(-1); o.bar.classList.add('done'); o.meta.textContent = size(o.size) + ' · delivered ✓'; o.acts.innerHTML = ''; }
  else o.meta.textContent = size(d.got) + ' of ' + size(o.size) + ' · ' + size(rate) + '/s · ' + dur((o.size - d.got) / rate) + ' left';
}

// receiving
async function onOffer(d) {
  const files = (d.files || []).slice(0, 500).map(f => ({ fid: String(f.fid), n: f.n >>> 0, name: String(f.name || 'file').replace(/[\\/]/g, '_').slice(0, 200), size: Math.max(0, +f.size || 0), type: String(f.type || '') }));
  const total = files.reduce((a, f) => a + f.size, 0);
  const who = remote ? remote.name : 'The other device';
  const k = remote && known.find(x => x.id === remote.id);
  let ok = !!(k && k.auto), dir = null;
  if (!ok) {
    const list = files.slice(0, 50).map(f => '<li>' + esc(f.name) + ' <span class="meta">' + size(f.size) + '</span></li>').join('') + (files.length > 50 ? '<li>…and ' + (files.length - 50) + ' more</li>' : '');
    const ans = await modal('<h2>' + esc(who) + ' wants to send ' + files.length + ' file' + (files.length > 1 ? 's' : '') + '</h2><div class="meta">' + size(total) + ' total</div><ul>' + list + '</ul>' +
      (k ? '<label class="meta" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="alwaysOk" style="width:auto"> Always accept from ' + esc(who) + '</label>' : ''),
      [['Accept', 'yes'], ['Decline', 'no', 'alt']]);
    ok = ans === 'yes';
    const al = $('alwaysOk'); if (ok && al && al.checked && k) { k.auto = true; store.set('known', known); renderKnown(); }
  }
  if (ok && total > BIG && window.showDirectoryPicker) {
    try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch { dir = null; }
  }
  if (!conn) return;
  const group = { left: files.length, n: files.length, who };
  if (ok) for (const f of files) {
    const ui = addRow('recv', f.name, f.size, f.type);
    byN[f.n] = f.fid;
    const r = inc[f.fid] = { info: f, group, parts: [], got: 0, lastAck: 0, finished: false, writer: null, chain: Promise.resolve(), ...ui };
    r.metaEl = ui.meta; r.metaEl.textContent = size(f.size) + ' · waiting';
    btn(r.acts, 'Cancel', () => { if (conn) tx(conn, { t: 'cancel', fid: f.fid }); failIn(r, 'Cancelled'); }, true);
    if (native) { try { r.writer = await nativeWriter(f); } catch { r.writer = null; } }
    else if (dir) { try { const h = await dir.getFileHandle(f.name, { create: true }); r.writer = await h.createWritable(); } catch { r.writer = null; } }
    busy(1); r.counted = true;
  }
  tx(conn, { t: 'answer', ok, fids: files.map(f => f.fid) });
}

function onChunk(fid, b) {
  const r = inc[fid]; if (!r || r.finished) return;
  if (r.writer) { const w = r.writer; r.chain = r.chain.then(() => w.write(b)); if (w.native && r.info.size < 15e6 && w.type.startsWith('image/')) r.parts.push(b); } else r.parts.push(b);
  r.got += b.byteLength;
  r.fill.style.width = (r.info.size ? 100 * r.got / r.info.size : 100) + '%';
  r.metaEl.textContent = size(r.got) + ' of ' + size(r.info.size);
  if (r.got - r.lastAck >= ACK_EVERY && conn) { r.lastAck = r.got; tx(conn, { t: 'ack', fid, got: r.got }); }
}

async function onEnd(d) {
  const r = inc[d.fid]; if (!r || r.finished) return;
  r.finished = true; if (r.counted) { busy(-1); r.counted = false; }
  r.acts.innerHTML = ''; r.bar.classList.add('done'); r.fill.style.width = '100%';
  if (conn) tx(conn, { t: 'ack', fid: d.fid, got: r.got, done: true });
  if (r.writer) {
    try {
      await r.chain; const uri = await r.writer.close();
      if (r.writer.native) {
        const media = /^(image|video)\//.test(r.writer.type);
        r.metaEl.textContent = size(r.got) + (media ? ' · saved to Gallery (Beam album) ✓' : ' · saved to Downloads/Beam ✓');
        if (r.parts.length) { setThumb(r.row, new Blob(r.parts, { type: r.writer.type })); r.parts = []; }
        btn(r.acts, 'Open', () => NB.open({ uri, type: r.writer.type }).catch(() => {}), true);
      } else r.metaEl.textContent = size(r.got) + ' · saved to the folder you chose ✓';
    } catch { r.metaEl.textContent = 'Could not save the file'; r.bar.classList.add('fail'); }
  } else {
    const file = new File(r.parts, r.info.name, { type: r.info.type || 'application/octet-stream' });
    r.parts = [];
    received.push(file);
    if ((file.type || '').startsWith('image/')) setThumb(r.row, file);
    r.metaEl.textContent = size(file.size) + ' · received ✓';
    btn(r.acts, 'Save', () => saveFiles([file]));
    $('saveAll').classList.toggle('hide', received.length < 2);
  }
  ding();
  if (r.group && --r.group.left === 0) notify('Received ' + r.group.n + ' file' + (r.group.n > 1 ? 's' : '') + ' from ' + r.group.who, native ? 'Saved to your Gallery' : 'Open Beam to save them');
}

function failIn(r, why) {
  if (r.finished) return; r.finished = true; r.parts = [];
  if (r.counted) { busy(-1); r.counted = false; }
  if (r.writer) { try { Promise.resolve(r.writer.abort()).catch(() => {}); } catch {} }
  r.metaEl.textContent = why; r.bar.classList.add('fail'); r.acts.innerHTML = '';
}

async function saveFiles(files) {
  try {
    if (navigator.canShare && navigator.canShare({ files })) { await navigator.share({ files }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  for (const f of files) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    await new Promise(r => setTimeout(r, 400));
  }
}

// text
function sendText(s) {
  s = s.trim(); if (!s) return;
  if (!conn || !conn.open) { pending.text = s; showPending(); return; }
  tx(conn, { t: 'text', s: s.slice(0, 100000) }); addText('sent', s);
}
function addText(list, s) {
  const box = $(list); const e = box.querySelector('.empty'); if (e) e.remove();
  const row = document.createElement('div'); row.className = 'item';
  row.innerHTML = '<div class="thumb">TXT</div><div class="nm msg">' + linkify(s) + '</div><div class="acts"></div>';
  btn(row.querySelector('.acts'), 'Copy', async ev => { try { await navigator.clipboard.writeText(s); ev.target.textContent = 'Copied'; } catch { ev.target.textContent = 'Select text to copy'; } }, true);
  box.prepend(row);
}

// ---------- start screen lists ----------
function renderKnown() {
  const box = $('known');
  if (!known.length) { box.innerHTML = '<div class="empty">Devices you connect to are remembered here, so next time it\'s one tap.</div>'; return; }
  box.innerHTML = known.map((k, i) => '<div class="dev"><span class="nm">' + avatar(k.id, k.name) + '<span>' + esc(k.name) + (localPeers[k.id] ? '<br><span class="meta" style="color:var(--ok)">● on this Wi-Fi</span>' : '') + '</span></span><label><input type="checkbox" data-auto="' + i + '"' + (k.auto ? ' checked' : '') + '> auto-accept</label><button class="sm" data-go="' + i + '">Connect</button><button class="sm alt" data-del="' + i + '" aria-label="Forget ' + esc(k.name) + '">✕</button></div>').join('');
}
$('known').addEventListener('click', e => {
  const t = e.target;
  if (t.dataset.go) { const k = known[+t.dataset.go]; if (localPeers[k.id]) openLocalSend(k.id); else connectTo(k.id); }
  if (t.dataset.del) { known.splice(+t.dataset.del, 1); store.set('known', known); renderKnown(); }
});
$('known').addEventListener('change', e => { const t = e.target; if (t.dataset.auto) { known[+t.dataset.auto].auto = t.checked; store.set('known', known); } });

let nearbyTimer = null;
async function pollNearby() {
  clearTimeout(nearbyTimer);
  if (!serverMode || $('start').classList.contains('hide')) return;
  try {
    const r = await fetch(apiUrl('api/hello'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: deviceId, name: myName }) });
    const j = await r.json(); const list = (j.nearby || []);
    $('nearbyCard').classList.toggle('hide', !list.length);
    $('nearby').innerHTML = list.map(n => '<div class="dev"><span class="nm">' + avatar(n.id, n.name) + esc(n.name) + '</span><button class="sm" data-id="' + esc(n.id) + '">Connect</button></div>').join('');
  } catch {}
  nearbyTimer = setTimeout(pollNearby, 4000);
}
$('nearby').addEventListener('click', e => { const id = e.target.dataset.id; if (id && /^[a-z0-9]+$/.test(id)) connectTo(id); });

// ---------- shared from Android share sheet ----------
let pending = { files: [], text: '' };
function showPending() {
  const n = pending.files.length;
  const parts = []; if (n) parts.push(n + ' file' + (n > 1 ? 's' : '')); if (pending.text) parts.push('some text');
  $('sharedBanner').textContent = parts.join(' and ') + ' ready to send — connect to a device and they go automatically.';
  $('sharedBanner').classList.toggle('hide', !parts.length);
}
async function loadShared() {
  if (!new URLSearchParams(location.search).has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open('beam-shared');
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      if (req.url.endsWith('/shared/text')) pending.text = await res.text();
      else { const blob = await res.blob(); pending.files.push(new File([blob], decodeURIComponent(res.headers.get('x-name') || 'file'), { type: blob.type })); }
      await cache.delete(req);
    }
  } catch {}
  showPending();
}

// ---------- install ----------
let installEvt = null;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('installCard').classList.remove('hide'); $('installBtn').classList.remove('hide'); $('installText').textContent = 'Get a home-screen icon and "Share → Beam" from your gallery.'; });
$('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('installCard').classList.add('hide'); };
if (!native && !standalone && /iPhone|iPad/.test(navigator.userAgent)) { $('installCard').classList.remove('hide'); $('installText').textContent = 'In Safari, tap the Share button, then "Add to Home Screen".'; }
if (!native && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => {});

// ---------- UI wiring ----------
$('myName').value = myName; $('meName').textContent = myName;
$('myName').addEventListener('change', () => { myName = $('myName').value.trim().slice(0, 40) || guessName(); $('myName').value = myName; $('meName').textContent = myName; store.set('name', myName); if (NB) NB.startLocal({ id: deviceId, name: myName }).catch(() => {}); });
$('create').onclick = () => createRoom();
$('join').onclick = () => join($('codeIn').value.trim());
$('codeIn').addEventListener('keydown', e => { if (e.key === 'Enter') join($('codeIn').value.trim()); });
$('cancelWait').onclick = () => { closeRoom(); show('start'); };
$('copyLink').onclick = async () => {
  const link = linkBase() + '#' + $('codeOut').textContent;
  try { await navigator.clipboard.writeText(link); $('copyLink').textContent = 'Link copied'; } catch { $('copyLink').textContent = link; }
  setTimeout(() => { $('copyLink').textContent = 'Copy invite link'; }, 2500);
};
$('files').onchange = e => { offerFiles(e.target.files); e.target.value = ''; };
const drop = $('drop');
drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); offerFiles(e.dataTransfer.files); });
$('sendText').onclick = () => { sendText($('textIn').value); $('textIn').value = ''; };
$('textIn').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('sendText').click(); } });
$('saveAll').onclick = () => saveFiles(received.slice());
$('leave').onclick = () => {
  const c = conn; conn = null; keepAlive(false); try { c && c.close(); } catch {}
  for (const o of Object.values(out)) if (o.state === 'sending' || o.state === 'waiting' || o.state === 'queued') failOut(o);
  for (const f of Object.values(inc)) if (!f.finished) failIn(f, 'Left the room');
  closeRoom(); $('startStatus').textContent = ''; show('start');
};

// ---------- native helpers ----------
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', dng: 'image/x-adobe-dng', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/mp4', '3gp': 'video/3gpp', webm: 'video/webm', mkv: 'video/x-matroska' };
const typeOf = f => f.type || MIME[(f.name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
function b64(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf); let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
async function nativeWriter(f) {
  const type = typeOf(f);
  const { handle } = await NB.saveStart({ name: f.name, type });
  let pend = [], size = 0;
  const flush = () => { if (!size) return Promise.resolve(); const all = new Uint8Array(size); let o = 0; for (const p of pend) { all.set(p, o); o += p.length; } pend = []; size = 0; return NB.saveChunk({ handle, data: b64(all) }); };
  return { native: true, type,
    write: b => { pend.push(b); size += b.length; return size >= 1024 * 1024 ? flush() : Promise.resolve(); },
    close: async () => { await flush(); return (await NB.saveEnd({ handle })).uri; },
    abort: () => { pend = []; size = 0; return NB.saveAbort({ handle }); } };
}
function keepAlive(on, text) { if (NB) NB.keepAlive({ on, text: text || 'Connected' }).catch(() => {}); }
let noteId = 1;
function notify(title, body) {
  if (!LN || !document.hidden) return;
  LN.schedule({ notifications: [{ id: noteId++, title, body, smallIcon: 'ic_stat_beam', iconColor: '#FF4F00' }] }).catch(() => {});
}
function flushPending() {
  if (!conn || !conn.open || (!pending.files.length && !pending.text)) return;
  const f = pending.files, t = pending.text, hadPaths = pending.paths && pending.paths.length; pending = { files: [], text: '' };
  if (hadPaths && NB) NB.clearShared().catch(() => {});
  $('sharedBanner').classList.add('hide');
  if (f.length) offerFiles(f); if (t) sendText(t);
}
async function takeShared(d) {
  if (!d) return;
  for (const f of d.files || []) {
    try { const blob = await (await fetch(CAP.convertFileSrc(f.path))).blob(); pending.files.push(new File([blob], f.name, { type: f.type || blob.type })); } catch {}
  }
  if (d.text) pending.text = d.text;
  if ((d.files || []).length) pending.paths = d.files.slice();
  if (conn && conn.open) flushPending(); else { showPending(); if (!$('start').classList.contains('hide')) $('startStatus').textContent = 'Connect to a device to send.'; }
}
// ---------- same-Wi-Fi mode (Android to Android) ----------
const localPeers = {};
const localRows = {};
let localActive = 0, lastOfferFrom = '';
function renderLocalPeers(list) {
  for (const k of Object.keys(localPeers)) delete localPeers[k];
  for (const p of list || []) if (p && /^[a-z0-9]{4,20}$/.test(p.id)) localPeers[p.id] = { id: p.id, name: String(p.name || 'Android phone').slice(0, 40) };
  const arr = Object.values(localPeers);
  $('wifi').innerHTML = arr.map((p, i) => {
    // spread phones around "You" on the radar
    const ang = (arr.length === 1 ? -30 : -160 + i * (320 / arr.length)) * Math.PI / 180;
    const left = 'calc(50% + ' + Math.round(Math.cos(ang) * 120) + 'px)', top = 'calc(50% + ' + Math.round(Math.sin(ang) * 78) + 'px)';
    return '<button class="peer" data-send="' + esc(p.id) + '" style="left:' + left + ';top:' + top + ';animation-delay:' + (i * 0.08) + 's" aria-label="Send to ' + esc(p.name) + '">' +
      '<span class="av" style="background:' + avColor(p.id) + '">' + esc(initial(p.name)) + '</span><span class="pn">' + esc(p.name) + '</span><span class="go">Tap to send</span></button>';
  }).join('');
  $('wifiHint').textContent = arr.length ? 'Tap a phone to send — straight over Wi-Fi, no internet needed.' : 'Looking… Open Beam on the other Android phone on the same Wi-Fi.';
  renderKnown();
}
$('wifi').addEventListener('click', e => { const b = e.target.closest('[data-send]'); if (b) openLocalSend(b.dataset.send); });

async function openLocalSend(id) {
  const p = localPeers[id]; if (!p) return;
  const n = (pending.paths || []).length;
  const choice = await modal('<h2>Send to ' + esc(p.name) + '</h2><div class="meta">Over this Wi-Fi, straight to their Gallery.</div>',
    (n ? [['Send the ' + n + ' shared item' + (n > 1 ? 's' : ''), 'shared']] : []).concat([['Photos & videos', 'media'], ['Other files', 'files', 'alt'], ['Cancel', null, 'alt']]));
  if (!choice) return;
  remember({ id: p.id, name: p.name });
  try {
    const r = choice === 'shared'
      ? await NB.sendLocal({ to: id, paths: pending.paths })
      : await NB.sendLocal({ to: id, kind: choice });
    if (choice === 'shared' && r && r.count) { pending = { files: [], text: '' }; $('sharedBanner').classList.add('hide'); }
  } catch (e) { __diag('Wi-Fi send: ' + (e && e.message || e)); }
}

async function localOffer(d) {
  const files = (d.files || []).slice(0, 1000);
  const who = String(d.fromName || 'A phone').slice(0, 40), id = String(d.fromId || '');
  lastOfferFrom = who;
  const k = known.find(x => x.id === id);
  let ok = !!(k && k.auto);
  if (!ok) {
    notify(who + ' wants to send ' + files.length + ' file' + (files.length > 1 ? 's' : ''), 'Open Beam to accept');
    const total = files.reduce((a, f) => a + (+f.size || 0), 0);
    const list = files.slice(0, 50).map(f => '<li>' + esc(f.name) + ' <span class="meta">' + size(+f.size || 0) + '</span></li>').join('') + (files.length > 50 ? '<li>…and ' + (files.length - 50) + ' more</li>' : '');
    const ans = await modal('<h2>' + esc(who) + ' wants to send ' + files.length + ' file' + (files.length > 1 ? 's' : '') + '</h2><div class="meta">' + size(total) + ' over this Wi-Fi</div><ul>' + list + '</ul>' +
      (/^[a-z0-9]{4,20}$/.test(id) ? '<label class="meta" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="alwaysOk" style="width:auto"> Always accept from ' + esc(who) + '</label>' : ''),
      [['Accept', 'yes'], ['Decline', 'no', 'alt']]);
    ok = ans === 'yes';
    if (ok && /^[a-z0-9]{4,20}$/.test(id)) {
      remember({ id, name: who });
      const al = $('alwaysOk'); if (al && al.checked) { const kk = known.find(x => x.id === id); if (kk) { kk.auto = true; store.set('known', known); renderKnown(); } }
    }
  }
  NB.answerOffer({ req: d.req, ok }).catch(() => {});
}

function localProgress(d) {
  const key = d.xfer + '/' + d.i;
  let r = localRows[key];
  if (!r) {
    $('localCard').classList.remove('hide');
    const ui = addRow('local', (d.dir === 'out' ? '↑\u00a0' : '↓\u00a0') + d.name, d.size, d.type);
    r = localRows[key] = { ...ui, t0: performance.now(), done: false, dir: d.dir, xfer: d.xfer };
    localActive++; keepAlive(true, d.dir === 'out' ? 'Sending over Wi-Fi' : 'Receiving over Wi-Fi');
    btn(r.acts, 'Cancel', () => NB.cancelLocal({ xfer: d.xfer }).catch(() => {}), true);
  }
  if (r.done) return;
  const pct = d.size ? 100 * d.got / d.size : (d.done ? 100 : 0);
  r.fill.style.width = pct + '%';
  if (!d.done) {
    const secs = (performance.now() - r.t0) / 1000, rate = d.got / Math.max(secs, 0.001);
    r.meta.textContent = size(d.got) + ' of ' + size(d.size) + ' · ' + size(rate) + '/s' + (rate > 0 ? ' · ' + dur((d.size - d.got) / rate) + ' left' : '');
    return;
  }
  r.done = true; r.acts.innerHTML = '';
  localActive = Math.max(0, localActive - 1);
  if (!localActive && !conn) keepAlive(false);
  if (d.error) { r.bar.classList.add('fail'); r.meta.textContent = d.error === 'declined' ? 'Declined' : d.error === 'cancelled' ? 'Cancelled' : 'Not sent — ' + d.error; return; }
  r.bar.classList.add('done');
  const secs = (performance.now() - r.t0) / 1000;
  r.meta.textContent = size(d.size) + (d.dir === 'out' ? ' · delivered ✓' : ' · saved ✓') + (secs > 0.5 ? ' · ' + size(d.size / secs) + '/s' : '');
  if (d.dir === 'in') {
    ding();
    const left = Object.values(localRows).filter(x => x.dir === 'in' && x.xfer === d.xfer && !x.done).length;
    if (!left) notify('Received files from ' + (lastOfferFrom || 'a phone'), 'Saved to your Gallery');
  }
}

function localSaved(d) {
  const r = localRows[d.xfer + '/' + d.i]; if (!r || r.saved) return; r.saved = true;
  const media = /^(image|video)\//.test(d.type || '');
  r.meta.textContent += media ? ' to Gallery (Beam album)' : ' to Downloads/Beam';
  btn(r.acts, 'Open', () => NB.open({ uri: d.uri, type: d.type }).catch(() => {}), true);
}

if (native) {
  document.documentElement.classList.add('native');
  $('wifiCard').classList.remove('hide');
  NB.addListener('peers', d => renderLocalPeers(d && d.peers));
  NB.addListener('offer', localOffer);
  NB.addListener('progress', localProgress);
  NB.addListener('saved', localSaved);
  NB.startLocal({ id: deviceId, name: myName }).catch(e => __diag('Wi-Fi mode: ' + (e && e.message || e)));
  NB.addListener('shared', takeShared);
  NB.getShared().then(takeShared).catch(() => {});
  LN.requestPermissions().catch(() => {});
}

// server setting
$('server').value = SERVER;
$('server').addEventListener('change', () => { store.set('server', $('server').value.trim()); location.reload(); });

window.beamDebug = { received, out, inc, get conn() { return conn; } };

renderKnown();
loadShared();
detectServer().then(() => { startMain(); pollNearby(); });
}
