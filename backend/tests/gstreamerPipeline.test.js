'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { gstreamerPipelineBuilder } = require('../services/gstreamerPipelineBuilder');
const { gstreamerService } = require('../services/gstreamerService');
const { gstreamerRuntimeDetector } = require('../services/gstreamerRuntimeDetector');

describe('GStreamer Pipeline Builder', () => {
  const sampleCameras = [
    { rtspUrl: 'rtsp://192.168.1.100:554/live/ch0', videoCodec: 'h265' },
    { rtspUrl: 'rtsp://192.168.1.101:554/live/ch0', videoCodec: 'h264' }
  ];

  test('should construct a multi-camera input-selector pipeline without sync-streams deadlock', () => {
    const pipeline = gstreamerPipelineBuilder.buildPipeline({
      cameras: sampleCameras,
      facebook: { rtmpUrl: 'rtmps://live-api-s.facebook.com:443/rtmp/fb-key', width: 1920, height: 1080, fps: 60, bitrate: 6000 },
      youtube: { rtmpUrl: 'rtmp://a.rtmp.youtube.com/live2/yt-key', width: 2560, height: 1440, fps: 60, bitrate: 14000, codec: 'h265' },
      hdmi: { enabled: true, adapter: 0, fullscreen: true },
      audio: { source: 'silence', bitrate: 128 }
    });

    expect(pipeline).toContain('input-selector name=cam_selector sync-mode=active-segment');
    expect(pipeline).not.toContain('sync-streams=true');
    expect(pipeline).not.toContain('cache-buffers=true');
    expect(pipeline).toContain('application/x-rtp,media=video');
    expect(pipeline).toContain('videorate !');
    expect(pipeline).toContain('tee name=program_tee');
    expect(pipeline).toContain('cam_selector.sink_0');
    expect(pipeline).toContain('cam_selector.sink_1');
    expect(pipeline).toContain('queue name=fb_q');
    expect(pipeline).toContain('queue name=yt_q');
    expect(pipeline).toContain('queue name=hdmi_q');
    expect(pipeline).toContain('d3d11videosink');
    expect(pipeline).toContain('flvmux name=fb_mux');
    expect(pipeline).toContain('flvmux name=yt_mux');
    // YouTube RTMP FLV muxer must always receive H.264 even when codec: 'h265' is passed
    expect(pipeline).not.toContain('h265parse config-interval=1 ! yt_mux.video');
    expect(pipeline).toContain('rtmp2sink name=fb_sink location="rtmps://live-api-s.facebook.com:443/rtmp/fb-key"');
    expect(pipeline).toContain('rtmp2sink name=yt_sink location="rtmp://a.rtmp.youtube.com/live2/yt-key"');
  });

  test('should mix uploaded MP3 backing track cleanly via live audiomixer', () => {
    const tmpMp3 = path.join(os.tmpdir(), `gst_test_track_${Date.now()}.mp3`);
    fs.writeFileSync(tmpMp3, 'ID3test');
    try {
      const pipeline = gstreamerPipelineBuilder.buildPipeline({
        cameras: [{ rtspUrl: 'rtsp://127.0.0.1:8554/cam1', videoCodec: 'h264', fps: 25 }],
        facebook: { rtmpUrl: 'rtmp://127.0.0.1:1935/live/fb', width: 1920, height: 1080, fps: 30, bitrate: 4000 },
        audio: { source: 'uploaded_audio', filePath: tmpMp3, loop: true, trackVolume: 0.75, bitrate: 128 }
      });

      expect(pipeline).toContain('audiomixer name=audio_mix');
      expect(pipeline).toContain('audiotestsrc wave=silence is-live=true');
      expect(pipeline).toContain(`multifilesrc location="${tmpMp3.replace(/\\/g, '/')}" loop=true`);
      expect(pipeline).toContain('volume volume=0.75');

      const guid = '{0.0.1.00000000}.{539d7118-0235-441d-b9ec-b7532948387e}';
      const singerWithGuid = gstreamerPipelineBuilder.buildPipeline({
        cameras: [{ rtspUrl: 'rtsp://127.0.0.1:8554/cam1', videoCodec: 'h264', fps: 25 }],
        facebook: { rtmpUrl: 'rtmp://127.0.0.1:1935/live/fb', width: 1920, height: 1080, fps: 30, bitrate: 4000 },
        audio: { source: 'mic_and_track', filePath: tmpMp3, loop: true, trackVolume: 0.75, micVolume: 1.0, device: guid, bitrate: 128 }
      });
      expect(singerWithGuid).toMatch(new RegExp(`wasapi2?src device="${guid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));

      // DirectShow friendly names must NOT be injected into wasapi2src/wasapisrc device=
      const singerWithDshowName = gstreamerPipelineBuilder.buildPipeline({
        cameras: [{ rtspUrl: 'rtsp://127.0.0.1:8554/cam1', videoCodec: 'h264', fps: 25 }],
        facebook: { rtmpUrl: 'rtmp://127.0.0.1:1935/live/fb', width: 1920, height: 1080, fps: 30, bitrate: 4000 },
        audio: { source: 'mic_and_track', filePath: tmpMp3, loop: true, trackVolume: 0.75, micVolume: 1.0, device: 'Microphone Array (Realtek(R) Audio)', bitrate: 128 }
      });
      expect(singerWithDshowName).not.toContain('device="Microphone Array (Realtek(R) Audio)"');
      expect(singerWithDshowName).toMatch(/\bwasapi2?src\b/);
    } finally {
      fs.rmSync(tmpMp3, { force: true });
    }
  });

  test('should calculate correct GOP for 60 FPS and 30 FPS (2-second keyframe)', () => {
    const pipe60 = gstreamerPipelineBuilder.buildPipeline({
      cameras: [{ rtspUrl: 'rtsp://192.168.1.100:554/ch0' }],
      facebook: { rtmpUrl: 'rtmp://fb/stream', fps: 60, bitrate: 6000 }
    });
    expect(pipe60).toMatch(/(?:gop-size=120|key-int-max=120)/);

    const pipe30 = gstreamerPipelineBuilder.buildPipeline({
      cameras: [{ rtspUrl: 'rtsp://192.168.1.100:554/ch0' }],
      facebook: { rtmpUrl: 'rtmp://fb/stream', fps: 30, bitrate: 4000 }
    });
    expect(pipe30).toMatch(/(?:gop-size=60|key-int-max=60)/);
  });

  test('should isolate queues with leaky downstream to prevent cross-branch stalls', () => {
    const pipeline = gstreamerPipelineBuilder.buildPipeline({
      cameras: sampleCameras,
      facebook: { rtmpUrl: 'rtmp://fb/stream' },
      youtube: { rtmpUrl: 'rtmp://yt/stream' },
      hdmi: { enabled: true }
    });

    expect(pipeline).toContain('queue name=fb_q max-size-buffers=60 max-size-time=2000000000 max-size-bytes=0 leaky=downstream');
    expect(pipeline).toContain('queue name=yt_q max-size-buffers=60 max-size-time=2000000000 max-size-bytes=0 leaky=downstream');
    expect(pipeline).toContain('queue name=hdmi_q max-size-buffers=5 max-size-time=100000000 max-size-bytes=0 leaky=downstream');
  });
});

describe('GStreamer In-Process Engine Service & Failure Detection', () => {
  test('should report GStreamer service availability and GIO/SSL TLS env', () => {
    expect(gstreamerService.isAvailable()).toBe(true);
    const runtime = gstreamerRuntimeDetector.detectRuntime();
    expect(runtime.env.GIO_MODULE_DIR).toBeDefined();
    expect(runtime.env.SSL_CERT_FILE).toBeDefined();
    expect(fs.existsSync(runtime.env.SSL_CERT_FILE)).toBe(true);
  });

  test('should reject unreachable RTMP destination cleanly via startCameraStream instead of reporting LIVE', async () => {
    const fakeBroadcast = { _id: '65f000000000000000009991' };
    const fakeAutomation = {
      _id: '65f000000000000000009992',
      fps: 30,
      audioSourceType: 'SILENT',
      sourceType: 'RTSP_CAMERA'
    };
    const fakeCamera = {
      targetInputUrl: 'rtsp://127.0.0.1:59998/unreachable_cam',
      videoCodec: 'h264',
      fps: 25
    };

    await expect(
      gstreamerService.startCameraStream(
        fakeBroadcast,
        fakeAutomation,
        fakeCamera,
        'rtmp://127.0.0.1:59999/live/dead_key'
      )
    ).rejects.toThrow(/Failed to transition|failed on startup|Connection refused|Could not connect|Cannot connect/i);

    expect(gstreamerService.isRunning(fakeBroadcast._id)).toBe(false);
  }, 25000);
});
