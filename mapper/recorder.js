// Recording loop for the THETA Z1: back-to-back clips with a watchdog.
// UI-independent so it can be tested from Node against the real camera.
import { PROP, OP, MODE_VIDEO, MODE_LIVE, shutter, shutterToString, ptpDateTime } from './ptp.js';
const fmt = (c) => (typeof c === 'number' ? '0x' + c.toString(16) : String(c));

export const LOW_FPS_SIZES = ['2688x2688', '3648x3648'];
export const DEFAULT_SETTINGS = {
  imageSize: '2688x2688', // 2.7K per lens at 2 fps (two files per clip); '1920x960' 2K30, '3840x1920' 4K30, '3648x3648' 3.6K 2 fps
  maxClipSeconds: 3000, // 3000 only in the 2 fps modes; 30 fps modes are capped to 1500 automatically
  exposure: 'manual', // 'manual' | 'auto'
  iso: 3200, // 2026-11-28: brighter for presentation; Tim accepted the extra bulb clipping (5-18% fully white at 3200 vs ~0% at 2000)
  shutterDen: 80, // 1/80 s (Tim, 2026-11-30, after a test clip): ~20% brighter than 1/125 with no visible extra blur at 15-25 mph; auto chose much slower and smeared
  fNumber: 210, // f/2.1 always: widest aperture, most light; no depth-of-field cost at house distances
  beepVolume: 0, // camera beeps on clip start/stop; silence them
  setClock: false, // camera clock setting disabled until verified safe (suspect in a camera hang)
};
const MAX_START_FAILURES = 2;

export class Recorder {
  constructor({ log = console.log, onStatus = () => {}, onEvent = () => {} } = {}) {
    this.log = log;
    this.onStatus = onStatus;
    this.onEvent = onEvent; // structured events for the data log (clip_start, clip_end, error...)
    this.camera = null;
    this.running = false;
    this.clip = 0;
    this.clipStartedAt = null;
    this.status = {};
    this.timer = null;
    this.busy = false;
  }

  attach(camera) { this.camera = camera; }
  detach() { this.camera = null; }

  async readInfo() {
    const c = this.camera;
    const s = {
      battery: await c.getProp(PROP.BatteryLevel),
      mode: await c.getProp(PROP.StillCaptureMode),
      imageSize: await c.getProp(PROP.ImageSize),
      maxClip: await c.getProp(PROP.MaxRecordableTime),
      captureStatus: await c.getProp(PROP.CaptureStatus),
      clipRemainingSec: await c.getProp(PROP.RemainingRecordingTime),
      dateTime: await c.getProp(PROP.DateTime),
    };
    try {
      s.exposureProgram = await c.getProp(PROP.ExposureProgram);
      s.iso = await c.getProp(PROP.ExposureIndex);
      s.shutter = shutterToString(await c.getProp(PROP.ShutterSpeed));
      s.fNumber = await c.getProp(PROP.FNumber);
    } catch (e) { /* exposure props unavailable in some modes */ }
    return s;
  }

  // Returns true if the camera had to switch out of LIVE mode (it will re-enumerate on USB).
  async ensureVideoMode() {
    const mode = await this.camera.getProp(PROP.StillCaptureMode);
    if (mode === MODE_VIDEO) return false;
    this.log(`camera mode 0x${mode.toString(16)} -> switching to video mode`);
    await this.camera.setProp(PROP.StillCaptureMode, MODE_VIDEO);
    return mode === MODE_LIVE;
  }

  async configure(settings) {
    const c = this.camera, s = { ...DEFAULT_SETTINGS, ...settings };
    const set = async (name, prop, v) => {
      try { await c.setProp(prop, v); }
      catch (e) { this.log(`WARN set ${name}=${v} failed: ${e.message}`); }
    };
    if (s.setClock) await set('DateTime', PROP.DateTime, ptpDateTime());
    await set('AudioVolume', PROP.AudioVolume, s.beepVolume);
    await set('SleepDelay', PROP.SleepDelay, 0);
    await set('AutoPowerOffDelaySec', PROP.AutoPowerOffDelaySec, 0);
    await set('ImageSize', PROP.ImageSize, s.imageSize);
    this.filesPerClip = LOW_FPS_SIZES.includes(s.imageSize) ? 2 : 1; // 2 fps modes: one file per lens, the 2nd appears seconds later
    const clip = LOW_FPS_SIZES.includes(s.imageSize) ? s.maxClipSeconds : Math.min(s.maxClipSeconds, 1500);
    await set('MaxRecordableTime', PROP.MaxRecordableTime, clip);
    this.maxClip = clip;
    if (s.exposure === 'manual') {
      await set('ExposureProgram', PROP.ExposureProgram, 1);
      await set('ExposureIndex', PROP.ExposureIndex, s.iso);
      await set('ShutterSpeed', PROP.ShutterSpeed, shutter(1, s.shutterDen));
      await set('FNumber', PROP.FNumber, s.fNumber);
    } else {
      await set('ExposureProgram', PROP.ExposureProgram, 2);
    }
    await this.refreshStorage();
    const info = await this.readInfo();
    info.freeBytes = this.status.freeBytes;
    this.log('configured: ' + JSON.stringify(info));
    this.onEvent({ type: 'configured', settings: s, info });
    return info;
  }

