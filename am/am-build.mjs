// Dijalankan di GitHub Actions: memakai lib/alightPreset.js asli dari bot WA.
import fs from 'fs';
import { execFileSync } from 'child_process';
import AdmZip from 'adm-zip';
import { downloadAndParseAlightPreset, buildAbsprojFromPreset, buildParallelAbsprojParts } from './alightPreset.js';

const input = new AdmZip(process.argv[2]);
const req = JSON.parse(input.readAsText('request.json'));
const out = new AdmZip();
const done = (r) => { out.addFile('result.json', Buffer.from(JSON.stringify(r))); out.writeZip(process.argv[3]); };

try {
  const preset = await downloadAndParseAlightPreset(req.url);
  if (req.mode === 'info') {
    done({
      ok: true, title: preset.title, width: preset.width, height: preset.height, fps: preset.fps,
      durationSec: preset.durationSec, wm: preset.watermarkPreviewCount || 0, overlay: preset.preservedOverlayCount || 0,
      photos: preset.photoSlots.map((s) => ({ index: s.index, kind: s.kind || '', label: s.label || s.filename || '' })),
      preservedDetails: (preset.preservedMedia || []).slice(0, 6).map((p) => ({
        name: p.label || p.filename || p.kind || 'media',
        reasons: Array.isArray(p.reasons) ? p.reasons : []
      })),
      audio: preset.audioSlots.length, audioBundled: preset.audioSlots.filter((a) => a.hasBundled).length,
      debugInfo: preset.debugInfo || null
    });
  } else {
    preset.photoSlots.forEach((slot, i) => {
      const meta = req.photos?.[i];
      if (!meta) return;
      slot.filledBuffer = input.readFile(meta.name);
      slot.filledMime = meta.mime;
      slot.filledExt = meta.ext;
    });
    if (req.audio) {
      let buffer = input.readFile(req.audio.name);
      let ext = req.audio.ext;
      if (req.audio.video) {
        fs.writeFileSync('in.mp4', buffer);
        execFileSync('ffmpeg', ['-y', '-i', 'in.mp4', '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', 'out.mp3']);
        buffer = fs.readFileSync('out.mp3');
        ext = '.mp3';
      }
      preset.customAudio = { buffer, ext, filename: `audio_user${ext}` };
    }
    if (req.parts > 1) {
      const split = buildParallelAbsprojParts(preset, { parts: req.parts, fps: req.fps });
      split.parts.forEach((p, i) => out.addFile(`part${i + 1}.absproj`, p.absprojBuffer));
      if (split.fullAudio?.buffer?.length) out.addFile('fullaudio' + (split.fullAudio.ext || '.mp3'), split.fullAudio.buffer);
      done({ ok: true, parts: split.parts.length, title: split.title, wm: split.removedWatermarkCount });
    } else {
      const built = buildAbsprojFromPreset(preset);
      out.addFile('part1.absproj', built.absprojBuffer);
      done({ ok: true, parts: 1, title: built.title, wm: built.removedWatermarkCount });
    }
  }
} catch (err) {
  done({ ok: false, error: String(err?.message || err).replace(/https?:\/\/\S+/gi, '').slice(0, 180) });
}
