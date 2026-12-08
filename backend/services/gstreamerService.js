'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const { gstreamerRuntimeDetector } = require('./gstreamerRuntimeDetector');
const { gstreamerPipelineBuilder } = require('./gstreamerPipelineBuilder');
const { Logger } = require('../utils/logger');

const logger = new Logger('GStreamerService');

class GStreamerService extends EventEmitter {
  constructor() {
    super();
    this.activeProcesses = new Map(); // broadcastId -> ProcessEntry
    this._rpcIdCounter = 1;
    this._telemetryTimer = null;
  }

  /**
   * Resolves the filesystem path to gstreamer_engine.py outside app.asar
   * so external python.exe can execute it cleanly in packaged Electron builds.
   */
  _resolveEngineScriptPath() {
    return gstreamerRuntimeDetector.resolveEngineScriptPath();
  }

  /**
   * Checks if GStreamer runtime is available on the host system.
   */
  isAvailable() {
    const info = gstreamerRuntimeDetector.detectRuntime();
    return Boolean(info && info.available);
  }

  /**
   * Starts a live camera broadcast using the persistent GStreamer engine.
   * Supports single RTSP cameras or multi-camera schedules with instantaneous pad switching.
   *
   * @param {Object} broadcast - Broadcast mongoose document
   * @param {Object} automation - Automation mongoose document
   * @param {Object} mediaOrCamera - Camera configuration / multi-camera payload
   * @param {Object} streamTarget - Stream target { rtmpUrl, streamKey, ... }
   * @param {Object} options - Additional options { facebookResolution, youtubeResolution, hdmi, audio }
   */
  async startCameraStream(broadcast, automation, mediaOrCamera, streamTarget, options = {}) {
    const broadcastId = broadcast._id.toString();

    // Check if stream already exists for this broadcast
    if (this.activeProcesses.has(broadcastId)) {
      logger.warn(`[GStreamerService] Stream already active for broadcast ${broadcastId}. Stopping previous instance.`);
      await this.stopStream(broadcastId);
    }

    // Ensure any background cold plugin registry warmup finishes cleanly before launching daemon
    await gstreamerRuntimeDetector.ensureWarmedUp();

    const runtimeInfo = gstreamerRuntimeDetector.detectRuntime();
    if (!runtimeInfo.available) {
      throw new Error(`GStreamer runtime unavailable: ${runtimeInfo.error}`);
    }

    // 1. Prepare camera sources
    let cameraList = [];
    if (mediaOrCamera.isMultiCamera && Array.isArray(mediaOrCamera.cameraSchedules)) {
      cameraList = mediaOrCamera.cameraSchedules.map(c => ({
        rtspUrl: c.rtspUrl || c.url || c.targetInputUrl || c.rawRtspUrl,
        type: c.type || c.cameraType,
        cameraType: c.cameraType || c.type,
        deviceName: c.deviceName,
        videoCodec: c.videoCodec || 'h264',
        audioCodec: c.audioCodec || 'aac',
        fps: c.fps || c.sourceFps || 30
      }));
    } else if (automation.sourceType === 'LOCAL_CAMERA' || mediaOrCamera.type === 'WEBCAM' || mediaOrCamera.deviceName || mediaOrCamera.device) {
      cameraList = [{
        type: 'WEBCAM',
        cameraType: 'WEBCAM',
        sourceType: 'LOCAL_CAMERA',
        deviceName: mediaOrCamera.deviceName || mediaOrCamera.device || automation.localCameraDevice || 'Webcam',
        videoCodec: 'rawvideo',
        fps: mediaOrCamera.fps || automation.fps || 30
      }];
    } else {
      const cameraService = require('./cameraService');
      const rtspUrl = mediaOrCamera.targetInputUrl || mediaOrCamera.rtspUrl || cameraService.resolveRtspUrl(mediaOrCamera);
      cameraList = [{
        rtspUrl,
        videoCodec: mediaOrCamera.videoCodec || 'h264',
        audioCodec: mediaOrCamera.audioCodec || 'aac',
        fps: mediaOrCamera.fps || mediaOrCamera.sourceFps || 30
      }];
    }

    // Resolve resolution helper (supports resolution string like '1080p'/'1440p' or { width, height })
    const resolveRes = (resOpt, defaultW, defaultH) => {
      if (resOpt && typeof resOpt === 'object' && resOpt.width && resOpt.height) {
        return { width: resOpt.width, height: resOpt.height };
      }
      if (typeof resOpt === 'string') {
        try {
          const { resolveResolutionProfile } = require('./ffmpegService');
          const p = resolveResolutionProfile(resOpt, automation.fps || 30);
          return { width: p.width, height: p.height };
        } catch (_) {}
      }
      return { width: defaultW, height: defaultH };
    };

    const parseBitrateKbps = (val, fallback) => {
      if (typeof val === 'number' && val > 0) return Math.round(val);
      if (typeof val === 'string') {
        const parsed = parseInt(val.replace(/[^0-9]/g, ''), 10);
        if (!isNaN(parsed) && parsed > 0) return parsed;
      }
      return fallback;
    };

    // 2. Prepare Facebook & YouTube destinations (supports URL string, array of URLs, or { rtmpUrl, streamKey })
    const rawTargets = [];
    if (Array.isArray(streamTarget)) {
      rawTargets.push(...streamTarget.filter(Boolean));
    } else if (typeof streamTarget === 'string' && streamTarget.trim()) {
      rawTargets.push(streamTarget.trim());
    } else if (streamTarget && typeof streamTarget === 'object' && streamTarget.rtmpUrl) {
      const joined = streamTarget.streamKey
        ? `${streamTarget.rtmpUrl.replace(/\/$/, '')}/${streamTarget.streamKey}`
        : streamTarget.rtmpUrl;
      rawTargets.push(joined);
    }

    const validTargets = rawTargets.filter(
      u => typeof u === 'string' && u.trim() && !u.includes('mock-live-api-s.facebook.com') && !u.startsWith('mock://')
    );

    let fbConfig = null;
    let ytConfig = null;

    const ytExplicitUrl = validTargets.find(u => u.toLowerCase().includes('youtube.com'));
    const fbExplicitUrl = validTargets.find(u => !u.toLowerCase().includes('youtube.com'));

    let finalFbUrl = (!automation.isYouTubeTarget && automation.destinationPlatform !== 'YOUTUBE') ? fbExplicitUrl : null;
    if (finalFbUrl) {
      const fbRes = resolveRes(options.facebookResolution, 1920, 1080);
      const fps = automation.fps || automation.targetFps || 30;
      fbConfig = {
        rtmpUrl: finalFbUrl,
        width: fbRes.width,
        height: fbRes.height,
        fps,
        bitrate: parseBitrateKbps(automation.targetBitrate || automation.videoBitrate, fps === 60 ? 6000 : 4500)
      };
    }

    let ytUrl = ytExplicitUrl || null;
    if (!ytUrl && (automation.isYouTubeTarget || automation.destinationPlatform === 'YOUTUBE')) {
      ytUrl = fbExplicitUrl || validTargets[0] || null;
    }
    if (!ytUrl && automation.youtubeStreamUrl) {
      ytUrl = automation.youtubeStreamKey
        ? `${automation.youtubeStreamUrl.replace(/\/$/, '')}/${automation.youtubeStreamKey}`
        : automation.youtubeStreamUrl;
    }

    if (ytUrl) {
      const ytRes = resolveRes(options.youtubeResolution || automation.youtubeResolution, 1920, 1080);
      const fps = automation.youtubeFps || automation.fps || automation.targetFps || 30;
      ytConfig = {
        rtmpUrl: ytUrl,
        width: ytRes.width,
        height: ytRes.height,
        fps,
        bitrate: parseBitrateKbps(automation.youtubeBitrate, fps === 60 ? 10000 : 6000),
        codec: automation.youtubeCodec || 'h264'
      };
    }

    // 3. Map audio configuration cleanly (supports CAMERA_AUDIO, SILENT, MICROPHONE, UPLOADED_AUDIO, MIC_AND_TRACK)
    const rawAudioType = String(automation.audioSource || automation.audioSourceType || 'silence');
    let gstAudioSource = 'silence';
    let resolvedAudioFilePath = null;

    if (rawAudioType === 'UPLOADED_AUDIO' || rawAudioType === 'MIC_AND_TRACK') {
      const candidateMedia = (Array.isArray(automation.audioMediaIds) && automation.audioMediaIds[0]) || automation.audioMediaId || null;
      if (candidateMedia && typeof candidateMedia === 'object' && (candidateMedia.filePath || candidateMedia.path)) {
        const fp = candidateMedia.filePath || candidateMedia.path;
        if (fs.existsSync(fp)) resolvedAudioFilePath = fp;
      } else if (candidateMedia) {
        try {
          const mongoose = require('mongoose');
          if (mongoose.connection && mongoose.connection.readyState === 1) {
            const Media = require('../models/Media');
            const mDoc = await Media.findById(candidateMedia);
            if (mDoc && mDoc.filePath && fs.existsSync(mDoc.filePath)) {
              resolvedAudioFilePath = mDoc.filePath;
            }
          }
        } catch (_) {}
      }
      gstAudioSource = rawAudioType === 'MIC_AND_TRACK'
        ? (resolvedAudioFilePath ? 'mic_and_track' : 'wasapi')
        : (resolvedAudioFilePath ? 'uploaded_audio' : 'silence');
    } else if (rawAudioType === 'wasapi' || rawAudioType === 'MICROPHONE') {
      gstAudioSource = 'wasapi';
    }

    // Resolve human-readable microphone selection (or GUID) to a valid WASAPI endpoint ID
    const resolvedAudioDevice = (gstAudioSource === 'wasapi' || gstAudioSource === 'mic_and_track')
      ? gstreamerRuntimeDetector.resolveAudioDeviceId(automation.audioDeviceName)
      : null;

    // 4. Prepare HDMI destination
    const hdmiConfig = {
      enabled: Boolean(automation.enableHdmiOutput || options.hdmi?.enabled),
      adapter: typeof automation.hdmiAdapterIndex === 'number' ? automation.hdmiAdapterIndex : 0,
      fullscreen: Boolean(automation.hdmiFullscreen ?? true)
    };

    // 5. Build GStreamer Pipeline String
    const pipelineStr = gstreamerPipelineBuilder.buildPipeline({
      cameras: cameraList,
      facebook: fbConfig,
      youtube: ytConfig,
      hdmi: hdmiConfig,
      audio: {
        source: gstAudioSource,
        filePath: resolvedAudioFilePath,
        loop: automation.loopAudio !== false,
        micVolume: typeof automation.micVolume === 'number' ? automation.micVolume : 1.0,
        trackVolume: typeof automation.audioTrackVolume === 'number' ? automation.audioTrackVolume : 0.8,
        device: resolvedAudioDevice,
        bitrate: automation.audioBitrate || 128
      },
      runtimeInfo
    });

    logger.info(`[GStreamerService] Launching GStreamer Daemon for Broadcast ${broadcastId} with ${cameraList.length} camera inputs.`);

    // 6. Spawn Python GStreamer Daemon with bundled runtime resolution
    const pythonScript = this._resolveEngineScriptPath();
    const pyRuntime = gstreamerRuntimeDetector.detectPythonRuntime();
    const pythonExe = pyRuntime.available ? pyRuntime.path : (process.env.PYTHON_PATH || 'python');

    logger.info(`[GStreamerService] Spawning Python Daemon: ${pythonExe} "${pythonScript}" (Source: ${pyRuntime.source})`);

    const daemonEnv = {
      ...process.env,
      ...(runtimeInfo.env || {}),
      PYTHONUNBUFFERED: '1',
      GSTREAMER_BIN: runtimeInfo.binDir,
      PATH: `${runtimeInfo.binDir};${pyRuntime.dir ? pyRuntime.dir + ';' : ''}${process.env.PATH || ''}`
    };

    const child = spawn(pythonExe, [pythonScript], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: daemonEnv
    });