  async refreshStorage() {
    try { this.status.freeBytes = await this.camera.storageFreeBytes(); this.status.freeAt = Date.now(); this.storageFails = 0; }
    catch (e) { if (!this.storageFails++) this.log('storage info unavailable (will estimate): ' + e.message); }
  }

  // Poll camera status even when not recording, so battery/storage show before a session.
  watch() {
    if (!this.timer) this.timer = setInterval(() => this._poll(), 1000);
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.halted = null;
    this.startFailures = 0;
    // Resumed without configure() (reload / reconnect mid-clip): learn clip length and files-per-clip from the camera.
    if (this.maxClip == null || this.filesPerClip == null) {
      try {
        const size = await this.camera.getProp(PROP.ImageSize);
        this.filesPerClip = LOW_FPS_SIZES.includes(size) ? 2 : 1;
        this.maxClip = await this.camera.getProp(PROP.MaxRecordableTime);
      } catch (e) { this.log('could not read clip settings: ' + e.message); }
    }
    this.log('recording session started');
    this.onEvent({ type: 'session_start' });
    await this._startClip();
    this.watch();
  }

  // Stop the polling loop without touching the camera (used when the USB link drops).
  pause() {
    this.running = false;
    clearInterval(this.timer);
    this.timer = null;
    if (this.clipStartedAt != null) this.onEvent({ type: 'link_lost', clip: this.clip });
  }

  // Stationary (planned) rollovers are off in the 2 fps modes: every quick restart after a 30+ min 2688x2688 clip
  // crashed the camera (0x2002, then off USB), even after waiting for idle + both files (F28, 2026-12-08).
  // Clips there run to the camera's max length instead.
  get stationaryRolloverOk() { return this.filesPerClip !== 2; }

  // Planned rollover: stop, wait until the camera has really finished writing, then restart (used when the car is
  // stationary so the restart gap costs little road coverage).
  // 2026-12-07: after 30+ min clips in the 2 fps two-file mode, CaptureStatus took >2 s to return to idle. The old code
  // gave up waiting after ~2 s and sent the start anyway; the camera answered 0x2002, dropped off USB and wrote an empty
  // clip every time (1-2 min lost per rollover). Now: wait up to 30 s for idle AND for the finished clip's files to be
  // listed, then a short settle, and never send the start unless the camera reports idle (0).
  async rollover(reason = 'planned_rollover') {
    if (!this.running || !this.camera || this.busy || this.clipStartedAt == null) return false;
    this.busy = true;
    try {
      if ((await this.camera.getProp(PROP.CaptureStatus)) !== 1) return false;
      const t0 = Date.now();
      await this.camera.stopRecording();
      const seen = [];
      let st = null;
      while (Date.now() - t0 < 30000) {
        try { st = await this.camera.getProp(PROP.CaptureStatus); } catch (e) { st = 'busy'; }
        if (seen[seen.length - 1] !== st) seen.push(st);
        if (st === 0) break;
        await new Promise(r => setTimeout(r, 200));
      }
      const idleMs = Date.now() - t0;
      this._endClip(reason);
      // Files written: both lens files of the finished clip are listed and the list has stopped changing.
      let hs = [];
      if (st === 0 && this.handlesBeforeClip) {
        hs = await this.camera.waitForNewObjects(this.handlesBeforeClip, 30000, 1500, this.filesPerClip || 1);
      }
      this.onEvent({ type: 'rollover', reason, stopMs: idleMs, statusSeen: seen, filesListed: hs.length, readyMs: Date.now() - t0 });
      if (st !== 0) {
        // Still not idle after 30 s: do NOT send a start. The poll loop restarts the clip once the camera reports idle.
        this.log(`rollover: camera not idle 30 s after stop (status ${JSON.stringify(seen)}); waiting for it before restarting`);
        this.onEvent({ type: 'error', where: 'rollover', message: 'camera not idle 30 s after stop', statusSeen: seen });
        return false;
      }
      await new Promise(r => setTimeout(r, 1000));
      // While stopped (car stationary), grab the finished clip's thumbnail for the "camera view" panel.
      if (this.onThumbnail) {
        try {
          if (hs.length) this.onThumbnail(await Promise.all(hs.map((h) => this.camera.thumbnail(h))), 'end of clip ' + this.clip);
          else this.log('thumbnail skipped: finished clip not listed yet');
        } catch (e) { this.log('thumbnail skipped: ' + e.message); }
      }
      await this._startClip();
      return true;
    } catch (e) {
      this.log('rollover error: ' + e.message);
      return false;
    } finally {
      this.busy = false;
    }
  }

