import QRCode from 'qrcode';
import confetti from 'canvas-confetti';
import mqtt from 'mqtt';
import { createClient } from '@supabase/supabase-js';
import { fetchRealtimeTriviaQuestions, getLocalQuestions, initOpenTdbToken, resetQuestionHistory, ALL_SPECIFIC_GENRES, syncWeeklyTriviaInBackground, normalizeDifficulty } from './triviaDatabase.js';

// Global error handler — prevents blank screen on mobile by logging errors
window.addEventListener('error', (e) => {
  console.error('[App Error]', e.message, e.filename, e.lineno);
});
window.addEventListener('unhandledrejection', (e) => {
  console.warn('[Unhandled Promise]', e.reason);
});

const SUPABASE_URL = (import.meta.env.VITE_SUPABASE_URL || 'https://tzdikvbvdvgjaiznqkcd.supabase.co').trim();
const SUPABASE_ANON_KEY = (import.meta.env.VITE_SUPABASE_ANON_KEY || 'sb_publishable_VjyTwHSKG0WNtVJMGk4omw_fRQwSUWb').trim();
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

let supabaseUnreachableUntilMs = 0;
function isSupabaseReachable() {
  return Boolean(supabase) && Date.now() >= supabaseUnreachableUntilMs;
}
function markSupabaseUnreachable(err) {
  const msg = String(err?.message || err || '');
  if (!msg || /Failed to fetch|ERR_NAME_NOT_RESOLVED|NetworkError|fetch|401|Invalid API key|ENOTFOUND/i.test(msg)) {
    supabaseUnreachableUntilMs = Date.now() + 60000;
  }
}
async function safeSupabaseWrite(queryFactory) {
  if (!isSupabaseReachable()) return null;
  try {
    const res = await queryFactory();
    if (res && res.error) {
      markSupabaseUnreachable(res.error);
    }
    return res;
  } catch (err) {
    markSupabaseUnreachable(err);
    return null;
  }
}
function toIsoTimestamp(val) {
  if (!val) return null;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    return !isNaN(parsed) ? new Date(parsed).toISOString() : val;
  }
  const num = Number(val);
  return (!isNaN(num) && num > 0) ? new Date(num).toISOString() : null;
}
function isUuid(val) {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
}
function sanitizeSafeUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (/^(data:image\/[a-z0-9.+-]+;base64,|https?:\/\/|\.?\/)/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

let mqttClient = null;
let liveRoomChannel = null;
let liveDefaultChannel = null;
let liveGlobalChannel = null;
let dbPlayersSyncChannel = null;
let realtimeEngineInitialized = false;
let playerSessionSyncInterval = null;
let playerScoreAtSubmission = 0;
let adLoadSequence = 0;

const safeStorage = {
  getItem: (key) => {
    try { return localStorage.getItem(key); } catch (_) { return null; }
  },
  setItem: (key, val) => {
    try { localStorage.setItem(key, val); } catch (_) {}
  },
  removeItem: (key) => {
    try { localStorage.removeItem(key); } catch (_) {}
  }
};

const initialUrlParams = new URLSearchParams(window.location.search);
const urlRoomCode = initialUrlParams.get('room') || initialUrlParams.get('room_id') || initialUrlParams.get('user_code');
let currentRoomCode = (urlRoomCode || safeStorage.getItem('bar_trivia_current_room') || 'TRIV').toUpperCase().replace(/[^A-Z0-9-]/g, '') || 'TRIV';
if (urlRoomCode) {
  safeStorage.setItem('bar_trivia_current_room', currentRoomCode);
}

// Room-Scoped Broadcast Channel so distinct rooms in the same browser never bleed into each other
function createRoomBroadcastChannel(roomCode) {
  const norm = String(roomCode || 'TRIV').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'TRIV';
  try {
    return new BroadcastChannel(`bar_rooms_trivia_${norm}`);
  } catch (e) {
    return { postMessage: () => {}, onmessage: null, close: () => {} };
  }
}

let channel = createRoomBroadcastChannel(currentRoomCode);

function rebindBroadcastChannelForRoom(roomCode) {
  const norm = String(roomCode || 'TRIV').toUpperCase().replace(/[^A-Z0-9-]/g, '') || 'TRIV';
  try { channel?.close?.(); } catch (_) {}
  channel = createRoomBroadcastChannel(norm);
  if (typeof initBroadcastChannelListeners === 'function') {
    initBroadcastChannelListeners();
  }
}
let currentPlayer = null;
let currentQuestionIndex = 0;
let currentRound = 1;
let selectedQuestionDuration = parseInt(safeStorage.getItem('bar_trivia_question_duration') || '20', 10);
if (isNaN(selectedQuestionDuration) || selectedQuestionDuration < 5) {
  selectedQuestionDuration = 20;
} // Default 90 seconds
let selectedInterRoundDuration = parseInt(safeStorage.getItem('bar_trivia_inter_round_duration') || '120', 10); // 30, 60, 120 (Default), 180, 240, 300, 600
let selectedDifficulty = normalizeDifficulty(safeStorage.getItem('bar_trivia_difficulty') || 'Standard', 'Standard'); // Kids, Beginner, Standard, Advanced
let selectedGenreQueue = []; // Up to 10 genres in order
let currentVenueName = safeStorage.getItem('bar_trivia_venue_name') || "OUR PUB";
let customBarLogoUrl = safeStorage.getItem('bar_trivia_logo_url') || null;
let isAutomatedEngineRunning = false;
let isLocalHostEngineMaster = false;
let activeHostQuestion = null;
let autoEngineTimeout = null;
let countdownInterval = null;
let modalCountdownInterval = null;
let tvNextQCountdownInterval = null;
let tvWinnerOverlayTimeout = null;
let winnerCountdownInterval = null;
let lastFanfareCelebrationKey = null;
let lastFanfarePlayEpoch = 0;
let preGameCountdownInterval = null;
let lbScrollInterval = null;
let promoCarouselInterval = null;
let currentPromoSlideIndex = 1;
let playerChoiceSubmitted = null;
let isCurrentQuestionScored = false;
let lastScoredQuestionKey = null;
let currentQuestionAnswers = {};
let mockPlayerTimeouts = [];
let currentRoundQuestions = [];

let remainingTimerSeconds = 0;
let totalTimerDuration = 20;
let timerEndsAtGlobalMs = 0;
let questionStartTimeLocal = 0;
let currentQuestionData = null;
let currentGameState = 'LOBBY';

// Ad Display Signage Mode State - Default OFF when first loading host controls
let isAdModeActive = false;
const VALID_AD_DURATIONS = [10, 20, 30, 60];
const DEFAULT_AD_DURATION_SECONDS = 20;
const OFFICIAL_AD_DURATION_SECONDS = 20;
const USER_ADS_PER_OFFICIAL_AD = 2;
let adSlideDurationSeconds = parseInt(safeStorage.getItem('bar_trivia_ad_duration') || String(DEFAULT_AD_DURATION_SECONDS), 10);
if (isNaN(adSlideDurationSeconds) || !VALID_AD_DURATIONS.includes(adSlideDurationSeconds)) {
  adSlideDurationSeconds = DEFAULT_AD_DURATION_SECONDS;
  safeStorage.setItem('bar_trivia_ad_duration', String(DEFAULT_AD_DURATION_SECONDS));
}
let customAdSlides = [];
let currentAdSlideIndex = 0;
let adRotationTimeout = null;
let adProgressBarInterval = null;
let pauseAdTimeout = null;
let isPauseTimeoutAdActive = false;
let pausedAtEpochMs = 0;
let lastLocalAdSlidesMutationMs = 0;
let isAdSlidesWriteInFlight = false;
let lastHostAdStateSyncReplyMs = 0;
let lastHostAdDbBackfillMs = 0;
let lastLocalPauseEpochMs = 0;
const LOCAL_CLIENT_ID = `client_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

// Screen WakeLock to prevent mobile browsers (Safari / Chrome) from sleeping during game
let screenWakeLock = null;
async function requestScreenWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      screenWakeLock = await navigator.wakeLock.request('screen');
      console.log('[WakeLock] Screen wake lock acquired');
      screenWakeLock.addEventListener('release', () => {
        console.log('[WakeLock] Screen wake lock released');
        screenWakeLock = null;
      });
    }
  } catch (err) {
    console.warn('[WakeLock] Unable to acquire wake lock:', err);
  }
}

let triggerActiveSessionSync = null;
let triggerHostActiveSessionSync = null;

async function handleAppVisibilityResume() {
  if (!screenWakeLock) {
    await requestScreenWakeLock();
  }
  if (!mqttClient || !mqttClient.connected) {
    try { initRealtimeEngine(); } catch (_) {}
  }
  if (typeof triggerActiveSessionSync === 'function') {
    triggerActiveSessionSync();
  }
  if (typeof triggerHostActiveSessionSync === 'function') {
    triggerHostActiveSessionSync();
  }
  if (currentPlayer && currentPlayer.nickname) {
    broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await handleAppVisibilityResume();
  }
});
window.addEventListener('focus', () => {
  handleAppVisibilityResume();
});
window.addEventListener('pageshow', () => {
  handleAppVisibilityResume();
});

// ==========================================
// 1. GAME SHOW SOUND ENGINE (Web Audio API)
// Synthesized in-browser with zero network latency
// ==========================================
let audioCtx = null;
let isSoundEffectsEnabled = false; // Disabled permanently per user request

function getAudioContext() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  return audioCtx;
}

function unlockAudioContext(playConfirmation = true) {
  isSoundEffectsEnabled = true;
  safeStorage.setItem('bar_trivia_sound_enabled', 'true');
  const toggleSound = document.getElementById('host-toggle-sound');
  if (toggleSound) toggleSound.checked = true;

  const ctx = getAudioContext();
  if (!ctx) return Promise.resolve(false);

  // Play a 1-sample silent Web Audio buffer directly to unlock hardware on iOS / WebKit / Android TVs
  try {
    const silentBuf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = silentBuf;
    src.connect(ctx.destination);
    src.start(0);
  } catch (_) {}

  return ctx.resume().then(() => {
    console.log('[Audio] AudioContext successfully resumed & unlocked!');
    updateTvAudioUI();
    if (playConfirmation) {
      playSound('correct');
    }
    return true;
  }).catch(err => {
    console.warn('[Audio] Failed to resume AudioContext:', err);
    updateTvAudioUI();
    return false;
  });
}

function unlockAudioOnInteraction() {
  const events = ['click', 'touchstart', 'touchend', 'pointerdown', 'pointerup', 'keydown', 'keyup'];
  const unlock = () => {
    const ctx = getAudioContext();
    if (!ctx) return;

    try {
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch (_) {}

    ctx.resume().then(() => {
      updateTvAudioUI();
      if (ctx.state === 'running') {
        events.forEach(e => {
          window.removeEventListener(e, unlock);
          document.removeEventListener(e, unlock);
        });
      }
    }).catch(() => {});
  };

  events.forEach(e => {
    window.addEventListener(e, unlock, { passive: true });
    document.addEventListener(e, unlock, { passive: true });
  });
}
unlockAudioOnInteraction();

function updateTvAudioUI() {
  const btnTvSound = document.getElementById('btn-tv-toggle-sound');
  const banner = document.getElementById('tv-audio-unlock-banner');
  if (btnTvSound) btnTvSound.classList.add('hidden');
  if (banner) banner.classList.add('hidden');
  return;

  const ctx = audioCtx;
  const isSuspended = !ctx || (ctx.state === 'suspended');
  if (isSuspended) {
    if (btnTvSound) {
      btnTvSound.className = 'tv-toggle-btn tv-sound-toggle-btn needs-unlock';
      btnTvSound.textContent = '🔇 Click to Enable Sound';
      btnTvSound.setAttribute('title', 'Browser has audio paused. Click anywhere to enable game sound effects.');
    }
    const activeView = document.body.getAttribute('data-view') || 'tv';
    if (banner && activeView === 'tv') {
      banner.classList.remove('hidden');
    }
  } else {
    if (btnTvSound) {
      btnTvSound.className = 'tv-toggle-btn tv-sound-toggle-btn sound-on';
      btnTvSound.textContent = '🔊 Sound ON';
      btnTvSound.setAttribute('title', 'Game sound effects active. Click to mute.');
    }
    if (banner) banner.classList.add('hidden');
  }
}

let cachedFanfareBuffer = null;
let cachedCorrectBuffer = null;

function getCrowdApplauseBuffer(ctx, isGrandFanfare) {
  if (isGrandFanfare && cachedFanfareBuffer) return cachedFanfareBuffer;
  if (!isGrandFanfare && cachedCorrectBuffer) return cachedCorrectBuffer;

  const sampleRate = ctx.sampleRate || 44100;
  const durationSec = isGrandFanfare ? 3.6 : 1.6;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = ctx.createBuffer(2, numSamples, sampleRate);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);

  let seed = isGrandFanfare ? 98765 : 43210;
  function rnd() {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 2 - 1;
  }

  // 1. LAYER 1: MULTI-PERSON ACOUSTIC HANDCLAPPING (Authentic flesh palm-on-palm applause)
  // Each clap is a double-transient flesh impact:
  // - Transient 1: High snap of fingers hitting palm (0-8ms, noise filtered by skin)
  // - Transient 2: Fleshy heel impact (4-35ms, body resonance 370-480Hz + cupped palm cavity resonance 1000-1300Hz)
  const numClappers = isGrandFanfare ? 26 : 16;
  const people = [];
  for (let p = 0; p < numClappers; p++) {
    people.push({
      pan: (p / (numClappers - 1)) * 1.6 - 0.8,
      rate: 0.25 + (Math.abs(rnd()) * 0.12), // Natural human clap rate (~3.0 to 4.0 claps/sec)
      start: 0.01 + (Math.abs(rnd()) * 0.22),
      fBody: 370 + (Math.abs(rnd()) * 110),
      fCavity: 1000 + (Math.abs(rnd()) * 300),
      vol: 0.45 + (Math.abs(rnd()) * 0.35)
    });
  }

  people.forEach(person => {
    let t = person.start;
    while (t < durationSec - 0.12) {
      const clapTime = t + (rnd() * 0.016);
      const clapIdx = Math.floor(clapTime * sampleRate);
      if (clapIdx >= numSamples) break;

      const roomEnv = t < 0.3 ? (t / 0.3) : (t < (durationSec - 1.1) ? 1.0 : Math.max(0, 1.0 - (t - (durationSec - 1.1)) / 1.0));
      const clapGain = person.vol * roomEnv * (0.75 + Math.abs(rnd()) * 0.5);

      const lPan = (1 - person.pan) * 0.5;
      const rPan = (1 + person.pan) * 0.5;

      const clapSamples = Math.floor(sampleRate * 0.045);
      for (let s = 0; s < clapSamples; s++) {
        const outIdx = clapIdx + s;
        if (outIdx >= numSamples) break;
        const sTime = s / sampleRate;

        // Double transient
        const snap = sTime < 0.008 ? rnd() * Math.exp(-sTime * 650) * 0.5 : 0;
        const mainSlap = sTime >= 0.004 ? rnd() * Math.exp(-(sTime - 0.004) * 140) * 0.7 : 0;
        const bodyThump = Math.sin(2 * Math.PI * person.fBody * sTime) * Math.exp(-sTime * 180) * 0.4;
        const cavity = Math.sin(2 * Math.PI * person.fCavity * sTime) * Math.exp(-sTime * 240) * 0.3;

        const val = (snap + mainSlap + bodyThump + cavity) * clapGain * 0.16;
        left[outIdx] += val * lPan;
        right[outIdx] += val * rPan;
      }

      t += person.rate + (rnd() * 0.024);
    }
  });

  // 2. LAYER 2: COLLECTIVE CROWD ROAR (Formant-filtered vocal wash across the room)
  let noiseFilter = 0;
  const roarSustain = isGrandFanfare ? 1.8 : 0.8;
  const roarDecay = isGrandFanfare ? 1.5 : 0.7;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const roarEnv = t < 0.28 ? (t / 0.28) : (t < roarSustain ? 1.0 : Math.max(0, 1.0 - (t - roarSustain) / roarDecay));
    if (roarEnv <= 0) continue;

    const rawNoise = rnd();
    noiseFilter = noiseFilter * 0.88 + rawNoise * 0.12;

    const v1 = Math.sin(2 * Math.PI * 650 * t) * noiseFilter * 0.5;
    const v2 = Math.sin(2 * Math.PI * 1250 * t) * noiseFilter * 0.35;
    const wash = (noiseFilter * 0.6 + v1 + v2) * roarEnv * 0.15;

    left[i] += wash * 0.52;
    right[i] += wash * 0.48;
  }

  // 3. LAYER 3: DISTINCT INDIVIDUAL EXCITED VOCAL CHEERS ("WOOO!", "YEAAAH!", "WHOO-HOO!") - AUTHENTIC CLAPPING AND CHEERING
  const cheers = isGrandFanfare ? [
    { start: 0.08, dur: 1.15, f0: 230, f1: 340, formants: [680, 1300, 2500], pan: -0.35, vol: 0.16 },
    { start: 0.18, dur: 1.35, f0: 190, f1: 270, formants: [750, 1600, 2700], pan: 0.40, vol: 0.17 },
    { start: 0.32, dur: 0.95, f0: 280, f1: 410, formants: [620, 1150, 2400], pan: 0.10, vol: 0.14 },
    { start: 0.45, dur: 1.25, f0: 165, f1: 220, formants: [580, 1050, 2200], pan: -0.50, vol: 0.15 }
  ] : [
    { start: 0.06, dur: 0.85, f0: 220, f1: 310, formants: [720, 1450, 2600], pan: -0.20, vol: 0.15 },
    { start: 0.14, dur: 0.95, f0: 185, f1: 250, formants: [680, 1300, 2500], pan: 0.30, vol: 0.16 }
  ];
  const cheerVoices = cheers;

  cheerVoices.forEach(ch => {
    const startIdx = Math.floor(ch.start * sampleRate);
    const durSamples = Math.floor(ch.dur * sampleRate);
    const lPan = (1 - ch.pan) * 0.5;
    const rPan = (1 + ch.pan) * 0.5;

    for (let s = 0; s < durSamples; s++) {
      const outIdx = startIdx + s;
      if (outIdx >= numSamples) break;
      const sT = s / durSamples;
      const tSec = s / sampleRate;

      const pitch = ch.f0 + (ch.f1 - ch.f0) * Math.sin(sT * Math.PI * 0.85);
      const vibrato = Math.sin(2 * Math.PI * 5.8 * tSec) * 4.5;
      const instFreq = pitch + vibrato;

      const ph = 2 * Math.PI * instFreq * tSec;
      const glottal = Math.sin(ph) * 0.5 + Math.sin(ph * 2) * 0.25 + Math.sin(ph * 3) * 0.12;

      let vocalFormant = 0;
      ch.formants.forEach((f, idx) => {
        const weight = [0.5, 0.35, 0.2][idx] || 0.2;
        vocalFormant += Math.sin(2 * Math.PI * f * tSec) * weight;
      });

      const breath = rnd() * 0.18;
      const amp = sT < 0.15 ? (sT / 0.15) : (sT < 0.75 ? 1.0 : (1.0 - (sT - 0.75) / 0.25));
      const voice = (glottal * 0.45 + vocalFormant * glottal * 0.45 + breath) * amp * ch.vol;

      left[outIdx] += voice * lPan;
      right[outIdx] += voice * rPan;
    }
  });

  let peak = 0;
  for (let i = 0; i < numSamples; i++) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  const scale = peak > 0 ? (0.85 / peak) : 1.0;
  for (let i = 0; i < numSamples; i++) {
    left[i] = Math.tanh(left[i] * scale);
    right[i] = Math.tanh(right[i] * scale);
  }

  if (isGrandFanfare) cachedFanfareBuffer = buffer;
  else cachedCorrectBuffer = buffer;

  return buffer;
}

function playSound(type) {
  if (!isSoundEffectsEnabled) return; // Sound disabled completely per user request
  return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const executePlay = () => {
    try {
      const now = Math.max(ctx.currentTime, 0.005);

      if (type === 'tick') {
        // Authentic mechanical ticking clock sound (escapement click + acoustic body + gear catch)
        const remaining = typeof arguments[1] === 'number' ? arguments[1] : 5;
        const isTick = (remaining % 2 !== 0); // Alternate Tick / Tock like a clock pendulum
        const baseFreq = isTick ? 1450 : 920;

        // 1. Sharp mechanical escapement click impulse (high-frequency burst)
        const clickLen = Math.floor(ctx.sampleRate * 0.015);
        const clickBuf = ctx.createBuffer(1, clickLen, ctx.sampleRate);
        const clickData = clickBuf.getChannelData(0);
        for (let i = 0; i < clickLen; i++) {
          clickData[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.003));
        }
        const clickSrc = ctx.createBufferSource();
        clickSrc.buffer = clickBuf;
        const clickFilter = ctx.createBiquadFilter();
        clickFilter.type = 'bandpass';
        clickFilter.frequency.setValueAtTime(isTick ? 2800 : 2000, now);
        clickFilter.Q.setValueAtTime(5.0, now);
        const clickGain = ctx.createGain();
        clickGain.gain.setValueAtTime(0.42, now);
        clickGain.gain.linearRampToValueAtTime(0.0001, now + 0.015);
        clickSrc.connect(clickFilter);
        clickFilter.connect(clickGain);
        clickGain.connect(ctx.destination);
        clickSrc.start(now);

        // 2. Resonant wood/brass clock housing body decay
        const osc1 = ctx.createOscillator();
        const gain1 = ctx.createGain();
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(baseFreq, now);
        osc1.frequency.exponentialRampToValueAtTime(baseFreq * 0.65, now + 0.028);
        gain1.gain.setValueAtTime(0.38, now);
        gain1.gain.exponentialRampToValueAtTime(0.0001, now + 0.028);
        osc1.connect(gain1);
        gain1.connect(ctx.destination);
        osc1.start(now);
        osc1.stop(now + 0.028);

        // 3. Subtle escapement gear catch recoil at +36ms
        const rebTime = now + 0.036;
        const osc2 = ctx.createOscillator();
        const gain2 = ctx.createGain();
        osc2.type = 'triangle';
        osc2.frequency.setValueAtTime(baseFreq * 1.5, rebTime);
        osc2.frequency.exponentialRampToValueAtTime(baseFreq, rebTime + 0.012);
        gain2.gain.setValueAtTime(0.18, rebTime);
        gain2.gain.exponentialRampToValueAtTime(0.0001, rebTime + 0.012);
        osc2.connect(gain2);
        gain2.connect(ctx.destination);
        osc2.start(rebTime);
        osc2.stop(rebTime + 0.012);
      }
      if (type === 'tap') {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(560, now);
        osc.frequency.linearRampToValueAtTime(320, now + 0.06);
        gain.gain.setValueAtTime(0.30, now);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.06);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.06);
      }
      if (type === 'question_start' || type === 'start') {
        // Uplifting 3-tone game show chord stinger: C5 (523Hz), E5 (659Hz), G5 (784Hz)
        [ { f: 523.25, t: 0, d: 0.10, g: 0.35 }, { f: 659.25, t: 0.08, d: 0.12, g: 0.38 }, { f: 783.99, t: 0.16, d: 0.28, g: 0.42 } ].forEach(n => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(n.f, now + n.t);
          gain.gain.setValueAtTime(0.0001, now + n.t);
          gain.gain.linearRampToValueAtTime(n.g, now + n.t + 0.02);
          gain.gain.linearRampToValueAtTime(0.0001, now + n.t + n.d);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + n.t);
          osc.stop(now + n.t + n.d);
        });
      }
      if (type === 'fanfare') {
        // GRAND INTER-ROUND VICTORY CELEBRATION: Realistic crowd cheering & human handclapping
        const buffer = getCrowdApplauseBuffer(ctx, true);
        const src = ctx.createBufferSource();
        const gNode = ctx.createGain();
        gNode.gain.setValueAtTime(0.85, now);
        src.buffer = buffer;
        src.connect(gNode);
        gNode.connect(ctx.destination);
        src.start(now);
      }
      if (type === 'correct') {
        // CORRECT ANSWER CELEBRATION: Realistic crowd applause & cheer
        const buffer = getCrowdApplauseBuffer(ctx, false);
        const src = ctx.createBufferSource();
        const gNode = ctx.createGain();
        gNode.gain.setValueAtTime(0.80, now);
        src.buffer = buffer;
        src.connect(gNode);
        gNode.connect(ctx.destination);
        src.start(now);
      }
      if (type === 'wrong') {
        // Classic descending buzzer (240Hz -> 140Hz)
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(240, now);
        osc.frequency.linearRampToValueAtTime(140, now + 0.28);
        gain.gain.setValueAtTime(0.32, now);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.28);
      }
      if (type === 'buzz') {
        // Authoritative game-show buzzer: dual dissonant sawtooth (150Hz + 158Hz)
        [150, 158].forEach(freq => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(freq, now);
          gain.gain.setValueAtTime(0.25, now);
          gain.gain.linearRampToValueAtTime(0.0001, now + 0.35);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          osc.stop(now + 0.35);
        });
      }
    } catch (err) {
      console.warn('[Audio] Synthesizer error:', err);
    }
  };

  if (ctx.state === 'suspended') {
    ctx.resume().then(() => {
      updateTvAudioUI();
      executePlay();
    }).catch(() => {
      updateTvAudioUI();
    });
  } else {
    executePlay();
  }
}

function setSoundEffectsEnabled(enabled, shouldBroadcast = true) {
  isSoundEffectsEnabled = false; // Permanently disabled
  safeStorage.setItem('bar_trivia_sound_enabled', 'false');
  const toggleSound = document.getElementById('host-toggle-sound');
  if (toggleSound) toggleSound.checked = false;
  updateTvAudioUI();

  if (shouldBroadcast) {
    const payload = {
      isSoundEffectsEnabled,
      is_sound_effects_enabled: isSoundEffectsEnabled,
      is_sound_enabled: isSoundEffectsEnabled,
      sound_effects_enabled: isSoundEffectsEnabled,
      room_code: (currentRoomCode || 'TRIV').toUpperCase()
    };
    try {
      channel.postMessage({ type: 'SOUND_TOGGLED', payload });
      broadcastRealtimeEvent('sound_toggled', payload);
      broadcastRealtimeEvent('sound_effects_toggled', payload);
    } catch (_) {}

    try {
      if (typeof supabase !== 'undefined' && supabase) {
        supabase.from('game_sessions').upsert({
          room_code: (currentRoomCode || 'TRIV').toUpperCase(),
          is_sound_effects_enabled: isSoundEffectsEnabled,
          updated_at: new Date().toISOString()
        }, { onConflict: 'room_code' }).then(() => {}).catch(() => {});
      }
    } catch (_) {}
  }
}

// ==========================================
// 2. NETWORK RESILIENCE & RECONNECTION BANNER
// ==========================================
let networkBannerTimeout = null;

function showNetworkStatus(status, message, autoHideMs = 3000) {
  const banner = document.getElementById('network-status-banner');
  const text = document.getElementById('network-status-text');
  if (!banner || !text) return;

  clearTimeout(networkBannerTimeout);
  banner.className = `network-status-banner ${status}`;
  text.textContent = message;
  banner.classList.remove('hidden');

  if (autoHideMs > 0) {
    networkBannerTimeout = setTimeout(() => {
      banner.classList.add('hidden');
    }, autoHideMs);
  }
}

window.addEventListener('online', () => {
  showNetworkStatus('connected', '✓ Reconnected to Network', 2500);
  if (currentRoomCode) {
    broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });
  }
});

window.addEventListener('offline', () => {
  showNetworkStatus('offline', '⚠️ Network Connection Lost', 0);
});

// Robust Host Heartbeat Engine (Epoch Timestamp-Based, Immune to Mobile OS Throttling)
let hostTargetEpochMs = 0;
let hostEngineState = 'IDLE'; // 'PRE_GAME', 'QUESTION_READING', 'QUESTION_ACTIVE', 'QUESTION_REVIEW', 'ROUND_SUMMARY'
let hostGamePlayMode = (safeStorage.getItem('bar_trivia_game_play_mode') === 'Manual') ? 'Manual' : 'Auto'; // 'Auto' (default) or 'Manual'
let hostHeartbeatInterval = null;

// Preserved Pause Snapshot for Resuming Where Left Off
let pausedHostEngineState = 'IDLE';
let pausedHostGamePlayMode = 'Auto';
let pausedRemainingQuestionSeconds = 0;
let pausedQuestionData = null;
let pausedQuestionIndex = 0;
let pausedRound = 1;

function startHostHeartbeatLoop() {
  if (hostHeartbeatInterval) clearInterval(hostHeartbeatInterval);
  hostHeartbeatInterval = setInterval(checkHostEngineTick, 200);
}

function stopHostHeartbeatLoop() {
  if (hostHeartbeatInterval) {
    clearInterval(hostHeartbeatInterval);
    hostHeartbeatInterval = null;
  }
  hostTargetEpochMs = 0;
  hostEngineState = 'IDLE';
}

// Auto Select Tracking across games
let shuffledAutoGenres = [...ALL_SPECIFIC_GENRES].sort(() => 0.5 - Math.random());

// GENRE ICON MAPPING (30 TOTAL GENRES)
const genreIconMap = {
  'Homebrewing Beer': '🍺',
  'Home Repair': '🛠️',
  'Finance': '💵',
  'Travel': '✈️',
  'Health': '🩺',
  'Music Lyrics': '🎶',
  'Pop Culture & Music': '🎵',
  'Movies & Hollywood': '🎬',
  '80s & 90s Nostalgia': '📺',
  'Science & Technology': '🧪',
  'World History': '📜',
  'World Geography': '🌍',
  'Sports & Stadiums': '⚽',
  'Beer, Wine & Spirits': '🍻',
  'Food & Culinary': '🍕',
  'Video Games & Gaming': '🎮',
  'Classic Literature': '📚',
  'Comics & Superheroes': '🦸',
  'Art & Architecture': '🎨',
  'Wildlife & Nature': '🦁',
  'Astronomy & Space': '🚀',
  'Automotive & Racing': '🏎️',
  'Rock & Roll Classics': '🎸',
  'Sitcoms & TV Dramas': '📺',
  'Internet & Meme Culture': '🌐',
  'Famous Landmarks': '🏙️',
  'Mind Benders & Riddles': '🧠',
  'Business & Brands': '💼',
  'Broadway & Theater': '🎭',
  'Mythology & Folklore': '🏛️',
  'General Knowledge': '💡',
  'Auto Select': '⚡',
  'Random': '🎲'
};

// FUNNY RESULT STATEMENTS POOLS
const funnyCorrectQuotes = [
  "Nailed it! Your brain cells are firing on all cylinders! 🧠🔥",
  "Look at you, Einstein! Did you google that under the table? 😏",
  "BAM! High score locked in! Give yourself a victory cheer! 🍺🎉",
  "Genius mode activated! The bar is in awe of your intelligence! 🚀",
  "Boom! You hit that answer like a pro pub quizzer! 🎯",
  "Correct! Somebody buy this trivia mastermind a beer! 🍻",
  "Flex those brain muscles! You got it 100% right! 💪✨"
];

const funnyWrongQuotes = [
  "Oof! Missed that one. We'll blame it on the jukebox! 🎵😅",
  "Nice try! Even Wikipedia makes mistakes sometimes... 📖😜",
  "Swing and a miss! Don't worry, the next question is your specialty! ⚾💥",
  "Wrong! But hey, confidence is 90% of the game! 😎",
  "Not quite! Blame it on the room lighting or bad advice! 💡😂",
  "Close, but no cigar! Shake it off and dominate the next round! 🔮",
  "Ouch! The trivia gods demanded a sacrifice. Next one is yours! ⚡"
];

// REAL PLAYER PURGE HELPER: Filters out mock tests and host user (todd4529)
function isFictitiousPlayer(nickname) {
  if (!nickname) return true;
  const lower = nickname.toString().trim().toLowerCase();
  if (lower.startsWith('mock-test-') || lower.startsWith('test-mock-')) return true;
  if (lower === 'host' || lower === 'host user' || lower === 'todd4529' || lower.startsWith('host-') || lower.startsWith('host_')) return true;
  const savedHostEmail = safeStorage.getItem('bar_trivia_host_email');
  if (savedHostEmail) {
    const hostUser = savedHostEmail.split('@')[0].toLowerCase();
    if (lower === hostUser || lower === savedHostEmail.toLowerCase()) return true;
  }
  return false;
}

// INITIALIZE LEADERBOARD FOR REAL PLAYERS ONLY
let playersLeaderboard = [];
let lastLeaderboardClearedEpoch = Number(safeStorage.getItem('bar_trivia_lb_cleared_at') || 0);

async function refreshHostPlayers() {
  const normRoom = (currentRoomCode || 'TRIV').trim().toUpperCase();

  // 1. Fetch fresh roster silently in background from Supabase players table
  try {
    if (isSupabaseReachable()) {
      let { data, error } = await supabase
        .from('players')
        .select('*')
        .eq('room_code', normRoom)
        .order('cumulative_score', { ascending: false });

      if (error) {
        markSupabaseUnreachable(error);
      } else if (Array.isArray(data)) {
        const realPlayers = data.filter(p => {
          if (!p || !p.nickname || isFictitiousPlayer(p.nickname)) return false;
          if (p.is_connected === false) return false;
          if (lastLeaderboardClearedEpoch > 0 && p.updated_at) {
            const updatedMs = Date.parse(p.updated_at);
            if (!isNaN(updatedMs) && updatedMs <= lastLeaderboardClearedEpoch) {
              return false; // Row was created before leaderboard was cleared
            }
          }
          return true;
        });

        if (realPlayers.length === 0) {
          playersLeaderboard = [];
        } else {
          playersLeaderboard = realPlayers.map(p => {
            const nick = (p.nickname || '').trim();
            const score = Number(p.cumulative_score ?? p.score ?? 0);
            return {
              id: p.id || nick,
              player_uid: p.player_uid || nick,
              room_code: normRoom,
              nickname: nick,
              score: score,
              cumulative_score: score,
              streak: p.streak || 0,
              is_connected: p.is_connected !== false,
            };
          });
        }
      }
    }
  } catch (err) {
    console.warn('[Leaderboard] Background refresh players error:', err);
  }

  // 2. Purge any fictitious players & quietly update host roster and leaderboard in background
  playersLeaderboard = playersLeaderboard.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));
  renderLeaderboard();
  renderHostPlayersRoster();
  updateHostEngineUI(isAutomatedEngineRunning ? 'IN PROGRESS' : (currentGameState === 'PAUSED' ? 'PAUSED' : 'NOT STARTED'));

  const hostPlayersRoom = document.getElementById('host-players-room-code');
  if (hostPlayersRoom) hostPlayersRoom.textContent = normRoom;
}

function renderHostPlayersRoster() {
  const container = document.getElementById('host-connected-players-list');
  const countBadge = document.getElementById('host-live-player-badge');
  const tabBadge = document.getElementById('host-tab-player-count');
  const statPlayers = document.getElementById('stat-players-count');
  const roomCodeEl = document.getElementById('host-players-room-code');
  const normRoom = (currentRoomCode || 'TRIV').trim().toUpperCase();

  if (roomCodeEl) {
    roomCodeEl.textContent = normRoom;
  }

  // Filter out any fictitious players
  const realPlayers = (playersLeaderboard || []).filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));

  if (countBadge) {
    countBadge.textContent = `${realPlayers.length} Active`;
  }
  if (tabBadge) {
    tabBadge.textContent = realPlayers.length;
  }
  if (statPlayers) {
    statPlayers.textContent = realPlayers.length;
  }

  if (!container) return;

  if (realPlayers.length === 0) {
    container.innerHTML = `
      <div class="host-empty-roster">
        <p class="empty-headline">No players joined yet</p>
        <small>Players can scan the TV QR code or join with room code <strong>${escapeHtml(normRoom)}</strong>.</small>
      </div>
    `;
    return;
  }

  // Sort descending by score
  const sorted = [...realPlayers].sort((a, b) => {
    const scoreA = Number(a.score ?? a.cumulative_score ?? 0);
    const scoreB = Number(b.score ?? b.cumulative_score ?? 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (a.nickname || '').localeCompare(b.nickname || '');
  });

  // Render clean list WITHOUT extra icons next to the player name (as requested by user)
  container.innerHTML = `
    <div class="host-players-roster-list">
      ${sorted.map((p, idx) => {
        const displayScore = Number(p.score ?? p.cumulative_score ?? 0);
        const topClass = idx < 3 ? `rank-${idx + 1}` : '';
        return `
          <div class="host-player-item ${topClass}">
            <div class="player-item-left">
              <span class="player-rank-badge rank-${idx + 1}">#${idx + 1}</span>
              <div class="player-info-col">
                <span class="player-name">${escapeHtml(formatPlayerNickname(p.nickname))}</span>
              </div>
            </div>
            <div class="player-row-score">
              ${displayScore} pts
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}
window.renderHostPlayersRoster = renderHostPlayersRoster;

function loadInitialPlayers() {
  refreshHostPlayers();
}
window.refreshHostPlayers = refreshHostPlayers;
window.loadInitialPlayers = loadInitialPlayers;

function openClearLeaderboardModal() {
  const overlay = document.getElementById('clear-leaderboard-modal-overlay');
  if (overlay) overlay.classList.remove('hidden');
}

function closeClearLeaderboardModal() {
  const overlay = document.getElementById('clear-leaderboard-modal-overlay');
  if (overlay) overlay.classList.add('hidden');
}

function clearHostLeaderboard() {
  openClearLeaderboardModal();
}

async function executeClearHostLeaderboard() {
  const buttonsToUpdate = [
    document.getElementById('btn-clear-leaderboard'),
    document.getElementById('btn-clear-leaderboard-bottom')
  ].filter(Boolean);

  buttonsToUpdate.forEach(b => {
    b.disabled = true;
    b.textContent = 'Clearing...';
  });

  const normRoom = (currentRoomCode || 'TRIV').trim().toUpperCase();
  const clearEpoch = Date.now();
  lastLeaderboardClearedEpoch = clearEpoch;
  safeStorage.setItem('bar_trivia_lb_cleared_at', String(clearEpoch));

  // 1. Completely clear in-memory leaderboard
  playersLeaderboard = [];

  // 2. Wipe player registration if on this device so it doesn't re-announce itself
  currentPlayer = null;
  safeStorage.removeItem('bar_trivia_player_nickname');
  const scoreVal = document.getElementById('player-score-val');
  if (scoreVal) scoreVal.textContent = '0';
  const playerDispNickname = document.getElementById('player-disp-nickname');
  if (playerDispNickname) playerDispNickname.textContent = '';

  // 3. Re-render host roster and TV leaderboard immediately to empty state
  renderLeaderboard();
  renderHostPlayersRoster();

  // 4. Delete players strictly for THIS room_code only (never touch other venues)
  await safeSupabaseWrite(async () => {
    await supabase.from('players').delete().eq('room_code', normRoom);
    await supabase.from('players').update({ is_connected: false, cumulative_score: 0 }).eq('room_code', normRoom);
    return supabase.from('game_sessions').upsert({
      room_code: normRoom,
      leaderboard_cleared_at: new Date(clearEpoch).toISOString(),
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' });
  });

  // 5. Broadcast to all clients (TV displays and player phones)
  try {
    const clearPayload = {
      leaderboard: [],
      players: [],
      room_code: normRoom,
      timestamp: clearEpoch,
      cleared_at: clearEpoch
    };
    channel.postMessage({ type: 'LEADERBOARD_UPDATED', payload: clearPayload });
    channel.postMessage({ type: 'LEADERBOARD_CLEARED', payload: clearPayload });
    broadcastRealtimeEvent('leaderboard_updated', clearPayload);
    broadcastRealtimeEvent('leaderboard_cleared', clearPayload);
  } catch (err) {
    console.warn('[Leaderboard] Broadcast clear error:', err);
  }

  // Visual confirmation on buttons (pure text, no icons)
  buttonsToUpdate.forEach(b => {
    b.textContent = 'Cleared!';
    b.disabled = true;
  });

  setTimeout(() => {
    buttonsToUpdate.forEach(b => {
      b.textContent = 'Clear Leaderboard';
      b.disabled = false;
    });
  }, 2000);
}

function onLeaderboardCleared(payload) {
  const clearEpoch = payload?.timestamp || payload?.cleared_at || Date.now();
  lastLeaderboardClearedEpoch = clearEpoch;
  safeStorage.setItem('bar_trivia_lb_cleared_at', String(clearEpoch));
  playersLeaderboard = [];
  currentPlayer = null;
  safeStorage.removeItem('bar_trivia_player_nickname');
  const scoreVal = document.getElementById('player-score-val');
  if (scoreVal) scoreVal.textContent = '0';
  const playerDispNickname = document.getElementById('player-disp-nickname');
  if (playerDispNickname) playerDispNickname.textContent = '';

  const playerEntryScreen = document.getElementById('player-entry-screen');
  const playerControllerScreen = document.getElementById('player-controller-screen');
  if (playerEntryScreen && playerControllerScreen) {
    playerEntryScreen.classList.remove('hidden');
    playerEntryScreen.style.display = '';
    playerControllerScreen.classList.add('hidden');
    playerControllerScreen.style.display = 'none';
  }

  renderLeaderboard();
  renderHostPlayersRoster();
}

window.clearHostLeaderboard = clearHostLeaderboard;
window.openClearLeaderboardModal = openClearLeaderboardModal;
window.closeClearLeaderboardModal = closeClearLeaderboardModal;
window.executeClearHostLeaderboard = executeClearHostLeaderboard;
window.onLeaderboardCleared = onLeaderboardCleared;

// PROGRESSIVE WEB APP (PWA) SUPPORT & INSTALL PROMPTS
let deferredPwaInstallPrompt = null;

function initPwaSupport() {
  const isDevHost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  // In local development, unregister any lingering service workers and purge all caches
  // so code changes, stylesheets, and UI updates reload immediately without stale browser caching!
  if (isDevHost && 'serviceWorker' in navigator) {
    navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const reg of regs) {
        reg.unregister();
        console.log('[PWA] Unregistered service worker on dev host:', reg.scope);
      }
    }).catch(() => {});
    if (window.caches) {
      caches.keys().then((keys) => {
        keys.forEach((key) => {
          caches.delete(key);
          console.log('[PWA] Cleared dev cache:', key);
        });
      }).catch(() => {});
    }
  } else if ('serviceWorker' in navigator && window.location.protocol === 'https:') {
    window.addEventListener('load', () => {
      const swPath = window.location.pathname.toLowerCase().includes('/barroomtrivia') ? '/BarRoomTrivia/sw.js' : './sw.js';
      navigator.serviceWorker.register(swPath).then((reg) => {
        console.log('[PWA] Service Worker registered with scope:', reg.scope);
        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (newWorker) {
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                newWorker.postMessage({ type: 'SKIP_WAITING' });
              }
            });
          }
        });
      }).catch((err) => {
        console.warn('[PWA] Service Worker registration failed:', err);
      });
    });
  }

  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  const isIos = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());

  const installBanner = document.getElementById('host-pwa-install-banner');
  const btnBannerInstall = document.getElementById('btn-banner-install-pwa');
  const btnBannerDismiss = document.getElementById('btn-banner-dismiss-pwa');
  const btnSettingsInstall = document.getElementById('btn-install-pwa-host');
  const iosInstructions = document.getElementById('host-pwa-ios-instructions');
  const installedBadge = document.getElementById('host-pwa-installed-badge');

  if (isStandalone) {
    if (installBanner) installBanner.classList.add('hidden');
    if (btnSettingsInstall) btnSettingsInstall.classList.add('hidden');
    if (iosInstructions) iosInstructions.classList.add('hidden');
    if (installedBadge) installedBadge.classList.remove('hidden');
    return;
  }

  // If not standalone, configure install triggers
  const isBannerDismissed = safeStorage.getItem('host_pwa_banner_dismissed') === 'true';

  if (isIos) {
    // iOS Safari does not support beforeinstallprompt; show instructional guidance
    if (btnSettingsInstall) {
      btnSettingsInstall.textContent = '📲 How to Add to Home Screen';
      btnSettingsInstall.onclick = () => {
        if (iosInstructions) {
          iosInstructions.classList.toggle('hidden');
          iosInstructions.scrollIntoView({ behavior: 'smooth' });
        }
      };
    }
    if (installBanner && !isBannerDismissed) {
      installBanner.classList.remove('hidden');
      if (btnBannerInstall) {
        btnBannerInstall.textContent = 'How to Add';
        btnBannerInstall.onclick = () => {
          alert('To add to Home Screen:\n1. Tap the Share button at bottom of Safari\n2. Scroll down and tap "Add to Home Screen"');
        };
      }
    }
  } else {
    // Android / Desktop Chrome support beforeinstallprompt
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPwaInstallPrompt = e;
      if (installBanner && !isBannerDismissed) {
        installBanner.classList.remove('hidden');
      }
      if (btnSettingsInstall) {
        btnSettingsInstall.classList.remove('hidden');
      }
    });

    const triggerInstall = () => {
      if (deferredPwaInstallPrompt) {
        deferredPwaInstallPrompt.prompt();
        deferredPwaInstallPrompt.userChoice.then((choiceResult) => {
          if (choiceResult.outcome === 'accepted') {
            console.log('[PWA] User accepted the install prompt');
            if (installBanner) installBanner.classList.add('hidden');
            if (installedBadge) installedBadge.classList.remove('hidden');
            if (btnSettingsInstall) btnSettingsInstall.classList.add('hidden');
          }
          deferredPwaInstallPrompt = null;
        });
      } else {
        alert('To install this app on your device:\nOpen your browser menu (⋮) and tap "Install App" or "Add to Home screen".');
      }
    };

    if (btnBannerInstall) btnBannerInstall.onclick = triggerInstall;
    if (btnSettingsInstall) btnSettingsInstall.onclick = triggerInstall;
  }

  if (btnBannerDismiss) {
    btnBannerDismiss.onclick = () => {
      if (installBanner) installBanner.classList.add('hidden');
      safeStorage.setItem('host_pwa_banner_dismissed', 'true');
    };
  }

  window.addEventListener('appinstalled', () => {
    console.log('[PWA] Host app successfully installed');
    if (installBanner) installBanner.classList.add('hidden');
    if (installedBadge) installedBadge.classList.remove('hidden');
    if (btnSettingsInstall) btnSettingsInstall.classList.add('hidden');
    if (iosInstructions) iosInstructions.classList.add('hidden');
  });
}

// MAIN APP INITIALIZER
function initApp() {
  initPwaSupport();
  initOpenTdbToken();
  syncWeeklyTriviaInBackground();
  initNavigation();
  initAuthView();
  initQrCodes();
  initHostControls();
  initHostAdSettings();
  initPlayerControls();
  initTvModeToggle();
  initBroadcastChannelListeners();
  const initialActiveView = document.body.getAttribute('data-view') || 'marketing';
  if (initialActiveView !== 'marketing') {
    ensureRealtimeEngineStarted();
  }
  initIndicatorClicks();
  
  onVenueNameUpdated({ venueName: currentVenueName });
  if (customBarLogoUrl) {
    onLogoUpdated({ logoUrl: customBarLogoUrl });
    updateHostLogoPreview(customBarLogoUrl);
  }

  const savedNick = safeStorage.getItem('bar_trivia_player_nickname');
  if (savedNick && isFictitiousPlayer(savedNick)) {
    safeStorage.removeItem('bar_trivia_player_nickname');
  }
  playersLeaderboard = playersLeaderboard.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));

  loadAdSlidesAndInit();
  startPromoCarouselRotation();
  startLeaderboardAutoScroll();
  renderLeaderboard();
  if ((document.body.getAttribute('data-view') || 'marketing') !== 'marketing') {
    loadInitialPlayers();
  }
  // Background sync roster continuously in background without polling on marketing landing page
  setInterval(() => {
    if ((document.body.getAttribute('data-view') || 'marketing') !== 'marketing' && isSupabaseReachable()) {
      loadInitialPlayers();
    }
  }, 20000);
}

// HOST AUTHENTICATION LOGIC (Mobile & Web)
function initAuthView() {
  const form = document.getElementById('form-host-auth');
  const emailInput = document.getElementById('auth-email-input');
  const passwordInput = document.getElementById('auth-password-input');
  const btnSubmit = document.getElementById('btn-submit-auth');
  const btnToggleSignMode = document.getElementById('btn-toggle-sign-mode');
  const btnGoogle = document.getElementById('btn-oauth-google');
  const btnApple = document.getElementById('btn-oauth-apple');
  const alertBox = document.getElementById('auth-status-alert');
  const tvCodePill = document.getElementById('auth-tv-code-pill');
  const tvCodeLabel = document.getElementById('auth-tv-code-label');
  const subtitleText = document.getElementById('auth-subtitle-text');

  let isSignUpMode = false;

  // Extract device_token and user_code from query params, hash or pathname
  const urlParams = new URLSearchParams(window.location.search);
  const hashQuery = window.location.hash.includes('?')
    ? window.location.hash.split('?')[1]
    : (window.location.hash.startsWith('#') && window.location.hash.includes('=') ? window.location.hash.substring(1) : '');
  const hashParams = new URLSearchParams(hashQuery);

  let deviceToken = urlParams.get('device_token') || urlParams.get('deviceToken') || hashParams.get('device_token') || hashParams.get('deviceToken');
  let userCode = urlParams.get('user_code') || urlParams.get('userCode') || urlParams.get('room') || urlParams.get('room_id') || hashParams.get('user_code') || hashParams.get('userCode') || hashParams.get('room') || hashParams.get('room_id');

  // Ensure email input is not pre-filled
  if (emailInput) {
    emailInput.value = '';
  }

  if (userCode) {
    currentRoomCode = userCode.trim().toUpperCase();
    safeStorage.setItem('bar_trivia_current_room', currentRoomCode);
    rebindBroadcastChannelForRoom(currentRoomCode);
    if (tvCodeLabel && tvCodePill) {
      tvCodeLabel.textContent = userCode;
      tvCodePill.classList.remove('hidden');
    }
  }

  // If the host already has an active saved session on this device and scanned a TV QR code,
  // automatically pair and open Host Controls without asking them to sign in again.
  const requestedView = (urlParams.get('view') || hashParams.get('view') || '').toLowerCase();
  const isTvAuthRoute = Boolean(deviceToken) ||
    window.location.pathname.toLowerCase().includes('/tv-auth') ||
    window.location.hash.toLowerCase().includes('tv-auth') ||
    requestedView === 'auth';

  if (isTvAuthRoute) {
    supabase.auth.getSession().then(({ data }) => {
      const existingUser = data?.session?.user;
      if (existingUser) {
        supabaseUnreachableUntilMs = 0;
        broadcastDeviceAuth(existingUser);
      }
    }).catch(() => {});
  }

  function showAlert(msg, isError = true) {
    if (!alertBox) return;
    alertBox.textContent = msg;
    alertBox.className = `auth-alert ${isError ? 'error' : 'success'}`;
    alertBox.classList.remove('hidden');
  }

  function hideAlert() {
    if (alertBox) alertBox.classList.add('hidden');
  }

  btnToggleSignMode?.addEventListener('click', (e) => {
    e.preventDefault();
    isSignUpMode = !isSignUpMode;
    if (isSignUpMode) {
      subtitleText.textContent = 'Create a Host Account to Connect TV';
      btnSubmit.textContent = 'CREATE ACCOUNT & CONNECT TV';
      btnToggleSignMode.innerHTML = 'Already have an account? <strong>Sign In</strong>';
    } else {
      subtitleText.textContent = 'Sign In as Host to Connect TV Display';
      btnSubmit.textContent = 'SIGN IN & CONNECT TV';
      btnToggleSignMode.innerHTML = "Don't have an account? <strong>Sign Up</strong>";
    }
  });

  // Pre-subscribe Realtime channels immediately so websocket is warm
  const activeToken = deviceToken || `tv_auth_${Date.now()}`;
  const authChannel = supabase.channel(`device_auth_${activeToken}`);
  authChannel.subscribe();
  const roomChannel = supabase.channel('room_TRIV');
  roomChannel.subscribe();
  let userCodeChannel = null;
  if (userCode) {
    userCodeChannel = supabase.channel(`room_${userCode.trim().toUpperCase()}`);
    userCodeChannel.subscribe();
  }
  const globalChannel = supabase.channel('tv_pairing');
  globalChannel.subscribe();

  function broadcastDeviceAuth(user) {
    const token = activeToken;
    const targetRoom = (userCode || currentRoomCode || 'TRIV').trim().toUpperCase();
    const payload = {
      device_token: token,
      user_id: user.id,
      user_code: targetRoom,
      room_code: targetRoom,
      is_ad_mode_active: isAdModeActive,
      isAdModeActive: isAdModeActive,
      user_info: {
        email: user.email || 'Host User',
        display_name: user.user_metadata?.display_name || user.email?.split('@')[0] || 'Host',
      },
      timestamp: new Date().toISOString()
    };

    function sendAll() {
      try {
        authChannel.send({
          type: 'broadcast',
          event: 'device_authorized',
          payload
        });
        roomChannel.send({
          type: 'broadcast',
          event: 'device_authorized',
          payload
        });
        userCodeChannel?.send({
          type: 'broadcast',
          event: 'device_authorized',
          payload
        });
        globalChannel.send({
          type: 'broadcast',
          event: 'device_authorized',
          payload
        });
      } catch (err) {
        console.warn('Realtime broadcast error:', err);
      }

      // Also publish via direct MQTT device token topic so TV receives instantly
      if (mqttClient && mqttClient.connected) {
        try {
          const jsonStr = JSON.stringify({
            ...payload,
            event: 'device_authorized',
            type: 'DEVICE_AUTHORIZED'
          });
          mqttClient.publish(`device_auth_${token}`, jsonStr);
          mqttClient.publish(`barrooms_trivia/room_${targetRoom}`, jsonStr);
          mqttClient.publish('barrooms_trivia/room_TRIV', jsonStr);
          mqttClient.publish('tv_pairing', jsonStr);
        } catch (e) {
          console.warn('[MQTT device auth publish error]:', e);
        }
      }

      try {
        broadcastRealtimeEvent('device_authorized', payload);
      } catch (_) {}

      try {
        channel.postMessage({
          type: 'DEVICE_AUTHORIZED',
          ...payload
        });
      } catch (_) {}
    }

    // Upsert into game_sessions strictly for targetRoom with valid UUID host_id only
    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: targetRoom,
      host_id: isUuid(user.id) ? user.id : null,
      status: 'waiting_for_host',
      is_ad_mode_active: isAdModeActive,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));

    // Send immediately and retry briefly
    sendAll();
    setTimeout(sendAll, 400);
    setTimeout(sendAll, 1200);

    // If host has ads active or custom slides loaded before starting game, broadcast immediately and again after TV finishes pairing transition
    if (isAdModeActive || (customAdSlides && customAdSlides.length > 0)) {
      if (customAdSlides && customAdSlides.length > 0) {
        broadcastAdSlidesUpdated();
        setTimeout(() => broadcastAdSlidesUpdated(), 1800);
      } else {
        broadcastAdModeChange();
        setTimeout(() => broadcastAdModeChange(), 1800);
      }
      syncTvSignageDisplay();
    }

    // Show success and transition to Host Panel
    showAlert('TV Connected! Opening Host Controls...', false);
    if (btnSubmit) btnSubmit.textContent = 'CONNECTED! OPENING...';
    setTimeout(() => {
      switchView('host');
    }, 700);
  }

  let isAuthActionInFlight = false;
  function resetAuthButtons() {
    isAuthActionInFlight = false;
    if (btnSubmit) {
      btnSubmit.disabled = false;
      btnSubmit.textContent = isSignUpMode ? 'CREATE ACCOUNT & CONNECT TV' : 'SIGN IN & CONNECT TV';
    }
  }
  window.resetAuthViewButtons = resetAuthButtons;

  async function handleAuthAction(e) {
    if (e) e.preventDefault();
    if (isAuthActionInFlight) return;
    hideAlert();
    const email = (emailInput?.value || '').trim();
    const password = passwordInput?.value || '';

    if (!email || !password) {
      showAlert('Please enter both your email address and password.', true);
      return;
    }
    if (isSignUpMode && password.length < 6) {
      showAlert('Password must be at least 6 characters long.', true);
      return;
    }

    isAuthActionInFlight = true;
    if (btnSubmit) {
      btnSubmit.disabled = true;
      btnSubmit.textContent = isSignUpMode ? 'CREATING...' : 'SIGNING IN...';
    }

    try {
      let authRes = isSignUpMode
        ? await supabase.auth.signUp({ email, password })
        : await supabase.auth.signInWithPassword({ email, password });

      if (isSignUpMode && authRes?.data?.user && !authRes?.data?.session) {
        const signInRes = await supabase.auth.signInWithPassword({ email, password });
        if (signInRes?.data?.user && !signInRes?.error) {
          authRes = signInRes;
        }
      }

      if (authRes?.error || !authRes?.data?.user) {
        const errMsg = authRes?.error?.message || 'Invalid email or password. Please check your credentials and try again.';
        markSupabaseUnreachable(authRes?.error);
        showAlert(errMsg, true);
        resetAuthButtons();
        return;
      }

      const authUser = authRes.data.user;
      supabaseUnreachableUntilMs = 0;
      safeStorage.setItem('bar_trivia_host_email', email);
      safeStorage.setItem('bar_trivia_host_id', authUser.id);
      broadcastDeviceAuth(authUser);
    } catch (err) {
      markSupabaseUnreachable(err);
      showAlert('Unable to reach the sign-in server right now. Please check your internet connection and try again.', true);
      resetAuthButtons();
    }
  }

  // Expose handlers globally
  window.handleHostAuthSubmit = handleAuthAction;

  // Ensure inputs are interactive and clean
  if (emailInput) {
    emailInput.disabled = false;
    emailInput.readOnly = false;
  }
  if (passwordInput) {
    passwordInput.disabled = false;
    passwordInput.readOnly = false;
  }

  // Attach single clean DOM event listener (form submit handles Enter & submit button click)
  form?.addEventListener('submit', handleAuthAction);
}

// TV DISPLAY MODE TOGGLE (PROMO CAROUSEL VS LIVE QUESTION STAGE)
function initTvModeToggle() {
  const btnPromo = document.getElementById('btn-tv-toggle-promo');
  const btnLive = document.getElementById('btn-tv-toggle-live');
  const tvPromoScreen = document.getElementById('tv-promo-screen');
  const tvLiveGrid = document.getElementById('tv-live-grid');

  btnPromo?.addEventListener('click', (e) => {
    e.preventDefault();
    btnPromo.classList.add('active');
    btnLive?.classList.remove('active');
    tvLiveGrid?.classList.add('hidden');

    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    const allSlides = getAllActiveAdSlides();
    if (isAdModeActive && allSlides.length > 0) {
      if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
      if (tvAdScreen) tvAdScreen.classList.remove('hidden');
      startTvAdSignageRotation();
    } else {
      if (tvAdScreen) tvAdScreen.classList.add('hidden');
      stopTvAdSignageRotation();
      tvPromoScreen?.classList.remove('hidden');
    }
  });

  btnLive?.addEventListener('click', (e) => {
    e.preventDefault();
    btnLive?.classList.add('active');
    btnPromo?.classList.remove('active');
    tvPromoScreen?.classList.add('hidden');
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    tvLiveGrid?.classList.remove('hidden');

    if (currentQuestionData) {
      const now = Date.now();
      const remainingSecs = (timerEndsAtGlobalMs && (timerEndsAtGlobalMs - now) > 2000)
        ? Math.ceil((timerEndsAtGlobalMs - now) / 1000)
        : (remainingTimerSeconds > 2 ? remainingTimerSeconds : (hostGamePlayMode === 'Manual' ? 20 : (Number(selectedQuestionDuration) || 90)));

      onQuestionStart({
        questionData: currentQuestionData,
        roundNumber: currentRound,
        questionNumberInRound: (currentQuestionIndex % 10) + 1,
        durationSeconds: remainingSecs,
        difficulty: selectedDifficulty
      });
    }
  });

  const btnTvSound = document.getElementById('btn-tv-toggle-sound');
  btnTvSound?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ctx = getAudioContext();
    if (!isSoundEffectsEnabled || !ctx || ctx.state === 'suspended') {
      unlockAudioContext(true);
    } else {
      setSoundEffectsEnabled(false, true);
      updateTvAudioUI();
    }
  });

  const banner = document.getElementById('tv-audio-unlock-banner');
  const btnUnlock = document.getElementById('btn-tv-unlock-audio');
  banner?.addEventListener('click', () => {
    unlockAudioContext(true);
  });
  btnUnlock?.addEventListener('click', (e) => {
    e.stopPropagation();
    unlockAudioContext(true);
  });

  const tvView = document.getElementById('view-tv');
  tvView?.addEventListener('click', (e) => {
    if (e.target.closest('#btn-tv-back') || e.target.closest('#btn-tv-toggle-sound') || e.target.closest('#btn-tv-toggle-promo') || e.target.closest('#btn-tv-toggle-live') || e.target.closest('.tv-exit-dialog-card') || e.target.closest('.tv-host-qr-card')) return;
    const ctx = getAudioContext();
    if (!ctx || ctx.state === 'suspended') {
      unlockAudioContext(true);
    }
  });

  updateTvAudioUI();
  initTvExitAndRecoveryMenu();
}

// TV EXIT APPLICATION & HOST CONTROL QR RECOVERY MODAL
function initTvExitAndRecoveryMenu() {
  const btnTvBack = document.getElementById('btn-tv-back');
  const tvExitOverlay = document.getElementById('tv-exit-dialog-overlay');
  const btnTvExitYes = document.getElementById('btn-tv-exit-yes');
  const btnTvExitCancel = document.getElementById('btn-tv-exit-cancel');
  const btnTvShowHostQr = document.getElementById('btn-tv-show-host-qr');
  const tvHostQrOverlay = document.getElementById('tv-host-qr-modal-overlay');
  const btnTvCloseHostQr = document.getElementById('btn-tv-close-host-qr');
  const btnTvCloseEmptyHostQr = document.getElementById('btn-tv-close-empty-host-qr');
  const tvHostQrActiveCard = document.getElementById('tv-host-qr-active-card');
  const tvHostQrEmptyCard = document.getElementById('tv-host-qr-empty-card');
  const tvHostQrCanvas = document.getElementById('tv-host-qr-canvas');
  const tvHostQrUrlText = document.getElementById('tv-host-qr-url-text');
  const tvHostQrRoomPill = document.getElementById('tv-host-qr-room-pill');
  const tvHostQrRoundPill = document.getElementById('tv-host-qr-round-pill');
  const tvHostQrEmptyRoom = document.getElementById('tv-host-qr-empty-room');

  function openTvExitDialog() {
    if (tvExitOverlay) {
      tvExitOverlay.classList.remove('hidden');
      setTimeout(() => {
        btnTvExitCancel?.focus();
      }, 30);
    }
  }

  function closeTvExitDialog() {
    if (tvExitOverlay) tvExitOverlay.classList.add('hidden');
  }

  function showTvHostQrRecovery() {
    closeTvExitDialog();
    const hostBaseUrl = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? window.location.origin
      : (window.location.origin || 'https://barroomstrivia.com');
    const hostUrl = `${hostBaseUrl}/?view=host&room=${currentRoomCode}`;

    const isRunning = isAutomatedEngineRunning ||
      (currentQuestionData !== null) ||
      (currentGameState === 'IN PROGRESS' || currentGameState === 'QUESTION_ACTIVE' || currentGameState === 'PRE_GAME') ||
      (hostEngineState && hostEngineState !== 'IDLE');

    if (isRunning) {
      if (tvHostQrRoomPill) tvHostQrRoomPill.textContent = `ROOM: ${currentRoomCode}`;
      if (tvHostQrRoundPill) tvHostQrRoundPill.textContent = `ROUND ${currentRound || 1}`;
      if (tvHostQrUrlText) tvHostQrUrlText.textContent = hostUrl;
      if (tvHostQrCanvas) {
        QRCode.toCanvas(tvHostQrCanvas, hostUrl, { width: 200, margin: 1 }, (err) => {
          if (err) console.error('Host QR render error:', err);
        });
      }
      if (tvHostQrActiveCard) tvHostQrActiveCard.classList.remove('hidden');
      if (tvHostQrEmptyCard) tvHostQrEmptyCard.classList.add('hidden');
    } else {
      if (tvHostQrEmptyRoom) tvHostQrEmptyRoom.textContent = currentRoomCode;
      if (tvHostQrActiveCard) tvHostQrActiveCard.classList.add('hidden');
      if (tvHostQrEmptyCard) tvHostQrEmptyCard.classList.remove('hidden');
    }

    if (tvHostQrOverlay) {
      tvHostQrOverlay.classList.remove('hidden');
      setTimeout(() => {
        (isRunning ? btnTvCloseHostQr : btnTvCloseEmptyHostQr)?.focus();
      }, 30);
    }
  }

  function closeTvHostQrRecovery() {
    if (tvHostQrOverlay) tvHostQrOverlay.classList.add('hidden');
  }

  btnTvBack?.addEventListener('click', (e) => {
    e.preventDefault();
    openTvExitDialog();
  });

  btnTvExitCancel?.addEventListener('click', closeTvExitDialog);
  btnTvExitYes?.addEventListener('click', () => {
    closeTvExitDialog();
    try {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    } catch (_) {}

    // 1. Terminate all active running intervals, audio, and loops
    isAutomatedEngineRunning = false;
    isLocalHostEngineMaster = false;
    currentGameState = 'EXITED';
    clearInterval(countdownInterval);
    clearInterval(modalCountdownInterval);
    clearInterval(tvNextQCountdownInterval);
    clearInterval(winnerCountdownInterval);
    clearInterval(playerInterQuestionInterval);
    clearInterval(hostHeartbeatInterval);
    clearTimeout(autoEngineTimeout);
    clearTimeout(tvWinnerOverlayTimeout);
    stopHostHeartbeatLoop();
    stopTvAdSignageRotation();

    // 2. Hide all TV ad/promo/live/modal layers and display dedicated Application Closed screen
    const tvAdEl = document.getElementById('tv-ad-signage-screen');
    const tvPromoEl = document.getElementById('tv-promo-screen');
    const tvLiveEl = document.getElementById('tv-live-grid');
    const tvWinnerEl = document.getElementById('tv-winner-modal-overlay');
    const tvHostQrEl = document.getElementById('tv-host-qr-modal-overlay');
    if (tvAdEl) tvAdEl.classList.add('hidden');
    if (tvPromoEl) tvPromoEl.classList.add('hidden');
    if (tvLiveEl) tvLiveEl.classList.add('hidden');
    if (tvWinnerEl) tvWinnerEl.classList.add('hidden');
    if (tvHostQrEl) tvHostQrEl.classList.add('hidden');

    const exitedScreen = document.getElementById('tv-exited-screen');
    if (exitedScreen) {
      exitedScreen.classList.remove('hidden');
      exitedScreen.style.display = 'flex';
      setTimeout(() => document.getElementById('btn-reopen-app')?.focus(), 30);
    } else {
      document.body.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;background:#0a0b10;color:#fff;text-align:center;font-family:sans-serif;padding:24px;">
          <div style="font-size:56px;margin-bottom:16px;">👋</div>
          <h1 style="font-size:26px;font-weight:900;letter-spacing:1px;margin-bottom:8px;">APPLICATION CLOSED</h1>
          <p style="color:rgba(255,255,255,0.7);max-width:440px;line-height:1.5;margin-bottom:24px;">You have exited Bar Rooms Trivia. You may now safely close this window or return home.</p>
          <button onclick="location.reload()" style="background:#00e5ff;color:#000;font-weight:900;border:none;padding:12px 24px;border-radius:12px;font-size:15px;cursor:pointer;">Restart App</button>
        </div>
      `;
    }

    // 3. Only attempt native app exit if running in a WebView/Cordova wrapper (never window.open('_self'))
    if (typeof navigator !== 'undefined' && navigator.app && typeof navigator.app.exitApp === 'function') {
      try {
        navigator.app.exitApp();
      } catch (_) {}
    }
  });

  const btnReopenApp = document.getElementById('btn-reopen-app');
  btnReopenApp?.addEventListener('click', () => {
    const exitedScreen = document.getElementById('tv-exited-screen');
    if (exitedScreen) {
      exitedScreen.classList.add('hidden');
      exitedScreen.style.display = '';
    }
    currentGameState = 'LOBBY';
    switchView('tv');
  });
  btnTvShowHostQr?.addEventListener('click', showTvHostQrRecovery);
  btnTvCloseHostQr?.addEventListener('click', closeTvHostQrRecovery);
  btnTvCloseEmptyHostQr?.addEventListener('click', closeTvHostQrRecovery);

  window.addEventListener('keydown', (e) => {
    if (document.body.getAttribute('data-view') !== 'tv') return;
    const isExitOpen = tvExitOverlay && !tvExitOverlay.classList.contains('hidden');
    const isHostQrOpen = tvHostQrOverlay && !tvHostQrOverlay.classList.contains('hidden');

    if (e.key === 'Escape' || e.key === 'Backspace' || e.key === 'GoBack') {
      if (isHostQrOpen) {
        e.preventDefault();
        closeTvHostQrRecovery();
      } else if (isExitOpen) {
        e.preventDefault();
        closeTvExitDialog();
      } else if (e.key === 'Escape' || e.key === 'GoBack') {
        e.preventDefault();
        openTvExitDialog();
      }
      return;
    }

    if (isHostQrOpen && (e.key === 'Enter' || e.key === 'NumpadEnter' || e.key === 'Select')) {
      e.preventDefault();
      closeTvHostQrRecovery();
      return;
    }

    const exitedScreen = document.getElementById('tv-exited-screen');
    if (exitedScreen && !exitedScreen.classList.contains('hidden') && (e.key === 'Enter' || e.key === 'NumpadEnter' || e.key === 'Select')) {
      e.preventDefault();
      document.getElementById('btn-reopen-app')?.click();
      return;
    }

    if (isExitOpen) {
      const activeEl = document.activeElement;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        btnTvExitCancel?.focus();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        btnTvExitYes?.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        btnTvShowHostQr?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        btnTvExitCancel?.focus();
      } else if (e.key === 'Enter' || e.key === 'NumpadEnter' || e.key === 'Select') {
        e.preventDefault();
        if (activeEl === btnTvExitYes) {
          btnTvExitYes.click();
        } else if (activeEl === btnTvShowHostQr) {
          btnTvShowHostQr.click();
        } else {
          btnTvExitCancel?.click();
        }
      }
    }
  });

  // Allow Escape key to dismiss Host modals cleanly
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const manualModal = document.getElementById('host-manual-modal-overlay');
    if (manualModal && !manualModal.classList.contains('hidden')) {
      closeHostManualModal();
      return;
    }
    const clearModal = document.getElementById('clear-leaderboard-modal-overlay');
    if (clearModal && !clearModal.classList.contains('hidden')) {
      closeClearLeaderboardModal();
    }
  });
}

// 1. NAVIGATION ROUTING & INSTANT VIEW SWITCHING
function switchView(viewName, pushHistory = true) {
  if (!viewName) return;
  if (viewName === 'lobby') viewName = 'auth';

  // Toggle player mode on body
  document.body.classList.toggle('player-mode', viewName === 'player');
  document.body.setAttribute('data-view', viewName);

  if (viewName !== 'marketing') {
    ensureRealtimeEngineStarted();
  }
  if (viewName === 'auth' && typeof window.resetAuthViewButtons === 'function') {
    window.resetAuthViewButtons();
  }
  if (pushHistory && typeof history !== 'undefined' && history.pushState) {
    try {
      const nextParams = new URLSearchParams(window.location.search);
      if (viewName === 'marketing') {
        nextParams.delete('view');
      } else {
        nextParams.set('view', viewName);
        if (currentRoomCode) nextParams.set('room', currentRoomCode);
      }
      const queryStr = nextParams.toString();
      const targetUrl = queryStr ? `${window.location.pathname}?${queryStr}` : window.location.pathname;
      if (targetUrl !== window.location.pathname + window.location.search) {
        history.pushState({ view: viewName }, '', targetUrl);
      }
    } catch (_) {}
  }

  // 1. Toggle panel visibility
  const panels = document.querySelectorAll('.view-panel');
  panels.forEach(panel => {
    const isTarget = (panel.id === `view-${viewName}`);
    if (isTarget) {
      panel.classList.add('active');
      // Auth panel uses flex layout; others use block
      panel.style.display = (panel.id === 'view-auth') ? 'flex' : 'block';
    } else {
      panel.classList.remove('active');
      panel.style.display = 'none';
    }
  });

  // 2. Toggle top nav tab active state
  const navBtns = document.querySelectorAll('.nav-btn');
  navBtns.forEach(btn => {
    const isMatch = (btn.getAttribute('data-view') === viewName);
    btn.classList.toggle('active', isMatch);
  });

  // 3. Scroll to top
  window.scrollTo(0, 0);

  // 4. TV View specific behavior: Show Live Stage or Ad Signage when switching to TV
  if (viewName === 'tv') {
    updateTvAudioUI();
    const tvPromoScreen = document.getElementById('tv-promo-screen');
    const tvLiveGrid = document.getElementById('tv-live-grid');
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    const btnPromo = document.getElementById('btn-tv-toggle-promo');
    const btnLive = document.getElementById('btn-tv-toggle-live');

    const isPaused = (currentGameState === 'PAUSED' || hostEngineState === 'PAUSED');
    const isIntermission = (currentGameState === 'ROUND_SUMMARY' || hostEngineState === 'ROUND_SUMMARY');
    const isGameRunning = isAutomatedEngineRunning ||
      currentGameState === 'QUESTION_ACTIVE' ||
      currentGameState === 'QUESTION_READING' ||
      currentGameState === 'QUESTION_REVIEW' ||
      currentGameState === 'PRE_GAME' ||
      currentGameState === 'COUNTDOWN' ||
      currentGameState === 'TRANSITIONING' ||
      (hostEngineState && hostEngineState !== 'IDLE' && hostEngineState !== 'ROUND_SUMMARY');

    if (isGameRunning && !isPaused && !isIntermission) {
      if (tvAdScreen) tvAdScreen.classList.add('hidden');
      if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
      if (tvLiveGrid) {
        tvLiveGrid.classList.remove('hidden');
        initQrCodes();
      }
      if (btnLive) btnLive.classList.add('active');
      if (btnPromo) btnPromo.classList.remove('active');
      stopTvAdSignageRotation();

      if (currentQuestionData && (currentGameState === 'QUESTION_ACTIVE' || currentGameState === 'QUESTION_READING')) {
        const now = Date.now();
        const remainingSecs = (timerEndsAtGlobalMs && (timerEndsAtGlobalMs - now) > 2000)
          ? Math.ceil((timerEndsAtGlobalMs - now) / 1000)
          : (remainingTimerSeconds > 2 ? remainingTimerSeconds : (hostGamePlayMode === 'Manual' ? 20 : (Number(selectedQuestionDuration) || 90)));

        onQuestionStart({
          questionData: currentQuestionData,
          roundNumber: currentRound,
          questionNumberInRound: (currentQuestionIndex % 10) + 1,
          durationSeconds: remainingSecs,
          difficulty: selectedDifficulty
        });
      }
    } else {
      syncTvSignageDisplay();
    }
  }

  // 4b. Player View specific behavior: Show active question immediately if game in progress
  if (viewName === 'player') {
    hideWinnerModals();
    hideResultModal();
    hideInterQuestionCountdown();
    if (currentQuestionData && (currentGameState === 'QUESTION_ACTIVE' || currentGameState === 'QUESTION_READING')) {
      const now = Date.now();
      const remainingSecs = (timerEndsAtGlobalMs && (timerEndsAtGlobalMs - now) > 2000)
        ? Math.ceil((timerEndsAtGlobalMs - now) / 1000)
        : (remainingTimerSeconds > 2 ? remainingTimerSeconds : (hostGamePlayMode === 'Manual' ? 20 : (Number(selectedQuestionDuration) || 90)));

      onQuestionStart({
        questionData: currentQuestionData,
        roundNumber: currentRound,
        questionNumberInRound: (currentQuestionIndex % 10) + 1,
        durationSeconds: remainingSecs,
        totalTimerDuration: hostGamePlayMode === 'Manual' ? 20 : (selectedQuestionDuration || 90),
        difficulty: selectedDifficulty
      });
    }
  }

  // 4c. Host View specific behavior: push saved local custom ads to the active room & TV
  if (viewName === 'host') {
    if (customAdSlides && customAdSlides.length > 0) {
      broadcastAdSlidesUpdated();
    } else if (isAdModeActive) {
      broadcastAdModeChange();
    }
  }

  // 5. Update venue & logo
  onVenueNameUpdated({ venueName: currentVenueName });
  if (customBarLogoUrl) {
    onLogoUpdated({ logoUrl: customBarLogoUrl });
  }

  // 6. Broadcast state sync
  try {
    channel.postMessage({ type: 'REQUEST_STATE_SYNC' });
  } catch (e) {
    console.warn('Broadcast channel sync bypassed:', e);
  }
}

// Expose switchView globally
window.switchView = switchView;

function initNavigation() {
  const navBtns = document.querySelectorAll('.nav-btn');
  const targetCards = document.querySelectorAll('.target-card');
  const popoutPlayerBtn = document.getElementById('btn-popout-player');
  const popoutTvBtn = document.getElementById('btn-popout-tv');

  navBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const v = btn.getAttribute('data-view');
      if (v) switchView(v);
    });
  });

  document.querySelectorAll('[data-nav-view]').forEach(link => {
    link.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const targetView = link.getAttribute('data-nav-view');
      if (!targetView) return;
      e.preventDefault();
      switchView(targetView);
    });
  });

  ['stat-pill-timer', 'stat-pill-diff'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        el.click();
      }
    });
  });

  targetCards.forEach(card => {
    card.addEventListener('click', (e) => {
      e.preventDefault();
      const v = card.getAttribute('data-view');
      if (v) switchView(v);
    });
  });

  // Browser Back / Forward button support
  window.addEventListener('popstate', (e) => {
    const view = e.state?.view || new URLSearchParams(window.location.search).get('view') || 'marketing';
    switchView(view, false);
  });

  popoutPlayerBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    const basePath = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '');
    window.open(`${window.location.origin}${basePath}/?view=player`, '_blank', 'width=420,height=800');
  });

  popoutTvBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    const basePath = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '');
    window.open(`${window.location.origin}${basePath}/?view=tv`, '_blank', 'width=1280,height=720');
  });

  // Initial load view resolution (supports search query params, hash-based query params, and subpaths)
  const urlParams = new URLSearchParams(window.location.search);
  const hashQuery = window.location.hash.includes('?')
    ? window.location.hash.split('?')[1]
    : (window.location.hash.startsWith('#') && window.location.hash.includes('=') ? window.location.hash.substring(1) : '');
  const hashParams = new URLSearchParams(hashQuery);

  const roomParam = urlParams.get('room') || urlParams.get('room_id') || urlParams.get('user_code') || hashParams.get('room') || hashParams.get('room_id') || hashParams.get('user_code');
  const deviceToken = urlParams.get('device_token') || urlParams.get('deviceToken') || hashParams.get('device_token') || hashParams.get('deviceToken') || (window.location.hash.includes('device_token=') ? 'yes' : null);
  if (roomParam) {
    currentRoomCode = roomParam.toUpperCase().replace(/[^A-Z0-9-]/g, '');
    rebindBroadcastChannelForRoom(currentRoomCode);
    const roomInput = document.getElementById('input-room-code');
    const lockBadge = document.getElementById('room-code-locked-badge');
    if (roomInput) {
      roomInput.value = currentRoomCode;
      roomInput.readOnly = true;
      roomInput.classList.add('input-locked');
      roomInput.setAttribute('title', 'Room code locked via QR code scan');
    }
    if (lockBadge) lockBadge.classList.remove('hidden');
    setTimeout(() => {
      const nickInput = document.getElementById('input-nickname');
      if (nickInput && document.body.getAttribute('data-view') === 'player') {
        nickInput.focus();
      }
    }, 200);
  } else {
    const roomInput = document.getElementById('input-room-code');
    const lockBadge = document.getElementById('room-code-locked-badge');
    if (roomInput) {
      roomInput.readOnly = false;
      roomInput.classList.remove('input-locked');
    }
    if (lockBadge) lockBadge.classList.add('hidden');
  }

  const viewParam = urlParams.get('view') || hashParams.get('view');
  const pathname = window.location.pathname.toLowerCase();
  const isPlayPath = pathname.endsWith('/play') || pathname.includes('/play/') || window.location.hash.includes('/play');
  const isTvPath = pathname.endsWith('/tv') || pathname.includes('/tv/') || window.location.hash.includes('/tv');
  const isHostPath = pathname.endsWith('/host') || pathname.includes('/host/') || window.location.hash.includes('/host');
  const isTvAuth = pathname.includes('/tv-auth') || window.location.hash.includes('tv-auth') || !!deviceToken;

  if (viewParam && ['tv', 'player', 'host', 'auth', 'marketing'].includes(viewParam)) {
    switchView(viewParam);
  } else if (isTvAuth) {
    switchView('auth');
  } else if (isTvPath) {
    switchView('tv');
  } else if (isHostPath) {
    switchView('host');
  } else if (isPlayPath || (roomParam && !deviceToken)) {
    switchView('player');
  } else {
    switchView('marketing');
  }
}

// Global click delegate to catch inner card clicks (e.g. .target-card or .nav-btn)
document.addEventListener('click', (e) => {
  // Never intercept form controls, inputs, textareas, buttons, or labels
  if (e.target.closest('input, textarea, select, form, [contenteditable="true"]')) {
    return;
  }

  // Only target elements that are explicit navigation triggers (exclude document.body and view-panel)
  const viewTarget = e.target.closest('[data-view]:not(body):not(.view-panel)');
  if (viewTarget) {
    const viewName = viewTarget.getAttribute('data-view');
    if (viewName && viewName !== document.body.getAttribute('data-view')) {
      e.preventDefault();
      switchView(viewName);
    }
  }
});

// 2. DYNAMIC QR CODES
function initQrCodes() {
  const playBaseUrl = (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
    ? window.location.origin
    : (window.location.origin || 'https://barroomstrivia.com');
  const playUrl = `${playBaseUrl}/?view=player&room=${currentRoomCode}`;

  const canvasStage = document.getElementById('qr-canvas');
  if (canvasStage) {
    QRCode.toCanvas(canvasStage, playUrl, { width: 110, margin: 1 }, (err) => {
      if (err) console.error('Stage QR Code error:', err);
    });
  }

  const canvasPromo = document.getElementById('promo-qr-canvas');
  if (canvasPromo) {
    QRCode.toCanvas(canvasPromo, playUrl, { width: 112, margin: 1 }, (err) => {
      if (err) console.error('Promo QR Code error:', err);
    });
  }

  const canvasMarketingTv = document.getElementById('marketing-tv-qr-canvas');
  if (canvasMarketingTv) {
    QRCode.toCanvas(canvasMarketingTv, playUrl, { width: 92, margin: 1 }, (err) => {
      if (err) console.error('Marketing TV QR Code error:', err);
    });
  }

  const canvasAdCorner = document.getElementById('tv-ad-qr-canvas');
  if (canvasAdCorner) {
    QRCode.toCanvas(canvasAdCorner, playUrl, { width: 112, margin: 1 }, (err) => {
      if (err) console.error('Ad Corner QR Code error:', err);
    });
  }

  const roomLabels = document.querySelectorAll('.qr-room-code, #qr-room-code');
  roomLabels.forEach(el => {
    el.textContent = currentRoomCode;
  });
}

// 3. BROADCAST CHANNEL & MQTT WEBSOCKET REAL-TIME ENGINE
function getMqttTopic() {
  return `barrooms_trivia/room_${currentRoomCode.toUpperCase()}`;
}

function ensureRealtimeEngineStarted() {
  if (realtimeEngineInitialized) return;
  realtimeEngineInitialized = true;
  initRealtimeEngine();
}

function initRealtimeSupabaseChannels() {
  if (!isSupabaseReachable()) return;
  try {
    const norm = currentRoomCode.toUpperCase();
    if (liveRoomChannel) {
      try { supabase.removeChannel(liveRoomChannel); } catch (_) {}
      liveRoomChannel = null;
    }
    if (liveDefaultChannel) {
      try { supabase.removeChannel(liveDefaultChannel); } catch (_) {}
      liveDefaultChannel = null;
    }
    if (liveGlobalChannel) {
      try { supabase.removeChannel(liveGlobalChannel); } catch (_) {}
      liveGlobalChannel = null;
    }
    if (dbPlayersSyncChannel) {
      try { supabase.removeChannel(dbPlayersSyncChannel); } catch (_) {}
      dbPlayersSyncChannel = null;
    }

    function attachListener(ch) {
      ch.on('broadcast', { event: '*' }, ({ event, payload }) => {
        handleRealtimeIncomingEvent(event, payload);
      });
      ch.subscribe((status, err) => {
        if (err || status === 'CHANNEL_ERROR') {
          markSupabaseUnreachable(err || status);
        }
      });
    }

    liveRoomChannel = supabase.channel(`room_${norm}`);
    attachListener(liveRoomChannel);

    // Room-scoped postgres_changes subscription (cleaned up on reconnect)
    try {
      dbPlayersSyncChannel = supabase.channel(`db_players_sync_${norm}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'players', filter: `room_code=eq.${norm}` }, () => {
          loadInitialPlayers();
        })
        .subscribe();
    } catch (_) {}
  } catch (e) {
    markSupabaseUnreachable(e);
  }
}

let pendingMqttMessages = [];

function broadcastRealtimeEvent(event, payload = {}) {
  const fullPayload = {
    ...payload,
    event,
    type: event.toUpperCase(),
    room_code: currentRoomCode.toUpperCase(),
    timestamp: Date.now(),
  };

  // 1. Local BroadcastChannel
  try {
    channel.postMessage({ type: event.toUpperCase(), payload: fullPayload });
  } catch (_) {}

  // 2. Room-Scoped MQTT WebSockets (never leak game traffic onto global tv_pairing)
  if (mqttClient && mqttClient.connected) {
    try {
      const topic = getMqttTopic();
      const jsonStr = JSON.stringify(fullPayload);
      mqttClient.publish(topic, jsonStr);
      const strippedTopic = `barrooms_trivia/room_${currentRoomCode.toUpperCase().replace(/-/g, '')}`;
      if (strippedTopic !== topic) {
        mqttClient.publish(strippedTopic, jsonStr);
      }
    } catch (e) {
      console.warn('[Realtime MQTT] Failed to publish:', e);
    }
  } else if (realtimeEngineInitialized) {
    pendingMqttMessages.push(fullPayload);
    if (pendingMqttMessages.length > 50) pendingMqttMessages.shift();
  }

  // 3. Room-Scoped Supabase Realtime Gateway
  if (isSupabaseReachable()) {
    try {
      if (!liveRoomChannel) {
        initRealtimeSupabaseChannels();
      }
      liveRoomChannel?.send({
        type: 'broadcast',
        event: event,
        payload: fullPayload
      });
    } catch (err) {
      markSupabaseUnreachable(err);
    }
  }
}

// Deadline fields expressed in the SENDER's clock (TV / host device)
const SENDER_EPOCH_KEYS = [
  'timer_ends_at_epoch_ms',
  'timerEndsAtMs',
  'timer_ends_at',
  'timerEndsAtEpochMs',
  'starts_at_epoch_ms',
  'starts_at',
  'next_question_starts_at_epoch_ms',
  'nextQuestionStartsAtEpochMs',
  'next_round_starts_at_epoch_ms',
  'nextRoundStartsAtEpochMs',
  'paused_at_epoch_ms',
  'paused_at',
];

/**
 * Re-bases absolute deadlines from the sender's clock onto this device's clock.
 * Phones and Android TV boxes often disagree by many seconds; without this, a
 * player whose clock runs ahead sees a deadline that is already past and the
 * question times out after ~1 second. Offsets under 1.5s are normal latency.
 */
function normalizeIncomingClockSkew(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const rawSent = payload.timestamp || payload.sent_at_epoch_ms || payload.updated_at;
  let sent = Number(rawSent);
  if (isNaN(sent) && typeof rawSent === 'string') {
    const parsed = Date.parse(rawSent);
    if (!isNaN(parsed) && parsed > 0) sent = parsed;
  }
  if (!sent || isNaN(sent) || sent <= 0) return payload;
  const skew = Date.now() - sent;
  if (Math.abs(skew) < 1500) return payload;
  const out = { ...payload };
  SENDER_EPOCH_KEYS.forEach(key => {
    let v = Number(out[key]);
    if (isNaN(v) && typeof out[key] === 'string') {
      const parsed = Date.parse(out[key]);
      if (!isNaN(parsed) && parsed > 0) v = parsed;
    }
    if (v > 0) out[key] = v + skew;
  });
  out.timestamp = sent + skew;
  return out;
}

function updatePlayerHeaderCard(round = currentRound, qNum = null, statusText = '') {
  const playerDispRoom = document.getElementById('player-disp-room');
  if (!playerDispRoom) return;
  const r = round || currentRound || 1;
  const room = currentRoomCode || 'TRIV';
  if (qNum) {
    playerDispRoom.textContent = `ROOM: ${room} • ROUND ${r} (Q${qNum}/10)`;
  } else if (statusText) {
    playerDispRoom.textContent = `ROOM: ${room} • ROUND ${r} (${statusText})`;
  } else {
    playerDispRoom.textContent = `ROOM: ${room} • ROUND ${r}`;
  }
}

function handleIncomingPreGameCountdown(rawPayload) {
  const payload = rawPayload?.payload || rawPayload || {};
  console.log('[Realtime] Processing pre_game_countdown:', payload);
  const countdownSecs = payload.countdown_seconds || 10;
  currentGameState = 'COUNTDOWN';
  currentQuestionData = null;
  playerChoiceSubmitted = null;
  isCurrentQuestionScored = false;

  const rNum = Number(payload.round_number || payload.roundNumber);
  if (rNum && rNum > 0) {
    currentRound = rNum;
    currentQuestionIndex = (rNum - 1) * 10;
  }

  hideResultModal();
  hideWinnerModals();
  hideInterQuestionCountdown();
  clearInterval(preGameCountdownInterval);
  clearPauseAdTimeout();

  const rawStarts = payload.starts_at_epoch_ms || payload.startsAtMs;
  let startsAt = 0;
  if (typeof rawStarts === 'string') {
    const p = Date.parse(rawStarts);
    startsAt = !isNaN(p) ? p : Number(rawStarts);
  } else if (rawStarts) {
    startsAt = Number(rawStarts);
  }
  const now = Date.now();
  if (!startsAt || startsAt <= now) {
    startsAt = now + (countdownSecs * 1000);
  }

  const updatePreGameUI = () => {
    const rem = Math.max(0, Math.ceil((startsAt - Date.now()) / 1000));
    updatePlayerHeaderCard(currentRound, null, rem > 0 ? `Starting in ${rem}s` : 'Starting...');
    const playerTimerVal = document.getElementById('player-timer-val');
    if (playerTimerVal) {
      playerTimerVal.textContent = rem;
    }
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge) {
      playerStatusBadge.className = 'status-badge status-active';
      playerStatusBadge.innerHTML = rem > 0
        ? `<span id="status-icon">🚀</span> ROUND ${currentRound} IN ${rem}s`
        : `<span id="status-icon">🎮</span> LAUNCHING ROUND ${currentRound}...`;
    }
    const playerQuestionText = document.getElementById('player-question-text');
    if (playerQuestionText) {
      playerQuestionText.textContent = rem > 0
        ? `🎮 ROUND ${currentRound} STARTING IN ${rem} SECONDS! Get ready...`
        : `🎮 ROUND ${currentRound} IS LAUNCHING NOW!`;
    }

    // Update TV Display to immediately replace promo/ad screen with live pre-game countdown
    const tvPromoScreen = document.getElementById('tv-promo-screen');
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    const tvLiveGrid = document.getElementById('tv-live-grid');
    const btnPromo = document.getElementById('btn-tv-toggle-promo');
    const btnLive = document.getElementById('btn-tv-toggle-live');

    if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    if (tvLiveGrid && tvLiveGrid.classList.contains('hidden')) {
      tvLiveGrid.classList.remove('hidden');
      initQrCodes();
    }
    if (btnLive) btnLive.classList.add('active');
    if (btnPromo) btnPromo.classList.remove('active');

    const preGenre = payload.genre || payload.current_genre || payload.category || 'Auto Select';
    const tvCategory = document.getElementById('tv-category');
    if (tvCategory) {
      tvCategory.textContent = preGenre.toUpperCase();
    }

    const tvRoundTracker = document.getElementById('tv-round-tracker');
    if (tvRoundTracker) {
      tvRoundTracker.textContent = `ROUND ${currentRound} • STARTING SOON`;
    }

    const tvQText = document.getElementById('tv-question-text');
    if (tvQText) {
      tvQText.textContent = rem > 0
        ? `🚀 GET READY! ROUND ${currentRound} IS STARTING IN ${rem} SECONDS...`
        : `🚀 GET READY! QUESTION 1 IS STARTING...`;
    }

    const tvTimerContainer = document.getElementById('tv-timer-container');
    if (tvTimerContainer) tvTimerContainer.classList.remove('hidden');

    const tvTimerVal = document.getElementById('tv-timer-val');
    if (tvTimerVal) tvTimerVal.textContent = rem;

    const tvTimerSublabel = document.getElementById('tv-timer-sublabel');
    if (tvTimerSublabel) {
      tvTimerSublabel.textContent = 'STARTING';
      tvTimerSublabel.classList.remove('hidden');
    }

    const tvOptionsGrid = document.getElementById('tv-options-grid');
    if (tvOptionsGrid) tvOptionsGrid.classList.add('hidden');

    if (rem <= 0) {
      clearInterval(preGameCountdownInterval);
    }
  };

  updatePreGameUI();
  preGameCountdownInterval = setInterval(updatePreGameUI, 500);

  const answerBtns = document.querySelectorAll('.btn-answer');
  answerBtns.forEach(btn => {
    btn.disabled = true;
    btn.classList.remove('selected', 'unselected', 'review-correct', 'review-wrong');
  });

  // Update Host Mobile Stage Card for Countdown
  const hostStageBadge = document.getElementById('host-stage-badge');
  const hostStageQCounter = document.getElementById('host-stage-q-counter');
  const hostLiveGenrePill = document.getElementById('host-live-genre-pill');
  const hostLiveQText = document.getElementById('host-live-q-text');
  const hostTimerSecs = document.getElementById('host-live-timer-secs');
  const hostTimerFill = document.getElementById('host-timer-progress-fill');
  const btnSkip = document.getElementById('btn-skip-question');

  if (hostStageBadge) {
    hostStageBadge.className = 'stage-status-indicator stage-pregame';
    hostStageBadge.textContent = `🟡 STARTING ROUND ${currentRound}`;
  }
  if (hostStageQCounter) {
    hostStageQCounter.textContent = `Round Launch Countdown (${countdownSecs}s)`;
  }
  const preGenre = payload.genre || payload.current_genre || payload.category || 'Auto Select';
  if (hostLiveGenrePill) {
    hostLiveGenrePill.textContent = `${genreIconMap[preGenre] || '⚡'} ${preGenre.toUpperCase()}`;
  }
  if (hostLiveQText) {
    hostLiveQText.textContent = `Get ready! Round ${currentRound} is launching on TV and player devices...`;
  }
  if (hostTimerSecs) hostTimerSecs.textContent = `${countdownSecs}s`;
  if (hostTimerFill) hostTimerFill.style.width = '100%';
  isAutomatedEngineRunning = true;
  updateHostEngineUI('IN PROGRESS');

  const hostAnswerGrid = document.getElementById('host-live-answer-grid');
  if (hostAnswerGrid) hostAnswerGrid.classList.add('hidden');

  ['A', 'B', 'C', 'D'].forEach(letter => {
    const card = document.getElementById(`host-ans-${letter}`);
    const txt = document.getElementById(`host-ans-text-${letter}`);
    if (txt) txt.textContent = `Option ${letter}`;
    if (card) card.classList.remove('correct-key');
  });
}

function handleIncomingQuestionStart(rawPayload) {
  if (!rawPayload) return;
  const payload = rawPayload.payload || rawPayload;
  console.log('[Realtime] Processing question_start:', payload);

  const incomingRound = Number(payload.round_number || payload.roundNumber || (payload.cumulative_question_index ? Math.floor((payload.cumulative_question_index - 1) / 10) + 1 : 1));
  // Stale packet guard: ONLY ignore if incoming question is strictly from a past round
  if (incomingRound > 0 && currentRound > 0 && incomingRound < currentRound) {
    console.log('[Realtime] Ignoring stale question_start from previous round:', incomingRound, currentRound);
    return;
  }

  const qObj = payload.questionData || payload.question_data || payload;
  const opts = qObj.options || payload.options || {};
  const optA = payload.option_a || payload.optionA || qObj.option_a || qObj.optionA || opts.A || opts.a || (Array.isArray(opts) ? opts[0] : 'Option A');
  const optB = payload.option_b || payload.optionB || qObj.option_b || qObj.optionB || opts.B || opts.b || (Array.isArray(opts) ? opts[1] : 'Option B');
  const optC = payload.option_c || payload.optionC || qObj.option_c || qObj.optionC || opts.C || opts.c || (Array.isArray(opts) ? opts[2] : 'Option C');
  const optD = payload.option_d || payload.optionD || qObj.option_d || qObj.optionD || opts.D || opts.d || (Array.isArray(opts) ? opts[3] : 'Option D');
  const correct = (qObj.correct || qObj.correct_option || payload.correct_option || payload.correct || 'A').toUpperCase().trim();

  const incomingDiff = normalizeDifficulty(payload.selectedDifficulty || payload.difficulty || qObj.difficulty || selectedDifficulty, 'Standard');
  selectedDifficulty = incomingDiff;
  safeStorage.setItem('bar_trivia_difficulty', incomingDiff);

  const questionData = {
    id: qObj.id || payload.question_id || payload.id || String(Date.now()),
    category: qObj.category || qObj.genre || payload.category || payload.genre || 'General Knowledge',
    difficulty: incomingDiff,
    text: decodeHtmlEntities(qObj.text || qObj.question_text || payload.question_text || payload.text || payload.question || ''),
    options: {
      A: decodeHtmlEntities(optA),
      B: decodeHtmlEntities(optB),
      C: decodeHtmlEntities(optC),
      D: decodeHtmlEntities(optD),
    },
    correct: correct,
  };

  const defaultDur = hostGamePlayMode === 'Manual' ? 20 : (selectedQuestionDuration || 90);
  const rawDur = Number(payload.time_limit_seconds || payload.total_duration || payload.totalTimerDuration || payload.duration_seconds || payload.durationSeconds);
  const durationSeconds = (!isNaN(rawDur) && rawDur >= 5) ? rawDur : defaultDur;
  const rFromPayload = Number(payload.round_number || payload.roundNumber);
  const roundNum = (rFromPayload && rFromPayload > 0)
    ? rFromPayload
    : (payload.cumulative_question_index ? Math.floor((payload.cumulative_question_index - 1) / 10) + 1 : (currentRound || 1));
  const prevRound = currentRound;

  let incomingQIndex = null;
  if (payload.cumulative_question_index !== undefined) {
    incomingQIndex = Math.max(0, Number(payload.cumulative_question_index) - 1);
  } else if (payload.questionIndex !== undefined) {
    incomingQIndex = Number(payload.questionIndex);
  } else if (payload.question_index !== undefined) {
    const rawQ = Number(payload.question_index);
    incomingQIndex = rawQ > 10 ? rawQ - 1 : ((roundNum - 1) * 10) + (rawQ - 1);
  }

  const prevQIndex = currentQuestionIndex;
  const isDifferentIndex = (incomingQIndex !== null && prevQIndex !== null && incomingQIndex !== prevQIndex) || (prevRound !== roundNum);

  // Check if player UI is currently showing waiting or blank screen
  const playerQElem = document.getElementById('player-question-text');
  const isUiWaiting = !playerQElem ||
    playerQElem.textContent.includes('Waiting for next question') ||
    playerQElem.textContent.toLowerCase().includes('waiting for host') ||
    playerQElem.textContent.includes('Get ready') ||
    playerQElem.textContent.includes('STARTING IN') ||
    playerQElem.textContent.includes('NEXT ROUND') ||
    playerQElem.textContent.trim() === '';

  const isSameQuestion = Boolean(currentQuestionData && (
    (currentQuestionData.id && questionData.id && String(currentQuestionData.id) === String(questionData.id)) ||
    (currentQuestionData.text && questionData.text && currentQuestionData.text.trim() !== '' && currentQuestionData.text.trim() === questionData.text.trim())
  ));

  // CRITICAL: Check review / scored / answered state BEFORE modifying currentGameState or hiding modals!
  if (isSameQuestion && (isCurrentQuestionScored || currentGameState === 'QUESTION_REVIEW')) {
    return;
  }
  if (isSameQuestion && playerChoiceSubmitted !== null) {
    if (payload.is_resumed) {
      const isIdleOnResume = payload.timer_state === 'idle' || payload.question_phase === 'reading';
      currentGameState = isIdleOnResume ? 'QUESTION_READING' : 'QUESTION_ACTIVE';
      const playerTimerVal = document.getElementById('player-timer-val');
      if (playerTimerVal) {
        playerTimerVal.textContent = isIdleOnResume ? 'READY' : (durationSeconds || '20');
      }
      const playerStatusBadge = document.getElementById('player-status-badge');
      if (playerStatusBadge) {
        playerStatusBadge.className = 'status-badge status-active';
        playerStatusBadge.innerHTML = `<span id="status-icon">✓</span> ANSWER SUBMITTED`;
      }
      const qNumInRound = Number(payload.question_number_in_round || payload.questionNumberInRound) || (((currentQuestionIndex % 10) + 1));
      updatePlayerHeaderCard(roundNum, qNumInRound);
    }
    return;
  }
  if (isSameQuestion && !isUiWaiting && (isCurrentQuestionScored || currentGameState === 'QUESTION_REVIEW')) {
    return;
  }
  if (isSameQuestion && !isUiWaiting && playerChoiceSubmitted !== null) {
    return;
  }
  if (isSameQuestion && !isUiWaiting && currentGameState === 'QUESTION_ACTIVE' && countdownInterval) {
    return;
  }

  currentRound = roundNum;
  if (incomingQIndex !== null) {
    currentQuestionIndex = incomingQIndex;
  }
  const qNumInRound = Number(payload.question_number_in_round || payload.questionNumberInRound) || (((currentQuestionIndex % 10) + 1));

  // A genuinely new question_start event: dismiss intermission and countdown overlays
  currentGameState = 'QUESTION_ACTIVE';
  clearInterval(winnerCountdownInterval);
  winnerCountdownInterval = null;
  hideWinnerModals();
  hideResultModal();
  hideInterQuestionCountdown();

  const rawTargetEpoch = payload.timer_ends_at_epoch_ms || payload.timerEndsAtMs || payload.timer_ends_at || payload.timerEndsAtEpochMs;
  const now = Date.now();
  let parsedTargetEpoch = 0;
  if (rawTargetEpoch) {
    const num = Number(rawTargetEpoch);
    if (!isNaN(num) && num > 0) {
      parsedTargetEpoch = num;
    } else {
      const parsed = Date.parse(rawTargetEpoch);
      if (!isNaN(parsed) && parsed > 0) parsedTargetEpoch = parsed;
    }
  }

  const isIncomingManual = (payload.game_play_mode === 'Manual' || payload.gamePlayMode === 'Manual' || hostGamePlayMode === 'Manual');
  const isIdleTimer = payload.timer_state === 'idle' || payload.question_phase === 'reading' || (isIncomingManual && payload.timer_state !== 'running' && (!parsedTargetEpoch || parsedTargetEpoch <= now));
  let remainingSecs = durationSeconds;
  if (isIdleTimer) {
    timerEndsAtGlobalMs = 0;
  } else {
    if (parsedTargetEpoch && parsedTargetEpoch > now) {
      timerEndsAtGlobalMs = parsedTargetEpoch;
    } else {
      timerEndsAtGlobalMs = now + (durationSeconds * 1000);
    }
    remainingSecs = Math.max(0, Math.ceil((timerEndsAtGlobalMs - now) / 1000));
    if (remainingSecs <= 4 && durationSeconds > 4) {
      if (!payload.is_resumed) {
        remainingSecs = durationSeconds;
        timerEndsAtGlobalMs = now + (durationSeconds * 1000);
      }
    }
  }

  currentQuestionData = questionData;
  currentGameState = isIdleTimer ? 'QUESTION_READING' : 'QUESTION_ACTIVE';
  if (!payload.is_resumed) {
    playerChoiceSubmitted = null;
    isCurrentQuestionScored = false;
    lastScoredQuestionKey = null;
    currentQuestionAnswers = {};
  }

  isAutomatedEngineRunning = true;
  updateHostEngineUI('IN PROGRESS');

  onQuestionStart({
    questionData,
    questionIndex: currentQuestionIndex,
    cumulative_question_index: currentQuestionIndex + 1,
    roundNumber: roundNum,
    questionNumberInRound: qNumInRound,
    durationSeconds: remainingSecs,
    totalTimerDuration: durationSeconds,
    timerEndsAtMs: timerEndsAtGlobalMs,
    difficulty: incomingDiff,
    selectedDifficulty: incomingDiff,
    timer_state: payload.timer_state,
    question_phase: payload.question_phase,
    game_play_mode: payload.game_play_mode || payload.gamePlayMode || (isIncomingManual ? 'Manual' : 'Auto'),
    is_resumed: payload.is_resumed,
  });
}

function handleIncomingManualTimerStarted(rawPayload) {
  const payload = rawPayload?.payload || rawPayload || {};
  console.log('[Realtime] Processing manual_timer_started:', payload);
  const now = Date.now();
  const dur = Math.max(5, Number(payload.duration_seconds || payload.time_limit_seconds || 20));
  let endsAt = Number(payload.timer_ends_at_epoch_ms || payload.timerEndsAtMs || 0);
  if (!endsAt || endsAt <= now) {
    endsAt = now + (dur * 1000);
  }
  timerEndsAtGlobalMs = endsAt;
  totalTimerDuration = dur;
  currentGameState = 'QUESTION_ACTIVE';
  if (playerChoiceSubmitted === null) {
    document.querySelectorAll('.btn-answer').forEach(btn => {
      btn.disabled = false;
    });
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge) {
      playerStatusBadge.className = 'status-badge status-active';
      playerStatusBadge.innerHTML = '<span id="status-icon">⏱️</span> UNLOCKED';
    }
  }
  const rem = Math.max(0, Math.ceil((timerEndsAtGlobalMs - now) / 1000));
  startCountdown(rem);
}

function handleIncomingTimerExpired(rawPayload) {
  const payload = rawPayload?.payload || rawPayload || {};
  console.log('[Realtime] Processing timer_expired:', payload);

  currentGameState = 'QUESTION_REVIEW';
  const tvAdScreen = document.getElementById('tv-ad-signage-screen');
  if (tvAdScreen) tvAdScreen.classList.add('hidden');
  stopTvAdSignageRotation();
  const tvLiveGrid = document.getElementById('tv-live-grid');
  if (tvLiveGrid) {
    tvLiveGrid.classList.remove('hidden');
    initQrCodes();
  }

  const nextEpoch = payload.next_question_starts_at_epoch_ms || 
                    payload.nextQuestionStartsAtEpochMs || 
                    (Date.now() + 15000);
  onTimerExpired({
    correctOption: payload.correct_option || payload.correctOption || payload.correct,
    correct_option: payload.correct_option || payload.correctOption || payload.correct,
    correctText: payload.correctText,
    question_id: payload.question_id || payload.id,
    id: payload.id || payload.question_id,
    questionIndex: payload.questionIndex,
    question_index: payload.question_index,
    roundNumber: payload.roundNumber || payload.round_number,
    questionNumberInRound: payload.questionNumberInRound || payload.question_number_in_round,
    next_question_starts_at_epoch_ms: nextEpoch,
    nextQuestionStartsAtEpochMs: nextEpoch,
    game_play_mode: payload.game_play_mode || 'Auto',
  });
}

function handleRealtimeIncomingEvent(event, data) {
  const normEvent = (event || '').toLowerCase();
  const payload = normalizeIncomingClockSkew(data.payload || data);

  const incomingRoom = (payload?.room_code || data?.room_code || '').toUpperCase().trim();
  const currentRoom = (currentRoomCode || 'TRIV').toUpperCase().trim();
  const normCurrent = currentRoom.replace(/-/g, '');
  const normIncoming = incomingRoom.replace(/-/g, '');

  if (incomingRoom && incomingRoom !== 'GLOBAL') {
    const matches = incomingRoom === currentRoom || normIncoming === normCurrent;
    if (!matches) {
      return;
    }
  }

  if (normEvent === 'pre_game_countdown') {
    handleIncomingPreGameCountdown(payload);
  } else if (normEvent === 'question_start') {
    handleIncomingQuestionStart(payload);
  } else if (normEvent === 'manual_timer_started') {
    handleIncomingManualTimerStarted(payload);
  } else if (normEvent === 'timer_expired') {
    handleIncomingTimerExpired(payload);
  } else if (normEvent === 'round_completed' || normEvent === 'round_winner') {
    if (isLocalHostEngineMaster && isAutomatedEngineRunning && hostEngineState === 'ROUND_SUMMARY') {
      return;
    }
    const rawCompleted = payload?.completed_round || payload?.round_number || payload?.roundNumber;
    const rawNext = payload?.next_round || payload?.nextRound;
    const nextR = Number(rawNext || (rawCompleted ? Number(rawCompleted) + 1 : currentRound));
    const completedR = rawCompleted ? Number(rawCompleted) : (nextR > 1 ? nextR - 1 : currentRound);
    currentRound = nextR;
    const list = payload?.top3Winners || payload?.top_3_winners || payload?.top3_winners || [];
    const delaySecs = Number(payload?.delaySeconds || payload?.delay_seconds || payload?.duration_seconds || selectedInterRoundDuration || 60);
    const startsAtEpoch = payload?.next_round_starts_at_epoch_ms || payload?.starts_at_epoch_ms;
    onRoundWinner({
      top3Winners: list,
      delaySeconds: delaySecs,
      starts_at_epoch_ms: startsAtEpoch,
      next_round_starts_at_epoch_ms: startsAtEpoch,
      roundNumber: completedR,
      completedRound: completedR,
      nextRound: nextR,
      game_play_mode: payload?.game_play_mode || hostGamePlayMode
    });
  } else if (normEvent === 'game_paused') {
    onGamePaused(payload);
  } else if (normEvent === 'game_resuming') {
    onGameResuming(payload);
  } else if (normEvent === 'game_reset') {
    onGameReset(payload);
  } else if (normEvent === 'request_state_sync') {
    if (isLocalHostEngineMaster && isAutomatedEngineRunning) {
      if (hostEngineState === 'PRE_GAME') {
        const rem = Math.max(1, Math.ceil((hostTargetEpochMs - Date.now()) / 1000));
        broadcastRealtimeEvent('pre_game_countdown', {
          countdown_seconds: rem,
          starts_at_epoch_ms: hostTargetEpochMs,
          round_number: currentRound,
          roundNumber: currentRound,
          room_code: currentRoomCode
        });
      } else if ((hostEngineState === 'QUESTION_ACTIVE' || hostEngineState === 'QUESTION_READING') && currentQuestionData) {
        const remainingMs = timerEndsAtGlobalMs - Date.now();
        const defaultDur = hostGamePlayMode === 'Manual' ? 20 : (selectedQuestionDuration || 90);
        const isReading = hostEngineState === 'QUESTION_READING';
        if (isReading || remainingMs > 1000) {
          const rem = isReading ? defaultDur : Math.ceil(remainingMs / 1000);
          const targetEpoch = isReading ? 0 : timerEndsAtGlobalMs;
          broadcastRealtimeEvent('question_start', {
            questionIndex: currentQuestionIndex,
            question_index: (currentQuestionIndex % 10) + 1,
            cumulative_question_index: currentQuestionIndex + 1,
            question_number_in_round: (currentQuestionIndex % 10) + 1,
            round_number: currentRound,
            roundNumber: currentRound,
            total_questions: 10,
            total_questions_in_round: 10,
            id: currentQuestionData.id,
            question_id: currentQuestionData.id,
            duration_seconds: defaultDur,
            remaining_seconds: rem,
            time_limit_seconds: defaultDur,
            total_duration: defaultDur,
            totalTimerDuration: defaultDur,
            timer_ends_at_epoch_ms: targetEpoch,
            timerEndsAtMs: targetEpoch,
            category: currentQuestionData.category,
            difficulty: selectedDifficulty,
            question_text: currentQuestionData.text,
            option_a: currentQuestionData.options.A,
            option_b: currentQuestionData.options.B,
            option_c: currentQuestionData.options.C,
            option_d: currentQuestionData.options.D,
            options: currentQuestionData.options,
            questionData: currentQuestionData,
            correct_option: currentQuestionData.correct,
            game_play_mode: hostGamePlayMode,
            question_phase: isReading ? 'reading' : 'countdown',
            timer_state: isReading ? 'idle' : 'running',
          });
        }
      } else if (hostEngineState === 'QUESTION_REVIEW' && currentQuestionData) {
        if ((hostTargetEpochMs - Date.now()) > 1000) {
          broadcastRealtimeEvent('timer_expired', {
            correctOption: currentQuestionData.correct,
            correct_option: currentQuestionData.correct,
            correctText: `${currentQuestionData.correct}) ${currentQuestionData.options[currentQuestionData.correct]}`,
            question_id: currentQuestionData.id,
            id: currentQuestionData.id,
            questionIndex: currentQuestionIndex,
            roundNumber: currentRound,
            questionNumberInRound: (currentQuestionIndex % 10) + 1,
            next_question_starts_at_epoch_ms: hostTargetEpochMs,
            nextQuestionStartsAtEpochMs: hostTargetEpochMs,
            game_play_mode: hostGamePlayMode,
          });
        }
      } else if (hostEngineState === 'ROUND_SUMMARY') {
        const rem = Math.max(1, Math.ceil((hostTargetEpochMs - Date.now()) / 1000));
        const completedR = Math.max(1, Math.floor((currentQuestionIndex - 1) / 10) + 1);
        const nextR = completedR + 1;
        broadcastRealtimeEvent('round_completed', {
          round_number: completedR,
          roundNumber: completedR,
          completed_round: completedR,
          next_round: nextR,
          nextRound: nextR,
          top3_winners: playersLeaderboard.slice(0, 3),
          top_3_winners: playersLeaderboard.slice(0, 3),
          top3Winners: playersLeaderboard.slice(0, 3),
          delay_seconds: rem,
          delaySeconds: rem,
          duration_seconds: rem,
          starts_at_epoch_ms: hostTargetEpochMs,
          next_round_starts_at_epoch_ms: hostTargetEpochMs,
          game_play_mode: hostGamePlayMode,
          room_code: currentRoomCode
        });
      }

      broadcastRealtimeEvent('leaderboard_updated', {
        players: playersLeaderboard,
        leaderboard: playersLeaderboard,
        room_code: currentRoomCode
      });
    } else if (currentGameState === 'PAUSED' && document.body.getAttribute('data-view') === 'host') {
      broadcastRealtimeEvent('game_paused', {
        room_code: currentRoomCode,
        remaining_question_seconds: pausedRemainingQuestionSeconds,
        round_number: pausedRound,
        roundNumber: pausedRound,
        question_index: pausedQuestionIndex,
        questionIndex: pausedQuestionIndex,
        paused_at_epoch_ms: pausedAtEpochMs || Date.now()
      });
    }

    // Host always re-syncs custom ads & ad signage mode when a TV requests state sync (throttled)
    if (document.body.getAttribute('data-view') === 'host' && (Date.now() - lastHostAdStateSyncReplyMs) >= 2500) {
      if (customAdSlides && customAdSlides.length > 0) {
        lastHostAdStateSyncReplyMs = Date.now();
        broadcastAdSlidesUpdated();
      } else if (isAdModeActive) {
        lastHostAdStateSyncReplyMs = Date.now();
        broadcastAdModeChange();
      }
    }

    // Active player announces presence on state sync so fresh TV sessions see them
    if (currentPlayer && currentPlayer.nickname && !isFictitiousPlayer(currentPlayer.nickname)) {
      broadcastRealtimeEvent('player_joined', {
        nickname: currentPlayer.nickname,
        score: Number(currentPlayer.score ?? 0),
        room_code: currentRoomCode,
      });
    }
  } else if (normEvent === 'player_joined') {
    onPlayerJoined(payload);
  } else if (normEvent === 'answer_submitted') {
    onAnswerSubmitted(payload);
  } else if (normEvent === 'player_score_updated') {
    onPlayerScoreUpdated(payload);
  } else if (normEvent === 'leaderboard_updated') {
    mergeIncomingLeaderboard(payload?.players || payload?.leaderboard);
  } else if (normEvent === 'leaderboard_cleared') {
    onLeaderboardCleared(payload);
  } else if (normEvent === 'ad_mode_toggled') {
    onAdModeToggled(payload);
  } else if (normEvent === 'ad_slides_updated') {
    onAdSlidesUpdated(payload);
  } else if (normEvent === 'ad_slide_chunk') {
    if (payload && payload.batchId && payload.slide && typeof payload.index === 'number' && payload.total > 0) {
      if (!window._webAdChunkBatch || window._webAdChunkBatch.id !== payload.batchId) {
        window._webAdChunkBatch = { id: payload.batchId, total: payload.total, map: {} };
      }
      window._webAdChunkBatch.map[payload.index] = payload.slide;
      if (Object.keys(window._webAdChunkBatch.map).length >= window._webAdChunkBatch.total) {
        const assembled = [];
        for (let i = 0; i < window._webAdChunkBatch.total; i++) {
          if (window._webAdChunkBatch.map[i]) assembled.push(window._webAdChunkBatch.map[i]);
        }
        window._webAdChunkBatch = null;
        if (assembled.length === payload.total) {
          onAdSlidesUpdated({ ...payload, slides: assembled });
        }
      }
    }
  } else if (normEvent === 'device_authorized') {
    if (payload && (payload.isAdModeActive !== undefined || payload.is_ad_mode_active !== undefined)) {
      onAdModeToggled({
        isAdModeActive: payload.isAdModeActive ?? payload.is_ad_mode_active
      });
    }
    syncTvSignageDisplay();
  } else if (normEvent === 'difficulty_updated') {
    const newDiff = normalizeDifficulty(payload?.selectedDifficulty || payload?.difficulty || 'Standard', 'Standard');
    selectedDifficulty = newDiff;
    safeStorage.setItem('bar_trivia_difficulty', newDiff);
    const diffEmojiMap = { Kids: '🧒', Beginner: '🌱', Standard: '🎯', Advanced: '🧠', medium: '🎯', Medium: '🎯', easy: '🌱', Easy: '🌱', hard: '🧠', Hard: '🧠' };
    const diffClassMap = { Kids: 'diff-kids', Beginner: 'diff-beginner', Standard: 'diff-standard', Advanced: 'diff-advanced', medium: 'diff-standard', Medium: 'diff-standard', easy: 'diff-beginner', Easy: 'diff-beginner', hard: 'diff-advanced', Hard: 'diff-advanced' };
    const playerDiffPill = document.getElementById('player-difficulty-pill');
    if (playerDiffPill) {
      playerDiffPill.className = `difficulty-pill-sm ${diffClassMap[newDiff] || 'diff-standard'}`;
      playerDiffPill.textContent = `${diffEmojiMap[newDiff] || '🎯'} ${newDiff.toUpperCase()}`;
    }
    const tvDiffBadge = document.getElementById('tv-difficulty-badge');
    if (tvDiffBadge) {
      tvDiffBadge.className = `difficulty-pill ${diffClassMap[newDiff] || 'diff-standard'}`;
      tvDiffBadge.textContent = `${diffEmojiMap[newDiff] || '🎯'} ${newDiff.toUpperCase()}`;
    }
    const statDiff = document.getElementById('stat-difficulty');
    if (statDiff) statDiff.textContent = newDiff;
    const diffChips = document.querySelectorAll('.diff-chip');
    diffChips.forEach(chip => {
      chip.classList.toggle('active', chip.dataset.diff === newDiff);
    });
  } else if (normEvent === 'game_mode_updated') {
    const newMode = (payload?.game_play_mode === 'Manual' || payload?.gamePlayMode === 'Manual') ? 'Manual' : 'Auto';
    hostGamePlayMode = newMode;
    safeStorage.setItem('bar_trivia_game_play_mode', newMode);
    const modeChips = document.querySelectorAll('.mode-chip');
    modeChips.forEach(chip => {
      chip.classList.toggle('active', chip.dataset.mode === newMode);
    });
    updateHostManualDock();
  } else if (normEvent === 'sound_toggled' || normEvent === 'sound_effects_toggled') {
    if (payload && (payload.isSoundEffectsEnabled !== undefined || payload.is_sound_effects_enabled !== undefined || payload.is_sound_enabled !== undefined)) {
      const val = payload.isSoundEffectsEnabled !== undefined
        ? payload.isSoundEffectsEnabled
        : (payload.is_sound_effects_enabled !== undefined ? payload.is_sound_effects_enabled : payload.is_sound_enabled);
      setSoundEffectsEnabled(Boolean(val), false);
    }
  }
}

function initRealtimeEngine() {
  // Always initialize Supabase Realtime Channels for Internet-wide broadcasting
  initRealtimeSupabaseChannels();

  const topic = getMqttTopic();
  const norm = currentRoomCode.toUpperCase();
  const stripped = norm.replace(/-/g, '');
  const topicsToSub = [topic];
  if (stripped !== norm) {
    topicsToSub.push(`barrooms_trivia/room_${stripped}`);
  }
  if (!norm.includes('-') && norm.startsWith('TRIV') && norm.length > 4) {
    topicsToSub.push(`barrooms_trivia/room_TRIV-${norm.slice(4)}`);
  }

  if (mqttClient && mqttClient.connected) {
    console.log(`[Realtime Engine] Already connected, subscribing to ${topicsToSub.join(', ')}...`);
    mqttClient.subscribe(topicsToSub, { qos: 0 });
    return;
  }

  if (mqttClient) {
    try { mqttClient.end(true); } catch (_) {}
  }

  console.log(`[Realtime Engine] Connecting to MQTT broker for ${topic}...`);

  try {
    mqttClient = mqtt.connect('wss://broker.emqx.io:8084/mqtt', {
      clientId: `barrooms_${Math.random().toString(16).substring(2, 10)}`,
      keepalive: 30,
      reconnectPeriod: 2000,
    });

    mqttClient.on('connect', () => {
      console.log(`[Realtime Engine] Connected! Subscribing to room topics...`);
      mqttClient.subscribe(topicsToSub, { qos: 0 }, (err) => {
        if (!err) {
          console.log(`[Realtime Engine] Subscribed to ${topicsToSub.join(', ')}!`);
          broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });

          // Flush any queued messages
          if (pendingMqttMessages.length > 0) {
            const queued = [...pendingMqttMessages];
            pendingMqttMessages = [];
            queued.forEach(p => {
              try {
                // Re-stamp with the actual send time; deadlines stay absolute so
                // receivers correctly treat stale queued events as expired.
                const jsonStr = JSON.stringify({ ...p, timestamp: Date.now() });
                mqttClient.publish(topic, jsonStr);
              } catch (_) {}
            });
          }

          // If active real player joined on this device, guarantee TV receives player_joined
          if (currentPlayer && currentPlayer.nickname && !isFictitiousPlayer(currentPlayer.nickname)) {
            broadcastRealtimeEvent('player_joined', {
              nickname: currentPlayer.nickname,
              score: Number(currentPlayer.score ?? 0),
              room_code: currentRoomCode,
            });
          }
        }
      });
    });

    mqttClient.on('message', (receivedTopic, message) => {
      const normRoom = currentRoomCode.toUpperCase();
      const strippedRoom = normRoom.replace(/-/g, '');
      const isAllowed = (
        receivedTopic === topic ||
        (normRoom === 'TRIV' && receivedTopic === 'barrooms_trivia/room_TRIV') ||
        receivedTopic === 'tv_pairing' ||
        receivedTopic === `barrooms_trivia/room_${normRoom}` ||
        receivedTopic === `barrooms_trivia/room_${strippedRoom}` ||
        (!normRoom.includes('-') && normRoom.startsWith('TRIV') && normRoom.length > 4 && receivedTopic === `barrooms_trivia/room_TRIV-${normRoom.slice(4)}`)
      );
      if (!isAllowed) return;
      try {
        const data = JSON.parse(message.toString());
        const event = data.event || data.type || '';
        handleRealtimeIncomingEvent(event, data);
      } catch (err) {
        console.warn('[Realtime Engine] Failed to parse message:', err);
      }
    });

    mqttClient.on('error', (err) => {
      console.warn('[Realtime Engine] Error:', err);
    });
  } catch (err) {
    console.error('[Realtime Engine] Init failed:', err);
  }
}

function initBroadcastChannelListeners() {
  channel.onmessage = (event) => {
    const data = event.data || {};
    const { type, payload } = data;
    const incomingRoom = (data.room_code || data.roomCode || payload?.room_code || payload?.roomCode || '').toString().toUpperCase().replace(/-/g, '').trim();
    const myRoom = String(currentRoomCode || 'TRIV').toUpperCase().replace(/-/g, '').trim();
    if (incomingRoom && myRoom && incomingRoom !== myRoom) {
      return;
    }

    if (type === 'REQUEST_STATE_SYNC') {
      channel.postMessage({
        type: 'STATE_SYNC_RESPONSE',
        room_code: currentRoomCode,
        payload: {
          room_code: currentRoomCode,
          currentGameState,
          currentQuestionData,
          currentQuestionIndex,
          currentRound,
          roundNumber: currentRound,
          selectedDifficulty,
          selectedQuestionDuration,
          currentVenueName,
          customBarLogoUrl,
          playersLeaderboard,
          timerEndsAtGlobalMs,
          totalTimerDuration,
          isAdModeActive,
          adSlideDurationSeconds,
          slides: customAdSlides,
          isSoundEffectsEnabled,
          isPauseTimeoutAdActive,
          pausedAtEpochMs,
          pausedRemainingQuestionSeconds
        }
      });
    } else if (type === 'STATE_SYNC_RESPONSE') {
      onStateSyncResponse(payload);
    } else if (type === 'QUESTION_START') {
      handleIncomingQuestionStart(payload);
    } else if (type === 'MANUAL_TIMER_STARTED') {
      handleIncomingManualTimerStarted(payload);
    } else if (type === 'TIMER_EXPIRED') {
      onTimerExpired(payload);
    } else if (type === 'ROUND_SUMMARY') {
      onRoundSummary(payload);
    } else if (type === 'ROUND_WINNER') {
      onRoundWinner(payload);
    } else if (type === 'PLAYER_JOINED') {
      onPlayerJoined(payload);
    } else if (type === 'ANSWER_SUBMITTED') {
      onAnswerSubmitted(payload);
    } else if (type === 'PLAYER_SCORE_UPDATED') {
      onPlayerScoreUpdated(payload);
    } else if (type === 'LEADERBOARD_UPDATED') {
      mergeIncomingLeaderboard(payload?.players || payload?.leaderboard);
    } else if (type === 'LEADERBOARD_CLEARED') {
      onLeaderboardCleared(payload);
    } else if (type === 'GAME_PAUSED') {
      onGamePaused(payload);
    } else if (type === 'GAME_RESUMING') {
      onGameResuming(payload);
    } else if (type === 'GAME_RESET') {
      onGameReset(payload);
    } else if (type === 'LOGO_UPDATED') {
      onLogoUpdated(payload);
    } else if (type === 'VENUE_NAME_UPDATED') {
      onVenueNameUpdated(payload);
    } else if (type === 'AD_MODE_TOGGLED') {
      onAdModeToggled(payload);
    } else if (type === 'AD_SLIDES_UPDATED') {
      onAdSlidesUpdated(payload);
    } else if (type === 'DIFFICULTY_UPDATED') {
      const newDiff = normalizeDifficulty(payload?.selectedDifficulty || payload?.difficulty || 'Standard', 'Standard');
      selectedDifficulty = newDiff;
      safeStorage.setItem('bar_trivia_difficulty', newDiff);
      const diffEmojiMap = { Kids: '🧒', Beginner: '🌱', Standard: '🎯', Advanced: '🧠', medium: '🎯', Medium: '🎯', easy: '🌱', Easy: '🌱', hard: '🧠', Hard: '🧠' };
      const diffClassMap = { Kids: 'diff-kids', Beginner: 'diff-beginner', Standard: 'diff-standard', Advanced: 'diff-advanced', medium: 'diff-standard', Medium: 'diff-standard', easy: 'diff-beginner', Easy: 'diff-beginner', hard: 'diff-advanced', Hard: 'diff-advanced' };
      const playerDiffPill = document.getElementById('player-difficulty-pill');
      if (playerDiffPill) {
        playerDiffPill.className = `difficulty-pill-sm ${diffClassMap[newDiff] || 'diff-standard'}`;
        playerDiffPill.textContent = `${diffEmojiMap[newDiff] || '🎯'} ${newDiff.toUpperCase()}`;
      }
      const tvDiffBadge = document.getElementById('tv-difficulty-badge');
      if (tvDiffBadge) {
        tvDiffBadge.className = `difficulty-pill ${diffClassMap[newDiff] || 'diff-standard'}`;
        tvDiffBadge.textContent = `${diffEmojiMap[newDiff] || '🎯'} ${newDiff.toUpperCase()}`;
      }
      const statDiff = document.getElementById('stat-difficulty');
      if (statDiff) statDiff.textContent = newDiff;
      const diffChips = document.querySelectorAll('.diff-chip');
      diffChips.forEach(chip => {
        chip.classList.toggle('active', chip.dataset.diff === newDiff);
      });
    } else if (type === 'GAME_MODE_UPDATED') {
      const newMode = (payload?.game_play_mode === 'Manual' || payload?.gamePlayMode === 'Manual') ? 'Manual' : 'Auto';
      hostGamePlayMode = newMode;
      safeStorage.setItem('bar_trivia_game_play_mode', newMode);
      const modeChips = document.querySelectorAll('.mode-chip');
      modeChips.forEach(chip => {
        chip.classList.toggle('active', chip.dataset.mode === newMode);
      });
      updateHostManualDock();
    } else if (type === 'SOUND_TOGGLED' || type === 'SOUND_EFFECTS_TOGGLED') {
      if (payload && (payload.isSoundEffectsEnabled !== undefined || payload.is_sound_effects_enabled !== undefined || payload.is_sound_enabled !== undefined)) {
        const val = payload.isSoundEffectsEnabled !== undefined
          ? payload.isSoundEffectsEnabled
          : (payload.is_sound_effects_enabled !== undefined ? payload.is_sound_effects_enabled : payload.is_sound_enabled);
        setSoundEffectsEnabled(Boolean(val), false);
      }
    }
  };
}

function onStateSyncResponse(payload) {
  if (!payload) return;

  if (payload.isSoundEffectsEnabled !== undefined || payload.is_sound_effects_enabled !== undefined || payload.is_sound_enabled !== undefined) {
    const val = payload.isSoundEffectsEnabled !== undefined
      ? payload.isSoundEffectsEnabled
      : (payload.is_sound_effects_enabled !== undefined ? payload.is_sound_effects_enabled : payload.is_sound_enabled);
    setSoundEffectsEnabled(Boolean(val), false);
  }

  if (payload.currentVenueName) {
    currentVenueName = payload.currentVenueName;
    safeStorage.setItem('bar_trivia_venue_name', currentVenueName);
    onVenueNameUpdated({ venueName: currentVenueName });
  }

  if (payload.customBarLogoUrl !== undefined) {
    customBarLogoUrl = payload.customBarLogoUrl;
    if (customBarLogoUrl) safeStorage.setItem('bar_trivia_logo_url', customBarLogoUrl);
    else safeStorage.removeItem('bar_trivia_logo_url');
    onLogoUpdated({ logoUrl: customBarLogoUrl });
  }

  if (payload.playersLeaderboard) {
    playersLeaderboard = payload.playersLeaderboard;
    renderLeaderboard();
  }

  if (payload.isAdModeActive !== undefined) {
    isAdModeActive = Boolean(payload.isAdModeActive);
    safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));
    const toggle = document.getElementById('host-toggle-ad-mode');
    if (toggle) toggle.checked = isAdModeActive;
  }

  if (Array.isArray(payload.slides) && payload.slides.length > 0) {
    const sameLength = customAdSlides && customAdSlides.length === payload.slides.length;
    const sameIds = sameLength && payload.slides.every((s, i) => customAdSlides[i] && (customAdSlides[i].id || customAdSlides[i].dataUrl) === (s.id || s.dataUrl));
    if (!sameIds) {
      lastLocalAdSlidesMutationMs = Date.now();
      customAdSlides = payload.slides;
      idbAdStorage.saveSlides(customAdSlides).catch(() => {});
      renderHostAdGallery();
    }
  }

  if (payload.selectedDifficulty || payload.difficulty) {
    const syncDiff = normalizeDifficulty(payload.selectedDifficulty || payload.difficulty, 'Standard');
    selectedDifficulty = syncDiff;
    safeStorage.setItem('bar_trivia_difficulty', syncDiff);
    const diffEmojiMap = { Kids: '🧒', Beginner: '🌱', Standard: '🎯', Advanced: '🧠', medium: '🎯', Medium: '🎯', easy: '🌱', Easy: '🌱', hard: '🧠', Hard: '🧠' };
    const diffClassMap = { Kids: 'diff-kids', Beginner: 'diff-beginner', Standard: 'diff-standard', Advanced: 'diff-advanced', medium: 'diff-standard', Medium: 'diff-standard', easy: 'diff-beginner', Easy: 'diff-beginner', hard: 'diff-advanced', Hard: 'diff-advanced' };
    const playerDiffPill = document.getElementById('player-difficulty-pill');
    if (playerDiffPill) {
      playerDiffPill.className = `difficulty-pill-sm ${diffClassMap[syncDiff] || 'diff-standard'}`;
      playerDiffPill.textContent = `${diffEmojiMap[syncDiff] || '🎯'} ${syncDiff.toUpperCase()}`;
    }
    const tvDiffBadge = document.getElementById('tv-difficulty-badge');
    if (tvDiffBadge) {
      tvDiffBadge.className = `difficulty-pill ${diffClassMap[syncDiff] || 'diff-standard'}`;
      tvDiffBadge.textContent = `${diffEmojiMap[syncDiff] || '🎯'} ${syncDiff.toUpperCase()}`;
    }
    const statDiff = document.getElementById('stat-difficulty');
    if (statDiff) statDiff.textContent = syncDiff;
    const diffChips = document.querySelectorAll('.diff-chip');
    diffChips.forEach(chip => {
      chip.classList.toggle('active', chip.dataset.diff === syncDiff);
    });
  }

  if (payload.gamePlayMode || payload.game_play_mode) {
    const syncMode = (payload.gamePlayMode === 'Manual' || payload.game_play_mode === 'Manual') ? 'Manual' : 'Auto';
    hostGamePlayMode = syncMode;
    safeStorage.setItem('bar_trivia_game_play_mode', syncMode);
    const modeChips = document.querySelectorAll('.mode-chip');
    modeChips.forEach(chip => {
      chip.classList.toggle('active', chip.dataset.mode === syncMode);
    });
    updateHostManualDock();
  }

  if (payload.adSlideDurationSeconds !== undefined || payload.ad_slide_duration_seconds !== undefined) {
    const rawDur = payload.adSlideDurationSeconds ?? payload.ad_slide_duration_seconds;
    const newDur = parseInt(rawDur, 10);
    if (!isNaN(newDur) && newDur > 0) {
      const durChanged = (adSlideDurationSeconds !== newDur);
      adSlideDurationSeconds = newDur;
      safeStorage.setItem('bar_trivia_ad_duration', String(adSlideDurationSeconds));
      const durChips = document.querySelectorAll('.ad-dur-chip');
      durChips.forEach(chip => {
        chip.classList.toggle('active', parseInt(chip.dataset.dur, 10) === adSlideDurationSeconds);
      });
      if (durChanged) {
        const allSlides = getAllActiveAdSlides();
        const isIntermission = currentGameState === 'ROUND_SUMMARY' || (typeof hostEngineState !== 'undefined' && hostEngineState === 'ROUND_SUMMARY');
        const tvScreen = document.getElementById('tv-ad-signage-screen');
        const isShowingAds = (isAdModeActive || isIntermission || (tvScreen && !tvScreen.classList.contains('hidden')));
        if (isShowingAds && allSlides && allSlides.length > 0) {
          startTvAdSignageRotation();
        }
      }
    }
  }

  if (payload.currentGameState === 'PAUSED') {
    currentGameState = 'PAUSED';
    if (payload.pausedRemainingQuestionSeconds) pausedRemainingQuestionSeconds = Number(payload.pausedRemainingQuestionSeconds);
    handlePauseAdTimeout(payload.pausedAtEpochMs);
  } else if (payload.currentGameState) {
    clearPauseAdTimeout();
  }

  syncTvSignageDisplay();

  if (payload.currentGameState === 'QUESTION_ACTIVE' && payload.currentQuestionData) {
    currentGameState = payload.currentGameState;
    currentQuestionData = payload.currentQuestionData;
    currentQuestionIndex = payload.currentQuestionIndex || 0;
    const now = Date.now();
    const fallbackDur = Math.max(5, Number(payload.totalTimerDuration || (hostGamePlayMode === 'Manual' ? 20 : (selectedQuestionDuration || 90))));
    let rawEnds = payload.timerEndsAtGlobalMs || 0;
    if (typeof rawEnds === 'string') {
      const p = Date.parse(rawEnds);
      rawEnds = !isNaN(p) ? p : Number(rawEnds);
    }
    const remainingMs = rawEnds > 0 ? (rawEnds - now) : 0;
    const remainingSecs = remainingMs > 2000 ? Math.ceil(remainingMs / 1000) : fallbackDur;
    if (remainingMs <= 2000) {
      timerEndsAtGlobalMs = now + (fallbackDur * 1000);
    } else {
      timerEndsAtGlobalMs = rawEnds;
    }

    const syncRound = Number(payload.round_number || payload.roundNumber || Math.floor((payload.currentQuestionIndex || 0) / 10) + 1);
    currentRound = Math.max(currentRound, syncRound);

    onQuestionStart({
      questionData: payload.currentQuestionData,
      roundNumber: currentRound,
      questionNumberInRound: (payload.currentQuestionIndex % 10) + 1,
      durationSeconds: remainingSecs,
      difficulty: payload.selectedDifficulty
    });
  }
}

// 4. HOST CONTROLS, QUESTION TIMER SELECTOR, DIFFICULTY & MULTI-GENRE QUEUE
function initHostControls() {
  const btnStartAuto = document.getElementById('btn-start-auto');
  const btnPauseAuto = document.getElementById('btn-pause-auto');
  const btnResetGame = document.getElementById('btn-reset-game');
  const btnClearQueue = document.getElementById('btn-clear-queue');
  const diffChips = document.querySelectorAll('.diff-chip');
  const timerChips = document.querySelectorAll('.timer-chip');
  const genreChips = document.querySelectorAll('.genre-chip');
  const hostLogoInput = document.getElementById('host-logo-input');
  const btnRemoveLogo = document.getElementById('btn-remove-logo');
  const hostVenueInput = document.getElementById('host-venue-name-input');

  // Initialize input value from stored state
  if (hostVenueInput) hostVenueInput.value = currentVenueName;

  // TAB SWITCHING (Live Stage, Playlist, Connected Players, Settings)
  const hostTabBtns = document.querySelectorAll('.host-tab-btn');
  const hostTabPanes = document.querySelectorAll('.host-tab-pane');
  const btnGotoPlaylist = document.getElementById('btn-host-goto-playlist');

  function switchHostTab(tabName) {
    if (!tabName) return;
    hostTabBtns.forEach(btn => {
      const isTarget = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('active', isTarget);
      btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });

    hostTabPanes.forEach(pane => {
      const isTarget = pane.id === `host-pane-${tabName}`;
      pane.classList.toggle('active', isTarget);
    });

    const statPillPlayers = document.getElementById('stat-pill-players');
    if (statPillPlayers) {
      statPillPlayers.classList.toggle('active-tab', tabName === 'players');
      statPillPlayers.setAttribute('aria-selected', tabName === 'players' ? 'true' : 'false');
      if (tabName !== 'players') statPillPlayers.blur();
    }

    if (tabName === 'players') {
      renderHostPlayersRoster();
      refreshHostPlayers();
    }
  }
  window.switchHostTab = switchHostTab;

  const statPillTimer = document.getElementById('stat-pill-timer');
  const statPillDiff = document.getElementById('stat-pill-diff');
  const statPillPlayers = document.getElementById('stat-pill-players');

  statPillPlayers?.addEventListener('click', (e) => {
    e.preventDefault();
    const isAlreadyPlayers = document.getElementById('host-pane-players')?.classList.contains('active');
    if (isAlreadyPlayers) {
      switchHostTab('stage');
    } else {
      switchHostTab('players');
    }
  });

  function navigateToSettingsControl(controlId) {
    switchHostTab('settings');
    setTimeout(() => {
      const el = document.getElementById(controlId);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('control-pulse-highlight');
        void el.offsetWidth;
        el.classList.add('control-pulse-highlight');
      }
    }, 120);
  }

  statPillTimer?.addEventListener('click', (e) => {
    e.preventDefault();
    navigateToSettingsControl('timer-chips-container');
  });

  statPillDiff?.addEventListener('click', (e) => {
    e.preventDefault();
    navigateToSettingsControl('difficulty-chips-container');
  });

  hostTabBtns.forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const tab = btn.getAttribute('data-tab');
      switchHostTab(tab);
    });
  });

  btnGotoPlaylist?.addEventListener('click', (e) => {
    e.preventDefault();
    switchHostTab('playlist');
  });

  // GENRE SEARCH & CATEGORY FILTERING
  const genreSearchInput = document.getElementById('host-genre-search-input');
  const btnClearSearch = document.getElementById('btn-clear-genre-search');
  const catPills = document.querySelectorAll('.genre-cat-pill');
  let activeCategoryFilter = 'all';

  function filterGenreChips() {
    const query = (genreSearchInput?.value || '').toLowerCase().trim();
    if (btnClearSearch) {
      btnClearSearch.classList.toggle('hidden', !query);
    }

    genreChips.forEach(chip => {
      const gName = (chip.dataset.genre || chip.textContent || '').toLowerCase();
      const gCat = chip.dataset.cat || 'all';

      const matchesCat = (activeCategoryFilter === 'all') || (gCat === activeCategoryFilter) || (chip.dataset.genre === 'Auto Select' || chip.dataset.genre === 'Random');
      const matchesQuery = !query || gName.includes(query);

      chip.style.display = (matchesCat && matchesQuery) ? '' : 'none';
    });
  }

  genreSearchInput?.addEventListener('input', filterGenreChips);
  btnClearSearch?.addEventListener('click', () => {
    if (genreSearchInput) genreSearchInput.value = '';
    filterGenreChips();
  });

  catPills.forEach(pill => {
    pill.addEventListener('click', (e) => {
      e.preventDefault();
      catPills.forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      activeCategoryFilter = pill.dataset.cat || 'all';
      filterGenreChips();
    });
  });

  // Venue Name Input Handler
  hostVenueInput?.addEventListener('input', (e) => {
    currentVenueName = e.target.value.trim() || "OUR PUB";
    safeStorage.setItem('bar_trivia_venue_name', currentVenueName);
    onVenueNameUpdated({ venueName: currentVenueName });
    channel.postMessage({ type: 'VENUE_NAME_UPDATED', payload: { venueName: currentVenueName } });
  });

  // Host Logo Upload Handler
  hostLogoInput?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = (evt) => {
        customBarLogoUrl = evt.target.result;
        safeStorage.setItem('bar_trivia_logo_url', customBarLogoUrl);
        updateHostLogoPreview(customBarLogoUrl);
        channel.postMessage({ type: 'LOGO_UPDATED', payload: { logoUrl: customBarLogoUrl } });
        onLogoUpdated({ logoUrl: customBarLogoUrl });
      };
      reader.readAsDataURL(file);
    }
  });

  btnRemoveLogo?.addEventListener('click', () => {
    customBarLogoUrl = null;
    safeStorage.removeItem('bar_trivia_logo_url');
    updateHostLogoPreview(null);
    channel.postMessage({ type: 'LOGO_UPDATED', payload: { logoUrl: null } });
    onLogoUpdated({ logoUrl: null });
  });

  // GAME PLAY MODE (AUTO vs MANUAL)
  const modeChips = document.querySelectorAll('.mode-chip');
  function updateGameModeUI(mode, shouldBroadcast = true) {
    const targetMode = (mode === 'Manual') ? 'Manual' : 'Auto';
    hostGamePlayMode = targetMode;
    safeStorage.setItem('bar_trivia_game_play_mode', targetMode);
    modeChips.forEach(chip => {
      const isSelected = chip.dataset.mode === targetMode;
      chip.classList.toggle('active', isSelected);
      chip.style.borderColor = '';
      chip.style.color = '';
      chip.style.background = '';
      chip.style.boxShadow = '';
    });
    updateHostManualDock();
    if (!shouldBroadcast) return;
    if (targetMode === 'Manual') {
      openHostManualModal();
    }
    channel.postMessage({ type: 'GAME_MODE_UPDATED', payload: { gamePlayMode: targetMode, game_play_mode: targetMode } });
    broadcastRealtimeEvent('game_mode_updated', { room_code: currentRoomCode, game_play_mode: targetMode, gamePlayMode: targetMode });
    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      game_play_mode: targetMode,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));
  }

  modeChips.forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      updateGameModeUI(chip.dataset.mode || 'Auto', true);
    });
  });

  // Restore saved or Auto mode locally without broadcasting (prevents Players from overwriting Host)
  updateGameModeUI(hostGamePlayMode || 'Auto', false);

  // DIFFICULTY LEVEL SELECTION (KIDS, BEGINNER, STANDARD, ADVANCED)
  function updateDifficultyUI(diff, shouldBroadcast = true) {
    selectedDifficulty = normalizeDifficulty(diff || 'Standard', 'Standard');
    safeStorage.setItem('bar_trivia_difficulty', selectedDifficulty);
    diffChips.forEach(chip => {
      chip.classList.toggle('active', chip.dataset.diff === selectedDifficulty);
    });
    const statDifficulty = document.getElementById('stat-difficulty');
    if (statDifficulty) statDifficulty.textContent = selectedDifficulty;

    // Update Player & TV difficulty pills
    const diffEmojiMap = { Kids: '🧒', Beginner: '🌱', Standard: '🎯', Advanced: '🧠', medium: '🎯', Medium: '🎯', easy: '🌱', Easy: '🌱', hard: '🧠', Hard: '🧠' };
    const diffClassMap = { Kids: 'diff-kids', Beginner: 'diff-beginner', Standard: 'diff-standard', Advanced: 'diff-advanced', medium: 'diff-standard', Medium: 'diff-standard', easy: 'diff-beginner', Easy: 'diff-beginner', hard: 'diff-advanced', Hard: 'diff-advanced' };
    const playerDiffPill = document.getElementById('player-difficulty-pill');
    if (playerDiffPill) {
      playerDiffPill.className = `difficulty-pill-sm ${diffClassMap[selectedDifficulty] || 'diff-standard'}`;
      playerDiffPill.textContent = `${diffEmojiMap[selectedDifficulty] || '🎯'} ${selectedDifficulty.toUpperCase()}`;
    }
    const tvDiffBadge = document.getElementById('tv-difficulty-badge');
    if (tvDiffBadge) {
      tvDiffBadge.className = `difficulty-pill ${diffClassMap[selectedDifficulty] || 'diff-standard'}`;
      tvDiffBadge.textContent = `${diffEmojiMap[selectedDifficulty] || '🎯'} ${selectedDifficulty.toUpperCase()}`;
    }

    if (!shouldBroadcast) return;
    channel.postMessage({ type: 'DIFFICULTY_UPDATED', payload: { difficulty: selectedDifficulty, selectedDifficulty } });
    broadcastRealtimeEvent('difficulty_updated', { room_code: currentRoomCode, difficulty: selectedDifficulty, selectedDifficulty });
    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      difficulty: selectedDifficulty,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));
  }

  diffChips.forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      updateDifficultyUI(chip.dataset.diff || 'Standard', true);
    });
  });

  // Restore saved difficulty locally without broadcasting
  updateDifficultyUI(selectedDifficulty, false);

  // QUESTION TIMER DURATION SELECTOR
  timerChips.forEach(chip => {
    const dur = parseInt(chip.getAttribute('data-timer'), 10);
    chip.classList.toggle('active', dur === selectedQuestionDuration);

    chip.addEventListener('click', (e) => {
      e.preventDefault();

      timerChips.forEach(c => c.classList.remove('active'));
      chip.classList.add('active');

      const parsedSecs = parseInt(chip.getAttribute('data-timer'), 10);
      if (!isNaN(parsedSecs)) {
        selectedQuestionDuration = parsedSecs;
        totalTimerDuration = parsedSecs;
        safeStorage.setItem('bar_trivia_question_duration', String(parsedSecs));

        channel.postMessage({ type: 'TIMER_DURATION_UPDATED', payload: { question_duration: parsedSecs, duration_seconds: parsedSecs } });
        broadcastRealtimeEvent('timer_duration_updated', { room_code: currentRoomCode, question_duration: parsedSecs, duration_seconds: parsedSecs });
        safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
          room_code: currentRoomCode,
          duration_seconds: parsedSecs,
          updated_at: new Date().toISOString()
        }, { onConflict: 'room_code' }));
      }

      const statActiveTimer = document.getElementById('stat-active-timer');
      if (statActiveTimer) {
        if (selectedQuestionDuration >= 60) {
          const mins = Math.floor(selectedQuestionDuration / 60);
          const secs = selectedQuestionDuration % 60;
          statActiveTimer.textContent = secs > 0 ? `${mins}m ${secs}s` : `${mins} Min`;
        } else {
          statActiveTimer.textContent = `${selectedQuestionDuration}s`;
        }
      }
    });
  });

  // Sync #stat-active-timer pill with actual selectedQuestionDuration on startup
  const initStatActiveTimer = document.getElementById('stat-active-timer');
  if (initStatActiveTimer) {
    if (selectedQuestionDuration >= 60) {
      const mins = Math.floor(selectedQuestionDuration / 60);
      const secs = selectedQuestionDuration % 60;
      initStatActiveTimer.textContent = secs > 0 ? `${mins}m ${secs}s` : `${mins} Min`;
    } else {
      initStatActiveTimer.textContent = `${selectedQuestionDuration}s`;
    }
  }

  // IN-BETWEEN ROUND DURATION SELECTOR (30s, 1 Min, 2 Min, 3 Min, 4 Min, 5 Min, 10 Min)
  const interRoundChips = document.querySelectorAll('.inter-round-chip');
  interRoundChips.forEach(chip => {
    const dur = parseInt(chip.getAttribute('data-round-dur'), 10);
    chip.classList.toggle('active', dur === selectedInterRoundDuration);
    chip.addEventListener('click', (e) => {
      e.preventDefault();

      interRoundChips.forEach(c => c.classList.remove('active'));
      chip.classList.add('active');

      if (!isNaN(dur)) {
        selectedInterRoundDuration = dur;
        safeStorage.setItem('bar_trivia_inter_round_duration', String(dur));

        channel.postMessage({ type: 'INTER_ROUND_DURATION_UPDATED', payload: { inter_round_duration: dur, delay_seconds: dur } });
        broadcastRealtimeEvent('inter_round_duration_updated', { room_code: currentRoomCode, inter_round_duration: dur, delay_seconds: dur });
        safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
          room_code: currentRoomCode,
          inter_round_duration: dur,
          updated_at: new Date().toISOString()
        }, { onConflict: 'room_code' }));
      }
    });
  });

  // MULTI-GENRE QUEUE SELECTION (UP TO 10 GENRES IN ORDER)
  genreChips.forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      if (isAutomatedEngineRunning) return;

      const genre = chip.dataset.genre;
      const idx = selectedGenreQueue.indexOf(genre);

      if (idx > -1) {
        selectedGenreQueue.splice(idx, 1);
      } else {
        if (selectedGenreQueue.length < 10) {
          selectedGenreQueue.push(genre);
        }
      }

      updateGenreQueueUI();
    });
  });

  btnClearQueue?.addEventListener('click', () => {
    if (isAutomatedEngineRunning) return;
    selectedGenreQueue = [];
    updateGenreQueueUI();
  });

  function pauseGameEngine() {
    if (!isAutomatedEngineRunning && currentGameState !== 'IN PROGRESS' && currentGameState !== 'QUESTION_ACTIVE' && currentGameState !== 'QUESTION_REVIEW' && currentGameState !== 'ROUND_SUMMARY' && currentGameState !== 'PRE_GAME' && currentGameState !== 'QUESTION_READING') return;

    pausedHostEngineState = hostEngineState || 'QUESTION_ACTIVE';
    pausedQuestionData = currentQuestionData;
    pausedQuestionIndex = currentQuestionIndex;
    pausedRound = currentRound;

    if (hostEngineState === 'QUESTION_ACTIVE' || currentGameState === 'QUESTION_ACTIVE') {
      pausedRemainingQuestionSeconds = timerEndsAtGlobalMs > Date.now()
        ? Math.max(1, Math.ceil((timerEndsAtGlobalMs - Date.now()) / 1000))
        : (remainingTimerSeconds > 0 ? remainingTimerSeconds : (selectedQuestionDuration || 20));
    } else if (hostTargetEpochMs > Date.now()) {
      pausedRemainingQuestionSeconds = Math.max(1, Math.ceil((hostTargetEpochMs - Date.now()) / 1000));
    } else {
      pausedRemainingQuestionSeconds = selectedQuestionDuration || 20;
    }

    timerEndsAtGlobalMs = 0;
    hostTargetEpochMs = 0;

    isAutomatedEngineRunning = false;
    isLocalHostEngineMaster = false;
    stopHostHeartbeatLoop();
    clearTimeout(autoEngineTimeout);
    clearInterval(countdownInterval);
    clearInterval(modalCountdownInterval);
    clearInterval(tvNextQCountdownInterval);
    clearInterval(winnerCountdownInterval);
    clearInterval(playerInterQuestionInterval);
    clearMockPlayerTimeouts();
    currentGameState = 'PAUSED';
    updateHostEngineUI('PAUSED');
    updateHostManualDock();
    const pausedNowEpoch = Date.now();
    lastLocalPauseEpochMs = pausedNowEpoch;
    handlePauseAdTimeout(pausedNowEpoch);
    onGamePaused({
      remaining_question_seconds: pausedRemainingQuestionSeconds,
      round_number: pausedRound,
      question_index: pausedQuestionIndex,
      paused_at_epoch_ms: pausedNowEpoch
    });

    channel.postMessage({
      type: 'GAME_PAUSED',
      payload: {
        roomCode: currentRoomCode,
        remaining_question_seconds: pausedRemainingQuestionSeconds,
        roundNumber: pausedRound,
        questionIndex: pausedQuestionIndex,
        paused_at_epoch_ms: pausedNowEpoch
      }
    });
    broadcastRealtimeEvent('game_paused', {
      room_code: currentRoomCode,
      remaining_question_seconds: pausedRemainingQuestionSeconds,
      round_number: pausedRound,
      roundNumber: pausedRound,
      question_index: pausedQuestionIndex,
      questionIndex: pausedQuestionIndex,
      paused_at_epoch_ms: pausedNowEpoch
    });
    syncTvSignageDisplay();

    const normPauseRoom = (currentRoomCode || 'TRIV').toUpperCase().trim();
    const pausePayload = {
      room_code: normPauseRoom,
      status: 'paused',
      current_round: pausedRound,
      current_question_index: pausedQuestionIndex,
      remaining_question_seconds: pausedRemainingQuestionSeconds,
      paused_at: new Date(pausedNowEpoch).toISOString(),
      updated_at: new Date(pausedNowEpoch).toISOString()
    };
    safeSupabaseWrite(async () => {
      const res = await supabase.from('game_sessions').upsert(pausePayload, { onConflict: 'room_code' });
      if (res && res.error) {
        const { paused_at: _omitPausedAt, ...fallbackPayload } = pausePayload;
        return supabase.from('game_sessions').upsert(fallbackPayload, { onConflict: 'room_code' });
      }
      return res;
    });
  }

  function resumeGameEngine() {
    if (isAutomatedEngineRunning) return;
    lastLocalPauseEpochMs = 0;
    clearPauseAdTimeout();
    isAutomatedEngineRunning = true;
    isLocalHostEngineMaster = true;
    currentGameState = 'IN PROGRESS';
    updateHostEngineUI('IN PROGRESS');
    updateHostManualDock();

    const remainingSecs = pausedRemainingQuestionSeconds || selectedQuestionDuration || 20;
    currentRound = pausedRound || currentRound || 1;
    currentQuestionIndex = pausedQuestionIndex !== undefined ? pausedQuestionIndex : currentQuestionIndex;

    // IN MC HOST / MANUAL MODE:
    // Resume IMMEDIATELY without a 10-second countdown delay.
    // The question returns to the screen with the countdown timer IDLE ('READY') until host clicks 'Start Timer'.
    if (hostGamePlayMode === 'Manual') {
      stopTvAdSignageRotation();
      const tvAdScreen = document.getElementById('tv-ad-signage-screen');
      if (tvAdScreen) tvAdScreen.classList.add('hidden');
      const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
      if (tvAdBanner) tvAdBanner.classList.add('hidden');
      const tvLiveGrid = document.getElementById('tv-live-grid');
      if (tvLiveGrid) {
        tvLiveGrid.classList.remove('hidden');
        initQrCodes();
      }

      onGameResuming({
        immediate: true,
        game_play_mode: 'Manual',
        round_number: currentRound,
        question_index: currentQuestionIndex,
        remaining_question_seconds: remainingSecs
      });

      channel.postMessage({
        type: 'GAME_RESUMING',
        payload: {
          roomCode: currentRoomCode,
          immediate: true,
          game_play_mode: 'Manual',
          roundNumber: currentRound,
          questionIndex: currentQuestionIndex,
          remaining_question_seconds: remainingSecs
        }
      });
      broadcastRealtimeEvent('game_resuming', {
        room_code: currentRoomCode,
        immediate: true,
        game_play_mode: 'Manual',
        round_number: currentRound,
        roundNumber: currentRound,
        question_index: currentQuestionIndex,
        questionIndex: currentQuestionIndex,
        remaining_question_seconds: remainingSecs
      });

      if (pausedHostEngineState === 'QUESTION_REVIEW') {
        hostEngineState = 'QUESTION_REVIEW';
        currentGameState = 'QUESTION_REVIEW';
        hostTargetEpochMs = 0;
        startHostHeartbeatLoop();
        const question = pausedQuestionData || currentQuestionData;
        const expiredPayload = {
          correctOption: question?.correct,
          correct_option: question?.correct,
          correctText: `${question?.correct}) ${question?.options?.[question?.correct]}`,
          questionIndex: currentQuestionIndex,
          roundNumber: currentRound,
          questionNumberInRound: ((currentQuestionIndex % 10) + 1),
          question_id: question?.id,
          id: question?.id,
          timestamp: Date.now(),
          game_play_mode: 'Manual',
          is_resumed: true,
        };
        broadcastRealtimeEvent('timer_expired', expiredPayload);
        onTimerExpired(expiredPayload);
        updateHostManualDock();
        updateHostManualModalUI();
        syncTvSignageDisplay();
        return;
      }

      if (pausedHostEngineState === 'ROUND_SUMMARY') {
        hostEngineState = 'ROUND_SUMMARY';
        currentGameState = 'ROUND_SUMMARY';
        hostTargetEpochMs = 0;
        startHostHeartbeatLoop();
        updateHostManualDock();
        updateHostManualModalUI();
        syncTvSignageDisplay();
        return;
      }

      // Resume question in READING phase with timer IDLE (not engaged until host clicks 'Start Timer')
      const question = pausedQuestionData || currentQuestionData;
      const questionInRound = (currentQuestionIndex % 10) + 1;
      timerEndsAtGlobalMs = 0;
      hostTargetEpochMs = 0;
      remainingTimerSeconds = remainingSecs || 20;
      hostEngineState = 'QUESTION_READING';
      currentGameState = 'QUESTION_READING';
      startHostHeartbeatLoop();

      const activeGenre = question?.category || question?.genre || (selectedGenreQueue[0] || 'General Trivia');
      const payload = {
        questionIndex: currentQuestionIndex,
        roundNumber: currentRound,
        questionNumberInRound: questionInRound,
        questionData: question,
        difficulty: selectedDifficulty,
        durationSeconds: 20,
        time_limit_seconds: 20,
        total_duration: 20,
        totalTimerDuration: 20,
        timerEndsAtMs: null,
        timer_ends_at_epoch_ms: null,
        question_index: questionInRound,
        cumulative_question_index: currentQuestionIndex + 1,
        question_number_in_round: questionInRound,
        total_questions: 10,
        total_questions_in_round: 10,
        current_round: currentRound,
        round_number: currentRound,
        genre: activeGenre,
        category: activeGenre,
        question_text: question?.text || '',
        option_a: question?.options?.A || '',
        option_b: question?.options?.B || '',
        option_c: question?.options?.C || '',
        option_d: question?.options?.D || '',
        options: question?.options || {},
        correct_option: question?.correct || '',
        id: question?.id,
        question_id: question?.id,
        game_play_mode: 'Manual',
        question_phase: 'reading',
        timer_state: 'idle',
        is_resumed: true,
        timestamp: Date.now(),
        sent_at_epoch_ms: Date.now(),
      };

      channel.postMessage({ type: 'QUESTION_START', payload });
      broadcastRealtimeEvent('question_start', payload);
      onQuestionStart(payload);
      updateHostManualDock();
      updateHostManualModalUI();
      syncTvSignageDisplay();

      safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
        room_code: currentRoomCode,
        status: 'active_reading',
        current_question_index: currentQuestionIndex + 1,
        current_round: currentRound,
        round_number: currentRound,
        duration_seconds: 20,
        timer_ends_at: null,
        genre: activeGenre,
        question_data: {
          id: question?.id,
          question_id: question?.id,
          category: activeGenre,
          genre: activeGenre,
          difficulty: selectedDifficulty,
          text: question?.text,
          question_text: question?.text,
          options: question?.options,
          correct: question?.correct,
          correct_option: question?.correct,
          round_number: currentRound,
          roundNumber: currentRound,
          question_number_in_round: questionInRound,
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'room_code' }));

      return;
    }

    const resumeSecs = 10;
    const startsAtMs = Date.now() + (resumeSecs * 1000);

    onGameResuming({
      starts_at_epoch_ms: startsAtMs,
      remaining_question_seconds: remainingSecs,
      round_number: currentRound,
      question_index: currentQuestionIndex
    });

    channel.postMessage({
      type: 'GAME_RESUMING',
      payload: {
        roomCode: currentRoomCode,
        starts_at_epoch_ms: startsAtMs,
        remaining_question_seconds: remainingSecs,
        roundNumber: currentRound,
        questionIndex: currentQuestionIndex
      }
    });
    broadcastRealtimeEvent('game_resuming', {
      room_code: currentRoomCode,
      starts_at_epoch_ms: startsAtMs,
      remaining_question_seconds: remainingSecs,
      round_number: currentRound,
      roundNumber: currentRound,
      question_index: currentQuestionIndex,
      questionIndex: currentQuestionIndex
    });
    syncTvSignageDisplay();

    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      status: 'resuming',
      starts_at: toIsoTimestamp(startsAtMs),
      current_round: currentRound,
      current_question_index: currentQuestionIndex,
      remaining_question_seconds: remainingSecs,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));

    clearTimeout(autoEngineTimeout);
    autoEngineTimeout = setTimeout(() => {
      if (!isAutomatedEngineRunning) return;

      const resumedQuestion = pausedQuestionData || currentQuestionData;
      const shouldResumeActiveQuestion =
        (pausedHostEngineState === 'QUESTION_ACTIVE' || pausedHostEngineState === 'QUESTION_READING' || !pausedHostEngineState) &&
        Boolean(resumedQuestion);

      if (shouldResumeActiveQuestion) {
        const question = resumedQuestion;
        const questionInRound = (currentQuestionIndex % 10) + 1;
        const qDuration = Math.max(1, remainingSecs);

        timerEndsAtGlobalMs = Date.now() + (qDuration * 1000);
        hostTargetEpochMs = timerEndsAtGlobalMs;
        hostEngineState = 'QUESTION_ACTIVE';
        startHostHeartbeatLoop();

        const activeGenre = question?.category || question?.genre || (selectedGenreQueue[0] || 'General Trivia');
        const payload = {
          questionIndex: currentQuestionIndex,
          roundNumber: currentRound,
          questionNumberInRound: questionInRound,
          questionData: question,
          difficulty: selectedDifficulty,
          durationSeconds: qDuration,
          timerEndsAtMs: timerEndsAtGlobalMs,
          question_index: questionInRound,
          cumulative_question_index: currentQuestionIndex + 1,
          question_number_in_round: questionInRound,
          total_questions: 10,
          total_questions_in_round: 10,
          round_number: currentRound,
          id: question.id,
          question_id: question.id,
          duration_seconds: qDuration,
          timer_ends_at_epoch_ms: timerEndsAtGlobalMs,
          category: activeGenre,
          genre: activeGenre,
          question_text: question.text,
          option_a: question.options?.A || '',
          option_b: question.options?.B || '',
          option_c: question.options?.C || '',
          option_d: question.options?.D || '',
          options: question.options,
          correct_option: question.correct,
          is_resumed: true,
        };

        currentGameState = 'QUESTION_ACTIVE';
        broadcastRealtimeEvent('question_start', payload);
        onQuestionStart(payload);

        safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
          room_code: currentRoomCode,
          status: 'question_active',
          current_question_index: currentQuestionIndex + 1,
          current_round: currentRound,
          round_number: currentRound,
          duration_seconds: qDuration,
          timer_ends_at: timerEndsAtGlobalMs ? new Date(timerEndsAtGlobalMs).toISOString() : null,
          genre: activeGenre,
          question_data: {
            id: question.id,
            question_id: question.id,
            category: activeGenre,
            genre: activeGenre,
            difficulty: selectedDifficulty,
            text: question.text,
            question_text: question.text,
            options: question.options,
            correct: question.correct,
            correct_option: question.correct,
            round_number: currentRound,
            roundNumber: currentRound,
            question_number_in_round: questionInRound,
          },
          updated_at: new Date().toISOString(),
        }, { onConflict: 'room_code' }));

        clearTimeout(autoEngineTimeout);
        autoEngineTimeout = setTimeout(() => {
          checkHostEngineTick();
        }, qDuration * 1000);
      } else if (pausedHostEngineState === 'QUESTION_REVIEW') {
        hostEngineState = 'QUESTION_REVIEW';
        hostTargetEpochMs = Date.now() + (remainingSecs * 1000);
        startHostHeartbeatLoop();
        autoEngineTimeout = setTimeout(() => {
          checkHostEngineTick();
        }, remainingSecs * 1000);
      } else if (pausedHostEngineState === 'ROUND_SUMMARY') {
        hostEngineState = 'ROUND_SUMMARY';
        hostTargetEpochMs = Date.now() + (remainingSecs * 1000);
        startHostHeartbeatLoop();
        autoEngineTimeout = setTimeout(() => {
          checkHostEngineTick();
        }, remainingSecs * 1000);
      } else {
        hostEngineState = 'QUESTION_ACTIVE';
        hostTargetEpochMs = 0;
        runNextAutomatedStep();
      }
    }, resumeSecs * 1000);
  }

  btnStartAuto?.addEventListener('click', async () => {
    requestScreenWakeLock();
    if (isAutomatedEngineRunning || currentGameState === 'PAUSED') {
      // Start Game button is disabled and not functional when paused to prevent accidentally starting a new round
      return;
    }
    isAutomatedEngineRunning = true;
    isLocalHostEngineMaster = true;
    currentGameState = 'PRE_GAME';
    currentRoundQuestions = [];
    currentQuestionIndex = 0;
    currentRound = 1;
    currentQuestionData = null;
    activeHostQuestion = null;
    playerChoiceSubmitted = null;
    isCurrentQuestionScored = false;
    updateHostEngineUI('IN PROGRESS');

    // 1. Determine active genre and broadcast pre-game countdown (10s) immediately to TV and players
    let initialGenre = 'General Trivia';
    if (selectedGenreQueue.length > 0) {
      const qIndex = (currentRound - 1) % selectedGenreQueue.length;
      initialGenre = selectedGenreQueue[qIndex];
    } else if (shuffledAutoGenres && shuffledAutoGenres.length > 0) {
      initialGenre = shuffledAutoGenres[(currentRound - 1) % shuffledAutoGenres.length];
    }

    const countdownSecs = 10;
    const startsAtMs = Date.now() + (countdownSecs * 1000);
    hostTargetEpochMs = startsAtMs;
    hostEngineState = 'PRE_GAME';
    startHostHeartbeatLoop();

    broadcastRealtimeEvent('pre_game_countdown', {
      countdown_seconds: countdownSecs,
      starts_at_epoch_ms: startsAtMs,
      room_code: currentRoomCode,
      genre: initialGenre,
      current_genre: initialGenre,
      category: initialGenre,
      round_number: currentRound,
      roundNumber: currentRound,
    });

    handleIncomingPreGameCountdown({
      countdown_seconds: countdownSecs,
      starts_at_epoch_ms: startsAtMs,
      room_code: currentRoomCode,
      genre: initialGenre,
      current_genre: initialGenre,
      category: initialGenre,
      round_number: currentRound,
      roundNumber: currentRound,
    });

    if (playersLeaderboard.length > 0) {
      broadcastRealtimeEvent('leaderboard_updated', {
        players: playersLeaderboard,
        leaderboard: playersLeaderboard,
        room_code: currentRoomCode
      });
    }

    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      status: 'pre_game_countdown',
      starts_at: toIsoTimestamp(startsAtMs),
      current_question_index: 0,
      current_round: 1,
      round_number: 1,
      question_data: null,
      current_question_data: null,
      genre: initialGenre,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));

    // 2. Fetch questions during the countdown
    await initOpenTdbToken().catch(() => {});
    try {
      currentRoundQuestions = await fetchRealtimeTriviaQuestions(initialGenre, selectedDifficulty, 10);
    } catch (_) {}
    if (!currentRoundQuestions || currentRoundQuestions.length < 10) {
      const needed = 10 - (currentRoundQuestions ? currentRoundQuestions.length : 0);
      const localPad = getLocalQuestions(initialGenre, selectedDifficulty, needed);
      currentRoundQuestions = [...(currentRoundQuestions || []), ...localPad];
    }

    // 3. Start Question 1 automatically after countdown finishes
    clearTimeout(autoEngineTimeout);
    const remainingMs = Math.max(0, startsAtMs - Date.now());
    autoEngineTimeout = setTimeout(() => {
      checkHostEngineTick();
    }, remainingMs);
  });

  btnPauseAuto?.addEventListener('click', () => {
    if (currentGameState === 'PAUSED') {
      resumeGameEngine();
    } else {
      pauseGameEngine();
    }
  });

  window.pauseGameEngine = pauseGameEngine;
  window.resumeGameEngine = resumeGameEngine;

  const btnCloseManualModal = document.getElementById('btn-close-manual-modal');
  const manualModalBackdrop = document.getElementById('host-manual-modal-backdrop');
  const btnOpenManualModal = document.getElementById('btn-open-manual-modal');
  const btnManualModalStartTimer = document.getElementById('btn-manual-modal-start-timer');
  const btnManualModalPause = document.getElementById('btn-manual-modal-pause');
  const btnManualModalReveal = document.getElementById('btn-manual-modal-reveal');
  const btnManualModalNextQ = document.getElementById('btn-manual-modal-next-q');
  const btnManualModalStartGame = document.getElementById('btn-manual-modal-start-game');
  const btnDockStartTimer = document.getElementById('btn-dock-start-timer');
  const btnDockReveal = document.getElementById('btn-dock-reveal');
  const btnDockNextQ = document.getElementById('btn-dock-next-q');

  btnCloseManualModal?.addEventListener('click', closeHostManualModal);
  manualModalBackdrop?.addEventListener('click', closeHostManualModal);
  btnOpenManualModal?.addEventListener('click', (e) => {
    e.preventDefault();
    openHostManualModal();
  });
  btnManualModalStartTimer?.addEventListener('click', (e) => {
    e.preventDefault();
    startManualQuestionCountdown();
    updateHostManualModalUI();
  });
  btnManualModalPause?.addEventListener('click', (e) => {
    e.preventDefault();
    if (currentGameState === 'PAUSED') {
      resumeGameEngine();
    } else {
      pauseGameEngine();
    }
    updateHostManualModalUI();
  });
  btnManualModalReveal?.addEventListener('click', (e) => {
    e.preventDefault();
    expireManualQuestionEarly();
    updateHostManualModalUI();
  });
  btnManualModalNextQ?.addEventListener('click', (e) => {
    e.preventDefault();
    handleManualHostNextQuestionAction();
    updateHostManualModalUI();
  });
  btnManualModalStartGame?.addEventListener('click', (e) => {
    e.preventDefault();
    const isGameActive = isAutomatedEngineRunning || (currentGameState !== 'LOBBY' && currentGameState !== 'EXITED');
    if (isGameActive) {
      const btnReset = document.getElementById('btn-reset-game');
      if (btnReset) {
        btnReset.click();
      }
    } else {
      const btnStart = document.getElementById('btn-start-auto');
      if (btnStart) {
        btnStart.click();
      }
    }
    updateHostManualModalUI();
  });
  btnDockStartTimer?.addEventListener('click', (e) => {
    e.preventDefault();
    startManualQuestionCountdown();
    updateHostManualModalUI();
  });
  btnDockReveal?.addEventListener('click', (e) => {
    e.preventDefault();
    expireManualQuestionEarly();
    updateHostManualModalUI();
  });
  btnDockNextQ?.addEventListener('click', (e) => {
    e.preventDefault();
    handleManualHostNextQuestionAction();
    updateHostManualModalUI();
  });

  const btnClearLeaderboard = document.getElementById('btn-clear-leaderboard');
  btnClearLeaderboard?.addEventListener('click', (e) => {
    e.preventDefault();
    openClearLeaderboardModal();
  });
  const btnClearLeaderboardBottom = document.getElementById('btn-clear-leaderboard-bottom');
  btnClearLeaderboardBottom?.addEventListener('click', (e) => {
    e.preventDefault();
    openClearLeaderboardModal();
  });

  const btnCancelClearLb = document.getElementById('btn-cancel-clear-lb');
  const btnConfirmClearLb = document.getElementById('btn-confirm-clear-lb');
  const clearLbBackdrop = document.getElementById('clear-lb-modal-backdrop');

  btnCancelClearLb?.addEventListener('click', (e) => {
    e.preventDefault();
    closeClearLeaderboardModal();
  });
  clearLbBackdrop?.addEventListener('click', (e) => {
    e.preventDefault();
    closeClearLeaderboardModal();
  });
  btnConfirmClearLb?.addEventListener('click', (e) => {
    e.preventDefault();
    closeClearLeaderboardModal();
    executeClearHostLeaderboard();
  });

  const btnRefreshPlayers = document.getElementById('btn-refresh-players');
  btnRefreshPlayers?.addEventListener('click', (e) => {
    e.preventDefault();
    refreshHostPlayers();
  });

  btnResetGame?.addEventListener('click', () => {
    clearPauseAdTimeout();
    isAutomatedEngineRunning = false;
    isLocalHostEngineMaster = false;
    activeHostQuestion = null;
    currentQuestionData = null;
    currentRoundQuestions = [];
    pausedHostEngineState = 'IDLE';
    pausedRemainingQuestionSeconds = 0;
    pausedQuestionData = null;
    pausedQuestionIndex = 0;
    pausedRound = 1;
    stopHostHeartbeatLoop();
    clearTimeout(autoEngineTimeout);
    clearInterval(countdownInterval);
    clearInterval(modalCountdownInterval);
    clearInterval(tvNextQCountdownInterval);
    clearInterval(winnerCountdownInterval);
    clearMockPlayerTimeouts();
    resetQuestionHistory();
    currentQuestionIndex = 0;
    currentRound = 1;
    currentGameState = 'LOBBY';
    updateHostEngineUI('NOT STARTED');

    channel.postMessage({ type: 'GAME_RESET', payload: { roomCode: currentRoomCode, reset_mode: 'clear_all' } });
    broadcastRealtimeEvent('game_reset', { room_code: currentRoomCode, reset_mode: 'clear_all' });

    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      status: 'lobby',
      current_round: 1,
      current_question_index: 0,
      question_data: null,
      current_question_data: null,
      updated_at: new Date().toISOString()
    }, { onConflict: 'room_code' }));

    onGameReset({ roomCode: currentRoomCode });
    hostEngineState = 'IDLE';
    updateHostManualDock();
    updateHostManualModalUI();
    syncTvSignageDisplay();
  });

  // Initial UI Render & Active Session Sync
  updateGenreQueueUI();
  updateHostEngineUI('NOT STARTED');
  renderHostPlayersRoster();

  async function checkHostActiveGameSession() {
    // Do NOT overwrite local state if this client is the active master Host engine
    // or if this client is a Player controller view!
    if (isLocalHostEngineMaster || hostHeartbeatInterval !== null || currentGameState === 'EXITED') return;
    const activeView = document.body.getAttribute('data-view');
    if (activeView === 'player' || activeView === 'marketing' || document.body.classList.contains('player-mode')) return;
    if (!isSupabaseReachable()) return;

    try {
      const code = (currentRoomCode || 'TRIV').trim().toUpperCase();
      let { data } = await supabase.from('game_sessions')
        .select('*')
        .eq('room_code', code)
        .order('updated_at', { ascending: false })
        .limit(1);

      const session = (data && data.length > 0) ? data[0] : null;
      if (session) {
        if (session.leaderboard_cleared_at) {
          const sClearMs = Date.parse(session.leaderboard_cleared_at);
          if (!isNaN(sClearMs) && sClearMs > lastLeaderboardClearedEpoch) {
            lastLeaderboardClearedEpoch = sClearMs;
            safeStorage.setItem('bar_trivia_lb_cleared_at', String(sClearMs));
            playersLeaderboard = [];
            renderLeaderboard();
            renderHostPlayersRoster();
          }
        }
        if (session.is_sound_effects_enabled !== undefined) {
          setSoundEffectsEnabled(Boolean(session.is_sound_effects_enabled), false);
        } else if (session.is_sound_enabled !== undefined) {
          setSoundEffectsEnabled(Boolean(session.is_sound_enabled), false);
        }
        const now = Date.now();
        const isLocallyPausedRecently = currentGameState === 'PAUSED' &&
          session.status !== 'paused' &&
          session.status !== 'resuming' &&
          (now - lastLocalPauseEpochMs) < 15000;
        if (isLocallyPausedRecently) {
          // Keep host paused until explicit resume or pause grace window expires
        } else if (session.status === 'pre_game_countdown') {
          let startsAt = session.starts_at;
          if (typeof startsAt === 'string') {
            const parsed = Date.parse(startsAt);
            startsAt = !isNaN(parsed) ? parsed : Number(startsAt);
          } else if (startsAt) {
            startsAt = Number(startsAt);
          }
          startsAt = startsAt || now;
          if (startsAt > now - 45000) {
            clearPauseAdTimeout();
            isAutomatedEngineRunning = true;
            currentGameState = 'PRE_GAME';
            currentRound = session.current_round || session.round_number || currentRound || 1;
            updateHostEngineUI('IN PROGRESS');
          }
        } else if (session.status === 'question_active') {
          if (currentGameState === 'ROUND_SUMMARY' || hostEngineState === 'ROUND_SUMMARY' || currentGameState === 'QUESTION_REVIEW') {
            return;
          }
          let endsAt = session.timer_ends_at;
          if (typeof endsAt === 'string') {
            const parsed = Date.parse(endsAt);
            endsAt = !isNaN(parsed) ? parsed : Number(endsAt);
          } else if (endsAt) {
            endsAt = Number(endsAt);
          }
          if (endsAt && !isNaN(endsAt) && endsAt > now) {
            clearPauseAdTimeout();
            isAutomatedEngineRunning = true;
            currentGameState = 'QUESTION_ACTIVE';
            currentRound = session.current_round || session.round_number || currentRound || 1;
            if (session.current_question_index !== undefined && session.current_question_index !== null) {
              currentQuestionIndex = Math.max(0, Number(session.current_question_index) - 1);
            }
            if (session.question_data) {
              currentQuestionData = session.question_data;
              const qInRound = (currentQuestionIndex % 10) + 1;
              const hostQEl = document.getElementById('host-live-q-text');
              const hostCounterEl = document.getElementById('host-stage-q-counter');
              const hostGenreEl = document.getElementById('host-live-genre-pill');
              const qText = decodeHtmlEntities(session.question_data.text || session.question_data.question_text || '');
              if (hostQEl && qText) hostQEl.textContent = qText;
              if (hostCounterEl) hostCounterEl.textContent = `Question ${qInRound} of 10 (Round ${currentRound})`;
              if (hostGenreEl && (session.question_data.category || session.genre)) {
                hostGenreEl.textContent = (session.question_data.category || session.genre).toUpperCase();
              }
            }
            updateHostEngineUI('IN PROGRESS');
          }
        } else if (session.status === 'question_review') {
          clearPauseAdTimeout();
          isAutomatedEngineRunning = true;
          currentGameState = 'QUESTION_REVIEW';
          currentRound = session.current_round || session.round_number || currentRound || 1;
          if (session.current_question_index !== undefined && session.current_question_index !== null) {
            currentQuestionIndex = Math.max(0, Number(session.current_question_index) - 1);
          }
          updateHostEngineUI('IN PROGRESS');
        } else if (session.status === 'round_summary' || session.status === 'inter_round') {
          clearPauseAdTimeout();
          const sessionNextR = Number(session.current_round || 0);
          const sessionCompletedR = Number(session.round_number || (sessionNextR > 1 ? sessionNextR - 1 : Math.max(1, currentRound > 1 ? currentRound - 1 : 1)));
          const nextR = sessionNextR > sessionCompletedR ? sessionNextR : (sessionCompletedR + 1);
          const wasAlreadyInThisRoundSummary = (currentGameState === 'ROUND_SUMMARY' && activeInterRoundCompletedNum === sessionCompletedR);
          currentGameState = 'ROUND_SUMMARY';
          isAutomatedEngineRunning = true;
          updateHostEngineUI('IN PROGRESS');
          if (!wasAlreadyInThisRoundSummary) {
            let endsAt = session.timer_ends_at || session.starts_at;
            let targetEpoch = null;
            if (typeof endsAt === 'string') {
              const parsed = Date.parse(endsAt);
              targetEpoch = !isNaN(parsed) ? parsed : Number(endsAt);
            } else if (endsAt) {
              targetEpoch = Number(endsAt);
            }
            const rem = targetEpoch ? Math.max(0, Math.ceil((targetEpoch - Date.now()) / 1000)) : (Number(session.duration_seconds) || 120);
            onRoundWinner({
              top3Winners: playersLeaderboard.slice(0, 3),
              delaySeconds: rem,
              starts_at_epoch_ms: targetEpoch,
              completedRound: sessionCompletedR,
              nextRound: nextR,
              roundNumber: sessionCompletedR
            });
          } else if (hasTop3CelebrationCompletedForRound === sessionCompletedR) {
            syncTvSignageDisplay(false);
          }
        } else if (session.status === 'paused') {
          const wasAlreadyPaused = (currentGameState === 'PAUSED');
          isAutomatedEngineRunning = false;
          currentGameState = 'PAUSED';
          if (session.current_round) currentRound = session.current_round;
          if (session.current_question_index !== undefined && session.current_question_index !== null) {
            currentQuestionIndex = Math.max(0, Number(session.current_question_index) - 1);
          }
          if (session.remaining_question_seconds) pausedRemainingQuestionSeconds = Number(session.remaining_question_seconds);
          if (session.question_data) currentQuestionData = session.question_data;
          updateHostEngineUI('PAUSED');
          if (!wasAlreadyPaused || (!isPauseTimeoutAdActive && !pauseAdTimeout)) {
            handlePauseAdTimeout(session.paused_at || session.updated_at);
          } else {
            syncTvSignageDisplay(false);
          }
        }

        if (session.is_ad_mode_active !== undefined && session.is_ad_mode_active !== null) {
          const remoteAdActive = Boolean(session.is_ad_mode_active);
          if (isAdModeActive !== remoteAdActive) {
            if (activeView === 'host' && isAdModeActive && !remoteAdActive && customAdSlides && customAdSlides.length > 0) {
              // Preserve host's active custom ad mode on newly created room rows
            } else {
              isAdModeActive = remoteAdActive;
              safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));
              const toggle = document.getElementById('host-toggle-ad-mode');
              if (toggle) toggle.checked = isAdModeActive;
              syncTvSignageDisplay();
            }
          }
        }

        if (session.ad_slide_duration_seconds !== undefined && session.ad_slide_duration_seconds !== null) {
          const remoteDur = parseInt(session.ad_slide_duration_seconds, 10);
          if (!isNaN(remoteDur) && remoteDur > 0 && remoteDur !== adSlideDurationSeconds) {
            adSlideDurationSeconds = remoteDur;
            safeStorage.setItem('bar_trivia_ad_duration', String(adSlideDurationSeconds));
            const durChips = document.querySelectorAll('.ad-dur-chip');
            durChips.forEach(chip => {
              chip.classList.toggle('active', parseInt(chip.dataset.dur, 10) === adSlideDurationSeconds);
            });
            const allSlides = getAllActiveAdSlides();
            const isIntermission = currentGameState === 'ROUND_SUMMARY' || (typeof hostEngineState !== 'undefined' && hostEngineState === 'ROUND_SUMMARY');
            const tvScreen = document.getElementById('tv-ad-signage-screen');
            const isShowingAds = (isAdModeActive || isIntermission || (tvScreen && !tvScreen.classList.contains('hidden')));
            if (isShowingAds && allSlides && allSlides.length > 0) {
              startTvAdSignageRotation();
            }
          }
        }

        if (Array.isArray(session.ad_slides) && !isAdSlidesWriteInFlight && (Date.now() - lastLocalAdSlidesMutationMs) >= 8000) {
          const remoteSlides = session.ad_slides;
          // Never let an empty DB array on a newly paired room wipe the Host's saved custom ads
          if (remoteSlides.length === 0 && customAdSlides && customAdSlides.length > 0 && activeView === 'host') {
            if ((Date.now() - lastHostAdDbBackfillMs) >= 15000) {
              lastHostAdDbBackfillMs = Date.now();
              persistAdSettingsToSupabase({ includeSlides: true }).catch(() => {});
            }
          } else if (remoteSlides.length === 0 && customAdSlides && customAdSlides.length > 0 && (Date.now() - lastLocalAdSlidesMutationMs) < 30000) {
            // Grace period for TV while chunked/realtime upload is syncing
          } else {
            const isDifferent = !customAdSlides || customAdSlides.length !== remoteSlides.length ||
              remoteSlides.some((s, idx) => !customAdSlides[idx] || (customAdSlides[idx].id || customAdSlides[idx].dataUrl) !== (s.id || s.dataUrl));
            if (isDifferent) {
              customAdSlides = remoteSlides;
              if (customAdSlides.length === 0) {
                currentAdSlideIndex = 0;
                idbAdStorage.clearSlides().catch(() => {});
                safeStorage.removeItem('bar_trivia_custom_ad_slides');
                safeStorage.removeItem('bar_trivia_ad_slides_fallback');
              } else {
                idbAdStorage.saveSlides(customAdSlides).catch(() => {});
              }
              renderHostAdGallery();
              syncTvSignageDisplay(true);
            }
          }
        }
      }
    } catch (err) {
      markSupabaseUnreachable(err);
    }
  }

  triggerHostActiveSessionSync = checkHostActiveGameSession;
  checkHostActiveGameSession();
  setInterval(checkHostActiveGameSession, 2500);
}

function updateGenreQueueUI() {
  const genreChips = document.querySelectorAll('.genre-chip');
  const queueDisplay = document.getElementById('host-queue-list-display');

  genreChips.forEach(chip => {
    const genre = chip.dataset.genre;
    if (!chip.dataset.label) {
      chip.dataset.label = chip.textContent.trim();
    }
    const displayLabel = escapeHtml(chip.dataset.label || genre);
    const qIndex = selectedGenreQueue.indexOf(genre);

    if (qIndex > -1) {
      chip.className = 'genre-chip in-queue';
      chip.innerHTML = `<span class="q-num-badge">#${qIndex + 1}</span> ${displayLabel}`;
    } else {
      chip.className = 'genre-chip';
      chip.textContent = chip.dataset.label || genre;
    }
  });

  if (!queueDisplay) return;

  if (selectedGenreQueue.length === 0) {
    queueDisplay.innerHTML = `<span class="queue-empty-msg">No genres queued yet (Will default to Auto Select)</span>`;
  } else {
    queueDisplay.innerHTML = selectedGenreQueue.map((g, i) => `
      <span class="queue-tag">#${i + 1} ${escapeHtml(g)}</span>
    `).join('');
  }

  const stageQueuePreview = document.getElementById('host-stage-queue-preview');
  if (stageQueuePreview) {
    if (selectedGenreQueue.length === 0) {
      stageQueuePreview.innerHTML = `<span class="queue-empty-msg">All 20 Specific Genres in Auto-Select Rotation</span>`;
    } else {
      stageQueuePreview.innerHTML = selectedGenreQueue.map((g, i) => `
        <span class="queue-tag">#${i + 1} ${escapeHtml(g)}</span>
      `).join('');
    }
  }
}

function onVenueNameUpdated({ venueName }) {
  const promoBarName = document.getElementById('promo-bar-name');
  if (promoBarName) promoBarName.textContent = (venueName || currentVenueName || "OUR PUB").toUpperCase();
}

function updateHostLogoPreview(logoUrl) {
  const hostLogoPreview = document.getElementById('host-logo-preview');
  const previewWrapper = document.getElementById('host-logo-preview-wrapper');

  if (logoUrl) {
    if (hostLogoPreview) hostLogoPreview.src = logoUrl;
    if (previewWrapper) previewWrapper.classList.remove('hidden');
  } else {
    if (previewWrapper) previewWrapper.classList.add('hidden');
  }
}

function onLogoUpdated({ logoUrl }) {
  const tvLogoImg = document.getElementById('tv-custom-logo-img');
  const tvLogoContainer = document.getElementById('tv-custom-logo-container');
  const tvBrandIcon = document.getElementById('tv-brand-icon');
  const promoLogoPlaceholder = document.getElementById('promo-logo-placeholder');

  const activeLogo = logoUrl || customBarLogoUrl;

  const safeLogoUrl = sanitizeSafeUrl(activeLogo);
  if (safeLogoUrl) {
    if (tvLogoImg) tvLogoImg.src = safeLogoUrl;
    if (tvLogoContainer) tvLogoContainer.classList.remove('hidden');
    if (tvBrandIcon) tvBrandIcon.classList.add('hidden');
    if (promoLogoPlaceholder) {
      promoLogoPlaceholder.innerHTML = '';
      const imgEl = document.createElement('img');
      imgEl.src = safeLogoUrl;
      imgEl.alt = 'Venue Logo';
      imgEl.style.cssText = 'max-height: 70px; max-width: 140px; object-fit: contain;';
      promoLogoPlaceholder.appendChild(imgEl);
    }
  } else {
    if (tvLogoContainer) tvLogoContainer.classList.add('hidden');
    if (tvBrandIcon) tvBrandIcon.classList.remove('hidden');
    if (promoLogoPlaceholder) {
      promoLogoPlaceholder.innerHTML = `<img src="./assets/images/app_logo.png" alt="Bar Rooms Trivia Logo" style="max-height: 70px; max-width: 140px; object-fit: contain; border-radius: 12px; box-shadow: 0 0 16px rgba(0, 229, 255, 0.4);" onerror="this.onerror=null;this.src='./app_logo.png';">`;
    }
  }
}

// CONTINUOUS ROTATING ADVERTISEMENT CAROUSEL (10 SECONDS PER SLIDE - 4 TOTAL SLIDES)
function startPromoCarouselRotation() {
  clearInterval(promoCarouselInterval);
  promoCarouselInterval = setInterval(() => {
    if (currentGameState !== 'LOBBY') return;

    currentPromoSlideIndex = (currentPromoSlideIndex % 4) + 1;
    updateCarouselSlide(currentPromoSlideIndex);
  }, 10000);
}

function initIndicatorClicks() {
  const indicators = document.querySelectorAll('.indicator');
  indicators.forEach(ind => {
    ind.addEventListener('click', () => {
      const target = parseInt(ind.getAttribute('data-slide-target'), 10) || 1;
      currentPromoSlideIndex = target;
      updateCarouselSlide(target);
    });
  });
}

function updateCarouselSlide(slideNumber) {
  const slides = document.querySelectorAll('.promo-slide');
  const indicators = document.querySelectorAll('.indicator');

  slides.forEach(s => {
    const isTarget = s.getAttribute('data-slide') === String(slideNumber);
    s.classList.toggle('active', isTarget);
  });

  indicators.forEach(i => {
    const isTarget = i.getAttribute('data-slide-target') === String(slideNumber);
    i.classList.toggle('active', isTarget);
  });
}

// ============================================================================
// AD DISPLAY SIGNAGE MODE ENGINE (INDEXEDDB CACHE, PDF.JS RENDERER & TV CAROUSEL)
// ============================================================================

// 1. Lightweight Native IndexedDB Helper to Store Multi-Megabyte High-Res Slides
const idbAdStorage = {
  dbPromise: null,
  getDB() {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve) => {
        if (typeof window === 'undefined' || !window.indexedDB) {
          resolve(null);
          return;
        }
        try {
          const request = window.indexedDB.open('BarRoomTriviaDB', 3);
          request.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('ad_slides')) {
              db.createObjectStore('ad_slides', { keyPath: 'key' });
            }
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
              try { db.close(); } catch (_) {}
              this.dbPromise = null;
            };
            resolve(db);
          };
          request.onerror = () => resolve(null);
          request.onblocked = () => {
            console.warn('[idbAdStorage] IndexedDB upgrade blocked by another connection');
            resolve(null);
          };
        } catch (e) {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  },
  async saveSlides(slides) {
    try {
      const db = await this.getDB();
      if (!db) {
        try {
          safeStorage.setItem('bar_trivia_ad_slides_fallback', JSON.stringify(slides.slice(0, 3)));
        } catch (_) {}
        return true;
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('ad_slides', 'readwrite');
          const store = tx.objectStore('ad_slides');
          store.put({ key: 'venue_ads', slides });
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (err) {
          console.warn('[idbAdStorage] Save transaction error:', err);
          resolve(false);
        }
      });
    } catch (e) {
      console.warn('[idbAdStorage] Save error:', e);
      return false;
    }
  },
  async loadSlides() {
    try {
      const db = await this.getDB();
      if (!db) {
        const raw = safeStorage.getItem('bar_trivia_ad_slides_fallback');
        return raw ? JSON.parse(raw) : [];
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('ad_slides', 'readonly');
          const store = tx.objectStore('ad_slides');
          const req = store.get('venue_ads');
          req.onsuccess = () => {
            resolve(req.result?.slides || []);
          };
          req.onerror = () => resolve([]);
        } catch (err) {
          console.warn('[idbAdStorage] Load transaction error:', err);
          resolve([]);
        }
      });
    } catch (e) {
      console.warn('[idbAdStorage] Load error:', e);
      return [];
    }
  },
  async clearSlides() {
    try {
      const db = await this.getDB();
      if (!db) {
        safeStorage.removeItem('bar_trivia_ad_slides_fallback');
        return true;
      }
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('ad_slides', 'readwrite');
          const store = tx.objectStore('ad_slides');
          store.delete('venue_ads');
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => resolve(false);
        } catch (_) {
          resolve(false);
        }
      });
    } catch (e) {
      console.warn('[idbAdStorage] Clear error:', e);
      return false;
    }
  }
};

// 2. Ensure PDF.js is loaded from CDN or local environment
async function ensurePdfJsLoaded() {
  if (typeof window !== 'undefined' && window.pdfjsLib) {
    if (!window.pdfjsLib.GlobalWorkerOptions?.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }
    return window.pdfjsLib;
  }
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Document not available'));
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    script.onload = () => {
      if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        resolve(window.pdfjsLib);
      } else {
        reject(new Error('PDF.js failed to initialize'));
      }
    };
    script.onerror = () => reject(new Error('Failed to load PDF.js from CDN'));
    document.head.appendChild(script);
  });
}

// 3. Render multi-page PDF files into individual HD canvas slides
async function renderPdfFileToSlides(file) {
  const pdfjs = await ensurePdfJsLoaded();
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjs.getDocument({ data: arrayBuffer });
  const pdf = await loadingTask.promise;
  const slides = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    // Render PDF page to a temporary canvas at crisp scale
    const viewport = page.getViewport({ scale: 1.5 });
    const tempCanvas = document.createElement('canvas');
    const tempCtx = tempCanvas.getContext('2d');
    tempCanvas.width = viewport.width;
    tempCanvas.height = viewport.height;
    await page.render({ canvasContext: tempCtx, viewport }).promise;

    // Compose onto 16:9 Landscape Canvas (1024x576) for fast multi-slide cross-device sync
    const targetW = 1024;
    const targetH = 576;
    const landscapeCanvas = document.createElement('canvas');
    const lCtx = landscapeCanvas.getContext('2d');
    landscapeCanvas.width = targetW;
    landscapeCanvas.height = targetH;

    // Sleek dark theme backdrop
    const bgGrad = lCtx.createLinearGradient(0, 0, targetW, targetH);
    bgGrad.addColorStop(0, '#0a0a14');
    bgGrad.addColorStop(0.5, '#121026');
    bgGrad.addColorStop(1, '#0a0a14');
    lCtx.fillStyle = bgGrad;
    lCtx.fillRect(0, 0, targetW, targetH);

    // Ambient blurred backdrop if portrait or narrower than 16:9
    const isLandscape = tempCanvas.width >= tempCanvas.height;
    if (!isLandscape || (tempCanvas.width / tempCanvas.height) < 1.7) {
      lCtx.save();
      lCtx.filter = 'blur(28px) brightness(0.35)';
      const coverScale = Math.max(targetW / tempCanvas.width, targetH / tempCanvas.height);
      const coverW = tempCanvas.width * coverScale;
      const coverH = tempCanvas.height * coverScale;
      const coverX = (targetW - coverW) / 2;
      const coverY = (targetH - coverH) / 2;
      lCtx.drawImage(tempCanvas, coverX, coverY, coverW, coverH);
      lCtx.restore();
    }

    // Draw crisp page centered in landscape 1920x1080 frame
    const fitScale = Math.min(targetW / tempCanvas.width, targetH / tempCanvas.height);
    const drawW = Math.round(tempCanvas.width * fitScale);
    const drawH = Math.round(tempCanvas.height * fitScale);
    const drawX = Math.round((targetW - drawW) / 2);
    const drawY = Math.round((targetH - drawH) / 2);

    if (!isLandscape || drawW < targetW) {
      lCtx.save();
      lCtx.shadowColor = 'rgba(0, 0, 0, 0.7)';
      lCtx.shadowBlur = 30;
      lCtx.shadowOffsetX = 0;
      lCtx.shadowOffsetY = 6;
      lCtx.drawImage(tempCanvas, drawX, drawY, drawW, drawH);
      lCtx.restore();
    } else {
      lCtx.drawImage(tempCanvas, drawX, drawY, drawW, drawH);
    }

    // Export as optimized JPEG (0.65) for crisp text and fast multi-slide cross-device sync
    const dataUrl = landscapeCanvas.toDataURL('image/jpeg', 0.65);
    slides.push({
      id: `slide_${Date.now()}_${pageNum}_${Math.random().toString(36).substring(2, 6)}`,
      name: file.name,
      dataUrl,
      type: 'pdf',
      page: pageNum,
      totalPages: pdf.numPages,
      timestamp: Date.now()
    });
  }
  return slides;
}

// 4. Render direct image files (.png, .jpg, .webp) to slide
async function renderImageFileToSlide(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const rawDataUrl = e.target.result;
      const img = new Image();
      img.onload = () => {
        try {
          const targetW = 1024;
          const targetH = 576;
          const canvas = document.createElement('canvas');
          canvas.width = targetW;
          canvas.height = targetH;
          const ctx = canvas.getContext('2d');

          const imgW = img.naturalWidth || img.width;
          const imgH = img.naturalHeight || img.height;

          // 1. Sleek dark gradient base
          const bgGrad = ctx.createLinearGradient(0, 0, targetW, targetH);
          bgGrad.addColorStop(0, '#0a0a14');
          bgGrad.addColorStop(0.5, '#121026');
          bgGrad.addColorStop(1, '#0a0a14');
          ctx.fillStyle = bgGrad;
          ctx.fillRect(0, 0, targetW, targetH);

          // 2. Ambient blurred backdrop if portrait or narrower than 16:9
          const isLandscape = imgW >= imgH;
          if (!isLandscape || (imgW / imgH) < 1.7) {
            ctx.save();
            ctx.filter = 'blur(28px) brightness(0.35)';
            const coverScale = Math.max(targetW / imgW, targetH / imgH);
            const coverW = imgW * coverScale;
            const coverH = imgH * coverScale;
            const coverX = (targetW - coverW) / 2;
            const coverY = (targetH - coverH) / 2;
            ctx.drawImage(img, coverX, coverY, coverW, coverH);
            ctx.restore();
          }

          // 3. Draw crisp image centered in 1920x1080 landscape frame
          const fitScale = Math.min(targetW / imgW, targetH / imgH);
          const drawW = Math.round(imgW * fitScale);
          const drawH = Math.round(imgH * fitScale);
          const drawX = Math.round((targetW - drawW) / 2);
          const drawY = Math.round((targetH - drawH) / 2);

          if (!isLandscape || drawW < targetW) {
            ctx.save();
            ctx.shadowColor = 'rgba(0, 0, 0, 0.7)';
            ctx.shadowBlur = 30;
            ctx.shadowOffsetX = 0;
            ctx.shadowOffsetY = 6;
            ctx.drawImage(img, drawX, drawY, drawW, drawH);
            ctx.restore();
          } else {
            ctx.drawImage(img, drawX, drawY, drawW, drawH);
          }

          const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
          resolve([{
            id: `slide_${Date.now()}_1_${Math.random().toString(36).substring(2, 6)}`,
            name: file.name,
            dataUrl,
            type: 'image',
            page: 1,
            totalPages: 1,
            timestamp: Date.now()
          }]);
        } catch (_) {
          resolve([{
            id: `slide_${Date.now()}_1_${Math.random().toString(36).substring(2, 6)}`,
            name: file.name,
            dataUrl: rawDataUrl,
            type: 'image',
            page: 1,
            totalPages: 1,
            timestamp: Date.now()
          }]);
        }
      };
      img.onerror = () => {
        resolve([{
          id: `slide_${Date.now()}_1_${Math.random().toString(36).substring(2, 6)}`,
          name: file.name,
          dataUrl: rawDataUrl,
          type: 'image',
          page: 1,
          totalPages: 1,
          timestamp: Date.now()
        }]);
      };
      img.src = rawDataUrl;
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

// 5. Official Bar Rooms Trivia Permanent System Ad Generator
const OFFICIAL_SYSTEM_AD_ID = 'system_bar_rooms_trivia_official_ad';
let cachedOfficialAdSlides = null;
let preloadedAppLogoImage = null;

function getAppLogoImageForCanvas() {
  if (preloadedAppLogoImage && preloadedAppLogoImage.complete && preloadedAppLogoImage.naturalWidth > 0) {
    return preloadedAppLogoImage;
  }
  const domLogo = document.getElementById('app-logo-icon') || document.querySelector('.header-logo-img');
  if (domLogo && domLogo.complete && domLogo.naturalWidth > 0) {
    preloadedAppLogoImage = domLogo;
    return preloadedAppLogoImage;
  }
  if (!preloadedAppLogoImage) {
    preloadedAppLogoImage = new Image();
    preloadedAppLogoImage.crossOrigin = 'anonymous';
    preloadedAppLogoImage.onload = () => {
      // Invalidate cached official ad slides so they re-generate with the logo
      cachedOfficialAdSlides = null;
      const tvAdScreen = document.getElementById('tv-ad-signage-screen');
      if (tvAdScreen && !tvAdScreen.classList.contains('hidden')) {
        displayAdSlide(currentAdSlideIndex);
      }
    };
    preloadedAppLogoImage.onerror = () => {
      if (!preloadedAppLogoImage.src.endsWith('/app_logo.png')) {
        preloadedAppLogoImage.src = './app_logo.png';
      }
    };
    preloadedAppLogoImage.src = './assets/images/app_logo.png';
  }
  return (preloadedAppLogoImage.complete && preloadedAppLogoImage.naturalWidth > 0) ? preloadedAppLogoImage : null;
}

// Trigger logo preload immediately for ad canvas generation
try {
  getAppLogoImageForCanvas();
} catch (_) {}

function generateOfficialBarRoomsTriviaAdDataUrl(slideNumber = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  // 1. Deep Sleek Dark Theme Gradient Background
  const bgGrad = ctx.createLinearGradient(0, 0, 1920, 1080);
  bgGrad.addColorStop(0, '#0a0a14');
  bgGrad.addColorStop(0.35, '#121026');
  bgGrad.addColorStop(0.7, '#161330');
  bgGrad.addColorStop(1, '#0b0918');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, 1920, 1080);

  // 2. Ambient Lighting Glow Orbs
  function drawGlow(x, y, r, color) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  drawGlow(960, 120, 600, 'rgba(0, 229, 255, 0.16)');
  drawGlow(200, 850, 500, 'rgba(255, 214, 0, 0.14)');
  drawGlow(1700, 850, 550, 'rgba(124, 77, 255, 0.20)');

  // Helper: Rounded Rectangle
  function roundRect(x, y, w, h, r, fill, stroke, strokeWidth) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = strokeWidth || 1;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Text wrap helper
  function wrapText(text, x, y, maxWidth, lineHeight, fill, font) {
    ctx.save();
    if (font) ctx.font = font;
    if (fill) ctx.fillStyle = fill;
    const words = text.split(' ');
    let line = '';
    let currentY = y;
    for (let n = 0; n < words.length; n++) {
      const testLine = line + words[n] + ' ';
      const metrics = ctx.measureText(testLine);
      if (metrics.width > maxWidth && n > 0) {
        ctx.fillText(line, x, currentY);
        line = words[n] + ' ';
        currentY += lineHeight;
      } else {
        line = testLine;
      }
    }
    ctx.fillText(line, x, currentY);
    ctx.restore();
  }

  // Outer Neon Accent Border
  roundRect(24, 24, 1872, 1032, 28, null, 'rgba(0, 229, 255, 0.35)', 2);

  // Helper: Draw Unified Built-In Official Ad Top Header (Pill + App Logo + "BAR ROOMS TRIVIA" + Subtitle + Description)
  function drawOfficialAdTopHeader(pillText, pillColor, pillBorder, glowColor, subtitleText, descText) {
    // 1. Category Pill Badge at Top
    ctx.save();
    ctx.font = "900 14px 'Outfit', 'Inter', sans-serif";
    const pillMetrics = ctx.measureText(pillText);
    const pillW = Math.max(560, pillMetrics.width + 48);
    const pillX = 960 - (pillW / 2);
    roundRect(pillX, 42, pillW, 34, 17, 'rgba(255, 255, 255, 0.05)', pillBorder, 1.5);
    ctx.fillStyle = pillColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(pillText, 960, 59);
    ctx.restore();

    // 2. Official Logo + "BAR ROOMS TRIVIA" Title
    ctx.save();
    const titleText = 'BAR ROOMS TRIVIA';
    ctx.font = "900 52px 'Outfit', 'Inter', sans-serif";
    const textMetrics = ctx.measureText(titleText);
    const logoSize = 64;
    const gap = 18;
    const totalBrandWidth = logoSize + gap + textMetrics.width;
    const brandStartX = 960 - (totalBrandWidth / 2);
    const brandY = 88;

    // Draw Logo Container Box
    roundRect(brandStartX, brandY, logoSize, logoSize, 14, 'rgba(255, 255, 255, 0.08)', glowColor, 1.5);

    const logoImg = getAppLogoImageForCanvas();
    if (logoImg) {
      ctx.save();
      ctx.beginPath();
      const r = 14, x = brandStartX, y = brandY, w = logoSize, h = logoSize;
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(logoImg, brandStartX, brandY, logoSize, logoSize);
      ctx.restore();
    } else {
      ctx.save();
      ctx.font = '36px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('🍻', brandStartX + (logoSize / 2), brandY + (logoSize / 2));
      ctx.restore();
    }

    // Draw "BAR ROOMS TRIVIA" Title
    ctx.font = "900 52px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = glowColor;
    ctx.shadowBlur = 24;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(titleText, brandStartX + logoSize + gap, brandY + 49);
    ctx.shadowBlur = 0;
    ctx.restore();

    // 3. Subheading / Topic
    ctx.save();
    ctx.font = "800 24px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#ffd600';
    ctx.textAlign = 'center';
    ctx.fillText(subtitleText, 960, 182);

    // 4. Instructions / Description
    ctx.font = "500 16px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'center';
    ctx.fillText(descText, 960, 214);
    ctx.restore();
  }

  if (slideNumber === 1) {
    // ==========================================
    // SLIDE 1: HOW TO PLAY & JOIN ON YOUR PHONE
    // ==========================================
    drawOfficialAdTopHeader(
      '⚡ OFFICIAL BAR & HOME TRIVIA APP • NO APP DOWNLOAD REQUIRED ⚡',
      '#00e5ff',
      'rgba(0, 229, 255, 0.6)',
      'rgba(0, 229, 255, 0.7)',
      'HOW TO PLAY ON YOUR MOBILE PHONE',
      'Scan the TV QR code with your phone camera to join the game in 30 seconds!'
    );

    const steps = [
      {
        step: 'STEP 1',
        icon: '📱',
        title: 'SCAN THE QR CODE',
        color: '#00e5ff',
        headline: 'PLAY ON ANY PHONE',
        desc: 'Open your phone camera and point it at the TV screen. Tap the link to join instantly without downloading an app or creating an account!',
        badge: '✓ iPhone & Android Ready'
      },
      {
        step: 'STEP 2',
        icon: '⚡',
        title: 'BUZZ IN ANSWERS',
        color: '#ffd600',
        headline: 'REAL-TIME MULTIPLAYER',
        desc: 'Questions and options appear on the TV. Tap your color-coded answer on your phone before the timer hits zero to earn 10 points per correct answer!',
        badge: '✓ Fast Live Buzzer Sync'
      },
      {
        step: 'STEP 3',
        icon: '🏆',
        title: 'CLIMB & WIN',
        color: '#00e676',
        headline: 'LIVE TV LEADERBOARD',
        desc: 'Watch standings update in real-time on the big screen! Top 3 players win round championship bonuses. Take home the venue crown!',
        badge: '✓ Real-Time Standings'
      }
    ];

    steps.forEach((s, idx) => {
      const cardX = 80 + idx * 600;
      const cardY = 250;
      const cardW = 560;
      const cardH = 550;

      roundRect(cardX, cardY, cardW, cardH, 20, 'rgba(22, 22, 34, 0.90)', 'rgba(255, 255, 255, 0.12)', 1.5);

      roundRect(cardX + 24, cardY + 28, 64, 64, 18, 'rgba(255, 255, 255, 0.08)', s.color, 1.5);
      ctx.font = '34px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(s.icon, cardX + 56, cardY + 74);

      roundRect(cardX + 410, cardY + 34, 120, 32, 10, 'rgba(255, 255, 255, 0.06)', 'rgba(255, 255, 255, 0.2)', 1);
      ctx.font = "800 13px 'Outfit', 'Inter', sans-serif";
      ctx.fillStyle = s.color;
      ctx.fillText(s.step, cardX + 470, cardY + 55);

      ctx.textAlign = 'left';
      ctx.font = "900 24px 'Outfit', 'Inter', sans-serif";
      ctx.fillStyle = s.color;
      ctx.fillText(s.title, cardX + 26, cardY + 135);

      ctx.font = "800 16px 'Outfit', 'Inter', sans-serif";
      ctx.fillStyle = '#ffffff';
      ctx.fillText(s.headline, cardX + 26, cardY + 168);

      wrapText(s.desc, cardX + 26, cardY + 215, cardW - 52, 28, '#cbd5e1', "400 17px 'Inter', sans-serif");

      roundRect(cardX + 26, cardY + cardH - 64, cardW - 52, 40, 10, 'rgba(255, 255, 255, 0.05)', s.color, 1);
      ctx.font = "700 14px 'Inter', sans-serif";
      ctx.fillStyle = s.color;
      ctx.textAlign = 'center';
      ctx.fillText(s.badge, cardX + (cardW / 2), cardY + cardH - 39);
    });

    const botY = 830;
    const botH = 180;
    roundRect(80, botY, 1760, botH, 20, 'rgba(18, 18, 30, 0.95)', 'rgba(0, 229, 255, 0.4)', 2);

    ctx.textAlign = 'left';
    ctx.font = "900 22px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#00e5ff';
    ctx.fillText('⚡ READY TO PLAY? SCAN THE QR CODE ON THE TV TO BUZZ IN NOW!', 120, botY + 58);

    ctx.font = "600 18px 'Inter', sans-serif";
    ctx.fillStyle = '#ffd600';
    ctx.fillText('📱 Open phone camera & point at QR code • Instant join • No downloads needed', 120, botY + 104);

    ctx.font = "500 15px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('Live synchronized scoring and buzzers on your mobile device!', 120, botY + 144);

  } else if (slideNumber === 2) {
    // ==========================================
    // SLIDE 2: HOST YOUR OWN PUB TRIVIA NIGHT
    // ==========================================
    drawOfficialAdTopHeader(
      '🏡 USE AT HOME FOR TRIVIA NIGHT PARTIES & VENUES 🏡',
      '#00e676',
      'rgba(0, 230, 118, 0.6)',
      'rgba(0, 230, 118, 0.7)',
      'BRING THE EXCITEMENT OF PUB TRIVIA HOME! HOST YOUR OWN PUB TRIVIA NIGHT AT HOME & VENUES!',
      'Turn any TV and mobile phones into an interactive game show for parties, game nights & events.'
    );

    const hostFeats = [
      {
        icon: '🤖',
        title: 'AUTOMATED GAME HOST',
        color: '#ff007a',
        headline: 'HANDS-FREE HOSTING',
        desc: 'Sit back, grab a beverage, and enjoy your party! Built-in automated host mode runs rounds, reads questions, manages timers, and tallies winners hands-free.',
        badge: '✓ Zero Host Stress'
      },
      {
        icon: '🎯',
        title: '20+ TRIVIA GENRES',
        color: '#00e676',
        headline: 'THOUSANDS OF QUESTIONS',
        desc: 'Pop Culture, 80s/90s Nostalgia, Sports, History, Science, Literature, Riddles & thousands of fresh curated questions with continuous non-repeating play!',
        badge: '✓ Tailored Playlists'
      },
      {
        icon: '🏠',
        title: 'PERFECT FOR PARTIES', // PERFECT FOR TRIVIA PARTIES
        color: '#ffd600',
        headline: 'BIG SCREEN VISUAL STAGE',
        desc: 'Great for family game nights, house parties, brewery taprooms, birthday bashes, office socials, and holiday events.',
        badge: '✓ Ready in Under 60 Seconds'
      }
    ];

    hostFeats.forEach((f, idx) => {
      const cardX = 80 + idx * 600;
      const cardY = 250;
      const cardW = 560;
      const cardH = 550;

      roundRect(cardX, cardY, cardW, cardH, 20, 'rgba(22, 22, 34, 0.90)', 'rgba(255, 255, 255, 0.12)', 1.5);

      roundRect(cardX + 24, cardY + 28, 64, 64, 18, 'rgba(255, 255, 255, 0.08)', f.color, 1.5);
      ctx.font = '34px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(f.icon, cardX + 56, cardY + 74);

      ctx.textAlign = 'left';
      ctx.font = "900 22px 'Outfit', 'Inter', sans-serif";
      ctx.fillStyle = f.color;
      ctx.fillText(f.title, cardX + 26, cardY + 135);

      ctx.font = "800 16px 'Outfit', 'Inter', sans-serif";
      ctx.fillStyle = '#ffffff';
      ctx.fillText(f.headline, cardX + 26, cardY + 168);

      wrapText(f.desc, cardX + 26, cardY + 215, cardW - 52, 28, '#cbd5e1', "400 17px 'Inter', sans-serif");

      roundRect(cardX + 26, cardY + cardH - 64, cardW - 52, 40, 10, 'rgba(255, 255, 255, 0.05)', f.color, 1);
      ctx.font = "700 14px 'Inter', sans-serif";
      ctx.fillStyle = f.color;
      ctx.textAlign = 'center';
      ctx.fillText(f.badge, cardX + (cardW / 2), cardY + cardH - 39);
    });

    const botY = 830;
    const botH = 180;
    roundRect(80, botY, 1760, botH, 20, 'rgba(18, 18, 30, 0.95)', 'rgba(0, 230, 118, 0.4)', 2);

    ctx.textAlign = 'left';
    ctx.font = "900 22px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#ffd600';
    ctx.fillText('🎉 PERFECT FOR ALL SOCIAL GATHERINGS & EVENTS:', 120, botY + 58);

    const partyChips = ['Family Game Nights', 'Friends & House Parties', 'Office & Team Socials', 'Holiday & Birthday Parties', 'Breweries & Taprooms'];
    let chipX = 120;
    partyChips.forEach(chip => {
      ctx.font = "700 15px 'Inter', sans-serif";
      const chipW = ctx.measureText(chip).width + 28;
      roundRect(chipX, botY + 86, chipW, 36, 18, 'rgba(0, 230, 118, 0.15)', 'rgba(0, 230, 118, 0.4)', 1);
      ctx.fillStyle = '#00e676';
      ctx.textAlign = 'left';
      ctx.fillText(chip, chipX + 14, botY + 110);
      chipX += chipW + 16;
    });

    ctx.font = "500 15px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('★ Compatible with any Smart TV, Projector, Android TV, Google TV, Fire TV & Tablets ★', 120, botY + 154);

  } else {
    // ==========================================
    // SLIDE 3: GOOGLE PLAY & AMAZON FIRE TV APP
    // ==========================================
    drawOfficialAdTopHeader(
      '📲 AVAILABLE ON GOOGLE PLAY & AMAZON FIRE TV 📲',
      '#00e5ff',
      'rgba(0, 229, 255, 0.6)',
      'rgba(0, 229, 255, 0.7)',
      'DOWNLOAD FROM GOOGLE PLAY & AMAZON FIRE TV',
      'Install the official app on Google Play and Amazon Fire TV Appstore for full-screen performance.'
    );

    const cardY = 250;
    const cardH = 550;
    roundRect(80, cardY, 960, cardH, 20, 'rgba(22, 22, 34, 0.90)', 'rgba(0, 229, 255, 0.35)', 2);

    ctx.textAlign = 'left';
    ctx.font = "900 26px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#ffd600';
    ctx.fillText('⭐ EVERYTHING YOU NEED TO HOST & PLAY', 120, cardY + 60);

    const appBullets = [
      '✓ Unlimited Trivia: Unlimited games and unlimited connected players.',
      '✓ Real-Time Multiplayer: Live synchronized countdown timers & buzzer scoring.',
      '✓ Mobile Host Controls: Auto or Manual MC mode, pause anytime, and manage player roster.',
      '✓ Custom Signage & Ads: Upload food specials, drink menus, and flyer ads.',
      '✓ Offline Fallback: Local question cache ensures the party never stops!'
    ];

    appBullets.forEach((bullet, bIdx) => {
      ctx.font = "600 18px 'Inter', sans-serif";
      ctx.fillStyle = '#ffffff';
      ctx.fillText(bullet, 120, cardY + 120 + bIdx * 54);
    });

    roundRect(120, cardY + cardH - 80, 880, 48, 12, 'rgba(0, 229, 255, 0.1)', 'rgba(0, 229, 255, 0.4)', 1);
    ctx.font = "700 16px 'Inter', sans-serif";
    ctx.fillStyle = '#00e5ff';
    ctx.fillText('★ Compatible with Android Phones, Tablets, Google TV, Fire TV & Smart TVs ★', 140, cardY + cardH - 50);

    const rightX = 1080;
    roundRect(rightX, cardY, 760, cardH, 20, 'rgba(16, 16, 26, 0.96)', 'rgba(255, 214, 0, 0.4)', 2);

    ctx.textAlign = 'left';
    ctx.font = "900 26px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#00e5ff';
    ctx.fillText('DOWNLOAD FROM APP STORES', rightX + 40, cardY + 54);

    ctx.font = "500 16px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('Get the full-screen app on your TV, streaming box, or tablet:', rightX + 40, cardY + 90);

    // 1. Google Play Store Badge
    const badgeX = rightX + 40;
    const badgeY = cardY + 115;
    const badgeW = 680;
    const badgeH = 95;
    roundRect(badgeX, badgeY, badgeW, badgeH, 16, '#000000', 'rgba(255, 255, 255, 0.35)', 2);

    const iconCenterX = badgeX + 55;
    const iconCenterY = badgeY + 47;
    const s = 0.102;
    const ox = iconCenterX - 24;
    const oy = iconCenterY - 26;

    // Cyan (left wing)
    ctx.fillStyle = '#00e5ff';
    ctx.beginPath();
    ctx.moveTo(ox + 33 * s, oy + 15 * s);
    ctx.lineTo(ox + 33 * s, oy + 477 * s);
    ctx.lineTo(ox + 280 * s, oy + 256 * s);
    ctx.closePath();
    ctx.fill();

    // Green (top wing)
    ctx.fillStyle = '#00e676';
    ctx.beginPath();
    ctx.moveTo(ox + 33 * s, oy + 15 * s);
    ctx.lineTo(ox + 280 * s, oy + 256 * s);
    ctx.lineTo(ox + 365 * s, oy + 171 * s);
    ctx.lineTo(ox + 75 * s, oy + 7 * s);
    ctx.closePath();
    ctx.fill();

    // Red/Pink (bottom wing)
    ctx.fillStyle = '#ff007a';
    ctx.beginPath();
    ctx.moveTo(ox + 33 * s, oy + 477 * s);
    ctx.lineTo(ox + 280 * s, oy + 256 * s);
    ctx.lineTo(ox + 365 * s, oy + 341 * s);
    ctx.lineTo(ox + 75 * s, oy + 505 * s);
    ctx.closePath();
    ctx.fill();

    // Yellow (right arrow tip)
    ctx.fillStyle = '#ffd600';
    ctx.beginPath();
    ctx.moveTo(ox + 280 * s, oy + 256 * s);
    ctx.lineTo(ox + 365 * s, oy + 171 * s);
    ctx.lineTo(ox + 465 * s, oy + 256 * s);
    ctx.lineTo(ox + 365 * s, oy + 341 * s);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#e2e8f0';
    ctx.font = "600 14px 'Inter', sans-serif";
    ctx.fillText('GET IT ON', badgeX + 105, badgeY + 36);

    ctx.fillStyle = '#ffffff';
    ctx.font = "800 32px 'Outfit', 'Inter', sans-serif";
    ctx.fillText('Google Play', badgeX + 105, badgeY + 74);

    // 2. Amazon Fire TV Appstore Badge
    const amzBadgeY = cardY + 230;
    roundRect(badgeX, amzBadgeY, badgeW, badgeH, 16, '#000000', 'rgba(255, 153, 0, 0.6)', 2);

    const amzCenterX = badgeX + 55;
    const amzCenterY = amzBadgeY + 47;

    // Stylized Amazon Fire TV Flame icon
    ctx.save();
    ctx.fillStyle = '#FF9900';
    ctx.beginPath();
    ctx.moveTo(amzCenterX, amzCenterY - 26);
    ctx.bezierCurveTo(amzCenterX + 16, amzCenterY - 10, amzCenterX + 22, amzCenterY + 8, amzCenterX + 14, amzCenterY + 20);
    ctx.bezierCurveTo(amzCenterX + 7, amzCenterY + 26, amzCenterX - 7, amzCenterY + 26, amzCenterX - 14, amzCenterY + 20);
    ctx.bezierCurveTo(amzCenterX - 22, amzCenterY + 8, amzCenterX - 15, amzCenterY - 6, amzCenterX - 5, amzCenterY - 13);
    ctx.bezierCurveTo(amzCenterX - 7, amzCenterY - 3, amzCenterX - 4, amzCenterY + 5, amzCenterX + 2, amzCenterY + 5);
    ctx.bezierCurveTo(amzCenterX + 7, amzCenterY + 5, amzCenterX + 6, amzCenterY - 7, amzCenterX, amzCenterY - 26);
    ctx.closePath();
    ctx.fill();

    // Inner bright gold flame
    ctx.fillStyle = '#FFD600';
    ctx.beginPath();
    ctx.moveTo(amzCenterX + 1, amzCenterY - 7);
    ctx.bezierCurveTo(amzCenterX + 9, amzCenterY + 4, amzCenterX + 7, amzCenterY + 16, amzCenterX, amzCenterY + 19);
    ctx.bezierCurveTo(amzCenterX - 7, amzCenterY + 16, amzCenterX - 9, amzCenterY + 7, amzCenterX - 2, amzCenterY + 2);
    ctx.bezierCurveTo(amzCenterX - 3, amzCenterY + 7, amzCenterX + 2, amzCenterY + 9, amzCenterX + 4, amzCenterY + 7);
    ctx.bezierCurveTo(amzCenterX + 5, amzCenterY + 4, amzCenterX + 3, amzCenterY - 1, amzCenterX + 1, amzCenterY - 7);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    ctx.fillStyle = '#e2e8f0';
    ctx.font = "600 14px 'Inter', sans-serif";
    ctx.fillText('AVAILABLE AT', badgeX + 105, amzBadgeY + 36);

    ctx.fillStyle = '#ffffff';
    ctx.font = "800 32px 'Outfit', 'Inter', sans-serif";
    ctx.fillText('Amazon Fire TV', badgeX + 105, amzBadgeY + 74);

    // Search instructions
    ctx.font = "700 17px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#00e5ff';
    ctx.fillText('✓ Search "Bar Rooms Trivia" on Google Play Store', rightX + 40, cardY + 365);

    ctx.fillStyle = '#FF9900';
    ctx.fillText('✓ Search "Bar Rooms Trivia" on Amazon Fire TV Appstore', rightX + 40, cardY + 410);

    ctx.font = "600 15px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('✓ Fast Download • No Subscriptions • Optimized for TVs', rightX + 40, cardY + 455);

    const botY = 830;
    const botH = 180;
    roundRect(80, botY, 1760, botH, 20, 'rgba(18, 18, 30, 0.95)', 'rgba(0, 229, 255, 0.4)', 2);

    ctx.textAlign = 'left';
    ctx.font = "900 22px 'Outfit', 'Inter', sans-serif";
    ctx.fillStyle = '#00e5ff';
    ctx.fillText('⚡ BAR ROOMS TRIVIA — HOST THE ULTIMATE TRIVIA NIGHT AT HOME & VENUES', 120, botY + 58);

    ctx.font = "600 18px 'Inter', sans-serif";
    ctx.fillStyle = '#ffd600';
    ctx.fillText('📱 Free for all players • Available on Google Play & Amazon Fire TV • Instant phone buzzer join', 120, botY + 104);

    ctx.font = "500 15px 'Inter', sans-serif";
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('Players join the game instantly by scanning the TV QR code with any smartphone camera to buzz in!', 120, botY + 144);
  }

  return canvas.toDataURL('image/jpeg', 0.90);
}

function getOfficialBarRoomsTriviaAdSlides() {
  if (cachedOfficialAdSlides && cachedOfficialAdSlides.length === 3) {
    return cachedOfficialAdSlides;
  }
  try {
    cachedOfficialAdSlides = [
      {
        id: `${OFFICIAL_SYSTEM_AD_ID}_1`,
        name: 'How to Play (Official Ad 1/3)',
        dataUrl: generateOfficialBarRoomsTriviaAdDataUrl(1),
        type: 'system',
        page: 1,
        totalPages: 3,
        isSystemPermanent: true,
        timestamp: 0
      },
      {
        id: `${OFFICIAL_SYSTEM_AD_ID}_2`,
        name: 'Host Trivia Night (Official Ad 2/3)',
        dataUrl: generateOfficialBarRoomsTriviaAdDataUrl(2),
        type: 'system',
        page: 2,
        totalPages: 3,
        isSystemPermanent: true,
        timestamp: 0
      },
      {
        id: `${OFFICIAL_SYSTEM_AD_ID}_3`,
        name: 'Google Play & Amazon Fire TV (Official Ad 3/3)',
        dataUrl: generateOfficialBarRoomsTriviaAdDataUrl(3),
        type: 'system',
        page: 3,
        totalPages: 3,
        isSystemPermanent: true,
        timestamp: 0
      }
    ];
  } catch (err) {
    console.error('Error generating official Bar Rooms Trivia ads:', err);
  }
  return cachedOfficialAdSlides || [];
}

function getOfficialBarRoomsTriviaAdSlide() {
  const slides = getOfficialBarRoomsTriviaAdSlides();
  return (slides && slides.length > 0) ? slides[0] : null;
}

function isOfficialSystemAdSlide(slide) {
  return Boolean(
    slide &&
    (slide.isSystemPermanent || slide.type === 'system' || String(slide.id || '').startsWith(OFFICIAL_SYSTEM_AD_ID))
  );
}

function getAllActiveAdSlides() {
  const officialSlides = getOfficialBarRoomsTriviaAdSlides() || [];
  const validCustomSlides = (customAdSlides || []).filter(s => s && (s.dataUrl || s.data_url || s.url || s.image_url));
  // If no custom slides have been uploaded by the host, display official default slides
  if (!validCustomSlides || validCustomSlides.length === 0) {
    return officialSlides;
  }
  if (!officialSlides || officialSlides.length === 0) {
    return validCustomSlides;
  }
  // User-uploaded ads always take priority first, with 1 Bar Rooms Trivia ad rotated in after every 2 user ads (or 1-for-1 when only 1 user ad exists).
  const groupSize = validCustomSlides.length === 1 ? 1 : USER_ADS_PER_OFFICIAL_AD;
  const rotation = [];
  let customCursor = 0;
  let officialCursor = 0;
  while (rotation.length < 60) {
    for (let i = 0; i < groupSize; i++) {
      rotation.push(validCustomSlides[customCursor % validCustomSlides.length]);
      customCursor++;
    }
    rotation.push(officialSlides[officialCursor % officialSlides.length]);
    officialCursor++;
    if (customCursor >= validCustomSlides.length && (customCursor % validCustomSlides.length) === 0 && officialCursor >= officialSlides.length) {
      break;
    }
  }
  return rotation;
}

function handlePauseAdTimeout(pausedAt) {
  clearTimeout(pauseAdTimeout);
  let parsedEpoch = Date.now();
  if (pausedAt) {
    const num = typeof pausedAt === 'string' ? Date.parse(pausedAt) : Number(pausedAt);
    if (!isNaN(num) && num > 0) {
      parsedEpoch = num;
    }
  }
  if (!pausedAtEpochMs || parsedEpoch < pausedAtEpochMs) {
    pausedAtEpochMs = parsedEpoch;
  }

  const elapsedMs = Math.max(0, Date.now() - pausedAtEpochMs);
  const wasTimeoutAlreadyActive = isPauseTimeoutAdActive;
  if (elapsedMs >= 20000) {
    isPauseTimeoutAdActive = true;
    syncTvSignageDisplay(!wasTimeoutAlreadyActive);
  } else {
    isPauseTimeoutAdActive = false;
    syncTvSignageDisplay();
    pauseAdTimeout = setTimeout(() => {
      if (currentGameState === 'PAUSED') {
        isPauseTimeoutAdActive = true;
        syncTvSignageDisplay(true);
      }
    }, 20000 - elapsedMs);
  }
}

function clearPauseAdTimeout() {
  clearTimeout(pauseAdTimeout);
  pauseAdTimeout = null;
  isPauseTimeoutAdActive = false;
  pausedAtEpochMs = 0;
}

let isTop3CelebrationActive = false;
let top3CelebrationEpochMs = 0;

// 6. TV Ad Signage Synchronization & Carousel Rotation
function syncTvSignageDisplay(forceRestartRotation = false) {
  if (currentGameState === 'EXITED') return;
  const tvAdScreen = document.getElementById('tv-ad-signage-screen');
  const tvPromoScreen = document.getElementById('tv-promo-screen');
  const tvLiveGrid = document.getElementById('tv-live-grid');
  const btnPromo = document.getElementById('btn-tv-toggle-promo');
  const btnLive = document.getElementById('btn-tv-toggle-live');

  const isPaused = (currentGameState === 'PAUSED' || hostEngineState === 'PAUSED');
  const isIntermission = (currentGameState === 'ROUND_SUMMARY' || hostEngineState === 'ROUND_SUMMARY');
  const isGameRunning = isAutomatedEngineRunning ||
    currentGameState === 'QUESTION_ACTIVE' ||
    currentGameState === 'QUESTION_READING' ||
    currentGameState === 'QUESTION_REVIEW' ||
    currentGameState === 'PRE_GAME' ||
    currentGameState === 'COUNTDOWN' ||
    currentGameState === 'TRANSITIONING' ||
    (hostEngineState && hostEngineState !== 'IDLE' && hostEngineState !== 'ROUND_SUMMARY');

  // CRITICAL: When a game is running and NOT paused, NEVER display ads in between questions!
  // Active questions, question review, answer reveals, and countdowns must stay on the live TV stage.
  if (isGameRunning && !isPaused && !isIntermission) {
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    if (tvAdBanner) tvAdBanner.classList.add('hidden');
    if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
    if (tvLiveGrid) {
      tvLiveGrid.classList.remove('hidden');
      initQrCodes();
    }
    if (btnLive) btnLive.classList.add('active');
    if (btnPromo) btnPromo.classList.remove('active');
    return;
  }

  // CRITICAL: When Top 3 round leaders celebration is active (first 20s of round completion),
  // DO NOT show ads! The Top 3 Leaderboard overlay MUST be shown on TV for 20 seconds before ads!
  if (isTop3CelebrationActive && Date.now() < top3CelebrationEpochMs) {
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    if (tvAdBanner) tvAdBanner.classList.add('hidden');
    const tvWinnerOverlay = document.getElementById('tv-winner-modal-overlay');
    if (tvWinnerOverlay) tvWinnerOverlay.classList.remove('hidden');
    if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
    if (tvLiveGrid) {
      tvLiveGrid.classList.remove('hidden');
      initQrCodes();
    }
    if (btnLive) btnLive.classList.add('active');
    if (btnPromo) btnPromo.classList.remove('active');
    return;
  }

  const allSlides = getAllActiveAdSlides();
  const hasCustomAds = (customAdSlides || []).some(s => s && (s.dataUrl || s.data_url || s.url || s.image_url));
  const isPausedAd = isPaused && (isAdModeActive || hasCustomAds || isPauseTimeoutAdActive);

  // Ads are ONLY displayed:
  // 1. When game is paused (immediately if Ad Mode or custom ads are present, or after 20s timeout)
  // 2. During inter-round intermission (isIntermission)
  // 3. When game is idle / lobby and ad mode (or custom ads) is active (!isGameRunning && (isAdModeActive || hasCustomAds))
  const shouldShowAds = (isPausedAd || isIntermission || (!isGameRunning && (isAdModeActive || hasCustomAds))) && (allSlides && allSlides.length > 0);

  if (shouldShowAds) {
    const wasAdScreenHidden = tvAdScreen ? tvAdScreen.classList.contains('hidden') : false;
    if (wasAdScreenHidden) {
      currentAdSlideIndex = 0;
    }
    if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
    if (tvLiveGrid) tvLiveGrid.classList.add('hidden');
    if (tvAdScreen) tvAdScreen.classList.remove('hidden');
    if (btnPromo) btnPromo.classList.add('active');
    if (btnLive) btnLive.classList.remove('active');
    if (wasAdScreenHidden) {
      displayAdSlide(0, true);
      startTvAdSignageRotation();
    } else if (!adRotationTimeout || forceRestartRotation) {
      startTvAdSignageRotation();
    }

    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    if (tvAdBanner) {
      if (isIntermission) {
        tvAdBanner.classList.remove('hidden');
      } else {
        tvAdBanner.classList.add('hidden');
      }
    }
  } else {
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    const isLiveActive = btnLive?.classList.contains('active');
    if (isPaused || isGameRunning || isLiveActive) {
      if (tvLiveGrid) {
        tvLiveGrid.classList.remove('hidden');
        initQrCodes();
      }
      if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
      if (btnLive) btnLive.classList.add('active');
      if (btnPromo) btnPromo.classList.remove('active');
    } else {
      if (tvLiveGrid) tvLiveGrid.classList.add('hidden');
      if (tvPromoScreen) tvPromoScreen.classList.remove('hidden');
      if (btnPromo) btnPromo.classList.add('active');
      startPromoCarouselRotation();
    }
  }
}

function startTvAdSignageRotation() {
  stopTvAdSignageRotation();

  // If Top 3 celebration is active, do NOT start ad rotation!
  if (isTop3CelebrationActive && Date.now() < top3CelebrationEpochMs) {
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    return;
  }

  // If a game is active and not paused or in intermission, do NOT start ad rotation!
  const isPaused = (currentGameState === 'PAUSED' || hostEngineState === 'PAUSED');
  const isIntermission = (currentGameState === 'ROUND_SUMMARY' || hostEngineState === 'ROUND_SUMMARY');
  const isGameRunning = isAutomatedEngineRunning ||
    currentGameState === 'QUESTION_ACTIVE' ||
    currentGameState === 'QUESTION_READING' ||
    currentGameState === 'QUESTION_REVIEW' ||
    currentGameState === 'PRE_GAME' ||
    currentGameState === 'COUNTDOWN' ||
    currentGameState === 'TRANSITIONING' ||
    (hostEngineState && hostEngineState !== 'IDLE' && hostEngineState !== 'ROUND_SUMMARY');

  if (isGameRunning && !isPaused && !isIntermission) {
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    return;
  }

  try { initQrCodes(); } catch (_) {}
  const allSlides = getAllActiveAdSlides();
  if (!allSlides || allSlides.length === 0) return;

  if (currentAdSlideIndex >= allSlides.length) {
    currentAdSlideIndex = 0;
  }

  displayAdSlide(currentAdSlideIndex);

  const progressFill = document.getElementById('tv-ad-progress-fill');
  if (progressFill) {
    progressFill.style.width = '0%';
    progressFill.style.transition = 'none';
  }

  const activeSlide = allSlides[currentAdSlideIndex];
  const slideDurationSeconds = isOfficialSystemAdSlide(activeSlide)
    ? OFFICIAL_AD_DURATION_SECONDS
    : (adSlideDurationSeconds || DEFAULT_AD_DURATION_SECONDS);
  const totalMs = slideDurationSeconds * 1000;

  if (adProgressBarInterval) clearInterval(adProgressBarInterval);
  const startMs = Date.now();
  adProgressBarInterval = setInterval(() => {
    const elapsed = Date.now() - startMs;
    const pct = Math.min(100, (elapsed / totalMs) * 100);
    if (progressFill) progressFill.style.width = `${pct}%`;
    if (elapsed >= totalMs) clearInterval(adProgressBarInterval);
  }, 200);

  adRotationTimeout = setTimeout(() => {
    const slides = getAllActiveAdSlides();
    currentAdSlideIndex = (currentAdSlideIndex + 1) % slides.length;
    startTvAdSignageRotation();
  }, totalMs);
}

function stopTvAdSignageRotation() {
  if (adRotationTimeout) {
    clearTimeout(adRotationTimeout);
    adRotationTimeout = null;
  }
  if (adProgressBarInterval) {
    clearInterval(adProgressBarInterval);
    adProgressBarInterval = null;
  }
  if (typeof adTransitionTimeout !== 'undefined' && adTransitionTimeout) {
    clearTimeout(adTransitionTimeout);
    adTransitionTimeout = null;
  }
}

let currentAdLayer = 0;
let adTransitionTimeout = null;

function displayAdSlide(index, immediate = false) {
  const allSlides = getAllActiveAdSlides();
  if (!allSlides || allSlides.length === 0) return;
  const safeIndex = index % allSlides.length;
  const slide = allSlides[safeIndex];
  if (!slide) return;

  let slideUrl = slide.dataUrl || slide.data_url || slide.url || slide.image_url || '';
  if (!slideUrl) {
    const fallbackSlide = getOfficialBarRoomsTriviaAdSlide();
    if (fallbackSlide) slideUrl = fallbackSlide.dataUrl || '';
  }

  const qrCorner = document.getElementById('tv-ad-qr-corner');
  const counterText = document.getElementById('tv-ad-slide-counter-text');
  const isCustomSlide = Boolean(slide && !slide.isSystemPermanent && slide.type !== 'system' && !String(slide.id || '').startsWith(OFFICIAL_SYSTEM_AD_ID));

  if (qrCorner) {
    if (isCustomSlide) {
      qrCorner.classList.add('hidden');
      qrCorner.style.setProperty('display', 'none', 'important');
    } else {
      qrCorner.classList.remove('hidden');
      qrCorner.style.removeProperty('display');
    }
  }

  if (counterText) {
    const prefix = currentGameState === 'PAUSED' ? 'GAME PAUSED • ' : '';
    counterText.textContent = `${prefix}AD ${safeIndex + 1} OF ${allSlides.length}`.toUpperCase();
  }

  const layer0 = document.getElementById('tv-ad-layer-0');
  const layer1 = document.getElementById('tv-ad-layer-1');

  // Fallback for legacy DOM if dual-layer elements not present
  if (!layer0 || !layer1) {
    const legacyImg = document.getElementById('tv-ad-slide-img');
    const legacyBackdrop = document.getElementById('tv-ad-slide-backdrop');
    if (legacyImg && slideUrl) legacyImg.src = slideUrl;
    if (legacyBackdrop && slideUrl) legacyBackdrop.style.backgroundImage = `url("${slideUrl}")`;
    return;
  }

  const activeLayer = currentAdLayer === 0 ? layer0 : layer1;
  const nextLayer = currentAdLayer === 0 ? layer1 : layer0;
  const nextImg = nextLayer.querySelector('.tv-ad-slide-img');
  const nextBackdrop = nextLayer.querySelector('.tv-ad-slide-backdrop');
  const activeImg = activeLayer.querySelector('.tv-ad-slide-img');

  // If active layer is already displaying this exact slide and is fully visible, nothing to do
  if (activeLayer.classList.contains('active') && activeImg && activeImg.src === slideUrl && !activeLayer.classList.contains('transitioning-out')) {
    return;
  }

  // Clear any in-flight transition timeout
  if (adTransitionTimeout) {
    clearTimeout(adTransitionTimeout);
    adTransitionTimeout = null;
  }

  const allTransformClasses = [
    'transitioning-in', 'transitioning-out',
    'transform-slide-out', 'transform-slide-in',
    'transform-3d-out', 'transform-3d-in',
    'transform-zoom-out', 'transform-zoom-in',
    'transform-rise-out', 'transform-rise-in'
  ];

  // If immediate mode requested (e.g. first slide on mode switch), display without waiting for animation
  if (immediate || !activeImg || !activeImg.src || activeImg.src === window.location.href || activeImg.src.endsWith('/')) {
    if (nextImg) nextImg.src = slideUrl;
    if (nextBackdrop) nextBackdrop.style.backgroundImage = `url("${slideUrl}")`;
    nextLayer.classList.remove(...allTransformClasses);
    nextLayer.classList.add('active');
    activeLayer.classList.remove(...allTransformClasses, 'active');
    currentAdLayer = currentAdLayer === 0 ? 1 : 0;
    return;
  }

  // Pre-decode incoming image with sequence guard so late loads never corrupt newer slides
  const myLoadSeq = ++adLoadSequence;
  const preloader = new Image();
  preloader.onload = () => {
    if (myLoadSeq !== adLoadSequence) return;
    executeTransition();
  };
  preloader.onerror = () => {
    if (myLoadSeq !== adLoadSequence) return;
    const fallback = getOfficialBarRoomsTriviaAdSlide();
    if (fallback && fallback.dataUrl && slideUrl !== fallback.dataUrl) {
      slideUrl = fallback.dataUrl;
      executeTransition();
    }
  };
  preloader.src = slideUrl;

  function executeTransition() {
    if (nextImg) nextImg.src = slideUrl;
    if (nextBackdrop) nextBackdrop.style.backgroundImage = `url("${slideUrl}")`;

    const transformTypes = ['zoom', 'slide', '3d', 'rise'];
    const currentTransform = transformTypes[safeIndex % transformTypes.length];
    const outClass = `transform-${currentTransform}-out`;
    const inClass = `transform-${currentTransform}-in`;

    // Position incoming layer at initial offset
    nextLayer.classList.remove(...allTransformClasses, 'active');
    nextLayer.classList.add(inClass);

    // Force layout reflow so the browser registers the starting transform
    void nextLayer.offsetWidth;

    // Start silky smooth synchronized crossfade transition
    activeLayer.classList.remove(...allTransformClasses, 'active');
    activeLayer.classList.add('transitioning-out', outClass);

    nextLayer.classList.remove(inClass);
    nextLayer.classList.add('active', 'transitioning-in');

    currentAdLayer = currentAdLayer === 0 ? 1 : 0;

    adTransitionTimeout = setTimeout(() => {
      activeLayer.classList.remove(...allTransformClasses, 'active');
      nextLayer.classList.remove('transitioning-in');
      adTransitionTimeout = null;
    }, 850);
  }
}

// 7. Host Gallery Thumbnail Management (Only displays host-uploaded files)
function renderHostAdGallery() {
  const gallery = document.getElementById('host-ad-gallery');
  const countEl = document.getElementById('host-ad-count');
  const count = customAdSlides ? customAdSlides.length : 0;
  if (countEl) countEl.textContent = count;

  if (!gallery) return;

  if (count === 0) {
    gallery.innerHTML = `
      <div class="ad-gallery-empty" id="host-ad-empty-placeholder">
        <span>No custom ad slides uploaded yet. Upload custom drink specials, food menus, or event flyers above!</span>
      </div>
    `;
    return;
  }

  gallery.innerHTML = '';
  customAdSlides.forEach((slide, customIndex) => {
    const card = document.createElement('div');
    card.className = 'ad-thumb-card';
    card.setAttribute('data-slide-id', slide.id);

    const displayName = (slide.totalPages > 1) 
      ? `${slide.name} (P.${slide.page}/${slide.totalPages})`
      : slide.name;

    const safeSlideUrl = sanitizeSafeUrl(slide.dataUrl || slide.data_url || slide.url || '');
    const safeName = escapeHtml(displayName || 'Custom Slide');
    card.innerHTML = `
      <img src="${escapeHtml(safeSlideUrl)}" alt="${safeName}" class="ad-thumb-img">
      <div class="ad-thumb-badge" title="${safeName}">${safeName}</div>
      <button type="button" class="btn-remove-ad-slide" title="Delete Custom Slide" data-custom-index="${customIndex}">✕</button>
    `;

    const removeBtn = card.querySelector('.btn-remove-ad-slide');
    removeBtn?.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      removeCustomAdSlide(customIndex);
    });

    gallery.appendChild(card);
  });
}

async function removeCustomAdSlide(customIndex) {
  if (customIndex < 0 || customIndex >= customAdSlides.length) return;
  lastLocalAdSlidesMutationMs = Date.now();
  customAdSlides.splice(customIndex, 1);
  const allSlides = getAllActiveAdSlides();
  if (customAdSlides.length === 0 || currentAdSlideIndex >= allSlides.length) {
    currentAdSlideIndex = 0;
  }
  if (customAdSlides.length > 0) {
    await idbAdStorage.saveSlides(customAdSlides);
    try {
      safeStorage.setItem('bar_trivia_custom_ad_slides', JSON.stringify(customAdSlides.slice(0, 5)));
    } catch (_) {}
  } else {
    await idbAdStorage.clearSlides();
    try {
      safeStorage.removeItem('bar_trivia_custom_ad_slides');
      safeStorage.removeItem('bar_trivia_ad_slides_fallback');
    } catch (_) {}
  }
  renderHostAdGallery();
  stopTvAdSignageRotation();
  displayAdSlide(currentAdSlideIndex, true);
  syncTvSignageDisplay(true);
  await broadcastAdSlidesUpdated();
}

async function clearAllAdSlides() {
  lastLocalAdSlidesMutationMs = Date.now();
  customAdSlides = [];
  currentAdSlideIndex = 0;
  await idbAdStorage.clearSlides();
  try {
    safeStorage.removeItem('bar_trivia_custom_ad_slides');
    safeStorage.removeItem('bar_trivia_ad_slides_fallback');
  } catch (_) {}
  renderHostAdGallery();
  stopTvAdSignageRotation();
  displayAdSlide(0, true);
  syncTvSignageDisplay(true);
  await broadcastAdSlidesUpdated();
}

// 8. Cross-Device Realtime & Channel Broadcasting
async function persistAdSettingsToSupabase({ includeSlides = true } = {}) {
  if (typeof supabase === 'undefined' || !supabase) return;
  const roomCode = (currentRoomCode || 'TRIV').toUpperCase().trim();
  const updateFields = {
    is_ad_mode_active: isAdModeActive,
    ad_slide_duration_seconds: adSlideDurationSeconds || DEFAULT_AD_DURATION_SECONDS,
    updated_at: new Date().toISOString()
  };
  if (includeSlides) {
    updateFields.ad_slides = customAdSlides;
  }

  isAdSlidesWriteInFlight = true;
  lastLocalAdSlidesMutationMs = Date.now();
  try {
    await safeSupabaseWrite(async () => {
      const updateRes = await supabase
        .from('game_sessions')
        .update(updateFields)
        .eq('room_code', roomCode)
        .select('room_code');
      if (!updateRes?.error && Array.isArray(updateRes?.data) && updateRes.data.length > 0) {
        return updateRes;
      }
      const hostId = safeStorage.getItem('bar_trivia_host_id');
      return supabase.from('game_sessions').upsert({
        room_code: roomCode,
        ...(isUuid(hostId) ? { host_id: hostId } : {}),
        ...updateFields,
        ...(currentGameState === 'PAUSED' ? { status: 'paused' } : {})
      }, { onConflict: 'room_code' });
    });
  } finally {
    isAdSlidesWriteInFlight = false;
    lastLocalAdSlidesMutationMs = Date.now();
  }
}

function broadcastAdModeChange() {
  const allSlides = getAllActiveAdSlides();
  const payload = {
    isAdModeActive,
    adSlideDurationSeconds,
    slides: customAdSlides,
    slidesCount: allSlides.length,
    customSlidesCount: customAdSlides.length
  };
  try {
    channel.postMessage({ type: 'AD_MODE_TOGGLED', payload });
    broadcastRealtimeEvent('ad_mode_toggled', payload);
  } catch (e) {
    console.warn('Ad mode broadcast error:', e);
  }

  persistAdSettingsToSupabase({ includeSlides: false }).catch(() => {});
}

async function broadcastAdSlidesUpdated() {
  const allSlides = getAllActiveAdSlides();
  const mutationAt = lastLocalAdSlidesMutationMs || Date.now();
  try {
    channel.postMessage({
      type: 'AD_SLIDES_UPDATED',
      payload: {
        slides: customAdSlides,
        isAdModeActive,
        adSlideDurationSeconds,
        slidesCount: allSlides.length,
        senderClientId: LOCAL_CLIENT_ID,
        mutationAt
      }
    });
  } catch (e) {
    console.warn('Ad slides local channel error:', e);
  }

  await persistAdSettingsToSupabase({ includeSlides: true });

  try {
    const serialized = JSON.stringify(customAdSlides || []);
    if (serialized.length <= 120000) {
      broadcastRealtimeEvent('ad_slides_updated', {
        slides: customAdSlides,
        slidesCount: allSlides.length,
        isAdModeActive,
        adSlideDurationSeconds,
        senderClientId: LOCAL_CLIENT_ID,
        mutationAt
      });
    } else {
      const batchId = `adbatch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      for (let i = 0; i < customAdSlides.length; i++) {
        if (i > 0) {
          await new Promise(resolve => setTimeout(resolve, 60));
        }
        broadcastRealtimeEvent('ad_slide_chunk', {
          isChunk: true,
          batchId,
          index: i,
          total: customAdSlides.length,
          slide: customAdSlides[i],
          isAdModeActive,
          adSlideDurationSeconds,
          senderClientId: LOCAL_CLIENT_ID,
          mutationAt
        });
      }
      broadcastRealtimeEvent('ad_slides_updated', {
        slidesSyncRequired: true,
        room_code: (currentRoomCode || 'TRIV').toUpperCase(),
        slidesCount: allSlides.length,
        customSlidesCount: customAdSlides.length,
        isAdModeActive,
        adSlideDurationSeconds,
        senderClientId: LOCAL_CLIENT_ID,
        mutationAt,
        updatedAt: Date.now()
      });
    }
  } catch (e) {
    console.warn('Ad slides broadcast error:', e);
  }
}

function onAdModeToggled(payload, skipSlides = false) {
  if (!payload) return;
  let durChanged = false;
  if (payload.isAdModeActive !== undefined) {
    isAdModeActive = Boolean(payload.isAdModeActive);
    safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));
    const toggle = document.getElementById('host-toggle-ad-mode');
    if (toggle) toggle.checked = isAdModeActive;
  }

  if (!skipSlides && Array.isArray(payload.slides) && payload.slides.length > 0) {
    const sameLength = customAdSlides && customAdSlides.length === payload.slides.length;
    const sameIds = sameLength && payload.slides.every((s, i) => customAdSlides[i] && (customAdSlides[i].id || customAdSlides[i].dataUrl) === (s.id || s.dataUrl));
    if (!sameIds) {
      lastLocalAdSlidesMutationMs = Date.now();
      customAdSlides = payload.slides;
      idbAdStorage.saveSlides(customAdSlides).catch(() => {});
      renderHostAdGallery();
      currentAdSlideIndex = 0;
      displayAdSlide(0, true);
    }
  }
  const rawDur = payload.adSlideDurationSeconds !== undefined ? payload.adSlideDurationSeconds : payload.ad_slide_duration_seconds;
  if (rawDur !== undefined && rawDur !== null) {
    const parsedDur = parseInt(rawDur, 10);
    if (!isNaN(parsedDur) && parsedDur > 0) {
      if (parsedDur !== adSlideDurationSeconds) {
        durChanged = true;
      }
      adSlideDurationSeconds = parsedDur;
      safeStorage.setItem('bar_trivia_ad_duration', String(adSlideDurationSeconds));
      const durChips = document.querySelectorAll('.ad-dur-chip');
      durChips.forEach(chip => {
        chip.classList.toggle('active', parseInt(chip.dataset.dur, 10) === adSlideDurationSeconds);
      });
    }
  }
  if (durChanged) {
    const allSlides = getAllActiveAdSlides();
    const isIntermission = currentGameState === 'ROUND_SUMMARY' || (typeof hostEngineState !== 'undefined' && hostEngineState === 'ROUND_SUMMARY');
    const tvScreen = document.getElementById('tv-ad-signage-screen');
    const isShowingAds = (isAdModeActive || isIntermission || (tvScreen && !tvScreen.classList.contains('hidden')));
    if (isShowingAds && allSlides.length > 0) {
      startTvAdSignageRotation();
    }
  }
  syncTvSignageDisplay();
}

async function onAdSlidesUpdated(payload) {
  if (payload && payload.senderClientId && payload.senderClientId === LOCAL_CLIENT_ID) {
    return;
  }
  onAdModeToggled(payload, true);
  let effectivePayload = payload;
  if (effectivePayload && effectivePayload.slidesSyncRequired && !Array.isArray(effectivePayload.slides)) {
    try {
      if (typeof supabase !== 'undefined' && supabase && isSupabaseReachable()) {
        const roomCode = (currentRoomCode || 'TRIV').toUpperCase().trim();
        const { data } = await supabase
          .from('game_sessions')
          .select('ad_slides')
          .eq('room_code', roomCode)
          .maybeSingle();
        if (data && Array.isArray(data.ad_slides)) {
          // Do not overwrite already-received chunked custom slides if DB returned empty while host advertised custom slides
          if (data.ad_slides.length > 0 || !effectivePayload.customSlidesCount) {
            effectivePayload = { ...effectivePayload, slides: data.ad_slides };
          }
        }
      }
    } catch (_) {}
  }

  let slidesChanged = false;
  if (effectivePayload && Array.isArray(effectivePayload.slides)) {
    const newSlides = effectivePayload.slides;
    const sameLength = customAdSlides && customAdSlides.length === newSlides.length;
    const sameIds = sameLength && newSlides.every((s, i) => customAdSlides[i] && (customAdSlides[i].id || customAdSlides[i].dataUrl) === (s.id || s.dataUrl));
    if (!sameIds) {
      lastLocalAdSlidesMutationMs = Date.now();
      customAdSlides = newSlides;
      slidesChanged = true;
      if (customAdSlides.length > 0) {
        await idbAdStorage.saveSlides(customAdSlides);
        try {
          safeStorage.setItem('bar_trivia_custom_ad_slides', JSON.stringify(customAdSlides.slice(0, 5)));
        } catch (_) {}
      } else {
        currentAdSlideIndex = 0;
        await idbAdStorage.clearSlides();
        try {
          safeStorage.removeItem('bar_trivia_custom_ad_slides');
          safeStorage.removeItem('bar_trivia_ad_slides_fallback');
        } catch (_) {}
      }
    }
  } else if (
    (!effectivePayload || !effectivePayload.slidesSyncRequired) &&
    (!effectivePayload || effectivePayload.slidesCount !== 0) &&
    (Date.now() - lastLocalAdSlidesMutationMs) >= 8000
  ) {
    if (!customAdSlides || customAdSlides.length === 0) {
      customAdSlides = await idbAdStorage.loadSlides();
      if (!customAdSlides || customAdSlides.length === 0) {
        try {
          const fallback = safeStorage.getItem('bar_trivia_custom_ad_slides');
          if (fallback) customAdSlides = JSON.parse(fallback);
        } catch (_) {}
      }
      slidesChanged = true;
    }
  }
  if (slidesChanged) {
    renderHostAdGallery();
    stopTvAdSignageRotation();
    currentAdSlideIndex = 0;
    displayAdSlide(0, true);
    startTvAdSignageRotation();
  }
  syncTvSignageDisplay(true);
}

// 9. Host Settings UI Listeners Initialization
function initHostAdSettings() {
  const toggleAdMode = document.getElementById('host-toggle-ad-mode');
  const fileInput = document.getElementById('host-ad-files-input');
  const dropzone = document.getElementById('host-ad-dropzone');
  const uploadStatus = document.getElementById('host-ad-upload-status');
  const durChips = document.querySelectorAll('.ad-dur-chip');
  const btnClearAll = document.getElementById('btn-clear-all-ads');

  // Master switch - restore saved state or default
  const savedAdActive = safeStorage.getItem('bar_trivia_ad_mode_active');
  if (savedAdActive !== null) {
    isAdModeActive = (savedAdActive === 'true');
  }
  if (toggleAdMode) {
    toggleAdMode.checked = isAdModeActive;
    toggleAdMode.addEventListener('change', () => {
      isAdModeActive = toggleAdMode.checked;
      safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));
      broadcastAdSlidesUpdated();
      syncTvSignageDisplay();
    });
  }

  // Sound Effects permanently removed per user request

  // Duration Chips
  durChips.forEach(chip => {
    const dur = parseInt(chip.dataset.dur, 10);
    chip.classList.toggle('active', dur === adSlideDurationSeconds);
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      durChips.forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      adSlideDurationSeconds = dur;
      safeStorage.setItem('bar_trivia_ad_duration', String(adSlideDurationSeconds));
      broadcastAdModeChange();
      const allSlides = getAllActiveAdSlides();
      const isIntermission = currentGameState === 'ROUND_SUMMARY' || (typeof hostEngineState !== 'undefined' && hostEngineState === 'ROUND_SUMMARY');
      const tvScreen = document.getElementById('tv-ad-signage-screen');
      const isShowingAds = (isAdModeActive || isIntermission || (tvScreen && !tvScreen.classList.contains('hidden')));
      if (isShowingAds && allSlides.length > 0) {
        startTvAdSignageRotation();
      }
    });
  });

  // Clear Custom Ads Button
  btnClearAll?.addEventListener('click', (e) => {
    e.preventDefault();
    clearAllAdSlides();
  });

  // File Upload Processing
  async function handleFilesUpload(files) {
    if (!files || files.length === 0) return;
    if (uploadStatus) {
      uploadStatus.classList.remove('hidden');
      uploadStatus.textContent = `⏳ Processing ${files.length} file(s)...`;
    }

    const newSlides = [];
    try {
      for (const file of Array.from(files)) {
        const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
        if (isPdf) {
          if (uploadStatus) uploadStatus.textContent = `📄 Rendering PDF: ${file.name}...`;
          const pdfSlides = await renderPdfFileToSlides(file);
          newSlides.push(...pdfSlides);
        } else if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg|jfif)$/i.test(file.name)) {
          if (uploadStatus) uploadStatus.textContent = `🖼️ Processing image: ${file.name}...`;
          const imgSlides = await renderImageFileToSlide(file);
          newSlides.push(...imgSlides);
        }
      }

      if (newSlides.length > 0) {
        lastLocalAdSlidesMutationMs = Date.now();
        customAdSlides.push(...newSlides);
        await idbAdStorage.saveSlides(customAdSlides);
        try {
          safeStorage.setItem('bar_trivia_custom_ad_slides', JSON.stringify(customAdSlides.slice(0, 5)));
        } catch (_) {}
        // Automatically toggle Ad Mode ON if it was OFF
        if (!isAdModeActive) {
          isAdModeActive = true;
          safeStorage.setItem('bar_trivia_ad_mode_active', 'true');
          if (toggleAdMode) toggleAdMode.checked = true;
        }

        renderHostAdGallery();

        // Jump directly to the newly uploaded custom ad so it displays immediately!
        const allSlides = getAllActiveAdSlides();
        const newSlideId = newSlides[0]?.id;
        const targetIdx = allSlides.findIndex(s => s.id === newSlideId);
        currentAdSlideIndex = (targetIdx !== -1) ? targetIdx : 0;
        stopTvAdSignageRotation();
        displayAdSlide(currentAdSlideIndex, true);
        syncTvSignageDisplay(true);
        await broadcastAdSlidesUpdated();

        if (uploadStatus) {
          uploadStatus.textContent = `✅ Successfully added ${newSlides.length} custom slide(s)!`;
          setTimeout(() => uploadStatus.classList.add('hidden'), 3500);
        }
      } else {
        if (uploadStatus) {
          uploadStatus.textContent = `⚠️ No valid PDF or image files found.`;
          setTimeout(() => uploadStatus.classList.add('hidden'), 3500);
        }
      }
    } catch (err) {
      console.error('Error uploading ad files:', err);
      if (uploadStatus) {
        uploadStatus.textContent = `❌ Error: ${err.message || 'Failed to process files'}`;
        setTimeout(() => uploadStatus.classList.add('hidden'), 5000);
      }
    }

    if (fileInput) fileInput.value = '';
  }

  fileInput?.addEventListener('change', (e) => {
    handleFilesUpload(e.target.files);
  });

  // Drag and Drop on dropzone
  if (dropzone) {
    ['dragenter', 'dragover'].forEach(eventName => {
      dropzone.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add('dragover');
      });
    });

    ['dragleave', 'drop'].forEach(eventName => {
      dropzone.addEventListener(eventName, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
      });
    });

    dropzone.addEventListener('drop', (e) => {
      const dt = e.dataTransfer;
      if (dt && dt.files && dt.files.length > 0) {
        handleFilesUpload(dt.files);
      }
    });
  }
}

// 10. Initial Load from IndexedDB
async function loadAdSlidesAndInit() {
  const startMutationMs = lastLocalAdSlidesMutationMs;
  try {
    const loadedSlides = await idbAdStorage.loadSlides();
    if (lastLocalAdSlidesMutationMs !== startMutationMs) {
      return;
    }
    customAdSlides = loadedSlides;
    if (!customAdSlides || customAdSlides.length === 0) {
      try {
        const fallback = safeStorage.getItem('bar_trivia_custom_ad_slides');
        if (fallback) customAdSlides = JSON.parse(fallback);
      } catch (_) {}
    }
  } catch (e) {
    if (lastLocalAdSlidesMutationMs !== startMutationMs) {
      return;
    }
    console.warn('Could not load ad slides:', e);
    try {
      const fallback = safeStorage.getItem('bar_trivia_custom_ad_slides');
      if (fallback) customAdSlides = JSON.parse(fallback);
      else customAdSlides = [];
    } catch (_) {
      customAdSlides = [];
    }
  }
  renderHostAdGallery();
  if (customAdSlides && customAdSlides.length > 0) {
    currentAdSlideIndex = 0;
    if (document.body.getAttribute('data-view') === 'host') {
      broadcastAdSlidesUpdated();
    }
    displayAdSlide(0, true);
  }
  syncTvSignageDisplay(true);
}

// Expose Ad mode helpers globally for testing and console inspection
window.idbAdStorage = idbAdStorage;
Object.defineProperty(window, 'customAdSlides', {
  get: () => customAdSlides,
  configurable: true,
});
window.isAdModeActive = () => isAdModeActive;
window.getOfficialBarRoomsTriviaAdSlide = getOfficialBarRoomsTriviaAdSlide;
window.getOfficialBarRoomsTriviaAdSlides = getOfficialBarRoomsTriviaAdSlides;
window.getAllActiveAdSlides = getAllActiveAdSlides;
window.syncTvSignageDisplay = syncTvSignageDisplay;
window.startTvAdSignageRotation = startTvAdSignageRotation;
window.stopTvAdSignageRotation = stopTvAdSignageRotation;
window.clearAllAdSlides = clearAllAdSlides;
window.removeCustomAdSlide = removeCustomAdSlide;
window.renderHostAdGallery = renderHostAdGallery;
window.playSound = playSound;
window.setSoundEffectsEnabled = setSoundEffectsEnabled;
window.isSoundEffectsEnabled = () => isSoundEffectsEnabled;
window.unlockAudioContext = unlockAudioContext;
window.updateTvAudioUI = updateTvAudioUI;
window.showNetworkStatus = showNetworkStatus;
window.handlePauseAdTimeout = handlePauseAdTimeout;
window.clearPauseAdTimeout = clearPauseAdTimeout;
window.isPauseTimeoutAdActive = () => isPauseTimeoutAdActive;

function updateHostEngineUI(statusText) {
  if (!statusText || statusText === 'PRE_GAME' || statusText === 'QUESTION_ACTIVE' || statusText === 'ROUND_SUMMARY' || statusText === 'INTER_ROUND' || statusText === 'QUESTION_READING') {
    statusText = isAutomatedEngineRunning ? 'IN PROGRESS' : (currentGameState === 'PAUSED' ? 'PAUSED' : 'NOT STARTED');
  } else if (statusText === 'NOT STARTED' && (currentGameState === 'PAUSED' || isAutomatedEngineRunning)) {
    statusText = isAutomatedEngineRunning ? 'IN PROGRESS' : 'PAUSED';
  } else if (isAutomatedEngineRunning && statusText !== 'PAUSED') {
    statusText = 'IN PROGRESS';
  }

  const btnStartAuto = document.getElementById('btn-start-auto');
  const btnPauseAuto = document.getElementById('btn-pause-auto');
  const btnSkip = document.getElementById('btn-skip-question');
  const engineStatus = document.getElementById('host-engine-status');
  const statPlayers = document.getElementById('stat-players-count');
  const statRound = document.getElementById('stat-round');
  const statDiff = document.getElementById('stat-difficulty');
  const statTimer = document.getElementById('stat-active-timer');
  const hostRoomDisplay = document.getElementById('host-room-code-display');
  const hostPlayersRoom = document.getElementById('host-players-room-code');

  const isRunning = (statusText === 'IN PROGRESS');
  const isPaused = (statusText === 'PAUSED');

  if (btnStartAuto) {
    const shouldDisableStart = isRunning || isPaused;
    btnStartAuto.disabled = shouldDisableStart;
    if (shouldDisableStart) {
      btnStartAuto.classList.add('disabled', 'btn-greyed-out');
      btnStartAuto.setAttribute('aria-disabled', 'true');
    } else {
      btnStartAuto.classList.remove('disabled', 'btn-greyed-out');
      btnStartAuto.removeAttribute('aria-disabled');
    }
  }
  if (btnPauseAuto) {
    const btnPauseText = document.getElementById('btn-pause-auto-text');
    btnPauseAuto.disabled = (!isRunning && !isPaused);
    if (isPaused) {
      if (btnPauseText) btnPauseText.textContent = 'Resume';
      btnPauseAuto.classList.add('btn-success');
      btnPauseAuto.classList.remove('btn-warning');
      btnPauseAuto.setAttribute('title', 'Resume Game');
    } else {
      if (btnPauseText) btnPauseText.textContent = 'Pause';
      btnPauseAuto.classList.add('btn-warning');
      btnPauseAuto.classList.remove('btn-success');
      btnPauseAuto.setAttribute('title', 'Pause Game');
    }
  }

  if (statRound) statRound.textContent = currentRound;
  if (statDiff) statDiff.textContent = selectedDifficulty;
  if (statTimer) {
    if (selectedQuestionDuration >= 60) {
      const mins = Math.floor(selectedQuestionDuration / 60);
      const secs = selectedQuestionDuration % 60;
      statTimer.textContent = secs > 0 ? `${mins}m ${secs}s` : `${mins} Min`;
    } else {
      statTimer.textContent = `${selectedQuestionDuration}s`;
    }
  }

  if (hostRoomDisplay) hostRoomDisplay.textContent = currentRoomCode;
  if (hostPlayersRoom) hostPlayersRoom.textContent = currentRoomCode;

  if (engineStatus) {
    if (statusText === 'IN PROGRESS') {
      engineStatus.className = 'engine-badge badge-running';
      engineStatus.textContent = `Game Status: IN PROGRESS (${selectedDifficulty} • ${selectedQuestionDuration}s TIMER)`;
    } else if (statusText === 'PAUSED') {
      engineStatus.className = 'engine-badge badge-idle';
      engineStatus.textContent = `Game Status: PAUSED`;
    } else {
      engineStatus.className = 'engine-badge badge-idle';
      engineStatus.textContent = `Game Status: NOT STARTED`;
    }
  }

  renderHostPlayersRoster();
  updateHostManualModalUI();
}

// AUTOMATED GAME LOOP LOGIC
async function runNextAutomatedStep() {
  if (!isAutomatedEngineRunning) return;

  try {
    currentRound = Math.floor(currentQuestionIndex / 10) + 1;
    const questionInRound = (currentQuestionIndex % 10) + 1;

    let activeRoundGenre = 'Auto Select';

    // QUEUE OR AUTO SELECT ROTATION LOGIC
    if (selectedGenreQueue.length > 0) {
      const qIndex = (currentRound - 1) % selectedGenreQueue.length;
      activeRoundGenre = selectedGenreQueue[qIndex];
    } else {
      const autoGenre = shuffledAutoGenres[(currentRound - 1) % shuffledAutoGenres.length];
      activeRoundGenre = autoGenre;
    }

    // CACHE 10 QUESTIONS PER ROUND (Avoids OpenTDB rate limiting & network failures per question)
    if (questionInRound === 1 || !currentRoundQuestions || currentRoundQuestions.length < 10) {
      if (!currentRoundQuestions || currentRoundQuestions.length < 10) {
        try {
          const fetched = await fetchRealtimeTriviaQuestions(activeRoundGenre, selectedDifficulty, 10);
          if (fetched && fetched.length > 0) {
            currentRoundQuestions = fetched;
          }
        } catch (err) {
          console.warn('[Realtime] Failed to fetch round questions, using local:', err);
        }
      }
      if (!currentRoundQuestions || currentRoundQuestions.length === 0) {
        currentRoundQuestions = getLocalQuestions(activeRoundGenre, selectedDifficulty, 10);
      } else if (currentRoundQuestions.length < 10) {
        const needed = 10 - currentRoundQuestions.length;
        const localPad = getLocalQuestions(activeRoundGenre, selectedDifficulty, needed);
        currentRoundQuestions = [...currentRoundQuestions, ...localPad];
      }
    }

    // Safe Question Selection with Guaranteed Fallback
    let question = currentRoundQuestions?.[questionInRound - 1];
    if (!question || !question.options) {
      const fallback = getLocalQuestions(activeRoundGenre, selectedDifficulty, 1);
      question = fallback?.[0];
    }
    if (!question || !question.options) {
      question = {
        id: `q_safe_${Date.now()}_${questionInRound}`,
        category: activeRoundGenre,
        difficulty: selectedDifficulty,
        text: `In the rich history and culture of ${activeRoundGenre}, what quality defines its greatest achievements?`,
        options: {
          A: 'Creative originality and timeless cultural storytelling',
          B: 'A short-lived passing fad forgotten within days',
          C: 'An unverified rumor with no historical foundation',
          D: 'A generic copy lacking any artistic distinction'
        },
        correct: 'A'
      };
    }

    activeHostQuestion = question;
    currentQuestionData = question;

    const isManual = hostGamePlayMode === 'Manual';
    const durationSeconds = isManual ? 20 : (selectedQuestionDuration || 90);

    if (isManual) {
      timerEndsAtGlobalMs = 0;
      hostTargetEpochMs = 0;
      hostEngineState = 'QUESTION_READING';
    } else {
      timerEndsAtGlobalMs = Date.now() + (durationSeconds * 1000);
      hostTargetEpochMs = timerEndsAtGlobalMs;
      hostEngineState = 'QUESTION_ACTIVE';
      startHostHeartbeatLoop();
    }

    const payload = {
      questionIndex: currentQuestionIndex,
      roundNumber: currentRound,
      questionNumberInRound: questionInRound,
      questionData: question,
      difficulty: selectedDifficulty,
      durationSeconds,
      timerEndsAtMs: timerEndsAtGlobalMs,
      // Flat properties for TV and standard receivers:
      question_index: questionInRound,
      cumulative_question_index: currentQuestionIndex + 1,
      question_number_in_round: questionInRound,
      total_questions: 10,
      total_questions_in_round: 10,
      round_number: currentRound,
      id: question.id,
      question_id: question.id,
      duration_seconds: durationSeconds,
      time_limit_seconds: durationSeconds,
      total_duration: durationSeconds,
      totalTimerDuration: durationSeconds,
      timer_ends_at_epoch_ms: timerEndsAtGlobalMs,
      category: question.category || activeRoundGenre,
      genre: question.category || activeRoundGenre,
      question_text: question.text,
      option_a: question.options.A,
      option_b: question.options.B,
      option_c: question.options.C,
      option_d: question.options.D,
      options: question.options,
      correct_option: question.correct,
      game_play_mode: hostGamePlayMode,
      question_phase: isManual ? 'reading' : 'countdown',
      timer_state: isManual ? 'idle' : 'running',
      timestamp: Date.now(),
      sent_at_epoch_ms: Date.now(),
    };

    currentGameState = isManual ? 'QUESTION_READING' : 'QUESTION_ACTIVE';
    broadcastRealtimeEvent('question_start', payload);
    onQuestionStart(payload);
    updateHostManualDock();

    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      status: isManual ? 'active_reading' : 'question_active',
      current_question_index: currentQuestionIndex + 1,
      current_round: currentRound,
      round_number: currentRound,
      duration_seconds: durationSeconds,
      timer_ends_at: timerEndsAtGlobalMs ? new Date(timerEndsAtGlobalMs).toISOString() : null,
      game_play_mode: hostGamePlayMode,
      genre: activeRoundGenre,
      question_data: {
        id: question.id,
        question_id: question.id,
        category: question.category || activeRoundGenre,
        genre: question.category || activeRoundGenre,
        difficulty: selectedDifficulty,
        text: question.text,
        question_text: question.text,
        options: question.options,
        correct: question.correct,
        correct_option: question.correct,
        round_number: currentRound,
        roundNumber: currentRound,
        question_number_in_round: questionInRound,
      },
      updated_at: new Date().toISOString(),
    }, { onConflict: 'room_code' }));

    clearTimeout(autoEngineTimeout);
    if (!isManual) {
      autoEngineTimeout = setTimeout(() => {
        checkHostEngineTick();
      }, durationSeconds * 1000);
    }
  } catch (loopErr) {
    console.error('[Automated Engine] Recovering from step error:', loopErr);
    clearTimeout(autoEngineTimeout);
    const fallbackDuration = Number(selectedQuestionDuration) || 20;
    autoEngineTimeout = setTimeout(() => {
      if (isAutomatedEngineRunning) {
        checkHostEngineTick();
      }
    }, fallbackDuration * 1000);
  }
}

function handleHostQuestionTimeout(question, currentRound, questionInRound) {
  if (!isAutomatedEngineRunning || (hostEngineState !== 'QUESTION_ACTIVE' && hostEngineState !== 'QUESTION_READING')) return;

  const reviewDurationMs = 15000; // Synchronized 15-second review: result reveal + dedicated countdown
  const hostReviewDurationMs = (questionInRound === 10) ? 20000 : reviewDurationMs; // 20 seconds for question 10
  hostTargetEpochMs = Date.now() + hostReviewDurationMs;

  const correctOpt = (question.correct || question.correct_option || '').toUpperCase().trim();

  // Host reliably grades all answers submitted for this question so leaderboard always updates
  let anyScoreChanged = false;
  Object.values(currentQuestionAnswers).forEach(ans => {
    if (ans && ans.choice === correctOpt && ans.nickname && !ans.graded) {
      ans.graded = true;
      const pIdx = playersLeaderboard.findIndex(p => p.nickname.toLowerCase() === ans.nickname.toLowerCase());
      if (pIdx >= 0) {
        const currentScore = Number(playersLeaderboard[pIdx].score || 0);
        if (currentScore <= (ans.scoreAtSubmission || 0)) {
          playersLeaderboard[pIdx].score = (ans.scoreAtSubmission || 0) + 10;
          playersLeaderboard[pIdx].cumulative_score = playersLeaderboard[pIdx].score;
          anyScoreChanged = true;
        }
      } else {
        playersLeaderboard.push({
          id: ans.nickname,
          player_uid: ans.nickname,
          room_code: currentRoomCode,
          nickname: ans.nickname,
          score: 10,
          cumulative_score: 10,
          is_connected: true
        });
        anyScoreChanged = true;
      }
    }
  });

  if (anyScoreChanged) {
    playersLeaderboard.sort((a, b) => (b.cumulative_score || b.score || 0) - (a.cumulative_score || a.score || 0));
    renderLeaderboard();
  }

  const expiredPayload = {
    correctOption: question.correct,
    correct_option: question.correct,
    correctText: `${question.correct}) ${question.options[question.correct]}`,
    next_question_starts_at_epoch_ms: hostTargetEpochMs,
    nextQuestionStartsAtEpochMs: hostTargetEpochMs,
    questionIndex: currentQuestionIndex,
    roundNumber: currentRound,
    questionNumberInRound: questionInRound,
    question_id: question.id,
    id: question.id,
    timestamp: Date.now(),
    game_play_mode: hostGamePlayMode,
    is_last_question_of_round: (questionInRound === 10),
  };

  currentGameState = 'QUESTION_REVIEW';
  hostEngineState = 'QUESTION_REVIEW';

  broadcastRealtimeEvent('timer_expired', expiredPayload);
  onTimerExpired(expiredPayload);
  updateHostManualDock();

  safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
    room_code: currentRoomCode,
    status: 'question_review',
    current_question_index: currentQuestionIndex + 1,
    current_round: currentRound,
    round_number: currentRound,
    timer_ends_at: new Date(hostTargetEpochMs).toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'room_code' }));

  if (anyScoreChanged) {
    broadcastRealtimeEvent('leaderboard_updated', {
      players: playersLeaderboard,
      leaderboard: playersLeaderboard,
      room_code: currentRoomCode
    });
    // Persist scores to Supabase DB cleanly
    playersLeaderboard.forEach(p => {
      safeSupabaseWrite(() => supabase.from('players').update({
        cumulative_score: Number(p.cumulative_score ?? p.score ?? 0),
        is_connected: true,
        updated_at: new Date().toISOString(),
      }).eq('room_code', currentRoomCode.toUpperCase()).ilike('nickname', p.nickname));
    });
  }

  clearTimeout(autoEngineTimeout);
  if (hostGamePlayMode === 'Auto') {
    autoEngineTimeout = setTimeout(() => {
      checkHostEngineTick();
    }, hostReviewDurationMs);
  }
}

function handleHostAdvanceAfterReview(questionInRound, currentRound) {
  if (!isAutomatedEngineRunning || hostEngineState !== 'QUESTION_REVIEW') return;
  hostEngineState = 'TRANSITIONING';
  hostTargetEpochMs = 0;
  clearTimeout(autoEngineTimeout);
  currentQuestionIndex++;

  if (questionInRound === 10) {
    currentGameState = 'ROUND_SUMMARY';
    hostEngineState = 'ROUND_SUMMARY';
    const interRoundSecs = Math.max(5, selectedInterRoundDuration || 120);
    hostTargetEpochMs = Date.now() + (interRoundSecs * 1000);
    
    playersLeaderboard.sort((a, b) => (Number(b.score ?? b.cumulative_score ?? 0)) - (Number(a.score ?? a.cumulative_score ?? 0)));
    const validPlayers = playersLeaderboard.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));

    let top3 = [];
    let winnerPayload = {
      roundNumber: currentRound,
      winnerName: '',
      winnerScore: 0,
      top3Winners: [],
      delaySeconds: interRoundSecs
    };

    if (validPlayers.length > 0) {
      const roundWinner = validPlayers[0];
      const currentWinnerScore = Number(roundWinner.score ?? roundWinner.cumulative_score ?? 0);
      if (currentWinnerScore > 0) {
        const tiedWinners = validPlayers.filter(
          p => Number(p.score ?? p.cumulative_score ?? 0) === currentWinnerScore
        );
        for (const winner of tiedWinners) {
          winner.score = currentWinnerScore + 20;
          winner.cumulative_score = winner.score;
          broadcastRealtimeEvent('player_score_updated', {
            room_code: currentRoomCode,
            nickname: winner.nickname,
            score: winner.score,
            cumulative_score: winner.score,
            points_earned: 20,
          });

          safeSupabaseWrite(() => supabase.from('players').update({
            cumulative_score: winner.score,
            updated_at: new Date().toISOString(),
          }).eq('room_code', currentRoomCode.toUpperCase()).ilike('nickname', winner.nickname));

          if (currentPlayer && currentPlayer.nickname && currentPlayer.nickname.toLowerCase() === winner.nickname.toLowerCase()) {
            currentPlayer.score = winner.score;
            const scoreVal = document.getElementById('player-score-val');
            if (scoreVal) scoreVal.textContent = currentPlayer.score;
          }
        }
        renderLeaderboard();
        broadcastRealtimeEvent('leaderboard_updated', {
          players: playersLeaderboard,
        });
      }

      top3 = validPlayers.slice(0, 3);
      winnerPayload = {
        roundNumber: currentRound,
        winnerName: roundWinner.nickname,
        winnerScore: Number(roundWinner.score ?? roundWinner.cumulative_score ?? 0),
        top3Winners: top3,
        delaySeconds: interRoundSecs,
        starts_at_epoch_ms: hostTargetEpochMs,
        next_round_starts_at_epoch_ms: hostTargetEpochMs,
      };
    } else {
      winnerPayload.starts_at_epoch_ms = hostTargetEpochMs;
      winnerPayload.next_round_starts_at_epoch_ms = hostTargetEpochMs;
    }

    const completedRound = Math.max(1, Math.floor((currentQuestionIndex - 1) / 10) + 1);
    const nextRound = completedRound + 1;
    winnerPayload.completedRound = completedRound;
    winnerPayload.nextRound = nextRound;
    winnerPayload.roundNumber = completedRound;

    broadcastRealtimeEvent('round_completed', {
      round_number: completedRound,
      roundNumber: completedRound,
      completed_round: completedRound,
      next_round: nextRound,
      nextRound: nextRound,
      top3_winners: top3,
      top_3_winners: top3,
      top3Winners: top3,
      delaySeconds: interRoundSecs,
      delay_seconds: interRoundSecs,
      duration_seconds: interRoundSecs,
      starts_at_epoch_ms: hostTargetEpochMs,
      next_round_starts_at_epoch_ms: hostTargetEpochMs,
      game_play_mode: hostGamePlayMode,
    });
    winnerPayload.game_play_mode = hostGamePlayMode;
    onRoundWinner(winnerPayload);
    updateHostManualDock();

    safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
      room_code: currentRoomCode,
      status: 'round_summary',
      current_round: nextRound,
      round_number: completedRound,
      current_question_index: currentQuestionIndex,
      question_data: null,
      current_question_data: null,
      duration_seconds: interRoundSecs,
      timer_ends_at: toIsoTimestamp(hostTargetEpochMs),
      starts_at: toIsoTimestamp(hostTargetEpochMs),
      updated_at: new Date().toISOString(),
    }, { onConflict: 'room_code' }));

    if (hostGamePlayMode === 'Auto') {
      autoEngineTimeout = setTimeout(() => {
        checkHostEngineTick();
      }, interRoundSecs * 1000);
    }
  } else {
    runNextAutomatedStep();
  }
}

let isHostManualModalOpen = false;

function openHostManualModal() {
  const overlay = document.getElementById('host-manual-modal-overlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');
  isHostManualModalOpen = true;
  updateHostManualModalUI();
}

function closeHostManualModal() {
  const overlay = document.getElementById('host-manual-modal-overlay');
  if (!overlay) return;
  overlay.classList.add('hidden');
  isHostManualModalOpen = false;
}

function updateHostManualModalUI() {
  const overlay = document.getElementById('host-manual-modal-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;

  const roundInd = document.getElementById('manual-modal-round-indicator');
  const qInd = document.getElementById('manual-modal-q-indicator');
  const genrePill = document.getElementById('manual-modal-genre-pill');
  const phaseBadge = document.getElementById('manual-modal-phase-badge');
  const timerCountdown = document.getElementById('manual-modal-timer-countdown');
  const timerNum = document.getElementById('manual-timer-num');
  const qText = document.getElementById('manual-modal-question-text');
  const optionsList = document.getElementById('manual-modal-options-list');

  // 3 DEDICATED HOST BUTTONS: START TIMER, PAUSE, REVEAL ANSWER
  const btnStartTimer = document.getElementById('btn-manual-modal-start-timer');
  const btnStartTimerText = document.getElementById('btn-manual-modal-start-timer-text');
  const btnStartTimerHint = document.getElementById('btn-manual-modal-start-timer-hint');

  const btnPause = document.getElementById('btn-manual-modal-pause');
  const btnPauseIcon = document.getElementById('btn-manual-modal-pause-icon');
  const btnPauseText = document.getElementById('btn-manual-modal-pause-text');
  const btnPauseSub = document.getElementById('btn-manual-modal-pause-sub');

  const btnReveal = document.getElementById('btn-manual-modal-reveal');
  const btnRevealIcon = document.getElementById('btn-manual-modal-reveal-icon');
  const btnRevealText = document.getElementById('btn-manual-modal-reveal-text');
  const btnRevealHint = document.getElementById('btn-manual-modal-reveal-hint');

  // ADVANCEMENT / WAITING SECTION
  const waitBanner = document.getElementById('manual-modal-wait-banner');
  const waitTitle = document.getElementById('manual-modal-wait-title');
  const waitSub = document.getElementById('manual-modal-wait-sub');
  const btnNextQ = document.getElementById('btn-manual-modal-next-q');
  const btnNextQText = document.getElementById('btn-manual-modal-next-q-text');
  const btnNextQHint = document.getElementById('btn-manual-modal-next-q-hint');
  const btnStartGameModal = document.getElementById('btn-manual-modal-start-game');

  const questionNumberInRound = ((currentQuestionIndex || 0) % 10) + 1;
  const activeRound = currentRound || 1;

  if (roundInd) roundInd.textContent = `ROUND ${activeRound}`;
  if (qInd) qInd.textContent = `Q${questionNumberInRound} / 10`;

  const questionInRound = (currentQuestionIndex % 10) + 1;
  let question = activeHostQuestion || currentRoundQuestions?.[questionInRound - 1] || currentQuestionData;
  if (!question || !question.options) {
    question = currentQuestionData;
  }

  const currentGenre = question?.genre || question?.category || (selectedGenreQueue.length > 0 ? selectedGenreQueue[(activeRound - 1) % selectedGenreQueue.length] : 'General Trivia');
  if (genrePill) genrePill.textContent = currentGenre;

  // Phase badge & timer display
  if (phaseBadge) {
    phaseBadge.className = 'manual-phase-badge';
    if (currentGameState === 'PAUSED') {
      phaseBadge.classList.add('phase-paused');
      phaseBadge.textContent = '⏸️ GAME PAUSED';
    } else if (hostEngineState === 'QUESTION_READING') {
      phaseBadge.classList.add('phase-reading');
      phaseBadge.textContent = '📖 READING QUESTION';
    } else if (hostEngineState === 'QUESTION_ACTIVE') {
      phaseBadge.classList.add('phase-active');
      phaseBadge.textContent = `⏱️ TIMER ACTIVE (${remainingTimerSeconds || 20}s)`;
    } else if (hostEngineState === 'QUESTION_REVIEW') {
      phaseBadge.classList.add('phase-review');
      phaseBadge.textContent = '💡 ANSWER REVEALED';
    } else if (hostEngineState === 'ROUND_SUMMARY') {
      phaseBadge.classList.add('phase-summary');
      if (isTop3CelebrationActive && Date.now() < top3CelebrationEpochMs) {
        const top3Rem = Math.max(0, Math.ceil((top3CelebrationEpochMs - Date.now()) / 1000));
        phaseBadge.textContent = `🏆 TOP 3 LEADERS (${top3Rem}s)`;
      } else {
        phaseBadge.textContent = '📺 VENUE ADS (INTERMISSION)';
      }
    } else if (hostEngineState === 'PRE_GAME') {
      phaseBadge.classList.add('phase-reading');
      phaseBadge.textContent = '🚀 STARTING SOON';
    } else {
      phaseBadge.classList.add('phase-reading');
      phaseBadge.textContent = '🏁 READY / LOBBY';
    }
  }

  if (timerCountdown && timerNum) {
    if (hostEngineState === 'QUESTION_ACTIVE' && currentGameState !== 'PAUSED') {
      timerCountdown.classList.remove('hidden');
      timerNum.textContent = remainingTimerSeconds || 20;
    } else {
      timerCountdown.classList.add('hidden');
    }
  }

  // Question Prompt & Options Preview
  if (qText) {
    const qPrompt = question?.text || question?.question_text || question?.question;
    if (qPrompt) {
      qText.textContent = decodeHtmlEntities(qPrompt);
    } else if (isAutomatedEngineRunning) {
      qText.textContent = 'Preparing next trivia question...';
    } else {
      qText.textContent = 'Trivia round is waiting to launch. Click Start Game to begin.';
    }
  }

  if (optionsList) {
    optionsList.innerHTML = '';
    if (question && question.options) {
      const optionKeys = ['A', 'B', 'C', 'D'];
      const correctOpt = (question.correct || question.correct_option || '').toString().toUpperCase().trim();
      optionKeys.forEach(key => {
        const optText = question.options[key];
        if (optText !== undefined) {
          const item = document.createElement('div');
          item.className = 'manual-option-item';
          const isCorrect = (key.toUpperCase() === correctOpt);
          if (isCorrect) {
            item.classList.add('manual-option-correct');
          }
          item.innerHTML = `
            <span><span class="option-prefix">${key}:</span> ${escapeHtml(optText)}</span>
            ${isCorrect ? '<span class="correct-tag">✓ CORRECT</span>' : ''}
          `;
          optionsList.appendChild(item);
        }
      });
    }
  }

  // 1. START TIMER BUTTON
  if (btnStartTimer) {
    if (!isAutomatedEngineRunning || currentGameState === 'PAUSED' || hostEngineState === 'PRE_GAME' || hostEngineState === 'QUESTION_REVIEW' || hostEngineState === 'ROUND_SUMMARY') {
      btnStartTimer.disabled = true;
      btnStartTimer.classList.remove('is-active', 'is-running');
      if (btnStartTimerText) btnStartTimerText.textContent = 'Start Timer';
      let timerHint = 'Game lobby';
      if (currentGameState === 'PAUSED') timerHint = 'Game paused';
      else if (hostEngineState === 'QUESTION_REVIEW') timerHint = 'Answer review';
      else if (hostEngineState === 'ROUND_SUMMARY') timerHint = 'Intermission';
      else if (isAutomatedEngineRunning) timerHint = 'Waiting stage';
      if (btnStartTimerHint) btnStartTimerHint.textContent = timerHint;
    } else if (hostEngineState === 'QUESTION_ACTIVE') {
      btnStartTimer.disabled = true;
      btnStartTimer.classList.add('is-running');
      if (btnStartTimerText) btnStartTimerText.textContent = `Running (${remainingTimerSeconds || 20}s)`;
      if (btnStartTimerHint) btnStartTimerHint.textContent = 'Timer in progress';
    } else {
      btnStartTimer.disabled = false;
      btnStartTimer.classList.remove('is-running');
      btnStartTimer.classList.add('is-active');
      if (btnStartTimerText) btnStartTimerText.textContent = 'Start Timer';
      if (btnStartTimerHint) btnStartTimerHint.textContent = 'Start countdown';
    }
  }

  // 2. PAUSE / RESUME BUTTON
  if (btnPause) {
    if (currentGameState === 'PAUSED') {
      btnPause.classList.add('is-resuming');
      if (btnPauseIcon) btnPauseIcon.textContent = '▶️';
      if (btnPauseText) btnPauseText.textContent = 'Resume';
      if (btnPauseSub) btnPauseSub.textContent = (hostGamePlayMode === 'Manual') ? 'Resume immediately' : `Resume live game (${pausedRemainingQuestionSeconds || 10}s)`;
    } else {
      btnPause.classList.remove('is-resuming');
      if (btnPauseIcon) btnPauseIcon.textContent = '⏸️';
      if (btnPauseText) btnPauseText.textContent = 'Pause';
      if (btnPauseSub) btnPauseSub.textContent = !isAutomatedEngineRunning ? 'Game lobby' : 'Hold timer';
    }
    btnPause.disabled = !isAutomatedEngineRunning && currentGameState !== 'PAUSED';
  }

  // 3. REVEAL ANSWER BUTTON
  if (btnReveal) {
    if (hostEngineState === 'QUESTION_REVIEW') {
      btnReveal.disabled = true;
      btnReveal.classList.add('is-revealed');
      if (btnRevealIcon) btnRevealIcon.textContent = '✅';
      if (btnRevealText) btnRevealText.textContent = 'Revealed';
      if (btnRevealHint) btnRevealHint.textContent = 'Live on screens';
    } else if (isAutomatedEngineRunning && currentGameState !== 'PAUSED' && (hostEngineState === 'QUESTION_ACTIVE' || hostEngineState === 'QUESTION_READING')) {
      btnReveal.disabled = false;
      btnReveal.classList.remove('is-revealed');
      if (btnRevealIcon) btnRevealIcon.textContent = '💡';
      if (btnRevealText) btnRevealText.textContent = 'Reveal Answer';
      if (btnRevealHint) btnRevealHint.textContent = (hostEngineState === 'QUESTION_ACTIVE') ? 'End timer early' : 'Show correct';
    } else {
      btnReveal.disabled = true;
      btnReveal.classList.remove('is-revealed');
      if (btnRevealIcon) btnRevealIcon.textContent = '💡';
      if (btnRevealText) btnRevealText.textContent = 'Reveal Answer';
      let revHint = 'Game lobby';
      if (currentGameState === 'PAUSED') revHint = 'Game paused';
      else if (hostEngineState === 'ROUND_SUMMARY') revHint = 'Intermission';
      else if (isAutomatedEngineRunning) revHint = 'Awaiting question';
      if (btnRevealHint) btnRevealHint.textContent = revHint;
    }
  }

  // 4. NEXT QUESTION ACTION BUTTON IN ACTION DECK
  if (btnNextQ) {
    if (hostEngineState === 'QUESTION_REVIEW') {
      btnNextQ.disabled = false;
      btnNextQ.classList.add('is-active', 'is-ready');
      if (btnNextQText) btnNextQText.textContent = (questionInRound === 10) ? 'Finish Round' : 'Next Question';
      if (btnNextQHint) btnNextQHint.textContent = (questionInRound === 10) ? `Round ${activeRound}` : 'Advance';
    } else if (hostEngineState === 'ROUND_SUMMARY') {
      btnNextQ.disabled = false;
      btnNextQ.classList.add('is-active', 'is-ready');
      if (btnNextQText) btnNextQText.textContent = 'Next Round';
      if (btnNextQHint) btnNextQHint.textContent = `Round ${Math.floor(currentQuestionIndex / 10) + 1}`;
    } else if (isAutomatedEngineRunning && currentGameState !== 'PAUSED' && (hostEngineState === 'QUESTION_ACTIVE' || hostEngineState === 'QUESTION_READING')) {
      btnNextQ.disabled = false;
      btnNextQ.classList.remove('is-active', 'is-ready');
      if (btnNextQText) btnNextQText.textContent = 'Skip';
      if (btnNextQHint) btnNextQHint.textContent = 'Advance';
    } else {
      btnNextQ.disabled = true;
      btnNextQ.classList.remove('is-active', 'is-ready');
      if (btnNextQText) btnNextQText.textContent = 'Next Question';
      let nextHint = 'Game lobby';
      if (currentGameState === 'PAUSED') nextHint = 'Game paused';
      else if (isAutomatedEngineRunning) nextHint = 'Timer running';
      if (btnNextQHint) btnNextQHint.textContent = nextHint;
    }
  }

  // 5. DEDICATED BOTTOM START GAME BUTTON
  if (btnStartGameModal) {
    if (btnStartGameModal.parentElement) {
      btnStartGameModal.parentElement.style.display = 'block';
    }
    const isGameActive = isAutomatedEngineRunning || (currentGameState !== 'LOBBY' && currentGameState !== 'EXITED');
    if (!isGameActive) {
      btnStartGameModal.disabled = false;
      btnStartGameModal.innerHTML = '<span id="btn-manual-modal-start-game-text">▶ Start Game</span>';
      btnStartGameModal.setAttribute('title', 'Start Game');
      btnStartGameModal.classList.remove('is-disabled', 'btn-mode-reset');
    } else {
      btnStartGameModal.disabled = false;
      btnStartGameModal.innerHTML = '<span id="btn-manual-modal-start-game-text">🛑 Stop / Reset Game</span>';
      btnStartGameModal.setAttribute('title', 'Stop or Reset Game');
      btnStartGameModal.classList.remove('is-disabled');
      btnStartGameModal.classList.add('btn-mode-reset');
    }
  }
}

function handleManualHostNextQuestionAction() {
  if (hostEngineState === 'QUESTION_REVIEW') {
    advanceManualNextQuestion();
  } else if (hostEngineState === 'ROUND_SUMMARY') {
    handleHostAdvanceAfterRoundSummary();
  } else if (hostEngineState === 'QUESTION_ACTIVE' || hostEngineState === 'QUESTION_READING') {
    skipManualQuestion();
  } else if (!isAutomatedEngineRunning && currentGameState !== 'PAUSED') {
    const btnStart = document.getElementById('btn-start-auto');
    if (btnStart) btnStart.click();
  }
}

function updateHostManualDock() {
  const manualBanner = document.getElementById('host-manual-dock-banner');
  const btnDockTimer = document.getElementById('btn-dock-start-timer');
  const btnDockTimerText = document.getElementById('btn-dock-start-timer-text');
  const btnDockReveal = document.getElementById('btn-dock-reveal');
  const btnDockRevealText = document.getElementById('btn-dock-reveal-text');
  const btnDockNext = document.getElementById('btn-dock-next-q');
  const btnDockNextText = document.getElementById('btn-dock-next-text');
  const btnOpenModal = document.getElementById('btn-open-manual-modal');

  if (!manualBanner) return;

  if (hostGamePlayMode !== 'Manual') {
    manualBanner.classList.add('hidden');
    return;
  }

  manualBanner.classList.remove('hidden');

  // Click handler attached once via addEventListener during initHostControls

  // Update Dock Timer Button
  if (btnDockTimer) {
    const canStart = isAutomatedEngineRunning && hostEngineState === 'QUESTION_READING' && currentGameState !== 'PAUSED';
    btnDockTimer.disabled = !canStart;
    if (btnDockTimerText) {
      btnDockTimerText.textContent = (hostEngineState === 'QUESTION_ACTIVE') ? `${remainingTimerSeconds || 20}s` : 'Start Timer';
    }
    btnDockTimer.style.opacity = '1.0';
  }

  // Update Dock Reveal Button
  if (btnDockReveal) {
    const isReview = hostEngineState === 'QUESTION_REVIEW';
    const canReveal = isAutomatedEngineRunning && currentGameState !== 'PAUSED' && (hostEngineState === 'QUESTION_ACTIVE' || hostEngineState === 'QUESTION_READING');
    btnDockReveal.disabled = !canReveal;
    if (btnDockRevealText) {
      btnDockRevealText.textContent = isReview ? 'Revealed' : 'Reveal';
    }
    btnDockReveal.style.opacity = '1.0';
  }

  // Update Dock Next Question Button
  if (btnDockNext) {
    const isWaiting = hostEngineState === 'QUESTION_REVIEW' || hostEngineState === 'ROUND_SUMMARY';
    const isLobby = !isAutomatedEngineRunning && currentGameState !== 'PAUSED';
    btnDockNext.disabled = (currentGameState === 'PAUSED');
    if (btnDockNextText) {
      if (isLobby) {
        btnDockNextText.textContent = 'Start 🚀';
      } else if (hostEngineState === 'ROUND_SUMMARY') {
        btnDockNextText.textContent = 'Next Round ➔';
      } else if (isWaiting) {
        btnDockNextText.textContent = 'Next ➔';
      } else {
        btnDockNextText.textContent = 'Skip ⏭️';
      }
    }
    if (isWaiting || isLobby) {
      btnDockNext.style.background = 'var(--neon-cyan)';
      btnDockNext.style.color = '#000';
      btnDockNext.style.boxShadow = '0 0 14px rgba(0, 229, 255, 0.4)';
    } else {
      btnDockNext.style.background = 'rgba(255, 255, 255, 0.08)';
      btnDockNext.style.color = '#fff';
      btnDockNext.style.boxShadow = 'none';
    }
  }

  updateHostManualModalUI();
}

function startManualQuestionCountdown() {
  if (!isAutomatedEngineRunning || hostEngineState !== 'QUESTION_READING') return;
  isLocalHostEngineMaster = true;
  const durationSeconds = 20; // In Manual mode, after host starts timer, timer automatically 20 seconds
  timerEndsAtGlobalMs = Date.now() + (durationSeconds * 1000);
  hostTargetEpochMs = timerEndsAtGlobalMs;
  hostEngineState = 'QUESTION_ACTIVE';
  currentGameState = 'QUESTION_ACTIVE';

  const manualTimerPayload = {
    room_code: currentRoomCode,
    timer_ends_at_epoch_ms: timerEndsAtGlobalMs,
    timerEndsAtMs: timerEndsAtGlobalMs,
    duration_seconds: durationSeconds,
    time_limit_seconds: durationSeconds,
    total_duration: durationSeconds,
    totalTimerDuration: durationSeconds,
    question_index: (currentQuestionIndex % 10) + 1,
    round_number: currentRound,
    timestamp: Date.now(),
    sent_at_epoch_ms: Date.now(),
  };
  channel.postMessage({ type: 'MANUAL_TIMER_STARTED', payload: manualTimerPayload });
  broadcastRealtimeEvent('manual_timer_started', manualTimerPayload);
  /*
    room_code: currentRoomCode,
    timer_ends_at_epoch_ms: timerEndsAtGlobalMs,
    timerEndsAtMs: timerEndsAtGlobalMs,
    duration_seconds: durationSeconds,
    time_limit_seconds: durationSeconds,
    total_duration: durationSeconds,
    totalTimerDuration: durationSeconds,
    question_index: (currentQuestionIndex % 10) + 1,
    round_number: currentRound,
    timestamp: Date.now(),
    sent_at_epoch_ms: Date.now(),
  });

  */
  startCountdown(durationSeconds);
  startHostHeartbeatLoop();
  updateHostManualDock();

  safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
    room_code: currentRoomCode,
    status: 'question_active',
    timer_ends_at: toIsoTimestamp(timerEndsAtGlobalMs),
    duration_seconds: durationSeconds,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'room_code' }));

  clearTimeout(autoEngineTimeout);
  autoEngineTimeout = setTimeout(() => {
    checkHostEngineTick();
  }, durationSeconds * 1000);
}

function expireManualQuestionEarly() {
  if (!isAutomatedEngineRunning || (hostEngineState !== 'QUESTION_ACTIVE' && hostEngineState !== 'QUESTION_READING')) return;
  isLocalHostEngineMaster = true;
  clearInterval(countdownInterval);
  clearTimeout(autoEngineTimeout);
  const questionInRound = (currentQuestionIndex % 10) + 1;
  let question = activeHostQuestion || currentQuestionData || currentRoundQuestions?.[questionInRound - 1];
  if (!question || !question.options) {
    question = currentQuestionData || { correct: 'A', options: { A: '' } };
  }
  handleHostQuestionTimeout(question, currentRound, questionInRound);
}

function skipManualQuestion() {
  if (!isAutomatedEngineRunning || (hostEngineState !== 'QUESTION_ACTIVE' && hostEngineState !== 'QUESTION_READING')) return;
  isLocalHostEngineMaster = true;
  clearInterval(countdownInterval);
  clearTimeout(autoEngineTimeout);
  const questionInRound = (currentQuestionIndex % 10) + 1;
  if (questionInRound === 10) {
    hostEngineState = 'QUESTION_REVIEW';
    handleHostAdvanceAfterReview(10, currentRound);
  } else {
    currentQuestionIndex++;
    runNextAutomatedStep();
  }
}

function advanceManualNextQuestion() {
  if (!isAutomatedEngineRunning || hostEngineState !== 'QUESTION_REVIEW') return;
  isLocalHostEngineMaster = true;
  clearTimeout(autoEngineTimeout);
  const questionInRound = (currentQuestionIndex % 10) + 1;
  handleHostAdvanceAfterReview(questionInRound, currentRound);
}

async function handleHostAdvanceAfterRoundSummary() {
  if (!isAutomatedEngineRunning || hostEngineState !== 'ROUND_SUMMARY') return;
  isLocalHostEngineMaster = true;
  isTop3CelebrationActive = false;
  top3CelebrationEpochMs = 0;
  clearTimeout(tvWinnerOverlayTimeout);
  hideWinnerModals();
  currentRoundQuestions = [];
  currentQuestionData = null;
  activeHostQuestion = null;
  playerChoiceSubmitted = null;
  isCurrentQuestionScored = false;

  const nextRound = Math.floor(currentQuestionIndex / 10) + 1;
  currentRound = nextRound;
  let nextGenre = 'General Trivia';
  if (selectedGenreQueue.length > 0) {
    const qIndex = (nextRound - 1) % selectedGenreQueue.length;
    nextGenre = selectedGenreQueue[qIndex];
  } else if (shuffledAutoGenres && shuffledAutoGenres.length > 0) {
    nextGenre = shuffledAutoGenres[(nextRound - 1) % shuffledAutoGenres.length];
  }

  // Pre-game countdown for the new round and genre
  hostEngineState = 'PRE_GAME';
  const preGameSecs = 10;
  const startsAtMs = Date.now() + (preGameSecs * 1000);
  hostTargetEpochMs = startsAtMs;

  broadcastRealtimeEvent('pre_game_countdown', {
    countdown_seconds: preGameSecs,
    genre: nextGenre,
    current_genre: nextGenre,
    category: nextGenre,
    round_number: nextRound,
    starts_at_epoch_ms: startsAtMs,
  });

  handleIncomingPreGameCountdown({
    countdown_seconds: preGameSecs,
    genre: nextGenre,
    round_number: nextRound,
    starts_at_epoch_ms: startsAtMs,
  });

  safeSupabaseWrite(() => supabase.from('game_sessions').upsert({
    room_code: currentRoomCode,
    status: 'pre_game_countdown',
    current_question_index: currentQuestionIndex,
    current_round: nextRound,
    starts_at: toIsoTimestamp(startsAtMs),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'room_code' }));

  try {
    currentRoundQuestions = await fetchRealtimeTriviaQuestions(nextGenre, selectedDifficulty, 10);
  } catch (_) {}
  if (!currentRoundQuestions || currentRoundQuestions.length < 10) {
    const needed = 10 - (currentRoundQuestions ? currentRoundQuestions.length : 0);
    const localPad = getLocalQuestions(nextGenre, selectedDifficulty, needed);
    currentRoundQuestions = [...(currentRoundQuestions || []), ...localPad];
  }

  clearTimeout(autoEngineTimeout);
  const remainingMs = Math.max(0, startsAtMs - Date.now());
  autoEngineTimeout = setTimeout(() => {
    checkHostEngineTick();
  }, remainingMs);
}

function checkHostEngineTick() {
  if (!isAutomatedEngineRunning || hostTargetEpochMs <= 0) return;
  const now = Date.now();
  if (now >= hostTargetEpochMs) {
    if (hostEngineState === 'PRE_GAME') {
      hostTargetEpochMs = 0;
      hostEngineState = 'QUESTION_ACTIVE';
      runNextAutomatedStep();
    } else if (hostEngineState === 'QUESTION_ACTIVE') {
      currentRound = Math.max(currentRound, Math.floor(currentQuestionIndex / 10) + 1);
      const questionInRound = (currentQuestionIndex % 10) + 1;
      let question = activeHostQuestion || currentQuestionData || currentRoundQuestions?.[questionInRound - 1];
      if (!question || !question.options) {
        question = currentQuestionData || { correct: 'A', options: { A: '' } };
      }
      handleHostQuestionTimeout(question, currentRound, questionInRound);
    } else if (hostEngineState === 'QUESTION_REVIEW') {
      if (hostGamePlayMode === 'Manual') {
        // In Manual mode, strictly wait for the host to manually advance to the next question
        return;
      }
      currentRound = Math.max(currentRound, Math.floor(currentQuestionIndex / 10) + 1);
      const questionInRound = (currentQuestionIndex % 10) + 1;
      handleHostAdvanceAfterReview(questionInRound, currentRound);
    } else if (hostEngineState === 'ROUND_SUMMARY') {
      if (hostGamePlayMode === 'Manual') {
        // In Manual mode, strictly wait for the host to advance to the next round
        return;
      }
      handleHostAdvanceAfterRoundSummary();
    }
  }
}

// SIMULATE BACKGROUND PLAYERS (DISABLED - Only real connected players submit answers)
function triggerMockPlayersSimulation(questionData, durationSeconds) {
  clearMockPlayerTimeouts();
}

function clearMockPlayerTimeouts() {
  mockPlayerTimeouts.forEach(t => clearTimeout(t));
  mockPlayerTimeouts = [];
}

// 5. QUESTION START HANDLER (STARTS TV & PLAYER COUNTDOWN TIMERS IMMEDIATELY)
function onQuestionStart(payload) {
  if (!payload) return;
  questionStartTimeLocal = Date.now();
  const qObj = payload.questionData || payload.question_data || payload;
  const opts = qObj.options || payload.options || {};
  const optA = payload.option_a || payload.optionA || qObj.option_a || qObj.optionA || opts.A || opts.a || (Array.isArray(opts) ? opts[0] : 'Option A');
  const optB = payload.option_b || payload.optionB || qObj.option_b || qObj.optionB || opts.B || opts.b || (Array.isArray(opts) ? opts[1] : 'Option B');
  const optC = payload.option_c || payload.optionC || qObj.option_c || qObj.optionC || opts.C || opts.c || (Array.isArray(opts) ? opts[2] : 'Option C');
  const optD = payload.option_d || payload.optionD || qObj.option_d || qObj.optionD || opts.D || opts.d || (Array.isArray(opts) ? opts[3] : 'Option D');
  const correct = (qObj.correct || qObj.correct_option || payload.correct_option || payload.correct || 'A').toUpperCase().trim();

  const incomingDiff = normalizeDifficulty(payload.selectedDifficulty || payload.difficulty || qObj.difficulty || selectedDifficulty, 'Standard');
  selectedDifficulty = incomingDiff;
  safeStorage.setItem('bar_trivia_difficulty', incomingDiff);

  const questionData = {
    id: qObj.id || payload.question_id || payload.id || String(Date.now()),
    category: qObj.category || qObj.genre || payload.category || payload.genre || 'General Knowledge',
    difficulty: incomingDiff,
    text: decodeHtmlEntities(qObj.text || qObj.question_text || payload.question_text || payload.text || payload.question || ''),
    options: {
      A: decodeHtmlEntities(optA),
      B: decodeHtmlEntities(optB),
      C: decodeHtmlEntities(optC),
      D: decodeHtmlEntities(optD),
    },
    correct: correct,
  };

  const totalDur = payload.totalTimerDuration || payload.total_duration || payload.time_limit_seconds || selectedQuestionDuration || 20;
  totalTimerDuration = Math.max(5, Number(totalDur) || 20);
  const rawDur = payload.durationSeconds || payload.duration_seconds || totalTimerDuration;
  let durationSeconds = Math.max(1, Number(rawDur) || totalTimerDuration);
  if (durationSeconds <= 4 && totalTimerDuration > 4) {
    if (!payload.is_resumed) {
      durationSeconds = totalTimerDuration;
    }
  }
  const roundNumber = Number(payload.roundNumber || payload.round_number || payload.current_round || currentRound || 1);
  const questionNumberInRound = Number(payload.questionNumberInRound || payload.question_number_in_round || ((currentQuestionIndex % 10) + 1));
  const activeDifficulty = normalizeDifficulty(incomingDiff || selectedDifficulty, 'Standard');

  if (payload.timerEndsAtMs || payload.timer_ends_at_epoch_ms) {
    timerEndsAtGlobalMs = Number(payload.timerEndsAtMs || payload.timer_ends_at_epoch_ms);
  }

  currentQuestionData = questionData;
  if (!payload.is_resumed) {
    playerChoiceSubmitted = null;
    isCurrentQuestionScored = false;
    lastScoredQuestionKey = null;
    currentQuestionAnswers = {};
  }
  if (payload.cumulative_question_index !== undefined) {
    currentQuestionIndex = Math.max(0, Number(payload.cumulative_question_index) - 1);
  } else if (payload.questionIndex !== undefined) {
    currentQuestionIndex = Number(payload.questionIndex);
  } else if (payload.question_index !== undefined) {
    const rawQ = Number(payload.question_index);
    currentQuestionIndex = rawQ > 10 ? rawQ - 1 : ((roundNumber - 1) * 10) + (rawQ - 1);
  }

  hideResultModal();
  hideWinnerModals();
  hideInterQuestionCountdown();
  clearInterval(preGameCountdownInterval);
  clearPauseAdTimeout();
  clearInterval(modalCountdownInterval);
  clearInterval(playerReviewInterval);
  clearInterval(winnerCountdownInterval);
  const promoFluctuating = document.getElementById('promo-fluctuating-text') || document.querySelector('.promo-cta-box-centered .fluctuating-text');
  if (promoFluctuating) {
    promoFluctuating.textContent = 'WAITING FOR HOST TO START GAME';
    promoFluctuating.style.color = '';
  }
  const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
  if (tvAdBanner) tvAdBanner.classList.add('hidden');

  const btnTvBack = document.getElementById('btn-tv-back');
  if (btnTvBack) btnTvBack.classList.add('question-hidden');

  const btnPromo = document.getElementById('btn-tv-toggle-promo');
  const btnLive = document.getElementById('btn-tv-toggle-live');
  if (btnLive) btnLive.classList.add('active');
  if (btnPromo) btnPromo.classList.remove('active');

  const tvPromoScreen = document.getElementById('tv-promo-screen');
  const tvAdScreen = document.getElementById('tv-ad-signage-screen');
  const tvLiveGrid = document.getElementById('tv-live-grid');
  if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
  if (tvAdScreen) tvAdScreen.classList.add('hidden');
  stopTvAdSignageRotation();
  if (tvLiveGrid) {
    tvLiveGrid.classList.remove('hidden');
    initQrCodes();
  }

  triggerMockPlayersSimulation(questionData, totalTimerDuration);

  const tvNextQBanner = document.getElementById('tv-next-q-banner');
  if (tvNextQBanner) tvNextQBanner.classList.add('hidden');
  clearInterval(tvNextQCountdownInterval);
  clearInterval(playerReviewInterval);
  const timerLabel = document.querySelector('.timer-text-container .timer-label');
  if (timerLabel) timerLabel.textContent = 'SEC';
  const tvTimerSublabel = document.getElementById('tv-timer-sublabel');
  if (tvTimerSublabel) tvTimerSublabel.classList.add('hidden');

  // Update Host Stats
  const statRound = document.getElementById('stat-round');
  const statQNum = document.getElementById('stat-q-num');
  const statDifficulty = document.getElementById('stat-difficulty');
  const statActiveTimer = document.getElementById('stat-active-timer');
  if (statRound) statRound.textContent = roundNumber || 1;
  if (statQNum) statQNum.textContent = `${questionNumberInRound || 1} / 10`;
  if (statDifficulty) statDifficulty.textContent = activeDifficulty;
  if (statActiveTimer) {
    if (totalTimerDuration >= 60) {
      const mins = Math.floor(totalTimerDuration / 60);
      const secs = totalTimerDuration % 60;
      statActiveTimer.textContent = secs > 0 ? `${mins}m ${secs}s` : `${mins} Min`;
    } else {
      statActiveTimer.textContent = `${totalTimerDuration}s`;
    }
  }

  // Update TV Display Live Stage & Difficulty Badge
  const tvRoundTracker = document.getElementById('tv-round-tracker');
  const tvCategory = document.getElementById('tv-category');
  const tvDiffBadge = document.getElementById('tv-difficulty-badge');
  const tvQuestionText = document.getElementById('tv-question-text');
  const tvOptionsGrid = document.getElementById('tv-options-grid');
  const tvTimerContainer = document.getElementById('tv-timer-container');
  const tvGenreIcon = document.getElementById('tv-genre-icon');

  const categoryName = questionData.category || 'General Knowledge';
  const categoryIcon = genreIconMap[categoryName] || '💡';

  const diffEmojiMap = { Kids: '🧒', Beginner: '🌱', Standard: '🎯', Advanced: '🧠', medium: '🎯', Medium: '🎯', easy: '🌱', Easy: '🌱', hard: '🧠', Hard: '🧠' };
  const diffClassMap = { Kids: 'diff-kids', Beginner: 'diff-beginner', Standard: 'diff-standard', Advanced: 'diff-advanced', medium: 'diff-standard', Medium: 'diff-standard', easy: 'diff-beginner', Easy: 'diff-beginner', hard: 'diff-advanced', Hard: 'diff-advanced' };

  if (tvDiffBadge) {
    tvDiffBadge.className = `difficulty-pill ${diffClassMap[activeDifficulty] || 'diff-standard'}`;
    tvDiffBadge.textContent = `${diffEmojiMap[activeDifficulty] || '🎯'} ${activeDifficulty.toUpperCase()}`;
  }

  if (tvGenreIcon) tvGenreIcon.textContent = categoryIcon;
  if (tvRoundTracker) tvRoundTracker.textContent = `ROUND ${roundNumber || 1} • QUESTION ${questionNumberInRound || 1}/10`;
  if (tvCategory) tvCategory.textContent = `${categoryIcon} ${categoryName.toUpperCase()}`;
  const cleanQText = decodeHtmlEntities(questionData.text || '')
      .replace(/\s*\((?:Focus Point|Batch|Formula|Protocol\s*)?#\d+\)/gi, '')
      .replace(/\s*\(#INDEX\)/gi, '')
      .replace(/\s*#\d+\b/g, '')
      .trim();

  if (tvQuestionText) tvQuestionText.textContent = cleanQText;

  // Update Host Mobile Stage Card & Live Answer Key Grid
  const hostStageBadge = document.getElementById('host-stage-badge');
  const hostStageQCounter = document.getElementById('host-stage-q-counter');
  const hostLiveGenrePill = document.getElementById('host-live-genre-pill');
  const hostLiveQText = document.getElementById('host-live-q-text');
  const btnSkip = document.getElementById('btn-skip-question');

  if (hostStageBadge) {
    hostStageBadge.className = 'stage-status-indicator stage-live';
    hostStageBadge.textContent = '🟢 QUESTION LIVE';
  }
  if (hostStageQCounter) {
    hostStageQCounter.textContent = `Question ${questionNumberInRound || 1} of 10 (Round ${roundNumber || 1})`;
  }
  if (hostLiveGenrePill) {
    hostLiveGenrePill.textContent = `${categoryIcon} ${categoryName.toUpperCase()}`;
  }
  if (hostLiveQText) {
    hostLiveQText.textContent = cleanQText;
  }
  isAutomatedEngineRunning = true;
  updateHostEngineUI('IN PROGRESS');

  // Populate Host Answer Key Grid & Highlight Correct Option
  const hostAnswerGrid = document.getElementById('host-live-answer-grid');
  if (hostAnswerGrid) hostAnswerGrid.classList.remove('hidden');

  const correctOptLetter = (questionData.correct || 'A').toUpperCase().trim();
  ['A', 'B', 'C', 'D'].forEach(letter => {
    const card = document.getElementById(`host-ans-${letter}`);
    const txt = document.getElementById(`host-ans-text-${letter}`);
    if (txt) txt.textContent = questionData.options?.[letter] || `Option ${letter}`;
    if (card) {
      card.classList.toggle('correct-key', letter === correctOptLetter);
    }
  });

  if (tvOptionsGrid) {
    tvOptionsGrid.classList.remove('hidden');
    document.querySelectorAll('.option-tile').forEach(t => {
      t.classList.remove('reveal-correct');
      t.querySelectorAll('.correct-badge-icon').forEach(b => b.remove());
    });
    document.getElementById('opt-a-text').textContent = questionData.options.A;
    document.getElementById('opt-b-text').textContent = questionData.options.B;
    document.getElementById('opt-c-text').textContent = questionData.options.C;
    document.getElementById('opt-d-text').textContent = questionData.options.D;
  }

  // TV Timer & Ready Indicator Management:
  // When "READY" is displayed in reading/manual mode, do NOT display the timer behind it.
  // Once the timer starts, the ready badge will disappear and all you will see is the timer.
  const isManualMode = (payload.game_play_mode === 'Manual' || payload.gamePlayMode === 'Manual' || hostGamePlayMode === 'Manual');
  const isTimerStarted = payload.timer_state === 'running' || (timerEndsAtGlobalMs > Date.now());
  const isIdle = payload.timer_state === 'idle' || 
                 payload.question_phase === 'reading' || 
                 (isManualMode && !isTimerStarted) || 
                 (hostGamePlayMode === 'Manual' && hostEngineState === 'QUESTION_READING');

  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');

  const durSecs = totalTimerDuration || 20;

  if (isIdle) {
    clearInterval(countdownInterval);
    remainingTimerSeconds = durSecs;
    const tvTimerVal = document.getElementById('tv-timer-val');
    const timerProgress = document.getElementById('timer-progress');
    const playerTimerVal = document.getElementById('player-timer-val');

    if (tvTimerVal) tvTimerVal.textContent = durSecs;
    if (timerLabel) {
      timerLabel.textContent = 'SEC';
      timerLabel.style.display = '';
    }

    if (tvTimerBlock) tvTimerBlock.classList.add('is-ready-state');
    if (tvTimerRingColumn) {
      tvTimerRingColumn.classList.add('hidden');
      tvTimerRingColumn.style.display = 'none';
    }
    if (tvTimerContainer) {
      tvTimerContainer.classList.add('hidden');
      tvTimerContainer.style.display = 'none';
      tvTimerContainer.classList.remove('is-ready-mode', 'has-text-value');
    }
    if (tvTimerSublabel) {
      tvTimerSublabel.classList.add('hidden');
      tvTimerSublabel.style.display = 'none';
    }
    if (tvTimerReadyBadge) {
      tvTimerReadyBadge.classList.remove('hidden');
      tvTimerReadyBadge.style.display = 'inline-flex';
    }

    if (playerTimerVal) playerTimerVal.textContent = durSecs;
    if (timerProgress) {
      timerProgress.style.strokeDashoffset = '0';
      timerProgress.style.stroke = '#00e676';
    }
    if (hostStageBadge) {
      hostStageBadge.className = 'stage-status-indicator stage-live';
      hostStageBadge.textContent = '🎤 HOST READING QUESTION';
    }
  } else {
    // Once the timer starts: ready disappears and all you will see is the timer
    if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
    if (tvTimerRingColumn) {
      tvTimerRingColumn.classList.remove('hidden');
      tvTimerRingColumn.style.display = '';
    }
    if (tvTimerReadyBadge) {
      tvTimerReadyBadge.classList.add('hidden');
      tvTimerReadyBadge.style.display = 'none';
    }
    if (tvTimerContainer) {
      tvTimerContainer.classList.remove('hidden', 'is-ready-mode', 'has-text-value');
      tvTimerContainer.style.display = 'flex';
    }
    if (timerLabel) timerLabel.style.display = '';
    // timer start
    startCountdown(durationSeconds);
  }
  // Silent countdown: do not play sound until last 5 seconds (playSound('question_start') omitted during countdown)

  // Reset player answer choice state and dismiss previous result modal for new question
  if (!payload.is_resumed) {
    playerChoiceSubmitted = null;
    isCurrentQuestionScored = false;
    hideResultModal();
    hideWinnerModals();
    hideInterQuestionCountdown();
  }

  // Update Player Phone Display & Difficulty Pill
  try {
    const playerDispRoom = document.getElementById('player-disp-room');
    const playerCategoryPill = document.getElementById('player-category-pill');
    const playerDiffPill = document.getElementById('player-difficulty-pill');
    const playerQuestionText = document.getElementById('player-question-text');
    const playerStatusBadge = document.getElementById('player-status-badge');
    const answerBtns = document.querySelectorAll('.btn-answer');

    updatePlayerHeaderCard(roundNumber || currentRound || 1, questionNumberInRound || 1);
    if (playerCategoryPill) playerCategoryPill.textContent = `${categoryIcon} ${categoryName.toUpperCase()}`;
    if (playerDiffPill) {
      playerDiffPill.className = `difficulty-pill-sm ${diffClassMap[activeDifficulty] || 'diff-standard'}`;
      playerDiffPill.textContent = `${diffEmojiMap[activeDifficulty] || '🎯'} ${activeDifficulty.toUpperCase()}`;
    }
    if (playerQuestionText) playerQuestionText.textContent = cleanQText;

    const pOptA = document.getElementById('p-opt-a');
    if (pOptA) pOptA.textContent = decodeHtmlEntities(questionData.options.A);
    const pOptB = document.getElementById('p-opt-b');
    if (pOptB) pOptB.textContent = decodeHtmlEntities(questionData.options.B);
    const pOptC = document.getElementById('p-opt-c');
    if (pOptC) pOptC.textContent = decodeHtmlEntities(questionData.options.C);
    const pOptD = document.getElementById('p-opt-d');
    if (pOptD) pOptD.textContent = decodeHtmlEntities(questionData.options.D);

    if (playerStatusBadge) {
      if (payload.is_resumed && playerChoiceSubmitted !== null) {
        playerStatusBadge.className = 'status-badge status-active';
        playerStatusBadge.innerHTML = `<span id="status-icon">✓</span> ANSWER SUBMITTED`;
      } else if (isIdle) {
        playerStatusBadge.className = 'status-badge status-locked';
        playerStatusBadge.innerHTML = `<span id="status-icon">🎤</span> HOST READING QUESTION`;
      } else {
        playerStatusBadge.className = 'status-badge status-active';
        playerStatusBadge.innerHTML = `<span id="status-icon">⏱️</span> UNLOCKED`;
      }
    }

    if (!payload.is_resumed || playerChoiceSubmitted === null) {
      answerBtns.forEach(btn => {
        btn.disabled = isIdle;
        btn.classList.remove('selected', 'unselected', 'review-correct', 'review-wrong');
        const existingBadge = btn.querySelector('.player-correct-badge');
        if (existingBadge) existingBadge.remove();
      });
    }
  } catch (playerErr) {
    console.warn('[onQuestionStart] Player display update non-fatal error:', playerErr);
  }
}

function startCountdown(seconds) {
  clearInterval(countdownInterval);
  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  if (tvTimerRingColumn) {
    tvTimerRingColumn.classList.remove('hidden');
    tvTimerRingColumn.style.display = '';
  }
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
  if (tvTimerReadyBadge) {
    tvTimerReadyBadge.classList.add('hidden');
    tvTimerReadyBadge.style.display = 'none';
  }
  const tvTimerContainer = document.getElementById('tv-timer-container');
  if (tvTimerContainer) {
    tvTimerContainer.style.display = 'flex';
    tvTimerContainer.classList.remove('hidden', 'is-ready-mode', 'has-text-value');
  }
  const timerLabel = document.querySelector('.timer-text-container .timer-label');
  if (timerLabel) {
    timerLabel.textContent = 'SEC';
    timerLabel.style.display = '';
  }
  const validSeconds = Math.max(1, Number(seconds) || Number(totalTimerDuration) || Number(selectedQuestionDuration) || (hostGamePlayMode === 'Manual' ? 20 : 90));
  if (!totalTimerDuration || validSeconds > totalTimerDuration) {
    totalTimerDuration = validSeconds;
  }
  const now = Date.now();
  if (!timerEndsAtGlobalMs || timerEndsAtGlobalMs <= now || ((timerEndsAtGlobalMs - now) <= 4000 && validSeconds > 4)) {
    timerEndsAtGlobalMs = now + (validSeconds * 1000);
  }
  remainingTimerSeconds = Math.max(0, Math.ceil((timerEndsAtGlobalMs - now) / 1000));
  updateTimerUI();

  let lastTickedSecond = -1;
  countdownInterval = setInterval(() => {
    if (timerEndsAtGlobalMs > 0) {
      remainingTimerSeconds = Math.max(0, Math.ceil((timerEndsAtGlobalMs - Date.now()) / 1000));
    } else {
      remainingTimerSeconds--;
    }
    updateTimerUI();

    if (remainingTimerSeconds <= 5 && remainingTimerSeconds > 0 && remainingTimerSeconds !== lastTickedSecond) {
      lastTickedSecond = remainingTimerSeconds;
      playSound('tick', remainingTimerSeconds); // playSound('tick')
    }

    if (remainingTimerSeconds <= 0) {
      clearInterval(countdownInterval);
      playSound('buzz');
      // If this client is the active master Host engine, trigger the host engine timeout handler directly
      if (isLocalHostEngineMaster && isAutomatedEngineRunning && hostEngineState === 'QUESTION_ACTIVE') {
        hostTargetEpochMs = Date.now();
        checkHostEngineTick();
        return;
      }
      // Autonomous fallback for Player / passive TV: if timer expired and still in QUESTION_ACTIVE,
      // reveal answer locally using currentQuestionData!
      if (currentGameState === 'QUESTION_ACTIVE') {
        currentGameState = 'QUESTION_REVIEW';
        const qInRound = ((currentQuestionIndex % 10) + 1);
        const reviewDur = (qInRound === 10) ? 20000 : 15000;
        const targetEpoch = Date.now() + reviewDur;
        onTimerExpired({
          correctOption: currentQuestionData?.correct,
          correct_option: currentQuestionData?.correct,
          question_id: currentQuestionData?.id,
          id: currentQuestionData?.id,
          questionNumberInRound: qInRound,
          roundNumber: currentRound,
          next_question_starts_at_epoch_ms: targetEpoch,
          nextQuestionStartsAtEpochMs: targetEpoch,
          game_play_mode: hostGamePlayMode || 'Auto',
        });
      }
    }
  }, 500);
}

function updateTimerUI() {
  const currentSecs = Math.max(0, remainingTimerSeconds);

  const tvTimerVal = document.getElementById('tv-timer-val');
  const timerProgress = document.getElementById('timer-progress');
  if (tvTimerVal) tvTimerVal.textContent = currentSecs;

  const playerTimerVal = document.getElementById('player-timer-val');
  if (playerTimerVal) playerTimerVal.textContent = currentSecs;

  // Update Host Live Stage Progress Bar & Timer Number
  const hostTimerFill = document.getElementById('host-timer-progress-fill');
  const hostTimerSecs = document.getElementById('host-live-timer-secs');
  if (hostTimerSecs) hostTimerSecs.textContent = `${currentSecs}s`;
  const manualTimerNum = document.getElementById('manual-timer-num');
  if (manualTimerNum) manualTimerNum.textContent = currentSecs;

  if (hostGamePlayMode === 'Manual' && hostEngineState === 'QUESTION_ACTIVE') {
    const btnDockStartTimerText = document.getElementById('btn-dock-start-timer-text');
    if (btnDockStartTimerText) btnDockStartTimerText.textContent = `${currentSecs}s`;
    const btnManualModalStartTimerText = document.getElementById('btn-manual-modal-start-timer-text');
    if (btnManualModalStartTimerText) btnManualModalStartTimerText.textContent = `Running (${currentSecs}s)`;
    const phaseBadge = document.getElementById('manual-modal-phase-badge');
    if (phaseBadge && currentGameState !== 'PAUSED') {
      phaseBadge.textContent = `⏱️ TIMER ACTIVE (${currentSecs}s)`;
    }
  }
  if (hostTimerFill) {
    const maxDur = totalTimerDuration > 0 ? totalTimerDuration : 20;
    const pct = Math.max(0, Math.min(100, (currentSecs / maxDur) * 100));
    hostTimerFill.style.width = `${pct}%`;
    if (currentSecs <= 5) {
      hostTimerFill.style.background = '#ff007a';
    } else if (currentSecs <= 10) {
      hostTimerFill.style.background = '#ffd600';
    } else {
      hostTimerFill.style.background = 'linear-gradient(90deg, #00e5ff, #00ff87)';
    }
  }

  if (timerProgress) {
    const ratio = currentSecs / totalTimerDuration;
    const offset = 264 - (ratio * 264);
    timerProgress.style.strokeDashoffset = offset;
    
    if (currentSecs <= 5) {
      timerProgress.style.stroke = '#ff007a';
    } else if (currentSecs <= 10) {
      timerProgress.style.stroke = '#ffd600';
    } else {
      timerProgress.style.stroke = '#00e5ff';
    }
  }
}

let playerReviewInterval = null;

function startPlayerReviewCountdown(seconds, targetEpochMs, isLastQ = false, isManual = false) {
  clearInterval(playerReviewInterval);
  const isManualModeActive = Boolean(isManual || hostGamePlayMode === 'Manual');

  if (isManualModeActive) {
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge) {
      playerStatusBadge.className = 'status-badge status-active';
      playerStatusBadge.innerHTML = isLastQ
        ? `<span id="status-icon">🎙️</span> <span id="status-text">WAITING FOR HOST FOR ROUND RESULTS...</span>`
        : `<span id="status-icon">🎙️</span> <span id="status-text">WAITING FOR HOST FOR NEXT QUESTION...</span>`;
    }
    return;
  }

  const targetEpoch = targetEpochMs || (Date.now() + (seconds * 1000));

  const updateBadge = () => {
    const rem = Math.max(0, Math.ceil((targetEpoch - Date.now()) / 1000));
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge) {
      if (rem > 0) {
        playerStatusBadge.className = 'status-badge status-active';
        playerStatusBadge.innerHTML = isLastQ
          ? `<span id="status-icon">⏱️</span> <span id="status-text">ROUND RESULTS IN ${rem}s...</span>`
          : `<span id="status-icon">⏳</span> <span id="status-text">NEXT QUESTION IN ${rem}s...</span>`;
      } else {
        playerStatusBadge.innerHTML = isLastQ
          ? `<span id="status-icon">🏆</span> <span id="status-text">CALCULATING WINNERS...</span>`
          : `<span id="status-icon">🚀</span> <span id="status-text">PREPARING NEXT QUESTION...</span>`;
      }
    }
    return rem;
  };

  const initialRem = updateBadge();
  if (initialRem > 0) {
    playerReviewInterval = setInterval(() => {
      const rem = updateBadge();
      if (rem <= 0) {
        clearInterval(playerReviewInterval);
        hideResultModal();
        setTimeout(() => {
          if (currentGameState === 'QUESTION_REVIEW') {
            if (typeof triggerActiveSessionSync === 'function') {
              triggerActiveSessionSync();
            }
            broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });
          }
        }, 1500);
      }
    }, 500);
  }
}

// 6. TIMER EXPIRED -> HIGHLIGHT CORRECT OPTION TILE ON TV & START NEXT QUESTION COUNTDOWN TIMER ON TV
function onTimerExpired(payload) {
  const incomingQId = payload?.question_id || payload?.id;
  if (incomingQId && currentQuestionData?.id && String(incomingQId) !== String(currentQuestionData.id)) {
    // Ignore stale timer_expired event belonging to a different question
    return;
  }

  clearInterval(countdownInterval);
  currentGameState = 'QUESTION_REVIEW';

  const tvAdScreen = document.getElementById('tv-ad-signage-screen');
  if (tvAdScreen) tvAdScreen.classList.add('hidden');
  stopTvAdSignageRotation();
  const tvLiveGrid = document.getElementById('tv-live-grid');
  if (tvLiveGrid) {
    tvLiveGrid.classList.remove('hidden');
    initQrCodes();
  }

  const qIdentifier = (currentQuestionData?.id || currentQuestionData?.text || `r${currentRound}_q${currentQuestionIndex}`);
  if (lastScoredQuestionKey === qIdentifier && isCurrentQuestionScored) {
    // Already evaluated and scored for this exact question; do not flip result or overwrite modal/UI
    return;
  }

  const rawCorrect = currentQuestionData?.correct || payload?.correct_option || payload?.correctOption || payload?.correct || '';
  const correctOpt = rawCorrect.toUpperCase().trim();
  const localOptText = currentQuestionData?.options?.[correctOpt];
  const correctTextStr = localOptText
    ? `${correctOpt}) ${localOptText}`
    : (payload?.correctText || `${correctOpt}) ${currentQuestionData?.options?.[correctOpt] || ''}`);

  const btnTvBack = document.getElementById('btn-tv-back');
  if (btnTvBack) btnTvBack.classList.remove('question-hidden');

  clearMockPlayerTimeouts();

  const playerStatusBadge = document.getElementById('player-status-badge');
  const answerBtns = document.querySelectorAll('.btn-answer');

  const curQ = payload?.questionNumberInRound || payload?.question_number_in_round || ((currentQuestionIndex % 10) + 1);
  const curRound = payload?.roundNumber || payload?.round_number || currentRound;
  updatePlayerHeaderCard(curRound, curQ, 'Review');

  const isLastQ = (curQ === 10);
  const defaultReviewMs = isLastQ ? 20000 : 15000;

  // Calculate review seconds remaining for next question / round results countdown (20s for Q10, 15s for Q1-9)
  let nextEpoch = payload?.next_question_starts_at_epoch_ms || 
                  payload?.nextQuestionStartsAtEpochMs;
  if (typeof nextEpoch === 'string') {
    const p = Date.parse(nextEpoch);
    nextEpoch = !isNaN(p) ? p : Number(nextEpoch);
  } else if (nextEpoch) {
    nextEpoch = Number(nextEpoch);
  }
  const now = Date.now();
  if (!nextEpoch || isNaN(nextEpoch) || nextEpoch <= now) {
    nextEpoch = now + 15000;
    if (isLastQ) nextEpoch = now + 20000;
  }
  const reviewSeconds = Math.max(0, Math.ceil((nextEpoch - now) / 1000));

  // Update Host Mobile Stage Card for Review Phase
  const hostStageBadge = document.getElementById('host-stage-badge');
  const hostStageQCounter = document.getElementById('host-stage-q-counter');
  const hostTimerSecs = document.getElementById('host-live-timer-secs');
  const btnSkip = document.getElementById('btn-skip-question');

  if (hostStageBadge) {
    hostStageBadge.className = 'stage-status-indicator stage-review';
    hostStageBadge.textContent = '🔵 QUESTION REVIEW';
  }
  if (hostStageQCounter) {
    hostStageQCounter.textContent = isLastQ
      ? `Revealing Correct Answer (Round Results in ${reviewSeconds}s)`
      : `Reviewing Answer (Next Question in ${reviewSeconds}s)`;
  }
  if (hostTimerSecs) {
    hostTimerSecs.textContent = `${reviewSeconds}s`;
  }

  const isManualModeActive = (hostGamePlayMode === 'Manual' || payload?.game_play_mode === 'Manual');
  startPlayerReviewCountdown(reviewSeconds, nextEpoch, isLastQ, isManualModeActive);

  answerBtns.forEach(btn => {
    btn.disabled = true;
    btn.classList.remove('review-correct', 'review-wrong');
    const choice = (btn.dataset.choice || '').toUpperCase();
    const existingBadge = btn.querySelector('.player-correct-badge');
    if (existingBadge) existingBadge.remove();

    if (choice === correctOpt) {
      btn.classList.add('review-correct');
      btn.classList.remove('unselected');
      const badge = document.createElement('span');
      badge.className = 'player-correct-badge';
      badge.innerHTML = '✅ CORRECT';
      btn.appendChild(badge);
    } else if (btn.classList.contains('selected')) {
      btn.classList.add('review-wrong');
    } else {
      btn.classList.add('unselected');
    }
  });

  if (correctOpt) {
    const correctTile = document.getElementById(`tile-${correctOpt.toLowerCase()}`);
    if (correctTile) {
      correctTile.classList.add('reveal-correct');
      if (!correctTile.querySelector('.correct-badge-icon')) {
        const badgeSpan = document.createElement('span');
        badgeSpan.className = 'correct-badge-icon';
        badgeSpan.innerHTML = '✅ CORRECT';
        correctTile.appendChild(badgeSpan);
      }
    }
  }

  const tvNextQBanner = document.getElementById('tv-next-q-banner');
  const tvNextQVal = document.getElementById('tv-next-q-timer-val');
  const tvTimerVal = document.getElementById('tv-timer-val');
  const tvTimerContainer = document.getElementById('tv-timer-container');
  const timerLabel = document.querySelector('.timer-text-container .timer-label');
  const timerProgress = document.getElementById('timer-progress');
  const tvTimerSublabel = document.getElementById('tv-timer-sublabel');

  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  if (tvTimerRingColumn) {
    tvTimerRingColumn.classList.remove('hidden');
    tvTimerRingColumn.style.display = '';
  }
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
  if (tvTimerReadyBadge) {
    tvTimerReadyBadge.classList.add('hidden');
    tvTimerReadyBadge.style.display = 'none';
  }
  if (tvTimerContainer) {
    tvTimerContainer.style.display = 'flex';
  }

  if (tvTimerContainer) {
    tvTimerContainer.classList.remove('hidden');
    tvTimerContainer.classList.remove('is-ready-mode');
    if (timerLabel) timerLabel.textContent = '';
    if (tvTimerSublabel) {
      const isManual = (hostGamePlayMode === 'Manual' || payload?.game_play_mode === 'Manual');
      tvTimerSublabel.textContent = isManual ? 'Wait Host' : (isLastQ ? 'Round Results' : 'Next question');
      tvTimerSublabel.classList.remove('hidden');
    }
  }

  const totalReviewDuration = isLastQ ? 20.0 : 15.0;

  if (tvNextQBanner) {
    if (isManualModeActive) {
      tvNextQBanner.innerHTML = isLastQ
        ? `🏆 ROUND COMPLETE — WAITING FOR HOST TO ADVANCE`
        : `💡 ANSWER REVEALED — WAITING FOR HOST TO ADVANCE`;
    } else {
      tvNextQBanner.innerHTML = isLastQ
        ? `⏱️ ROUND RESULTS IN <strong id="tv-next-q-timer-val">${reviewSeconds}</strong> SECONDS`
        : `⏳ NEXT QUESTION IN <strong id="tv-next-q-timer-val">${reviewSeconds}</strong> SECONDS`;
    }
    tvNextQBanner.classList.remove('hidden');
  }

  if (isManualModeActive) {
    clearInterval(tvNextQCountdownInterval);
    if (tvTimerVal) tvTimerVal.textContent = '✓';
    if (timerProgress) {
      timerProgress.style.strokeDashoffset = '0';
      timerProgress.style.stroke = '#00e5ff';
    }
  } else {
    const updateTvCountdown = () => {
      const remNextQSecs = Math.max(0, Math.ceil((nextEpoch - Date.now()) / 1000));
      const activeTvVal = document.getElementById('tv-next-q-timer-val');
      if (activeTvVal) activeTvVal.textContent = remNextQSecs;
      if (tvTimerVal) tvTimerVal.textContent = remNextQSecs;
      if (timerProgress) {
        const ratio = remNextQSecs / totalReviewDuration;
        const offset = 264 - (ratio * 264);
        timerProgress.style.strokeDashoffset = offset;
        timerProgress.style.stroke = '#00e5ff';
      }
      if (remNextQSecs <= 0) {
        clearInterval(tvNextQCountdownInterval);
        if (tvNextQBanner) tvNextQBanner.classList.add('hidden');
      }
      return remNextQSecs;
    };

    updateTvCountdown();
    clearInterval(tvNextQCountdownInterval);
    tvNextQCountdownInterval = setInterval(updateTvCountdown, 500);
  }

  // ACCURATE SCORING: Evaluate answer ONLY once when timer expires
  const isCorrect = Boolean(playerChoiceSubmitted && correctOpt && playerChoiceSubmitted.toUpperCase() === correctOpt);

  if (!isCurrentQuestionScored) {
    isCurrentQuestionScored = true;
    lastScoredQuestionKey = qIdentifier;

    const activeView = document.body.getAttribute('data-view') || 'tv';
    if (activeView === 'tv') {
      // TV Display reveals the correct answer to the room with celebratory chime
      playSound('correct');
    } else {
      if (isCorrect) {
        playSound('correct');
      } else if (playerChoiceSubmitted) {
        playSound('wrong');
      } else {
        playSound('buzz');
      }
    }

    if (isCorrect && currentPlayer) {
      currentPlayer.streak = (currentPlayer.streak || 0) + 1;
      const pointsEarned = 10;
      const targetPlayer = playersLeaderboard.find(p => p.nickname.toLowerCase() === currentPlayer.nickname.toLowerCase());
      const lbScore = targetPlayer ? Number(targetPlayer.cumulative_score ?? targetPlayer.score ?? 0) : 0;
      const expectedAfterQuestion = Number(playerScoreAtSubmission || 0) + pointsEarned;
      // Avoid double-scoring if host's leaderboard_updated already added +10
      currentPlayer.score = Math.max(Number(currentPlayer.score || 0), lbScore, expectedAfterQuestion);
      const scoreVal = document.getElementById('player-score-val');
      if (scoreVal) scoreVal.textContent = currentPlayer.score;

      if (targetPlayer) {
        targetPlayer.score = currentPlayer.score;
        targetPlayer.cumulative_score = currentPlayer.score;
        targetPlayer.streak = currentPlayer.streak;
      } else {
        playersLeaderboard.push({
          nickname: currentPlayer.nickname,
          score: currentPlayer.score,
          cumulative_score: currentPlayer.score,
          streak: currentPlayer.streak
        });
      }
      renderLeaderboard();
      broadcastRealtimeEvent('leaderboard_updated', {
        players: playersLeaderboard,
        leaderboard: playersLeaderboard,
        room_code: currentRoomCode,
      });
      broadcastRealtimeEvent('player_score_updated', {
        nickname: currentPlayer.nickname,
        score: currentPlayer.score,
        cumulative_score: currentPlayer.score,
        points_earned: pointsEarned,
        room_code: currentRoomCode,
      });

      // Also persist directly to Supabase DB so score is preserved
      safeSupabaseWrite(() => supabase.from('players').update({
        cumulative_score: currentPlayer.score,
        is_connected: true,
        updated_at: new Date().toISOString()
      }).eq('room_code', currentRoomCode.toUpperCase()).ilike('nickname', currentPlayer.nickname));

      const randomQuote = getRandomItem(funnyCorrectQuotes);
      showResultModal(true, `+${pointsEarned} PTS`, correctTextStr, randomQuote, reviewSeconds, nextEpoch, isLastQ, isManualModeActive);
      confetti({ particleCount: 60, spread: 80, origin: { y: 0.6 } });
    } else {
      if (currentPlayer) {
        currentPlayer.streak = 0;
      }
      const randomQuote = getRandomItem(funnyWrongQuotes);
      showResultModal(false, "0 PTS", correctTextStr, randomQuote, reviewSeconds, nextEpoch, isLastQ, isManualModeActive);
    }

    // Do NOT set playerChoiceSubmitted = null here! Keep choice locked in during review phase.
    // It will be cleared cleanly when the next question starts.
  }
}

function getRandomItem(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function showResultModal(isCorrect, pointsText, correctTextStr, funnyQuote, countdownSeconds = 15, targetEpochMs = null, isLastQ = false, isManual = false) {
  const overlay = document.getElementById('result-modal-overlay');
  const card = document.getElementById('result-modal-box');
  const icon = document.getElementById('result-modal-icon');
  const title = document.getElementById('result-modal-title');
  const scorePill = document.getElementById('result-modal-score');
  const correctTextEl = document.getElementById('result-correct-text');
  const quote = document.getElementById('result-modal-quote');
  const modalTimerVal = document.getElementById('modal-next-q-timer');

  if (!overlay || !card) return;

  const isManualModeActive = Boolean(isManual || hostGamePlayMode === 'Manual');

  document.body.classList.add('result-modal-open');

  if (isCorrect) {
    card.className = 'result-modal-card is-correct';
    if (icon) icon.textContent = '🎉';
    if (title) title.textContent = 'CORRECT! YOU GOT IT!';
    if (scorePill) scorePill.textContent = pointsText;
    try {
      confetti({
        particleCount: 80,
        spread: 90,
        origin: { y: 0.5 },
        colors: ['#10B981', '#00E5FF', '#FFD700', '#FF007A', '#FFFFFF']
      });
    } catch (_) {}
  } else {
    card.className = 'result-modal-card is-wrong';
    if (icon) icon.textContent = '❌';
    if (title) title.textContent = 'OOPS! YOU MISSED IT!';
    if (scorePill) scorePill.textContent = pointsText;
  }

  if (correctTextEl) correctTextEl.textContent = decodeHtmlEntities(correctTextStr);
  if (quote) quote.textContent = `"${funnyQuote}"`;

  const pill = document.querySelector('.next-q-countdown-pill');
  if (pill) {
    if (isManualModeActive) {
      pill.innerHTML = isLastQ
        ? `🎙️ Waiting for host for round results...`
        : `🎙️ Waiting for host for next question...`;
    } else if (isLastQ) {
      pill.innerHTML = `⏱️ Round Results in <strong id="modal-next-q-timer">${countdownSeconds}</strong>s...`;
    } else {
      pill.innerHTML = `⏳ Next Question in <strong id="modal-next-q-timer">${countdownSeconds}</strong>s...`;
    }
  }

  if (isManualModeActive) {
    clearInterval(modalCountdownInterval);
    // After 6 seconds, transition smoothly to the dedicated waiting screen
    modalCountdownInterval = setTimeout(() => {
      hideResultModal();
      if (!isLastQ) {
        showInterQuestionCountdown(null, true);
      }
    }, 6000);
  } else {
    const now = Date.now();
    let targetEpoch = targetEpochMs;
    if (!targetEpoch || (targetEpoch - now) <= 5000) {
      targetEpoch = now + Math.max(10, Math.round(countdownSeconds * 1000));
    }

    const updateModalCountdown = () => {
      const rem = Math.max(0, Math.ceil((targetEpoch - Date.now()) / 1000));
      const activeTimer = document.getElementById('modal-next-q-timer');
      if (activeTimer) activeTimer.textContent = rem;
      if (rem <= (isLastQ ? 0 : 5)) {
        clearInterval(modalCountdownInterval);
        hideResultModal();
        if (!isLastQ) {
          showInterQuestionCountdown(targetEpoch, false);
        }
      }
    };

    updateModalCountdown();
    clearInterval(modalCountdownInterval);
    modalCountdownInterval = setInterval(updateModalCountdown, 500);
  }

  overlay.classList.remove('hidden');
  // Tap-to-dismiss transitions to dedicated countdown screen (or hides if round ending)
  overlay.onclick = () => {
    clearInterval(modalCountdownInterval);
    clearTimeout(modalCountdownInterval);
    hideResultModal();
    if (!isLastQ) {
      showInterQuestionCountdown(targetEpochMs, isManualModeActive);
    }
  };
}

let playerInterQuestionInterval = null;

function showInterQuestionCountdown(targetEpochMs, isManual = false) {
  hideResultModal();
  clearInterval(playerInterQuestionInterval);

  const isManualModeActive = Boolean(isManual || hostGamePlayMode === 'Manual');

  const interQScreen = document.getElementById('player-inter-question-screen');
  const timerVal = document.getElementById('player-inter-q-timer');
  const subtextVal = document.getElementById('player-inter-q-subtext');
  const iconEl = interQScreen?.querySelector('.inter-q-icon');
  const labelEl = interQScreen?.querySelector('.inter-q-label');
  const qCard = document.querySelector('.player-question-card');
  const btnGrid = document.querySelector('.button-grid-2x2');

  // Immediately hide previous question and previous choices
  if (qCard) {
    qCard.classList.add('hidden');
    qCard.style.display = 'none';
  }
  if (btnGrid) {
    btnGrid.classList.add('hidden');
    btnGrid.style.display = 'none';
  }
  if (interQScreen) {
    interQScreen.classList.remove('hidden');
    interQScreen.style.display = 'flex';
  }

  const qNumInRound = ((currentQuestionIndex % 10) + 1);
  const nextQNum = qNumInRound < 10 ? qNumInRound + 1 : 1;
  const isLastQ = qNumInRound >= 10;

  if (isManualModeActive) {
    if (iconEl) iconEl.textContent = '🎙️';
    if (labelEl) labelEl.textContent = 'WAITING FOR HOST';
    if (timerVal) {
      timerVal.classList.add('is-manual');
      timerVal.textContent = isLastQ ? 'ROUND RESULTS SOON' : 'NEXT QUESTION SOON';
    }
    if (subtextVal) {
      subtextVal.textContent = isLastQ
        ? `Round ${currentRound} Complete • Host will reveal round results shortly`
        : `Round ${currentRound} • Waiting for host for Question ${nextQNum} of 10...`;
    }
    return;
  }

  if (iconEl) iconEl.textContent = '⏱️';
  if (labelEl) labelEl.textContent = 'NEXT QUESTION IN';
  if (timerVal) timerVal.classList.remove('is-manual');

  const now = Date.now();
  let targetEpoch = targetEpochMs;
  if (!targetEpoch || (targetEpoch - now) <= 0) {
    targetEpoch = now + 5000;
  }

  const updateCountdown = () => {
    const rem = Math.max(0, Math.ceil((targetEpoch - Date.now()) / 1000));
    if (timerVal) {
      timerVal.textContent = rem > 0 ? `${rem} SECS` : '0 SECS';
    }
    if (subtextVal) {
      subtextVal.textContent = rem > 0 
        ? (isLastQ 
            ? `Round ${currentRound} Final Question Complete • Preparing Results...` 
            : `Round ${currentRound} • Preparing Question ${nextQNum} of 10...`)
        : 'Loading next question...';
    }
    if (rem <= 0) {
      clearInterval(playerInterQuestionInterval);
      setTimeout(() => {
        if (currentGameState === 'QUESTION_REVIEW') {
          if (typeof triggerActiveSessionSync === 'function') {
            triggerActiveSessionSync();
          }
          broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });
        }
      }, 1500);
    }
  };

  updateCountdown();
  playerInterQuestionInterval = setInterval(updateCountdown, 500);
}

function hideInterQuestionCountdown() {
  clearInterval(playerInterQuestionInterval);
  const interQScreen = document.getElementById('player-inter-question-screen');
  const timerVal = document.getElementById('player-inter-q-timer');
  const labelEl = interQScreen?.querySelector('.inter-q-label');
  const iconEl = interQScreen?.querySelector('.inter-q-icon');
  const qCard = document.querySelector('.player-question-card');
  const btnGrid = document.querySelector('.button-grid-2x2');
  if (timerVal) timerVal.classList.remove('is-manual');
  if (iconEl) iconEl.textContent = '⏱️';
  if (labelEl) labelEl.textContent = 'NEXT QUESTION IN';
  if (interQScreen) {
    interQScreen.classList.add('hidden');
    interQScreen.style.display = 'none';
  }
  if (qCard) {
    qCard.classList.remove('hidden');
    qCard.style.display = '';
  }
  if (btnGrid) {
    btnGrid.classList.remove('hidden');
    btnGrid.style.display = '';
  }
}

function hideResultModal() {
  document.body.classList.remove('result-modal-open');
  const overlay = document.getElementById('result-modal-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.onclick = null;
  }
  clearInterval(modalCountdownInterval);
  clearTimeout(modalCountdownInterval);
}

// 7. MULTI-LAYER ROUND WINNER CELEBRATION MODAL WITH LIVE COUNTDOWN
let interRoundTargetEpochMs = 0;
let activeInterRoundCompletedNum = 0;
let hasTop3CelebrationCompletedForRound = 0;

function onRoundWinner(payload) {
  clearPauseAdTimeout();
  hideResultModal();
  hideInterQuestionCountdown();
  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  if (tvTimerRingColumn) {
    tvTimerRingColumn.classList.remove('hidden');
    tvTimerRingColumn.style.display = '';
  }
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
  if (tvTimerReadyBadge) {
    tvTimerReadyBadge.classList.add('hidden');
    tvTimerReadyBadge.style.display = 'none';
  }
  const tvTimerContainer = document.getElementById('tv-timer-container');
  if (tvTimerContainer) {
    tvTimerContainer.style.display = 'flex';
  }

  const rawCompleted = Number(payload?.completedRound || payload?.completed_round || payload?.roundNumber || payload?.round_number || 0);
  const rawNext = Number(payload?.nextRound || payload?.next_round || 0);
  const completedR = rawCompleted > 0 ? rawCompleted : (rawNext > 1 ? rawNext - 1 : Math.max(1, currentRound > 1 ? currentRound - 1 : 1));
  const nextR = rawNext > 0 ? rawNext : (completedR + 1);
  currentRound = nextR;

  // Update Host Mobile Stage Card
  const hostStageBadge = document.getElementById('host-stage-badge');
  const hostStageQCounter = document.getElementById('host-stage-q-counter');
  const btnSkip = document.getElementById('btn-skip-question');
  if (hostStageBadge) {
    hostStageBadge.className = 'stage-status-indicator stage-summary';
    hostStageBadge.textContent = '🏆 ROUND COMPLETED';
  }
  if (hostStageQCounter) {
    hostStageQCounter.textContent = `Round ${completedR} Complete! Round ${nextR} loading...`;
  }
  updatePlayerHeaderCard(nextR, null, 'Intermission');

  if (btnSkip) btnSkip.classList.add('hidden');

  let top3 = [];
  if (Array.isArray(payload?.top3Winners) && payload.top3Winners.length > 0) {
    top3 = payload.top3Winners;
  } else if (Array.isArray(payload?.top_3_winners) && payload.top_3_winners.length > 0) {
    top3 = payload.top_3_winners;
  } else if (Array.isArray(payload?.top3_winners) && payload.top3_winners.length > 0) {
    top3 = payload.top3_winners;
  } else if (Array.isArray(playersLeaderboard) && playersLeaderboard.length > 0) {
    top3 = playersLeaderboard.slice(0, 3);
  }

  // Filter out any fictitious players, strictly preserving all real players even with score 0
  top3 = top3.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));

  // If top3 is empty after filtering payload, fallback to sorting and filtering playersLeaderboard
  if (top3.length === 0 && Array.isArray(playersLeaderboard) && playersLeaderboard.length > 0) {
    const sorted = [...playersLeaderboard].sort((a, b) => (Number(b.score ?? b.cumulative_score ?? 0)) - (Number(a.score ?? a.cumulative_score ?? 0)));
    top3 = sorted.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname)).slice(0, 3);
  }

  // If still empty and currentPlayer is in the game, include currentPlayer
  if (top3.length === 0 && currentPlayer && currentPlayer.nickname && !isFictitiousPlayer(currentPlayer.nickname)) {
    top3 = [{
      nickname: currentPlayer.nickname,
      score: Number(currentPlayer.score || 0),
      cumulative_score: Number(currentPlayer.score || 0)
    }];
  }

  const tvWinnerOverlay = document.getElementById('tv-winner-modal-overlay');
  const playerWinnerOverlay = document.getElementById('player-winner-modal-overlay');

  const tvPodium1 = document.getElementById('tv-podium-1');
  const tvPodium2 = document.getElementById('tv-podium-2');
  const tvPodium3 = document.getElementById('tv-podium-3');
  const tvPodiumEmpty = document.getElementById('tv-podium-empty');

  const playerPodium1 = document.getElementById('player-podium-1');
  const playerPodium2 = document.getElementById('player-podium-2');
  const playerPodium3 = document.getElementById('player-podium-3');

  if (top3.length > 0) {
    if (tvPodiumEmpty) tvPodiumEmpty.style.display = 'none';

    const winner1 = top3[0];
    const winner2 = top3[1];
    const winner3 = top3[2];

    const tvW1Name = document.getElementById('tv-w1-name');
    const tvW1Score = document.getElementById('tv-w1-score');
    const tvW2Name = document.getElementById('tv-w2-name');
    const tvW2Score = document.getElementById('tv-w2-score');
    const tvW3Name = document.getElementById('tv-w3-name');
    const tvW3Score = document.getElementById('tv-w3-score');

    if (tvPodium1) {
      tvPodium1.style.display = 'flex';
      if (tvW1Name) tvW1Name.textContent = (winner1.nickname || '').toUpperCase();
      if (tvW1Score) tvW1Score.textContent = `${Number(winner1.score ?? winner1.cumulative_score ?? 0)} PTS`;
    }

    if (tvPodium2) {
      if (winner2) {
        tvPodium2.style.display = 'flex';
        if (tvW2Name) tvW2Name.textContent = (winner2.nickname || '').toUpperCase();
        if (tvW2Score) tvW2Score.textContent = `${Number(winner2.score ?? winner2.cumulative_score ?? 0)} PTS`;
      } else {
        tvPodium2.style.display = 'none';
      }
    }

    if (tvPodium3) {
      if (winner3) {
        tvPodium3.style.display = 'flex';
        if (tvW3Name) tvW3Name.textContent = (winner3.nickname || '').toUpperCase();
        if (tvW3Score) tvW3Score.textContent = `${Number(winner3.score ?? winner3.cumulative_score ?? 0)} PTS`;
      } else {
        tvPodium3.style.display = 'none';
      }
    }

    const pW1Name = document.getElementById('player-w1-name');
    const pW1Score = document.getElementById('player-w1-score');
    const pW2Name = document.getElementById('player-w2-name');
    const pW2Score = document.getElementById('player-w2-score');
    const pW3Name = document.getElementById('player-w3-name');
    const pW3Score = document.getElementById('player-w3-score');

    if (playerPodium1) {
      playerPodium1.style.display = 'flex';
      if (pW1Name) pW1Name.textContent = (winner1.nickname || '').toUpperCase();
      if (pW1Score) pW1Score.textContent = `${Number(winner1.score ?? winner1.cumulative_score ?? 0)} PTS`;
    }

    if (playerPodium2) {
      if (winner2) {
        playerPodium2.style.display = 'flex';
        if (pW2Name) pW2Name.textContent = (winner2.nickname || '').toUpperCase();
        if (pW2Score) pW2Score.textContent = `${Number(winner2.score ?? winner2.cumulative_score ?? 0)} PTS`;
      } else {
        playerPodium2.style.display = 'none';
      }
    }

    if (playerPodium3) {
      if (winner3) {
        playerPodium3.style.display = 'flex';
        if (pW3Name) pW3Name.textContent = (winner3.nickname || '').toUpperCase();
        if (pW3Score) pW3Score.textContent = `${Number(winner3.score ?? winner3.cumulative_score ?? 0)} PTS`;
      } else {
        playerPodium3.style.display = 'none';
      }
    }

    if (currentPlayer && currentPlayer.nickname) {
      const myWinner = top3.find(w => w && w.nickname && w.nickname.toLowerCase() === currentPlayer.nickname.toLowerCase());
      if (myWinner) {
        const topScore = Math.max(Number(currentPlayer.score || 0), Number(myWinner.score ?? myWinner.cumulative_score ?? 0));
        currentPlayer.score = topScore;
        const scoreVal = document.getElementById('player-score-val');
        if (scoreVal) scoreVal.textContent = topScore;
      }
    }
  } else {
    // If no players are registered yet, show placeholder rather than showing fictitious names
    if (tvPodiumEmpty) tvPodiumEmpty.style.display = 'block';
    if (tvPodium1) tvPodium1.style.display = 'none';
    if (tvPodium2) tvPodium2.style.display = 'none';
    if (tvPodium3) tvPodium3.style.display = 'none';
    if (playerPodium1) playerPodium1.style.display = 'none';
    if (playerPodium2) playerPodium2.style.display = 'none';
    if (playerPodium3) playerPodium3.style.display = 'none';
  }

  const tvNextRoundTimer = document.getElementById('tv-winner-next-round-timer');
  const playerWinnerTimer = document.getElementById('player-winner-next-round-timer') || document.getElementById('player-winner-next-timer');
  const tvWinnerTimerLabel = document.getElementById('tv-winner-timer-label') || document.querySelector('.tv-next-round-timer-box span');

  const isManualModeActive = Boolean(hostGamePlayMode === 'Manual' || payload?.game_play_mode === 'Manual');

  // Compute static intermission duration text
  const staticInterRoundSecs = Number(payload?.delaySeconds || payload?.delay_seconds || payload?.duration_seconds || selectedInterRoundDuration || 120);
  const staticMins = Math.max(1, Math.round(staticInterRoundSecs / 60));
  const staticTimeText = staticInterRoundSecs < 60
    ? `${staticInterRoundSecs} SECONDS`
    : `${staticMins} MINUTE${staticMins > 1 ? 'S' : ''}`;

  // Reset player sticker card timer so it doesn't show old question numbers
  const playerTimerVal = document.getElementById('player-timer-val');
  if (playerTimerVal) {
    playerTimerVal.textContent = '—';
  }

  // STATIC TIME DISPLAY UNDER TOP 3 LEADERBOARD (NO COUNTDOWN TIMER)
  if (isManualModeActive) {
    if (tvWinnerTimerLabel) tvWinnerTimerLabel.textContent = '🎙️ WAITING FOR HOST';
    if (tvNextRoundTimer) tvNextRoundTimer.textContent = `ROUND ${nextR} STARTING SOON`;
    if (playerWinnerTimer) playerWinnerTimer.textContent = 'WAIT';
  } else {
    if (tvWinnerTimerLabel) tvWinnerTimerLabel.textContent = '⏱️ NEXT ROUND';
    if (tvNextRoundTimer) tvNextRoundTimer.textContent = `WILL START IN ${staticTimeText}`;
    if (playerWinnerTimer) playerWinnerTimer.textContent = staticTimeText;
  }

  const winnerCountdownBox = document.querySelector('.next-round-countdown-box');
  if (winnerCountdownBox) {
    if (isManualModeActive) {
      winnerCountdownBox.innerHTML = `
        <div style="font-size: 13px; font-weight: 900; color: var(--accent-yellow); letter-spacing: 1.5px; text-transform: uppercase;">
          🎙️ WAITING FOR HOST
        </div>
        <div style="font-size: 26px; font-weight: 900; color: #fff; letter-spacing: 1px; margin-top: 6px;">
          ROUND ${nextR} STARTING SOON
        </div>
        <div style="font-size: 12px; color: rgba(255,255,255,0.7); margin-top: 4px; font-weight: 600;">
          Your live host will launch the next round
        </div>
      `;
    } else {
      winnerCountdownBox.innerHTML = `
        <div style="font-size: 13px; font-weight: 900; color: var(--accent-yellow); letter-spacing: 1.5px; text-transform: uppercase;">
          NEXT ROUND WILL START IN
        </div>
        <div style="font-size: 32px; font-weight: 900; color: #fff; letter-spacing: 2px; margin-top: 4px;">
          <span id="player-winner-next-round-timer">${staticTimeText}</span>
        </div>
      `;
    }
  }

  // Display static intermission duration on player question card
  const playerQuestionText = document.getElementById('player-question-text');
  const playerCategoryPill = document.getElementById('player-category-pill');
  const statusText = document.getElementById('status-text');
  const playerStatusBadge = document.getElementById('player-status-badge');

  if (playerQuestionText) {
    if (isManualModeActive) {
      playerQuestionText.innerHTML = `
        <div style="text-align:center; padding: 12px 0;">
          <div style="font-size:13px; font-weight:900; color:var(--accent-yellow); letter-spacing:1.5px; text-transform:uppercase; margin-bottom:8px;">🎙️ WAITING FOR HOST</div>
          <div style="font-size:26px; font-weight:900; color:#fff; letter-spacing:1px;" id="player-card-round-timer">ROUND ${nextR} STARTING SOON</div>
          <div style="font-size:13px; color:rgba(255,255,255,0.7); margin-top:8px; font-weight:600;">Round ${completedR} Complete • Host will launch Round ${nextR} shortly</div>
        </div>
      `;
    } else {
      playerQuestionText.innerHTML = `
        <div style="text-align:center; padding: 12px 0;">
          <div style="font-size:13px; font-weight:900; color:var(--accent-yellow); letter-spacing:1.5px; text-transform:uppercase; margin-bottom:8px;">ROUND ${nextR}</div>
          <div style="font-size:36px; font-weight:900; color:#fff; letter-spacing:2px;" id="player-card-round-timer">WILL START IN ${staticTimeText}</div>
          <div style="font-size:13px; color:rgba(255,255,255,0.7); margin-top:8px; font-weight:600;">Round ${completedR} Complete • Top 3 Leaders Shown on Screen</div>
        </div>
      `;
    }
  }
  if (playerCategoryPill) {
    playerCategoryPill.textContent = `ROUND ${completedR} COMPLETE`;
  }
  if (statusText) {
    statusText.textContent = isManualModeActive ? 'WAITING FOR HOST' : 'INTERMISSION';
  }
  if (playerStatusBadge) {
    playerStatusBadge.className = 'status-badge status-active';
    playerStatusBadge.innerHTML = isManualModeActive
      ? `<span id="status-icon">🎙️</span> <span id="status-text">WAITING FOR HOST FOR ROUND ${nextR}...</span>`
      : `<span id="status-icon">🏆</span> <span id="status-text">ROUND INTERMISSION • NEXT IN ${staticTimeText}</span>`;
  }

  currentGameState = 'ROUND_SUMMARY';
  activeInterRoundCompletedNum = completedR;

  let remWinnerSecs = staticInterRoundSecs;
  let targetEpoch = payload?.starts_at_epoch_ms || payload?.next_round_starts_at_epoch_ms;
  if (!targetEpoch && payload?.starts_at) {
    const parsed = typeof payload.starts_at === 'string' ? Date.parse(payload.starts_at) : Number(payload.starts_at);
    if (!isNaN(parsed)) targetEpoch = parsed;
  }
  if (!targetEpoch && payload?.timer_ends_at) {
    const parsed = typeof payload.timer_ends_at === 'string' ? Date.parse(payload.timer_ends_at) : Number(payload.timer_ends_at);
    if (!isNaN(parsed)) targetEpoch = parsed;
  }
  if (targetEpoch && targetEpoch > Date.now()) {
    interRoundTargetEpochMs = targetEpoch;
  } else if (remWinnerSecs > 0) {
    interRoundTargetEpochMs = Date.now() + remWinnerSecs * 1000;
  }

  // TOP 3 CELEBRATION, THEN AUTOMATICALLY GO TO AD SLIDES
  // Skip Top 3 overlay when there are no players, and cap duration on 30s breaks so user ads always display.
  const alreadyCompletedForThisRound = (hasTop3CelebrationCompletedForRound === completedR);

  if (!alreadyCompletedForThisRound && top3.length > 0) {
    if (tvWinnerOverlay) tvWinnerOverlay.classList.remove('hidden');
    if (playerWinnerOverlay) playerWinnerOverlay.classList.remove('hidden');

    if (!isTop3CelebrationActive || top3CelebrationEpochMs <= Date.now()) {
      isTop3CelebrationActive = true;
      const celebrationMs = (staticInterRoundSecs <= 30)
        ? Math.min(15000, Math.max(5000, Math.floor((staticInterRoundSecs * 1000) / 2)))
        : 30000;
      if (celebrationMs === 30000) {
        top3CelebrationEpochMs = Date.now() + 30000;
      } else {
        top3CelebrationEpochMs = Date.now() + celebrationMs;
      }
      clearTimeout(tvWinnerOverlayTimeout);
      tvWinnerOverlayTimeout = setTimeout(() => {
        isTop3CelebrationActive = false;
        top3CelebrationEpochMs = 0;
        hasTop3CelebrationCompletedForRound = completedR;
        if (tvWinnerOverlay) tvWinnerOverlay.classList.add('hidden');
        if (playerWinnerOverlay) playerWinnerOverlay.classList.add('hidden');
        currentAdSlideIndex = 0;
        syncTvSignageDisplay(true);

        const hostStageBadge = document.getElementById('host-stage-badge');
        const hostStageQCounter = document.getElementById('host-stage-q-counter');
        if (hostStageBadge && (hostEngineState === 'ROUND_SUMMARY' || currentGameState === 'ROUND_SUMMARY')) {
          hostStageBadge.textContent = '📺 SPONSOR ADS RUNNING';
        }
        if (hostStageQCounter && (hostEngineState === 'ROUND_SUMMARY' || currentGameState === 'ROUND_SUMMARY')) {
          hostStageQCounter.textContent = `Sponsor ads displaying on TV. Round ${nextR} will start in ${staticTimeText}.`;
        }
        updateHostManualModalUI();
      }, celebrationMs);
    }
  } else {
    // Celebration already finished (or no players on leaderboard): show sponsor ads immediately without resetting active rotation
    isTop3CelebrationActive = false;
    top3CelebrationEpochMs = 0;
    hasTop3CelebrationCompletedForRound = completedR;
    if (tvWinnerOverlay) tvWinnerOverlay.classList.add('hidden');
    if (playerWinnerOverlay) playerWinnerOverlay.classList.add('hidden');
    syncTvSignageDisplay(false);
  }

  currentQuestionData = null;
  hideResultModal();
  hideInterQuestionCountdown();
  const btnTvBack = document.getElementById('btn-tv-back');
  if (btnTvBack) btnTvBack.classList.remove('question-hidden');

  const answerBtns = document.querySelectorAll('.btn-answer');
  answerBtns.forEach(btn => {
    btn.disabled = true;
    btn.classList.remove('selected', 'unselected', 'review-correct', 'review-wrong');
  });

  // NO COUNTDOWN TICKING UNDER TOP 3 OR INTERMISSION BANNERS
  clearInterval(winnerCountdownInterval);
  winnerCountdownInterval = setInterval(() => {
    const nowMs = Date.now();
    const currentSecs = interRoundTargetEpochMs ? Math.max(0, Math.ceil((interRoundTargetEpochMs - nowMs) / 1000)) : Math.max(0, --remWinnerSecs);

    // Keep top 3 next round timer labels strictly static (no countdown)
    if (tvWinnerTimerLabel) {
      tvWinnerTimerLabel.textContent = isManualModeActive ? '🎙️ WAITING FOR HOST' : '⏱️ NEXT ROUND';
    }
    if (tvNextRoundTimer) {
      tvNextRoundTimer.textContent = isManualModeActive 
        ? `ROUND ${nextR} STARTING SOON` 
        : `WILL START IN ${staticTimeText}`;
    }
    if (playerWinnerTimer) {
      playerWinnerTimer.textContent = isManualModeActive ? 'WAIT' : staticTimeText;
    }
    const cardTimer = document.getElementById('player-card-round-timer');
    if (cardTimer) {
      cardTimer.textContent = isManualModeActive ? `ROUND ${nextR} STARTING SOON` : `WILL START IN ${staticTimeText}`;
    }

    // Static display on TV promo banner and ad signage (no ticking seconds)
    const promoFluctuating = document.getElementById('promo-fluctuating-text') || document.querySelector('.promo-cta-box-centered .fluctuating-text');
    if (promoFluctuating) {
      if (isManualModeActive) {
        promoFluctuating.textContent = `ROUND ${nextR} • WAITING FOR HOST TO START`;
      } else {
        promoFluctuating.textContent = `ROUND ${completedR} COMPLETE • NEXT ROUND WILL START IN ${staticTimeText}`;
      }
      promoFluctuating.style.color = 'var(--accent-yellow)';
    }

    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    const tvAdTimer = document.getElementById('tv-ad-round-timer');
    if (tvAdBanner && !isTop3CelebrationActive) {
      tvAdBanner.classList.remove('hidden');
      if (isManualModeActive) {
        tvAdBanner.innerHTML = `<span>🎙️ ROUND ${nextR}</span> <strong id="tv-ad-round-timer" style="color: #fff; font-weight: 900;">WAITING FOR HOST</strong>`;
      } else {
        if (tvAdTimer) tvAdTimer.textContent = `WILL START IN ${staticTimeText}`;
      }
    } else if (tvAdBanner && isTop3CelebrationActive) {
      tvAdBanner.classList.add('hidden');
    }

    if (currentSecs <= 0 && !isManualModeActive) {
      clearInterval(winnerCountdownInterval);
      winnerCountdownInterval = null;
      hideWinnerModals();
      if (currentGameState === 'ROUND_SUMMARY') {
        currentGameState = 'COUNTDOWN';
      }
      if (promoFluctuating) promoFluctuating.textContent = 'STARTING NEXT ROUND...';

      // Immediately request state sync from host / TV display
      broadcastRealtimeEvent('request_state_sync', {
        room_code: currentRoomCode,
        client: 'player',
        timestamp: Date.now()
      });
      if (typeof triggerActiveSessionSync === 'function') {
        triggerActiveSessionSync();
      }
    }
  }, 1000);

  const roundNum = Number(payload?.roundNumber || payload?.round_number || currentRound || 1);
  const fanfareKey = `round_${roundNum}`;
  const nowMs = Date.now();
  if (lastFanfareCelebrationKey !== fanfareKey || (nowMs - lastFanfarePlayEpoch) > 15000) {
    lastFanfareCelebrationKey = fanfareKey;
    lastFanfarePlayEpoch = nowMs;
    confetti({ particleCount: 120, spread: 100, origin: { y: 0.5 } });
    playSound('fanfare');
  }
}

function hideWinnerModals() {
  const tvWinnerOverlay = document.getElementById('tv-winner-modal-overlay');
  const playerWinnerOverlay = document.getElementById('player-winner-modal-overlay');
  const tvPodiumEmpty = document.getElementById('tv-podium-empty');

  isTop3CelebrationActive = false;
  top3CelebrationEpochMs = 0;
  clearTimeout(tvWinnerOverlayTimeout);
  if (tvWinnerOverlay) tvWinnerOverlay.classList.add('hidden');
  if (playerWinnerOverlay) playerWinnerOverlay.classList.add('hidden');
  if (tvPodiumEmpty) tvPodiumEmpty.style.display = 'none';
  if (currentGameState !== 'ROUND_SUMMARY') {
    clearInterval(winnerCountdownInterval);
    hasTop3CelebrationCompletedForRound = 0;
    activeInterRoundCompletedNum = 0;
    const promoFluctuating = document.getElementById('promo-fluctuating-text') || document.querySelector('.promo-cta-box-centered .fluctuating-text');
    if (promoFluctuating) {
      promoFluctuating.textContent = 'WAITING FOR HOST TO START GAME';
      promoFluctuating.style.color = '';
    }
    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    if (tvAdBanner) tvAdBanner.classList.add('hidden');
  }
}

function onRoundSummary(payload) {
  hideResultModal();
  hideInterQuestionCountdown();
}

// 8. PLAYER CONTROLLER HANDLER WITH SPEED BONUS & STREAK MULTIPLIER SCORING
function initPlayerControls() {
  const formJoin = document.getElementById('form-player-join');
  const btnJoin = document.getElementById('btn-player-join');
  const playerEntryScreen = document.getElementById('player-entry-screen');
  const playerControllerScreen = document.getElementById('player-controller-screen');
  const playerDispNickname = document.getElementById('player-disp-nickname');
  const playerDispRoom = document.getElementById('player-disp-room');
  const answerBtns = document.querySelectorAll('.btn-answer');
  const nicknameInput = document.getElementById('input-nickname');

  if (nicknameInput) {
    nicknameInput.value = '';
    nicknameInput.addEventListener('input', () => {
      const val = nicknameInput.value;
      if (val && val.length > 0) {
        const formatted = val.replace(/\b([a-z])/g, char => char.toUpperCase());
        if (formatted !== val) {
          const start = nicknameInput.selectionStart;
          const end = nicknameInput.selectionEnd;
          nicknameInput.value = formatted;
          nicknameInput.setSelectionRange(start, end);
        }
      }
    });
  }

  function doJoin() {
    const roomInput = document.getElementById('input-room-code');

    const enteredRoom = (roomInput?.value || '').trim();
    if (enteredRoom) {
      currentRoomCode = enteredRoom.toUpperCase().replace(/[^A-Z0-9-]/g, '');
      rebindBroadcastChannelForRoom(currentRoomCode);
    }

    const rawNick = (nicknameInput?.value || '').trim();
    if (rawNick && isFictitiousPlayer(rawNick)) {
      alert('This name is reserved for the Host. Please choose a different nickname to play!');
      return;
    }
    const formattedNick = formatPlayerNickname(rawNick);
    const nickname = formattedNick || `Player_${Math.floor(Math.random() * 900 + 100)}`;

    safeStorage.setItem('bar_trivia_player_nickname', nickname);
    safeStorage.setItem('bar_trivia_current_room', currentRoomCode);

    currentPlayer = { nickname, score: 0, streak: 0 };
    if (playerDispNickname) playerDispNickname.textContent = nickname.toUpperCase();
    updatePlayerHeaderCard(currentRound, null, 'Ready');
    const playerTimerVal = document.getElementById('player-timer-val');
    if (playerTimerVal) {
      playerTimerVal.textContent = selectedQuestionDuration || 20;
    }

    if (playerEntryScreen) {
      playerEntryScreen.classList.add('hidden');
      playerEntryScreen.style.display = 'none';
    }
    if (playerControllerScreen) {
      playerControllerScreen.classList.remove('hidden');
      playerControllerScreen.style.display = 'flex';
    }

    // Re-initialize Realtime connection for this specific room code
    initRealtimeEngine();

    // Acquire screen wake lock so player's phone screen doesn't turn off
    requestScreenWakeLock();

    // Broadcast join immediately and retry with intervals to ensure MQTT delivery
    const sendJoinBroadcast = () => {
      if (!currentPlayer || !currentPlayer.nickname || isFictitiousPlayer(currentPlayer.nickname)) return;
      broadcastRealtimeEvent('player_joined', {
        nickname: currentPlayer.nickname,
        score: Number(currentPlayer.score ?? 0),
        room_code: currentRoomCode,
      });
      safeSupabaseWrite(() => supabase.from('players').update({
        cumulative_score: Number(currentPlayer.score ?? 0),
        is_connected: true,
        updated_at: new Date().toISOString()
      }).eq('room_code', currentRoomCode.toUpperCase()).ilike('nickname', currentPlayer.nickname));
    };
    sendJoinBroadcast();
    setTimeout(sendJoinBroadcast, 800);

    broadcastRealtimeEvent('request_state_sync', { room_code: currentRoomCode });
    onPlayerJoined(currentPlayer);

    if (currentQuestionData) {
      const now = Date.now();
      const remainingMs = timerEndsAtGlobalMs > 0 ? (timerEndsAtGlobalMs - now) : 0;
      const remSecs = remainingMs > 3000
        ? Math.ceil(remainingMs / 1000)
        : (remainingTimerSeconds > 3 ? remainingTimerSeconds : (Number(selectedQuestionDuration) || 20));
      onQuestionStart({
        questionData: currentQuestionData,
        roundNumber: currentRound,
        questionNumberInRound: (currentQuestionIndex % 10) + 1,
        durationSeconds: remSecs,
        difficulty: selectedDifficulty,
      });
    }

    let lastPlayerHeartbeatMs = Date.now();
    async function syncSessionFromSupabase() {
      // Lightweight 30s presence heartbeat (prevents O(N^2) broadcast storm)
      if (currentPlayer && currentPlayer.nickname && !isFictitiousPlayer(currentPlayer.nickname) && (Date.now() - lastPlayerHeartbeatMs) >= 30000) {
        lastPlayerHeartbeatMs = Date.now();
        sendJoinBroadcast();
      }
      if (!isSupabaseReachable()) return;

      try {
        const code = (currentRoomCode || 'TRIV').trim().toUpperCase();
        let { data, error } = await supabase.from('game_sessions')
          .select('*')
          .eq('room_code', code)
          .order('updated_at', { ascending: false })
          .limit(1);

        const session = (data && data.length > 0) ? data[0] : null;
        if (session) {
          if (session.leaderboard_cleared_at) {
            const sClearMs = Date.parse(session.leaderboard_cleared_at);
            if (!isNaN(sClearMs) && sClearMs > lastLeaderboardClearedEpoch) {
              onLeaderboardCleared({ timestamp: sClearMs });
            }
          }
          if (session.is_sound_effects_enabled !== undefined) {
            setSoundEffectsEnabled(Boolean(session.is_sound_effects_enabled), false);
          } else if (session.is_sound_enabled !== undefined) {
            setSoundEffectsEnabled(Boolean(session.is_sound_enabled), false);
          }
          if (session.is_ad_mode_active !== undefined && session.is_ad_mode_active !== null) {
            const adActive = Boolean(session.is_ad_mode_active);
            if (isAdModeActive !== adActive) {
              isAdModeActive = adActive;
              safeStorage.setItem('bar_trivia_ad_mode_active', String(isAdModeActive));
              syncTvSignageDisplay();
            }
          }
          if (session.ad_slide_duration_seconds !== undefined && session.ad_slide_duration_seconds !== null) {
            const remoteDur = parseInt(session.ad_slide_duration_seconds, 10);
            if (!isNaN(remoteDur) && remoteDur > 0 && remoteDur !== adSlideDurationSeconds) {
              adSlideDurationSeconds = remoteDur;
              safeStorage.setItem('bar_trivia_ad_duration', String(adSlideDurationSeconds));
              const allSlides = getAllActiveAdSlides();
              const isIntermission = currentGameState === 'ROUND_SUMMARY' || (typeof hostEngineState !== 'undefined' && hostEngineState === 'ROUND_SUMMARY');
              const tvScreen = document.getElementById('tv-ad-signage-screen');
              const isShowingAds = (isAdModeActive || isIntermission || (tvScreen && !tvScreen.classList.contains('hidden')));
              if (isShowingAds && allSlides && allSlides.length > 0) {
                startTvAdSignageRotation();
              }
            }
          }
          if (Array.isArray(session.ad_slides) && !isAdSlidesWriteInFlight && (Date.now() - lastLocalAdSlidesMutationMs) >= 8000) {
            const remoteSlides = session.ad_slides;
            if (remoteSlides.length === 0 && customAdSlides && customAdSlides.length > 0 && (Date.now() - lastLocalAdSlidesMutationMs) < 30000) {
              // Grace period while freshly synced slides settle
            } else {
              const isDifferent = !customAdSlides || customAdSlides.length !== remoteSlides.length ||
                remoteSlides.some((s, idx) => !customAdSlides[idx] || (customAdSlides[idx].id || customAdSlides[idx].dataUrl) !== (s.id || s.dataUrl));
              if (isDifferent) {
                customAdSlides = remoteSlides;
                if (customAdSlides.length === 0) {
                  currentAdSlideIndex = 0;
                  idbAdStorage.clearSlides().catch(() => {});
                  safeStorage.removeItem('bar_trivia_custom_ad_slides');
                  safeStorage.removeItem('bar_trivia_ad_slides_fallback');
                } else {
                  idbAdStorage.saveSlides(customAdSlides).catch(() => {});
                }
                renderHostAdGallery();
                syncTvSignageDisplay(true);
              }
            }
          }
          if (session.status === 'paused') {
            if (currentGameState !== 'PAUSED') {
              onGamePaused({
                remaining_question_seconds: session.remaining_question_seconds,
                round_number: session.current_round,
                question_index: session.current_question_index,
              });
            }
          } else if (session.status === 'resuming') {
            if (currentGameState === 'PAUSED') {
              onGameResuming({
                starts_at_epoch_ms: session.starts_at,
                remaining_question_seconds: session.remaining_question_seconds,
                round_number: session.current_round,
                question_index: session.current_question_index,
              });
            }
          }
          const rNum = Number(session.current_round || session.round_number || 0);
          if (rNum > 0) {
            if (session.status === 'pre_game_countdown') {
              currentRound = rNum;
              currentQuestionIndex = (rNum - 1) * 10;
            } else if (session.status === 'question_active' || session.status === 'active_reading') {
              currentRound = rNum;
            }
          }
          if (session.status === 'pre_game_countdown') {
            let startsAt = session.starts_at;
            if (typeof startsAt === 'string') {
              const parsed = Date.parse(startsAt);
              startsAt = !isNaN(parsed) ? parsed : Number(startsAt);
            } else if (startsAt) {
              startsAt = Number(startsAt);
            }
            startsAt = startsAt || Date.now();
            const rem = Math.max(1, Math.ceil((startsAt - Date.now()) / 1000));
            handleIncomingPreGameCountdown({ countdown_seconds: rem, starts_at_epoch_ms: startsAt, round_number: rNum || currentRound, genre: session.genre });
          } else if ((session.status === 'question_active' || session.status === 'active_reading') && session.question_data) {
            const isIntermissionActive = currentGameState === 'ROUND_SUMMARY' || hostEngineState === 'ROUND_SUMMARY';
            const sessionRound = Number(session.current_round || session.round_number || session.question_data.round_number || session.question_data.roundNumber || currentRound);
            if (isIntermissionActive) {
              if (sessionRound < currentRound) {
                return;
              }
              currentGameState = 'QUESTION_ACTIVE';
              clearInterval(winnerCountdownInterval);
              winnerCountdownInterval = null;
              hideWinnerModals();
            }
            const qData = session.question_data;
            const now = Date.now();
            let endsAt = session.timer_ends_at;
            if (typeof endsAt === 'string') {
              const parsed = Date.parse(endsAt);
              endsAt = !isNaN(parsed) ? parsed : Number(endsAt);
            } else if (endsAt) {
              endsAt = Number(endsAt);
            }
            if (session.game_play_mode) {
              hostGamePlayMode = session.game_play_mode;
            }
            const dur = Math.max(5, Number(session.duration_seconds || session.time_limit_seconds || selectedQuestionDuration || 20));
            const isReadingPhase = session.status === 'active_reading';
            // If question_active timer has already expired in the DB, do NOT fabricate a new deadline or restart the question!
            if (!isReadingPhase && endsAt && !isNaN(endsAt) && endsAt <= now) {
              return;
            }
            if (isReadingPhase) {
              endsAt = 0;
            } else if (!endsAt || isNaN(endsAt)) {
              endsAt = now + (dur * 1000);
            }
            if (isReadingPhase || endsAt > now) {
              const sessionQIdx = Number(session.current_question_index || 0);
              const curQIdx = (currentQuestionIndex !== null && currentQuestionIndex !== undefined) ? currentQuestionIndex + 1 : 0;
              const qText = decodeHtmlEntities(qData.text || qData.question || qData.question_text || '');
              const curText = currentQuestionData ? decodeHtmlEntities(currentQuestionData.text || currentQuestionData.question || currentQuestionData.question_text || '') : '';
              
              const playerQElem = document.getElementById('player-question-text');
              const isUiWaiting = !playerQElem ||
                playerQElem.textContent.includes('Waiting for next question') ||
                playerQElem.textContent.toLowerCase().includes('waiting for host') ||
                playerQElem.textContent.includes('Get ready') ||
                playerQElem.textContent.includes('STARTING IN') ||
                playerQElem.textContent.includes('NEXT ROUND') ||
                playerQElem.textContent.trim() === '';

              const isSameQ = Boolean(currentQuestionData) && (
                (qData.id && currentQuestionData.id && String(qData.id) === String(currentQuestionData.id)) ||
                (qText && curText && qText.trim() !== '' && qText.trim() === curText.trim())
              );

              const isDifferentQ = !currentQuestionData || !isSameQ || isUiWaiting;

              if (isDifferentQ) {
                hideResultModal();
                hideInterQuestionCountdown();
                handleIncomingQuestionStart({
                  ...qData,
                  question_index: session.current_question_index || 1,
                  cumulative_question_index: session.current_question_index || 1,
                  round_number: sessionRound,
                  roundNumber: sessionRound,
                  duration_seconds: dur,
                  totalTimerDuration: dur,
                  timer_ends_at_epoch_ms: isReadingPhase ? 0 : endsAt,
                  timer_state: isReadingPhase ? 'idle' : 'running',
                  question_phase: isReadingPhase ? 'reading' : 'active',
                  game_play_mode: session.game_play_mode || hostGamePlayMode || 'Manual',
                  timestamp: now,
                  sent_at_epoch_ms: now,
                });
              } else {
                const qNum = ((session.current_question_index - 1) % 10) + 1;
                updatePlayerHeaderCard(currentRound, qNum);
              }
            }
          } else if (session.status === 'round_summary' || session.status === 'inter_round') {
            const sessionNextR = Number(session.current_round || 0);
            const sessionCompletedR = Number(session.round_number || (sessionNextR > 1 ? sessionNextR - 1 : 1));
            const nextR = sessionNextR > sessionCompletedR ? sessionNextR : (sessionCompletedR + 1);
            let endsAt = session.timer_ends_at || session.starts_at;
            let targetEpoch = null;
            if (typeof endsAt === 'string') {
              const parsed = Date.parse(endsAt);
              targetEpoch = !isNaN(parsed) ? parsed : Number(endsAt);
            } else if (endsAt) {
              targetEpoch = Number(endsAt);
            }
            if (targetEpoch && session.updated_at) {
              const sentMs = Date.parse(session.updated_at);
              if (!isNaN(sentMs) && sentMs > 0) {
                const skew = Date.now() - sentMs;
                if (Math.abs(skew) >= 1500 && Math.abs(skew) < 300000) {
                  targetEpoch += skew;
                }
              }
            }
            const rem = targetEpoch ? Math.max(0, Math.ceil((targetEpoch - Date.now()) / 1000)) : (Number(session.duration_seconds) || 120);
            if (currentGameState !== 'ROUND_SUMMARY' || !winnerCountdownInterval) {
              onRoundWinner({
                top3Winners: playersLeaderboard.slice(0, 3),
                delaySeconds: rem,
                starts_at_epoch_ms: targetEpoch,
                completedRound: sessionCompletedR,
                nextRound: nextR,
                roundNumber: sessionCompletedR,
              });
            }
          }

          if (currentPlayer && currentPlayer.nickname) {
            const myRow = playersLeaderboard.find(p => p.nickname.toLowerCase() === currentPlayer.nickname.toLowerCase());
            if (myRow) {
              const myTop = Math.max(Number(currentPlayer.score || 0), Number(myRow.cumulative_score || myRow.score || 0));
              if (myTop > Number(currentPlayer.score || 0)) {
                currentPlayer.score = myTop;
                const scoreVal = document.getElementById('player-score-val');
                if (scoreVal) scoreVal.textContent = myTop;
              }
            }
          }
        }
      } catch (err) {
        markSupabaseUnreachable(err);
      }
    }

    function checkActiveGameSession() {
      if (currentGameState === 'EXITED') return;
      syncSessionFromSupabase();
    }

    triggerActiveSessionSync = checkActiveGameSession;
    checkActiveGameSession();
    if (playerSessionSyncInterval) clearInterval(playerSessionSyncInterval);
    playerSessionSyncInterval = setInterval(checkActiveGameSession, 2000);
  }

  formJoin?.addEventListener('submit', (e) => {
    e.preventDefault();
    doJoin();
  });

  btnJoin?.addEventListener('click', (e) => {
    e.preventDefault();
    doJoin();
  });

  answerBtns.forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      // Guard: Only allow choosing if player is registered and hasn't already submitted
      if (!currentPlayer || playerChoiceSubmitted !== null) return;

      const choice = (btn.dataset.choice || '').toUpperCase();
      playerChoiceSubmitted = choice;
      playerScoreAtSubmission = Number(currentPlayer.score || 0);

      // Haptic feedback (buzzer vibration on mobile devices)
      if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try { navigator.vibrate(45); } catch (_) {}
      }
      playSound('tap');

      // Lock visually: highlight selected and dim unselected
      answerBtns.forEach(b => {
        const bChoice = (b.dataset.choice || '').toUpperCase();
        if (bChoice === choice) {
          b.classList.add('selected');
          b.classList.remove('unselected');
        } else {
          b.classList.add('unselected');
          b.classList.remove('selected');
        }
        b.disabled = true;
      });

      const playerStatusBadge = document.getElementById('player-status-badge');
      if (playerStatusBadge) {
        playerStatusBadge.className = 'status-badge status-locked';
        playerStatusBadge.innerHTML = `<span id="status-icon">🔒</span> LOCKED IN: Option ${choice}`;
      }

      broadcastRealtimeEvent('answer_submitted', {
        nickname: currentPlayer.nickname,
        selected_option: choice,
        score: Number(currentPlayer.score ?? 0),
      });
    };
  });
}

function onPlayerJoined(player) {
  if (!player || !player.nickname || isFictitiousPlayer(player.nickname)) return;
  if (lastLeaderboardClearedEpoch > 0 && player.timestamp && player.timestamp <= lastLeaderboardClearedEpoch) {
    return;
  }
  player.nickname = formatPlayerNickname(player.nickname);
  const initialScore = Number(player.score ?? player.cumulative_score ?? 0);
  let rosterChanged = false;
  const idx = playersLeaderboard.findIndex(p => p.nickname.toLowerCase() === player.nickname.toLowerCase());
  if (idx === -1) {
    playersLeaderboard.push({
      id: player.id || player.nickname,
      player_uid: player.player_uid || player.nickname,
      room_code: currentRoomCode,
      nickname: player.nickname,
      score: initialScore,
      cumulative_score: initialScore,
      streak: player.streak || 0,
      is_connected: true
    });
    rosterChanged = true;
  } else {
    playersLeaderboard[idx].is_connected = true;
    const prevScore = Number(playersLeaderboard[idx].score || 0);
    // Preserve existing score when player refreshes/rejoins with initialScore === 0
    if (initialScore > prevScore) {
      playersLeaderboard[idx].score = initialScore;
      playersLeaderboard[idx].cumulative_score = initialScore;
      rosterChanged = true;
    }
  }

  renderLeaderboard();
  const activeView = document.body.getAttribute('data-view');
  if (rosterChanged && (isLocalHostEngineMaster || activeView === 'host' || activeView === 'tv')) {
    channel.postMessage({ type: 'LEADERBOARD_UPDATED', payload: { leaderboard: playersLeaderboard } });
    broadcastRealtimeEvent('leaderboard_updated', {
      players: playersLeaderboard,
      leaderboard: playersLeaderboard,
      room_code: currentRoomCode
    });
  }

  updateHostEngineUI(isAutomatedEngineRunning ? 'IN PROGRESS' : 'NOT STARTED');
}

function onAnswerSubmitted(payload) {
  if (!payload) return;
  const nick = payload.nickname || payload.player?.nickname;
  const choice = (payload.selected_option || payload.choice || '').toUpperCase().trim();
  if (!nick || !choice) return;

  const existingPlayer = playersLeaderboard.find(p => p.nickname.toLowerCase() === nick.toLowerCase());
  const scoreAtSubmission = existingPlayer ? Number(existingPlayer.score || 0) : Number(payload.score || 0);

  currentQuestionAnswers[nick.toLowerCase()] = {
    nickname: nick,
    choice: choice,
    scoreAtSubmission: scoreAtSubmission,
    timestamp: payload.timestamp || Date.now(),
    graded: false,
  };
  console.log(`[Host/TV] Player ${nick} answer recorded: ${choice}`);
}

function onPlayerScoreUpdated(payload) {
  if (!payload) return;
  const nick = payload.nickname || payload.player?.nickname;
  if (!nick || isFictitiousPlayer(nick)) return;
  const incScore = Number(payload.score ?? payload.cumulative_score ?? 0);
  const idx = playersLeaderboard.findIndex(p => p.nickname.toLowerCase() === nick.toLowerCase());
  if (idx >= 0) {
    playersLeaderboard[idx].score = Math.max(Number(playersLeaderboard[idx].score || 0), incScore);
    playersLeaderboard[idx].cumulative_score = Math.max(Number(playersLeaderboard[idx].cumulative_score || 0), incScore);
    if (payload.streak !== undefined) playersLeaderboard[idx].streak = payload.streak;
    playersLeaderboard[idx].is_connected = true;
  } else {
    playersLeaderboard.push({
      id: nick,
      player_uid: nick,
      room_code: currentRoomCode,
      nickname: nick,
      score: incScore,
      cumulative_score: incScore,
      streak: payload.streak || 0,
      is_connected: true,
    });
  }

  if (currentPlayer && currentPlayer.nickname && currentPlayer.nickname.toLowerCase() === nick.toLowerCase()) {
    currentPlayer.score = Math.max(Number(currentPlayer.score || 0), incScore);
    if (payload.streak !== undefined) currentPlayer.streak = payload.streak;
    const scoreVal = document.getElementById('player-score-val');
    if (scoreVal) scoreVal.textContent = currentPlayer.score;
  }

  playersLeaderboard.sort((a, b) => (b.cumulative_score || b.score || 0) - (a.cumulative_score || a.score || 0));
  renderLeaderboard();
}

function mergeIncomingLeaderboard(list) {
  if (!Array.isArray(list)) return;
  if (list.length === 0) {
    playersLeaderboard = [];
    if (currentPlayer) {
      currentPlayer.score = 0;
      currentPlayer.streak = 0;
      const scoreVal = document.getElementById('player-score-val');
      if (scoreVal) scoreVal.textContent = '0';
    }
    renderLeaderboard();
    renderHostPlayersRoster();
    return;
  }
  const valid = list
    .filter(p => {
      if (!p || !p.nickname || isFictitiousPlayer(p.nickname)) return false;
      if (lastLeaderboardClearedEpoch > 0 && p.updated_at) {
        const uMs = Date.parse(p.updated_at);
        if (!isNaN(uMs) && uMs <= lastLeaderboardClearedEpoch) return false;
      }
      return true;
    })
    .map(p => ({
      ...p,
      nickname: formatPlayerNickname(p.nickname),
      score: Number(p.score ?? p.cumulative_score ?? 0),
      cumulative_score: Number(p.score ?? p.cumulative_score ?? 0),
    }));

  valid.forEach(incoming => {
    const idx = playersLeaderboard.findIndex(p => p.nickname.toLowerCase() === incoming.nickname.toLowerCase());
    if (idx >= 0) {
      playersLeaderboard[idx] = {
        ...playersLeaderboard[idx],
        ...incoming,
        score: Math.max(Number(playersLeaderboard[idx].score || 0), Number(incoming.score || 0)),
        cumulative_score: Math.max(Number(playersLeaderboard[idx].cumulative_score || 0), Number(incoming.cumulative_score || 0)),
        is_connected: incoming.is_connected !== false,
      };
    } else {
      playersLeaderboard.push(incoming);
    }
  });

  if (currentPlayer && currentPlayer.nickname && !isFictitiousPlayer(currentPlayer.nickname)) {
    const myIdx = playersLeaderboard.findIndex(p => p.nickname.toLowerCase() === currentPlayer.nickname.toLowerCase());
    if (myIdx >= 0) {
      const topScore = Math.max(
        Number(currentPlayer.score || 0),
        Number(playersLeaderboard[myIdx].score || 0),
        Number(playersLeaderboard[myIdx].cumulative_score || 0)
      );
      currentPlayer.score = topScore;
      playersLeaderboard[myIdx].score = topScore;
      playersLeaderboard[myIdx].cumulative_score = topScore;
      const scoreVal = document.getElementById('player-score-val');
      if (scoreVal) scoreVal.textContent = topScore;
    } else {
      playersLeaderboard.push({
        id: currentPlayer.nickname,
        player_uid: currentPlayer.nickname,
        room_code: currentRoomCode,
        nickname: currentPlayer.nickname,
        score: Number(currentPlayer.score ?? 0),
        cumulative_score: Number(currentPlayer.score ?? 0),
        streak: currentPlayer.streak || 0,
        is_connected: true
      });
    }
  }

  playersLeaderboard.sort((a, b) => (b.cumulative_score || b.score || 0) - (a.cumulative_score || a.score || 0));
  renderLeaderboard();
}

function onGamePaused(payload) {
  const wasAlreadyPaused = (currentGameState === 'PAUSED');
  isAutomatedEngineRunning = false;
  isLocalHostEngineMaster = false;
  currentGameState = 'PAUSED';
  lastLocalPauseEpochMs = Date.now();
  if (!wasAlreadyPaused) {
    pausedHostEngineState = hostEngineState || 'QUESTION_ACTIVE';
    pausedQuestionData = currentQuestionData;
    pausedQuestionIndex = currentQuestionIndex;
    pausedRound = currentRound;
  }
  if (payload?.remaining_question_seconds) {
    pausedRemainingQuestionSeconds = Number(payload.remaining_question_seconds);
  } else if (timerEndsAtGlobalMs > Date.now()) {
    pausedRemainingQuestionSeconds = Math.max(1, Math.ceil((timerEndsAtGlobalMs - Date.now()) / 1000));
  } else if (remainingTimerSeconds > 0) {
    pausedRemainingQuestionSeconds = remainingTimerSeconds;
  }
  timerEndsAtGlobalMs = 0;
  hostTargetEpochMs = 0;
  clearInterval(countdownInterval);
  clearInterval(modalCountdownInterval);
  clearInterval(tvNextQCountdownInterval);
  clearInterval(winnerCountdownInterval);
  clearInterval(playerInterQuestionInterval);
  updateHostEngineUI('PAUSED');
  const pausedAt = payload?.paused_at_epoch_ms || payload?.paused_at || payload?.timestamp || Date.now();
  handlePauseAdTimeout(pausedAt);
  syncTvSignageDisplay(!wasAlreadyPaused);

  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  if (tvTimerRingColumn) {
    tvTimerRingColumn.classList.remove('hidden');
    tvTimerRingColumn.style.display = '';
  }
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
  if (tvTimerReadyBadge) {
    tvTimerReadyBadge.classList.add('hidden');
    tvTimerReadyBadge.style.display = 'none';
  }
  const tvTimerContainer = document.getElementById('tv-timer-container');
  if (tvTimerContainer) {
    tvTimerContainer.style.display = 'flex';
    tvTimerContainer.classList.remove('is-ready-mode');
    tvTimerContainer.classList.add('has-text-value');
  }

  const tvTimerVal = document.getElementById('tv-timer-val');
  if (tvTimerVal) tvTimerVal.textContent = 'PAUSED';
  const playerTimerVal = document.getElementById('player-timer-val');
  if (playerTimerVal) playerTimerVal.textContent = 'PAUSED';
  const playerStatusBadge = document.getElementById('player-status-badge');
  if (playerStatusBadge) playerStatusBadge.textContent = 'GAME PAUSED';
  updatePlayerHeaderCard(currentRound, null, 'Game Paused');
}

function onGameResuming(payload) {
  clearPauseAdTimeout();
  currentGameState = 'IN PROGRESS';
  updateHostEngineUI('IN PROGRESS');
  syncTvSignageDisplay();
  if (payload?.round_number || payload?.roundNumber) {
    currentRound = Number(payload.round_number || payload.roundNumber);
  }
  if (payload?.remaining_question_seconds) {
    pausedRemainingQuestionSeconds = Number(payload.remaining_question_seconds);
  }

  // In MC Host / Manual mode or when immediate resume is requested:
  // Immediately resume on TV and Player phones without showing a countdown timer!
  const isManual = (payload?.game_play_mode === 'Manual' || hostGamePlayMode === 'Manual' || payload?.immediate);
  if (isManual) {
    clearInterval(countdownInterval);
    const tvAdScreen = document.getElementById('tv-ad-signage-screen');
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    const tvAdBanner = document.getElementById('tv-ad-intermission-banner');
    if (tvAdBanner) tvAdBanner.classList.add('hidden');
    stopTvAdSignageRotation();
    const tvLiveGrid = document.getElementById('tv-live-grid');
    if (tvLiveGrid) {
      tvLiveGrid.classList.remove('hidden');
      initQrCodes();
    }
    const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
    if (tvTimerBlock) tvTimerBlock.classList.add('is-ready-state');
    const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
    if (tvTimerRingColumn) {
      tvTimerRingColumn.classList.add('hidden');
      tvTimerRingColumn.style.display = 'none';
    }
    const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
    if (tvTimerReadyBadge) {
      tvTimerReadyBadge.classList.remove('hidden');
      tvTimerReadyBadge.style.display = 'inline-flex';
    }
    const tvTimerContainer = document.getElementById('tv-timer-container');
    if (tvTimerContainer) {
      tvTimerContainer.classList.add('hidden');
      tvTimerContainer.style.display = 'none';
      tvTimerContainer.classList.remove('is-ready-mode', 'has-text-value');
    }
    const tvTimerSublabel = document.getElementById('tv-timer-sublabel');
    if (tvTimerSublabel) {
      tvTimerSublabel.classList.add('hidden');
      tvTimerSublabel.style.display = 'none';
    }
    const durVal = pausedRemainingQuestionSeconds || totalTimerDuration || 20;
    const tvTimerVal = document.getElementById('tv-timer-val');
    if (tvTimerVal && currentGameState !== 'QUESTION_ACTIVE') {
      tvTimerVal.textContent = durVal;
    }
    const timerLabel = document.querySelector('.timer-text-container .timer-label');
    if (timerLabel) {
      timerLabel.textContent = 'SEC';
      timerLabel.style.display = '';
    }
    const timerProgress = document.getElementById('timer-progress');
    if (timerProgress) {
      timerProgress.style.strokeDashoffset = '0';
      timerProgress.style.stroke = '#00e676';
    }
    const playerTimerVal = document.getElementById('player-timer-val');
    if (playerTimerVal && currentGameState !== 'QUESTION_ACTIVE') {
      playerTimerVal.textContent = durVal;
    }
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge && currentGameState !== 'QUESTION_ACTIVE') {
      playerStatusBadge.className = 'status-badge status-active';
      playerStatusBadge.innerHTML = `<span id="status-icon">🎤</span> HOST READING QUESTION`;
    }
    updatePlayerHeaderCard(currentRound, null, '🎤 Host Reading');
    return;
  }

  const rawStarts = payload?.starts_at_epoch_ms || payload?.starts_at;
  const startsAt = rawStarts ? Number(rawStarts) : (Date.now() + 10000);

  clearInterval(countdownInterval);
  const updateResumeTick = () => {
    const rem = Math.max(0, Math.ceil((startsAt - Date.now()) / 1000));
    const tvTimerVal = document.getElementById('tv-timer-val');
    if (tvTimerVal && currentGameState !== 'QUESTION_ACTIVE') {
      tvTimerVal.textContent = rem > 0 ? `${rem}s` : 'GO!';
    }
    const playerTimerVal = document.getElementById('player-timer-val');
    if (playerTimerVal && currentGameState !== 'QUESTION_ACTIVE') {
      playerTimerVal.textContent = rem > 0 ? `${rem}s` : 'GO!';
    }
    const playerStatusBadge = document.getElementById('player-status-badge');
    if (playerStatusBadge && currentGameState !== 'QUESTION_ACTIVE') {
      playerStatusBadge.textContent = rem > 0 ? `RESUMING IN ${rem}s` : 'RESUMING NOW';
    }
    updatePlayerHeaderCard(currentRound, null, rem > 0 ? `Resuming in ${rem}s` : 'Resuming...');
    if (rem <= 0) {
      clearInterval(countdownInterval);
    }
  };
  updateResumeTick();
  countdownInterval = setInterval(updateResumeTick, 1000);
}

// RESET GAME -> REVERT TO ROTATING PROMO CAROUSEL & CLEAN UP ALL REMOTE TIMERS/PLAYER UI
function onGameReset(payload = {}) {
  const resetMode = payload?.reset_mode || payload?.resetMode || 'clear_all';
  isAutomatedEngineRunning = false;
  isLocalHostEngineMaster = false;
  activeHostQuestion = null;
  currentQuestionData = null;
  currentRoundQuestions = [];
  if (resetMode === 'clear_all') {
    playersLeaderboard = [];
  } else if (resetMode === 'zero_scores') {
    playersLeaderboard.forEach(p => { p.score = 0; p.cumulative_score = 0; p.streak = 0; });
  }
  if (currentPlayer && (resetMode === 'clear_all' || resetMode === 'zero_scores')) {
    currentPlayer.score = 0;
    currentPlayer.streak = 0;
    const scoreValEl = document.getElementById('player-score-val');
    if (scoreValEl) scoreValEl.textContent = '0';
  }
  selectedGenreQueue = [];
  currentRound = 1;
  currentQuestionIndex = 0;
  pausedHostEngineState = 'IDLE';
  pausedRemainingQuestionSeconds = 0;
  pausedQuestionData = null;
  pausedQuestionIndex = 0;
  pausedRound = 1;
  updateGenreQueueUI();
  renderLeaderboard();
  currentGameState = 'LOBBY';
  playerChoiceSubmitted = null;
  isCurrentQuestionScored = false;
  lastScoredQuestionKey = null;
  lastFanfareCelebrationKey = null;
  lastFanfarePlayEpoch = 0;
  hideResultModal();
  hideWinnerModals();
  hideInterQuestionCountdown();
  clearTimeout(autoEngineTimeout);
  clearInterval(countdownInterval);
  clearInterval(modalCountdownInterval);
  clearTimeout(modalCountdownInterval);
  clearInterval(tvNextQCountdownInterval);
  clearInterval(winnerCountdownInterval);
  clearInterval(playerReviewInterval);
  clearInterval(playerInterQuestionInterval);
  clearInterval(preGameCountdownInterval);
  clearPauseAdTimeout();

  // Reset player question view and disable stale answer buttons
  const playerQText = document.getElementById('player-question-text');
  if (playerQText) playerQText.textContent = 'Waiting for host to start the next game...';
  const playerStatus = document.getElementById('player-status-badge');
  if (playerStatus) {
    playerStatus.className = 'status-badge status-locked';
    playerStatus.innerHTML = '<span id="status-icon">⏳</span> WAITING';
  }
  document.querySelectorAll('.btn-answer').forEach(btn => {
    btn.disabled = true;
    btn.classList.remove('selected', 'unselected', 'review-correct', 'review-wrong');
  });
  const tvTimerBlock = document.getElementById('tv-timer-block') || document.querySelector('.tv-timer-block');
  if (tvTimerBlock) tvTimerBlock.classList.remove('is-ready-state');
  const tvTimerRingColumn = document.getElementById('tv-timer-ring-column') || document.querySelector('.tv-timer-ring-column');
  if (tvTimerRingColumn) {
    tvTimerRingColumn.classList.remove('hidden');
    tvTimerRingColumn.style.display = '';
  }
  const tvTimerReadyBadge = document.getElementById('tv-timer-ready-badge');
  if (tvTimerReadyBadge) {
    tvTimerReadyBadge.classList.add('hidden');
    tvTimerReadyBadge.style.display = 'none';
  }
  const tvTimerContainer = document.getElementById('tv-timer-container');
  if (tvTimerContainer) {
    tvTimerContainer.style.display = 'flex';
    tvTimerContainer.classList.remove('is-ready-mode', 'has-text-value');
  }
  const playerTimerVal = document.getElementById('player-timer-val');
  if (playerTimerVal) {
    playerTimerVal.textContent = selectedQuestionDuration || 20;
  }
  const btnTvBack = document.getElementById('btn-tv-back');
  if (btnTvBack) btnTvBack.classList.remove('question-hidden');

  // Reset Host Mobile Stage Card
  const hostStageBadge = document.getElementById('host-stage-badge');
  const hostStageQCounter = document.getElementById('host-stage-q-counter');
  const hostLiveGenrePill = document.getElementById('host-live-genre-pill');
  const hostLiveQText = document.getElementById('host-live-q-text');
  const hostTimerFill = document.getElementById('host-timer-progress-fill');
  const hostTimerSecs = document.getElementById('host-live-timer-secs');
  const btnSkip = document.getElementById('btn-skip-question');

  if (hostStageBadge) {
    hostStageBadge.className = 'stage-status-indicator';
    hostStageBadge.textContent = '🔴 LOBBY STAGE';
  }
  if (hostStageQCounter) {
    hostStageQCounter.textContent = 'Ready to Launch Round 1';
  }
  if (hostLiveGenrePill) {
    hostLiveGenrePill.textContent = '⚡ Auto Select / General Trivia';
  }
  if (hostLiveQText) {
    hostLiveQText.textContent = 'Game is waiting in lobby. Tap "▶️ Start Game" below to launch Round 1 on TV and player phones!';
  }
  if (hostTimerFill) hostTimerFill.style.width = '100%';
  if (hostTimerSecs) hostTimerSecs.textContent = `${selectedQuestionDuration}s`;

  const hostAnswerGrid = document.getElementById('host-live-answer-grid');
  if (hostAnswerGrid) hostAnswerGrid.classList.add('hidden');

  ['A', 'B', 'C', 'D'].forEach(letter => {
    const card = document.getElementById(`host-ans-${letter}`);
    const txt = document.getElementById(`host-ans-text-${letter}`);
    if (txt) txt.textContent = `Option ${letter}`;
    if (card) card.classList.remove('correct-key');
  });

  renderHostPlayersRoster();

  const btnPromo = document.getElementById('btn-tv-toggle-promo');
  const btnLive = document.getElementById('btn-tv-toggle-live');
  if (btnPromo) btnPromo.classList.add('active');
  if (btnLive) btnLive.classList.remove('active');

  const tvNextQBanner = document.getElementById('tv-next-q-banner');
  if (tvNextQBanner) tvNextQBanner.classList.add('hidden');
  clearInterval(tvNextQCountdownInterval);
  const tvTimerSublabel = document.getElementById('tv-timer-sublabel');
  if (tvTimerSublabel) tvTimerSublabel.classList.add('hidden');

  const tvPromoScreen = document.getElementById('tv-promo-screen');
  const tvAdScreen = document.getElementById('tv-ad-signage-screen');
  const tvLiveGrid = document.getElementById('tv-live-grid');

  if (tvLiveGrid) tvLiveGrid.classList.add('hidden');

  const allSlides = getAllActiveAdSlides();
  if (isAdModeActive && allSlides && allSlides.length > 0) {
    if (tvPromoScreen) tvPromoScreen.classList.add('hidden');
    if (tvAdScreen) tvAdScreen.classList.remove('hidden');
    startTvAdSignageRotation();
  } else {
    if (tvAdScreen) tvAdScreen.classList.add('hidden');
    stopTvAdSignageRotation();
    if (tvPromoScreen) tvPromoScreen.classList.remove('hidden');
    startPromoCarouselRotation();
  }
}

// 9. CLEAN LEADERBOARD RENDER WITHOUT CLUTTERED TEXT BADGES
function renderLeaderboard() {
  renderHostPlayersRoster();
  const list = document.getElementById('tv-leaderboard-list');
  if (!list) return;

  // Filter out any fictitious players, ensuring all real players (even with 0 pts) remain visible
  playersLeaderboard = playersLeaderboard.filter(p => p && p.nickname && !isFictitiousPlayer(p.nickname));

  playersLeaderboard.sort((a, b) => {
    const scoreA = Number(a.score ?? a.cumulative_score ?? 0);
    const scoreB = Number(b.score ?? b.cumulative_score ?? 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return (a.nickname || '').localeCompare(b.nickname || '');
  });

  if (playersLeaderboard.length === 0) {
    list.innerHTML = `<li class="lb-empty">No players connected yet...</li>`;
    return;
  }

  list.innerHTML = playersLeaderboard.map((p, index) => {
    const topClass = index < 3 ? `top-${index + 1}` : '';
    const displayScore = Number(p.score ?? p.cumulative_score ?? 0);
    return `
      <li class="lb-item ${topClass}">
        <div style="display:flex; align-items:center;">
          <span class="lb-rank">#${index + 1}</span>
          <span>${escapeHtml(formatPlayerNickname(p.nickname))}</span>
        </div>
        <span class="lb-score">${displayScore} pts</span>
      </li>
    `;
  }).join('');
}

function startLeaderboardAutoScroll() {
  clearInterval(lbScrollInterval);
  let scrollOffset = 0;

  lbScrollInterval = setInterval(() => {
    const list = document.getElementById('tv-leaderboard-list');
    if (!list) return;

    if (playersLeaderboard.length > 4) {
      const maxScroll = (playersLeaderboard.length - 4) * 52;
      scrollOffset += 1.2;

      if (scrollOffset >= maxScroll + 24) {
        scrollOffset = 0;
      }

      list.style.transform = `translateY(-${scrollOffset}px)`;
    } else {
      list.style.transform = `translateY(0px)`;
    }
  }, 100);
}

function decodeHtmlEntities(text) {
  if (!text) return '';
  let str = String(text);

  const entityMap = {
    '&percnt;': '%',
    '&quot;': '"',
    '&#039;': "'",
    '&#39;': "'",
    '&apos;': "'",
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&deg;': '°',
    '&plusmn;': '±',
    '&ndash;': '–',
    '&mdash;': '—',
    '&lsquo;': '‘',
    '&rsquo;': '’',
    '&ldquo;': '“',
    '&rdquo;': '”',
    '&hellip;': '…',
    '&sup2;': '²',
    '&sup3;': '³',
    '&frac12;': '½',
    '&frac14;': '¼',
    '&frac34;': '¾',
    '&eacute;': 'é',
    '&Eacute;': 'É',
    '&aacute;': 'á',
    '&iacute;': 'í',
    '&oacute;': 'ó',
    '&uacute;': 'ú',
    '&ntilde;': 'ñ',
    '&uuml;': 'ü',
    '&ouml;': 'ö',
    '&auml;': 'ä',
    '&copy;': '©',
    '&reg;': '®',
    '&trade;': '™',
    '&euro;': '€',
    '&pound;': '£',
    '&yen;': '¥',
    '&cent;': '¢'
  };

  for (const [entity, replacement] of Object.entries(entityMap)) {
    str = str.split(entity).join(replacement);
  }

  // Decimal entities: &#37; -> %, &#176; -> °, etc.
  str = str.replace(/&#(\d+);/g, (match, dec) => {
    const code = parseInt(dec, 10);
    return code && code > 0 && code <= 0x10FFFF ? String.fromCharCode(code) : match;
  });

  // Hex entities: &#x25; -> %, etc.
  str = str.replace(/&#x([0-9a-fA-F]+);/gi, (match, hex) => {
    const code = parseInt(hex, 16);
    return code && code > 0 && code <= 0x10FFFF ? String.fromCharCode(code) : match;
  });

  return str;
}

function formatPlayerNickname(name) {
  if (!name) return '';
  const str = String(name).trim();
  if (!str) return '';
  return str.split(/\s+/).map(word => {
    if (!word) return '';
    if (word === word.toUpperCase() && word.length > 3) {
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    }
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).join(' ');
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, function(m) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m];
  });
}

// Execute app initializer after full script and DOM are ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initApp);
} else {
  initApp();
}