    const pendingRequests = new Map();
    const stderrLines = [];

    const primaryTargetCfg = fbConfig || ytConfig || { width: 1920, height: 1080, fps: automation.fps || 30, bitrate: 4500 };
    const firstCamCodec = String(cameraList[0]?.videoCodec || 'h264').toLowerCase();
    const resolvedDecoder = firstCamCodec.includes('265') || firstCamCodec.includes('hevc')
      ? (runtimeInfo.decoders?.h265 || 'd3d11h265dec')
      : (runtimeInfo.decoders?.h264 || 'd3d11h264dec');

    const entry = {
      broadcastId,
      automationId: automation._id.toString(),
      child,
      pendingRequests,
      stderrLines,
      status: 'INITIALIZING',
      stoppingExpected: false,
      stalledTicks: 0,
      lastError: null,
      cameraList,
      activeSlot: 0,
      isMultiCamera: cameraList.length > 1,
      startedAt: new Date(),
      pipelineStr,
      hasFacebook: Boolean(fbConfig && fbConfig.rtmpUrl),
      hasYouTube: Boolean(ytConfig && ytConfig.rtmpUrl),
      hasHdmi: Boolean(hdmiConfig.enabled),
      targetFps: primaryTargetCfg.fps || 30,
      targetBitrate: primaryTargetCfg.bitrate || 4500,
      targetResolution: `${primaryTargetCfg.width || 1920}x${primaryTargetCfg.height || 1080}`,
      encoder: runtimeInfo.encoders?.h264 || 'x264enc',
      isHardwareEncoder: Boolean(runtimeInfo.encoders?.h264IsHardware),
      decoder: resolvedDecoder
    };