  // Pre-drive check: record ~3 s, return its thumbnail, delete the test clip.
  async checkView() {
    if (this.running || !this.camera) throw new Error('stop recording first');
    const c = this.camera;
    const before = await c.objectHandles();
    await c.startRecording();
    await new Promise((r) => setTimeout(r, 4000));
    await c.stopRecording();
    for (let i = 0; i < 40; i++) { if ((await c.getProp(PROP.CaptureStatus)) === 0) break; await new Promise((r) => setTimeout(r, 100)); }
    const hs = await c.waitForNewObjects(before, 15000, 500, this.filesPerClip || 1);
    if (!hs.length) throw new Error('test clip did not appear on the camera; nothing deleted');
    const jpgs = [];
    for (const h of hs) jpgs.push(await c.thumbnail(h));
    for (const h of hs) await c.deleteObject(h); // only ever the file(s) this check just recorded
    return jpgs;
  }

  async stop() {
    this.running = false;
    if (!this.camera) { clearInterval(this.timer); this.timer = null; return; }
    try {
      if ((await this.camera.getProp(PROP.CaptureStatus)) === 1) await this.camera.stopRecording();
    } catch (e) { this.log('stop error: ' + e.message); }
    this._endClip('user_stop');
    this.onEvent({ type: 'session_stop' });
    this.log('recording session stopped');
  }

  _endClip(reason) {
    if (this.clipStartedAt == null) return;
    const dur = (Date.now() - this.clipStartedAt) / 1000;
    this.onEvent({ type: 'clip_end', clip: this.clip, reason, hostSeconds: dur });
    this.log(`clip ${this.clip} ended (${reason}) after ~${dur.toFixed(1)} s`);
    this.clipStartedAt = null;
  }

  // One start at a time (2026-11-30: a status poll raced Start and sent a second InitiateOpenCapture 1 ms after the
  // first; the camera answered 0x2019 busy). _poll skips while a start is in flight.
  async _startClip() {
    if (this.starting) { this.log('start already in progress; not sending another'); return; }
    this.starting = true;
    try { await this._startClipOnce(); } finally { this.starting = false; }
  }

