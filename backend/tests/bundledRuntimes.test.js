'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const mongoose = require('mongoose');
const { spawnSync } = require('child_process');
const { gstreamerRuntimeDetector } = require('../services/gstreamerRuntimeDetector');
const { mediaToolResolver } = require('../services/mediaToolResolver');
const { gstreamerService } = require('../services/gstreamerService');
const Automation = require('../models/Automation');
const Broadcast = require('../models/Broadcast');

describe('Bundled Offline Runtimes Verification', () => {
  test('should detect bundled GStreamer runtime in build-resources or resources', () => {
    const runtime = gstreamerRuntimeDetector.detectRuntime(true);
    expect(runtime).toBeDefined();
    expect(runtime.available).toBe(true);
    expect(runtime.source).toBe('bundled');
    expect(runtime.isBundled).toBe(true);
    expect(runtime.readyForBroadcasting).toBe(true);
    expect(runtime.binDir).toBeDefined();
    expect(fs.existsSync(runtime.gstLaunchExe)).toBe(true);
    expect(fs.existsSync(runtime.gstInspectExe)).toBe(true);
  });

  test('should detect bundled Python runtime with ctypes and stdlib', () => {
    const py = gstreamerRuntimeDetector.detectPythonRuntime(true);
    expect(py).toBeDefined();
    expect(py.available).toBe(true);
    expect(py.isBundled).toBe(true);
    expect(py.source).toBe('bundled');
    expect(fs.existsSync(py.path)).toBe(true);
    expect(py.version).toContain('Python 3.11');
  });

  test('bundled Python should load bundled GStreamer DLLs without error', () => {
    const py = gstreamerRuntimeDetector.detectPythonRuntime();
    const runtime = gstreamerRuntimeDetector.detectRuntime();

    const script = `
import os, sys, ctypes
gst_bin = r'${runtime.binDir}'
if hasattr(os, 'add_dll_directory'):
    os.add_dll_directory(gst_bin)
dll = ctypes.CDLL(os.path.join(gst_bin, 'gstreamer-1.0-0.dll'))
dll.gst_init(None, None)
print("GST_INIT_SUCCESS")
`;
    const res = spawnSync(py.path, ['-c', script], { encoding: 'utf8', windowsHide: true });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('GST_INIT_SUCCESS');
  });

  test('MediaToolResolver health status should report liveStreamingReady = true with GStreamer', () => {
    const health = mediaToolResolver.getHealthStatus(true);
    expect(health.mediaEngineReady).toBe(true);
    expect(health.liveStreamingReady).toBe(true);
    expect(health.gstreamer.available).toBe(true);
    expect(health.gstreamer.readyForBroadcasting).toBe(true);
    expect(health.gstreamer.isBundled).toBe(true);
  });

  test('Automation schema should retain gstreamerStatus, mediaEngineStatus, mediaEngine, and GSTREAMER failureStage', () => {
    const doc = new Automation({
      userId: new mongoose.Types.ObjectId(),
      name: 'Schema Verification Test',
      title: 'Test Stream',
      sourceType: 'RTSP_CAMERA',
      mediaEngine: 'GSTREAMER',
      gstreamerStatus: 'STARTING',
      mediaEngineStatus: 'RUNNING',
      failureStage: 'GSTREAMER'
    });
    const validationErr = doc.validateSync();
    expect(validationErr).toBeUndefined();
    expect(doc.mediaEngine).toBe('GSTREAMER');
    expect(doc.gstreamerStatus).toBe('STARTING');
    expect(doc.mediaEngineStatus).toBe('RUNNING');
    expect(doc.failureStage).toBe('GSTREAMER');
  });

  test('Broadcast schema should retain GSTREAMER and STREAM failureStage and asarUnpack must include gstreamer_engine.py', () => {
    const bc = new Broadcast({
      automationId: new mongoose.Types.ObjectId(),
      fbLiveVideoId: 'test_vid_1',
      streamUrl: 'rtmps://live-api-s.facebook.com:443/rtmp/key',
      status: 'FAILED',
      failureStage: 'GSTREAMER'
    });
    expect(bc.validateSync()).toBeUndefined();
    expect(bc.failureStage).toBe('GSTREAMER');

    const bc2 = new Broadcast({
      automationId: new mongoose.Types.ObjectId(),
      fbLiveVideoId: 'test_vid_2',
      streamUrl: 'rtmps://live-api-s.facebook.com:443/rtmp/key',
      status: 'FAILED',
      failureStage: 'STREAM'
    });
    expect(bc2.validateSync()).toBeUndefined();

    const scriptPath = gstreamerService._resolveEngineScriptPath();
    expect(scriptPath).toBeDefined();
    expect(fs.existsSync(scriptPath)).toBe(true);
    expect(scriptPath).not.toMatch(/app\.asar[\\/]/);

    const rootPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'));
    expect(rootPkg.build.asarUnpack).toContain('backend/services/gstreamer_engine.py');
  });

  test('Cold GST_REGISTRY detection and daemon init should complete cleanly without 10s RPC timeout', async () => {
    const prevReg = process.env.GST_REGISTRY;
    const tempReg = path.join(os.tmpdir(), `jest_cold_gst_${Date.now()}.bin`);
    process.env.GST_REGISTRY = tempReg;

    try {
      const runtime = gstreamerRuntimeDetector.detectRuntime(true);
      expect(runtime.available).toBe(true);
      expect(runtime.readyForBroadcasting).toBe(true);
      expect(fs.existsSync(tempReg)).toBe(true);

      const broadcastId = `test_cold_${Date.now()}`;
      const fakeBroadcast = { _id: broadcastId };
      const fakeAutomation = { _id: `auto_${Date.now()}`, fps: 30, sourceType: 'RTSP_CAMERA' };
      const fakeCam = { rtspUrl: 'rtsp://127.0.0.1:8554/mock_cam', videoCodec: 'h264', fps: 30 };

      const startRes = await gstreamerService.startCameraStream(
        fakeBroadcast,
        fakeAutomation,
        fakeCam,
        null,
        { facebookResolution: '1080p' }
      );
      expect(startRes.success).toBe(true);
      expect(startRes.status).toBe('RUNNING');
      await gstreamerService.stopStream(broadcastId);
    } finally {
      if (prevReg === undefined) delete process.env.GST_REGISTRY;
      else process.env.GST_REGISTRY = prevReg;
      try { if (fs.existsSync(tempReg)) fs.unlinkSync(tempReg); } catch (_) {}
      gstreamerRuntimeDetector.detectRuntime(true);
    }
  }, 60000);
});