    this.activeProcesses.set(broadcastId, entry);

    // Set up line-by-line stdio parsing
    let stdoutBuffer = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop(); // keep partial line in buffer

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = jsonParseSafe(line);
          if (!msg) continue;

          // Event notification
          if (msg.event) {
            this._handleEngineEvent(broadcastId, msg.event, msg.data);
          }
          // Response to RPC request
          else if (typeof msg.id !== 'undefined') {
            const cb = pendingRequests.get(msg.id);
            if (cb) {
              pendingRequests.delete(msg.id);
              if (msg.error) {
                cb.reject(new Error(msg.error));
              } else {
                cb.resolve(msg.result);
              }
            }
          }
        } catch (err) {
          logger.warn(`[GStreamerService] Failed to parse engine output: ${err.message} (Line: ${line})`);
        }
      }
    });

    child.stderr.on('data', (data) => {
      const errStr = data.toString().trim();
      if (errStr) {
        stderrLines.push(errStr);
        if (stderrLines.length > 15) stderrLines.shift();
        logger.debug(`[GStreamer Engine STDERR] ${errStr}`);
      }
    });

    child.on('close', (code, signal) => {
      logger.info(`[GStreamerService] Engine process for broadcast ${broadcastId} exited (code: ${code}, signal: ${signal})`);
      const wasRunningUnexpectedly = entry.status === 'RUNNING' && !entry.stoppingExpected;
      entry.status = 'STOPPED';

      // Fail fast on any in-flight RPC calls instead of waiting for timeout
      if (pendingRequests.size > 0) {
        const stderrHint = stderrLines.length > 0 ? `: ${stderrLines.slice(-3).join(' | ')}` : '';
        const exitErr = new Error(`GStreamer engine exited unexpectedly (code: ${code}, signal: ${signal})${stderrHint}`);
        for (const [reqId, cb] of pendingRequests.entries()) {
          pendingRequests.delete(reqId);
          cb.reject(exitErr);
        }
      }

      if (wasRunningUnexpectedly) {
        const stderrHint = stderrLines.length > 0 ? stderrLines.slice(-3).join(' | ') : `Process exited (code: ${code}, signal: ${signal})`;
        this._markRuntimeFailure(broadcastId, `GStreamer engine exited unexpectedly: ${stderrHint}`, `GSTREAMER_EXIT_${code ?? 'UNKNOWN'}`, entry).catch(() => {});
      }

      this.activeProcesses.delete(broadcastId);
      this.emit('processClosed', { broadcastId, automationId: entry.automationId, code, signal });
      this.emit('stream:stopped', { broadcastId, code, signal });
      if (this.activeProcesses.size === 0) {
        this._stopTelemetryTicker();
      }
    });

    child.on('error', (err) => {
      logger.error(`[GStreamerService] Engine child process error for broadcast ${broadcastId}: ${err.message}`);
      entry.status = 'ERROR';
      if (pendingRequests.size > 0) {
        for (const [reqId, cb] of pendingRequests.entries()) {
          pendingRequests.delete(reqId);
          cb.reject(err);
        }
      }
      this._markRuntimeFailure(broadcastId, `GStreamer process spawn error: ${err.message}`, err.code || 'GSTREAMER_SPAWN_ERROR', entry).catch(() => {});
    });

    // 7. Initialize and start pipeline via JSON-RPC
    // Allow up to 60s for 'init' so a first-run GStreamer plugin registry scan never gets aborted mid-flight
    try {
      await this._sendRpc(entry, 'init', {
        binDir: runtimeInfo.binDir,
        pipeline: pipelineStr
      }, 60000);

      await this._sendRpc(entry, 'start', { verifyMs: 3500 }, 20000);
      entry.status = 'RUNNING';

      // Set initial starting camera pad if starting at a specific index
      const startSlot = mediaOrCamera.currentSlotIndex || 0;
      if (startSlot > 0 && startSlot < cameraList.length) {
        await this._sendRpc(entry, 'switch_camera', { slot: startSlot });
        entry.activeSlot = startSlot;
      }

      this._startTelemetryTicker();

      logger.info(`[GStreamerService] Broadcast ${broadcastId} is actively streaming on GStreamer engine.`);
      return { success: true, broadcastId, status: 'RUNNING' };
    } catch (err) {
      logger.error(`[GStreamerService] Failed to start pipeline for broadcast ${broadcastId}: ${err.message}`);
      await this.stopStream(broadcastId);
      throw err;
    }
  }

  /**
   * Switches the active camera pad in-process on the running GStreamer input-selector.
   * Zero disconnect, keeps Facebook, YouTube, HDMI, audio, and telemetry alive.
   *
   * @param {string} broadcastId
   * @param {number} slotIndex
   * @returns {Promise<Object>}
   */
  async switchCamera(broadcastId, slotIndex) {
    const entry = this.activeProcesses.get(String(broadcastId));
    if (!entry || entry.status !== 'RUNNING') {
      throw new Error(`GStreamer broadcast ${broadcastId} is not running`);
    }

    const idx = parseInt(slotIndex, 10);
    if (isNaN(idx) || idx < 0 || idx >= entry.cameraList.length) {
      throw new Error(`Invalid camera slot index: ${slotIndex} (Available: 0 to ${entry.cameraList.length - 1})`);
    }

    logger.info(`[GStreamerService] Switching broadcast ${broadcastId} to Slot #${idx + 1} (${idx}) in-process.`);

    const res = await this._sendRpc(entry, 'switch_camera', { slot: idx });
    entry.activeSlot = idx;

    // Emit socket event for real-time UI feedback
    try {
      const socketService = require('./socketService');
      const switchPayload = {
        broadcastId,
        automationId: entry.automationId,
        activeSlotIndex: idx,
        slotIndex: idx,
        latencyMs: res?.latencyMs || 0.1,
        uninterrupted: true,
        engine: 'GSTREAMER',
        timestamp: new Date().toISOString()
      };
      socketService.emitToAutomation(entry.automationId, 'camera:active_switched', switchPayload);
      socketService.emitGlobal('camera:active_switched', switchPayload);
    } catch (_) {}

    return {
      success: true,
      activeSlotIndex: idx,
      latencyMs: res?.latencyMs || 0.1,
      uninterrupted: true,
      engine: 'GSTREAMER'
    };
  }

  /**
   * Stops a running GStreamer broadcast cleanly.
   *
   * @param {string} broadcastId
   */
  async stopStream(broadcastId) {
    const entry = this.activeProcesses.get(String(broadcastId));
    if (!entry) {
      return { success: true, alreadyStopped: true };
    }

    entry.stoppingExpected = true;
    logger.info(`[GStreamerService] Stopping GStreamer stream for broadcast ${broadcastId}`);
    try {
      await Promise.race([
        this._sendRpc(entry, 'stop'),
        new Promise(resolve => setTimeout(resolve, 2000))
      ]);
    } catch (_) {}

    // Gracefully terminate child process and await exit to prevent orphan scanners/processes
    if (entry.child && entry.child.exitCode === null && !entry.child.killed) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        entry.child.once('close', finish);
        try {
          entry.child.stdin.end();
        } catch (_) {}

        setTimeout(() => {
          if (entry.child && entry.child.exitCode === null && !entry.child.killed) {
            try {
              entry.child.kill('SIGTERM');
            } catch (_) {}
          }
        }, 300);

        setTimeout(finish, 1200);
      });
    }

    this.activeProcesses.delete(String(broadcastId));
    return { success: true, stopped: true };
  }

  /**
   * Stops all active GStreamer streams for a given automation.
   */
  async stopStreamsForAutomation(automationId) {
    const idStr = String(automationId);
    const stopped = [];
    for (const [bId, entry] of this.activeProcesses.entries()) {
      if (entry.automationId === idStr) {
        await this.stopStream(bId);
        stopped.push(bId);
      }
    }
    return { success: true, stopped };
  }

  /**
   * Queries real-time pipeline telemetry from the running engine.
   */
  async getTelemetry(broadcastId) {
    const entry = this.activeProcesses.get(String(broadcastId));
    if (!entry || entry.status !== 'RUNNING') {
      return { status: 'STOPPED', running: false, uptimeSeconds: 0 };
    }

    try {
      const res = await this._sendRpc(entry, 'get_telemetry');
      return {
        ...res,
        engine: 'GSTREAMER',
        activeSlotIndex: entry.activeSlot,
        cameraCount: entry.cameraList.length
      };
    } catch (err) {
      return { status: 'ERROR', error: err.message };
    }
  }

  /**
   * Marks an active stream/broadcast/automation as FAILED when a runtime GStreamer
   * bus error, EOS, crash, or zero-output RTMP stall occurs after startup.
   */
  async _markRuntimeFailure(broadcastId, errorMessage, failureCode = 'GSTREAMER_RUNTIME_ERROR', explicitEntry = null) {
    const bIdStr = String(broadcastId);
    const entry = explicitEntry || this.activeProcesses.get(bIdStr);
    if (!entry || entry.failureHandled) return;
    entry.failureHandled = true;
    entry.status = 'ERROR';
    entry.lastError = errorMessage || 'GStreamer pipeline failure';

    logger.error(`[GStreamerService] Runtime failure for Broadcast ${bIdStr} (${failureCode}): ${entry.lastError}`);

    this.emit('stream:error', {
      broadcastId: bIdStr,
      automationId: entry.automationId,
      error: entry.lastError,
      failureCode,
      stage: 'GSTREAMER'
    });

    try {
      const mongoose = require('mongoose');
      if (mongoose.connection && mongoose.connection.readyState === 1) {
        const Automation = require('../models/Automation');
        const Broadcast = require('../models/Broadcast');

        await Broadcast.updateOne(
          { _id: bIdStr, status: { $in: ['LIVE', 'STREAMING', 'CREATING_BROADCAST'] } },
          {
            $set: {
              status: 'FAILED',
              failureStage: 'GSTREAMER',
              failureCode,
              errorMessage: entry.lastError,
              actualEndTime: new Date()
            }
          }
        ).catch(() => {});

        const autoDoc = await Automation.findOneAndUpdate(
          { _id: entry.automationId, status: { $in: ['LIVE', 'STREAMING', 'STARTING'] } },
          {
            $set: {
              status: 'FAILED',
              gstreamerStatus: 'FAILED',
              mediaEngineStatus: 'FAILED',
              facebookStatus: 'FAILED',
              failureStage: 'GSTREAMER',
              failureCode,
              healthStatus: 'ERROR',
              lastError: entry.lastError
            }
          },
          { new: true }
        ).catch(() => null);

        if (autoDoc && autoDoc.mediaMtxPath) {
          try {
            const mediamtxService = require('./mediamtxService');
            await mediamtxService.removeProxyPath(autoDoc.mediaMtxPath, autoDoc._id).catch(() => {});
          } catch (_) {}
        }

        try {
          const socketService = require('./socketService');
          socketService.emitToAutomation(entry.automationId, 'automation:failed', {
            automationId: entry.automationId,
            broadcastId: bIdStr,
            error: entry.lastError,
            failureStage: 'GSTREAMER'
          });
          socketService.emitGlobal('automation:updated', {
            _id: entry.automationId,
            automationId: entry.automationId,
            status: 'FAILED',
            gstreamerStatus: 'FAILED',
            facebookStatus: 'FAILED',
            healthStatus: 'ERROR',
            lastError: entry.lastError
          });
        } catch (_) {}
      }
    } catch (_) {}

    if (this.activeProcesses.has(bIdStr)) {
      await this.stopStream(bIdStr).catch(() => {});
    }
  }

  /**
   * Starts periodic 1-second telemetry query loop across active GStreamer streams.
   */
  _startTelemetryTicker() {
    if (this._telemetryTimer) return;
    this._telemetryTimer = setInterval(async () => {
      if (this.activeProcesses.size === 0) {
        this._stopTelemetryTicker();
        return;
      }

      for (const [broadcastId, entry] of this.activeProcesses.entries()) {
        if (entry.status !== 'RUNNING' || entry.stoppingExpected) continue;
        try {
          const raw = await this._sendRpc(entry, 'get_telemetry');
          if (!raw || raw.running === false || raw.status === 'ERROR') {
            await this._markRuntimeFailure(
              broadcastId,
              raw?.lastError || 'GStreamer pipeline stopped running unexpectedly.',
              'GSTREAMER_RUNTIME_ERROR',
              entry
            );
            continue;
          }

          const elapsedSec = Math.max(1, Math.round((Date.now() - entry.startedAt.getTime()) / 1000));
          const currentCam = entry.cameraList[entry.activeSlot] || entry.cameraList[0] || {};
          const totalBytesSent = raw.totalBytesSent || 0;
          const programBytesProcessed = raw.programBytesProcessed || 0;
          const isFlowing = totalBytesSent > 512 || programBytesProcessed > 0;
          const targetFps = entry.targetFps || 30;

          if ((entry.hasFacebook || entry.hasYouTube) && elapsedSec >= 10 && totalBytesSent <= 512) {
            entry.stalledTicks = (entry.stalledTicks || 0) + 1;
            if (entry.stalledTicks >= 3) {
              await this._markRuntimeFailure(
                broadcastId,
                'GStreamer RTMP output stalled: 0 video frames reached Facebook/YouTube ingest after 12s.',
                'GSTREAMER_RTMP_STALL',
                entry
              );
              continue;
            }
          } else {
            entry.stalledTicks = 0;
          }

          const measuredBitrateKbps = raw.bitrateKbps || 0;
          const metrics = {
            broadcastId,
            automationId: entry.automationId,
            engine: 'GSTREAMER',
            pipelineState: raw.status || 'PLAYING',
            fps: isFlowing ? (raw.fps || targetFps) : 0,
            targetFps,
            bitrate: measuredBitrateKbps > 0 ? `${measuredBitrateKbps} kbps` : '0 kbps',
            bitrateKbps: measuredBitrateKbps,
            targetBitrate: entry.targetBitrate || 4500,
            speed: isFlowing ? '1.0x' : '0.0x',
            frame: isFlowing ? Math.round((raw.streamPositionSeconds || raw.uptimeSeconds || elapsedSec) * targetFps) : 0,
            framesReceived: isFlowing ? Math.round((raw.streamPositionSeconds || raw.uptimeSeconds || elapsedSec) * targetFps) : 0,
            droppedFrames: raw.droppedFrames || 0,
            uptimeSeconds: raw.uptimeSeconds || elapsedSec,
            activeSlotIndex: entry.activeSlot,
            cameraCount: entry.cameraList.length,
            currentCamera: currentCam.name || `Slot #${entry.activeSlot + 1}`,
            encoder: entry.encoder,
            isHardwareEncoder: entry.isHardwareEncoder,
            decoder: entry.decoder,
            videoCodec: currentCam.videoCodec || 'h264',
            audioCodec: currentCam.audioCodec || 'aac',
            resolution: entry.targetResolution || '1920x1080',
            targetResolution: entry.targetResolution || '1920x1080',
            fbBytesSent: raw.fbBytesSent || 0,
            ytBytesSent: raw.ytBytesSent || 0,
            totalBytesSent,
            facebookConnected: Boolean(entry.hasFacebook && raw.facebookConnected),
            youtubeConnected: Boolean(entry.hasYouTube && raw.youtubeConnected),
            hdmiActive: Boolean(entry.hasHdmi),
            lastError: raw.lastError || null,
            timestamp: new Date().toISOString()
          };

          entry.metrics = metrics;
          this.emit('metrics', metrics);
        } catch (_) {}
      }
    }, 1000);
  }

  _stopTelemetryTicker() {
    if (this._telemetryTimer) {
      clearInterval(this._telemetryTimer);
      this._telemetryTimer = null;
    }
  }

  /**
   * Returns active GStreamer pipeline entry for an automation ID.
   */
  getActivePipeline(automationId) {
    const autoIdStr = String(automationId);
    for (const [, entry] of this.activeProcesses.entries()) {
      if (entry.automationId === autoIdStr) return entry;
    }
    return null;
  }

  /**
   * Checks whether a broadcast or automation currently has a running GStreamer pipeline.
   */
  isRunning(id) {
    const idStr = String(id);
    if (this.activeProcesses.has(idStr)) {
      return this.activeProcesses.get(idStr).status === 'RUNNING';
    }
    const entry = this.getActivePipeline(idStr);
    return Boolean(entry && entry.status === 'RUNNING');
  }

  /**
   * Checks whether an OS process ID is alive.
   */
  isPidAlive(pid) {
    if (!pid || typeof pid !== 'number') return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === 'EPERM';
    }
  }

  /**
   * Returns health and uptime state for an automation.
   */
  getHealth(automationId) {
    const entry = this.getActivePipeline(automationId);
    if (!entry) return { status: 'STOPPED', running: false, uptimeSeconds: 0 };
    return {
      status: entry.status,
      running: entry.status === 'RUNNING',
      uptimeSeconds: entry.startedAt ? Math.round((Date.now() - entry.startedAt.getTime()) / 1000) : 0,
      activeSlotIndex: entry.activeSlot,
      cameraCount: entry.cameraList?.length || 1,
      metrics: entry.metrics || null
    };
  }

  /**
   * Emergency stop all running GStreamer broadcasts immediately.
   */
  async emergencyStopAll() {
    logger.warn('[GStreamerService] Emergency Stop: stopping all active GStreamer streams');
    const promises = [];
    for (const broadcastId of this.activeProcesses.keys()) {
      promises.push(this.stopStream(broadcastId));
    }
    await Promise.allSettled(promises);
    this._stopTelemetryTicker();
    return { success: true };
  }

  /**
   * Gets current state of a broadcast.
   */
  getStatus(broadcastId) {
    const entry = this.activeProcesses.get(String(broadcastId));
    return entry ? entry.status : 'STOPPED';
  }

  /**
   * Handles asynchronous events emitted by the GStreamer engine.
   */
  _handleEngineEvent(broadcastId, eventName, data) {
    logger.debug(`[GStreamer Event] (${broadcastId}) ${eventName}: ${JSON.stringify(data)}`);
    if (eventName === 'error') {
      if (this.listenerCount('error') > 0) {
        this.emit('error', { broadcastId, data });
      }
      this.emit('engine:error', { broadcastId, data });
    } else {
      this.emit(eventName, { broadcastId, data });
    }

    const entry = this.activeProcesses.get(String(broadcastId));
    if (eventName === 'error') {
      const errDetail = data?.debug || data?.message || 'GStreamer pipeline error';
      logger.error(`[GStreamer Error] Broadcast ${broadcastId}: ${errDetail}`);
      if (entry && entry.status === 'RUNNING' && !entry.stoppingExpected && data?.fatal !== false) {
        this._markRuntimeFailure(broadcastId, errDetail, 'GSTREAMER_BUS_ERROR', entry).catch(() => {});
      }
    } else if (eventName === 'eos') {
      logger.warn(`[GStreamer EOS] Broadcast ${broadcastId}: ${data?.message || 'End of stream'}`);
      if (entry && entry.status === 'RUNNING' && !entry.stoppingExpected) {
        this._markRuntimeFailure(broadcastId, data?.message || 'GStreamer pipeline reached End of Stream unexpectedly', 'GSTREAMER_EOS', entry).catch(() => {});
      }
    } else if (eventName === 'camera_switched') {
      logger.info(`[GStreamer Switched] Broadcast ${broadcastId} -> Slot ${data.slot} (Pad: ${data.pad}, Latency: ${data.latencyMs}ms)`);
    }
  }

  /**
   * Sends a JSON-RPC request to the GStreamer engine daemon over stdin.
   */
  _sendRpc(entry, method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (!entry.child || entry.child.killed || !entry.child.stdin.writable) {
        return reject(new Error('Engine child process stdin is not writable'));
      }

      const id = this._rpcIdCounter++;
      const payload = JSON.stringify({ id, method, params }) + '\n';

      const timeout = setTimeout(() => {
        entry.pendingRequests.delete(id);
        reject(new Error(`RPC timeout waiting for response to '${method}' (id: ${id}, timeout: ${timeoutMs}ms)`));
      }, timeoutMs);

      entry.pendingRequests.set(id, {
        resolve: (res) => {
          clearTimeout(timeout);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        }
      });

      entry.child.stdin.write(payload);
    });
  }
}

function jsonParseSafe(str) {
  try {
    return JSON.parse(str);
  } catch (_) {
    return null;
  }
}

const gstreamerService = new GStreamerService();
module.exports = { GStreamerService, gstreamerService };