  async _startClipOnce() {
    if (!this.camera) return;
    // Never send a start while the camera is already recording (that wedged the camera once).
    try {
      const st0 = await this.camera.getProp(PROP.CaptureStatus);
      if (st0 !== 0 && st0 !== 1) {
        // Neither idle nor recording (still finishing the last clip): a start now is what crashed the camera on 2026-12-07.
        this.log(`camera status ${st0} (not idle); not sending start yet`);
        return;
      }
      if (st0 === 1) {
        // Picking up a clip this page didn't start (reconnect / reload mid-clip): log its true start time,
        // from the camera's own "seconds recorded so far", so the clip can still be synced to GPS precisely.
        let recSec = null;
        try { recSec = await this.camera.getProp(PROP.RecordingTime); } catch (e) { /* unknown */ }
        const now = Date.now();
        if (this.clipStartedAt == null) { this.clip += 1; this.clipStartedAt = recSec != null ? now - recSec * 1000 : now; }
        this.onEvent({ type: 'clip_adopted', clip: this.clip, recSecAtAdopt: recSec, estStartMs: recSec != null ? now - recSec * 1000 : null, readAtMs: now });
        this.log(`camera already recording (${recSec ?? '?'} s in); picked up the running clip without restarting it`);
        return;
      }
    } catch (e) { this.log('status check before start failed: ' + e.message); return; }
    this.clip += 1;
    try { this.handlesBeforeClip = await this.camera.objectHandles(); } catch (e) { this.handlesBeforeClip = null; }
    const t0 = Date.now();
    let replyCode = null;
    try {
      const r = await this.camera.transaction(OP.InitiateOpenCapture, [0, 0], null, true);
      replyCode = r.code;
    } catch (e) {
      replyCode = 'exception: ' + e.message;
    }
    const t1 = Date.now();
    // The reply to InitiateOpenCapture is unreliable on the Z1; trust CaptureStatus instead.
    let recording = false;
    for (let i = 0; i < 10 && !recording; i++) {
      await new Promise(r => setTimeout(r, 300));
      try { recording = (await this.camera.getProp(PROP.CaptureStatus)) === 1; } catch (e) { /* retry */ }
    }
    const t2 = Date.now();
    if (!recording) {
      this.log(`ERROR clip ${this.clip} did not start (reply ${fmt(replyCode)})`);
      this.onEvent({ type: 'error', where: 'start', reply: fmt(replyCode) });
      this.startFailedAt = t2;
      this.startFailures = (this.startFailures || 0) + 1;
      if (this.startFailures >= MAX_START_FAILURES) {
        // Repeated start attempts may have crashed the camera once: stop retrying, ask for a human.
        this.halted = `camera refused to start ${this.startFailures}x — power-cycle the camera, then tap Start`;
        this.running = false;
        clearInterval(this.timer); this.timer = setInterval(() => this._poll(), 1000);
        this.log('HALTED: ' + this.halted);
        this.onEvent({ type: 'halted', reason: this.halted });
      }
      return;
    }
    this.startFailures = 0;
    this.clipStartedAt = t1;
    this.onEvent({ type: 'clip_start', clip: this.clip, cmdSentMs: t0, cmdAckMs: t1, confirmedMs: t2, reply: fmt(replyCode) });
    this.log(`clip ${this.clip} recording (reply ${fmt(replyCode)}, ack ${t1 - t0} ms, confirmed ${t2 - t0} ms)`);
  }

  async _poll() {
    if (!this.camera || this.busy || this.starting) return;
    this.busy = true;
    try {
      const st = await this.camera.getProp(PROP.CaptureStatus);
      const recSec = await this.camera.getProp(PROP.RecordingTime);
      const now = Date.now();
      if (!this.status.lastSlow || now - this.status.lastSlow > 10000) {
        this.status.battery = await this.camera.getProp(PROP.BatteryLevel);
        this.status.clipRemainingSec = await this.camera.getProp(PROP.RemainingRecordingTime);
        this.status.lastSlow = now;
        if (!this.status.freeAt || now - this.status.freeAt > 60000) await this.refreshStorage(); // may fail while recording
      }
      // Stall detection: recording, but the clip timer isn't advancing.
      if (st !== 1 || recSec !== this.status.recSec) this.lastRecChange = now;
      const stalled = st === 1 && this.lastRecChange && now - this.lastRecChange > 10000;
      Object.assign(this.status, { captureStatus: st, recSec, clip: this.clip, ok: true, at: now, stalled, halted: this.halted });
      if (this.running && st === 0) {
        const sinceStart = this.clipStartedAt ? now - this.clipStartedAt : Infinity;
        const sinceFail = this.startFailedAt ? now - this.startFailedAt : Infinity;
        if (sinceStart > 4000 && sinceFail > 10000) {
          // Camera stopped (hit max clip length, or something went wrong): start the next clip.
          this._endClip('camera_stopped');
          await this._startClip();
        } else if (sinceStart > 3000) {
          this.log('WARN: clip not recording 3 s after start');
        }
      }
      this.status.error = null;
    } catch (e) {
      this.status.ok = false;
      this.status.error = e.message;
      this.status.halted = this.halted;
      this.log('poll error: ' + e.message);
      this.onEvent({ type: 'error', where: 'poll', message: e.message });
    } finally {
      this.busy = false;
      this.onStatus({ ...this.status, running: this.running });
      // Near the camera's max clip length, check every 200 ms so the restart happens sooner.
      const max = this.maxClip || 1500;
      if (this.running && this.status.captureStatus === 1 && this.status.recSec >= max - 3 && !this.fastTimer) {
        this.fastTimer = setTimeout(() => { this.fastTimer = null; this._poll(); }, 200);
      }
    }
  }
}
