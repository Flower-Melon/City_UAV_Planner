'use strict';

const fs = require('node:fs');
const path = require('node:path');

const NUMBERED_MISSION_RE = /^\d{6,}$/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;

function readDirSafe(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function missionDir(outputRoot, missionId) {
  if (typeof missionId !== 'string' || !SAFE_SEGMENT_RE.test(missionId)) {
    throw Error('无效的任务编号');
  }
  return path.join(outputRoot, missionId);
}

function missionFile(outputRoot, missionId) {
  return path.join(missionDir(outputRoot, missionId), 'mission.json');
}

function reconDir(outputRoot, missionId) {
  return missionId
    ? path.join(missionDir(outputRoot, missionId), 'recon')
    : path.join(outputRoot, 'recon');
}

function briefingsDir(outputRoot, missionId) {
  return path.join(missionDir(outputRoot, missionId), 'briefings');
}

function allocateMissionDir(outputRoot) {
  fs.mkdirSync(outputRoot, { recursive: true });
  const max = readDirSafe(outputRoot)
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .reduce((acc, entry) => {
      const val = BigInt(entry.name);
      return val > acc ? val : acc;
    }, 0n);

  for (let n = max + 1n; ; n++) {
    const id = String(n).padStart(6, '0');
    const dir = path.join(outputRoot, id);
    try {
      fs.mkdirSync(dir);
      const rDir = path.join(dir, 'recon');
      fs.mkdirSync(rDir, { recursive: true });
      return {
        id,
        dir,
        reconDir: rDir,
        briefingsDir: path.join(dir, 'briefings'),
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

function listMissionDirs(outputRoot) {
  const results = [];
  for (const entry of readDirSafe(outputRoot)) {
    if (!entry.isDirectory() || !NUMBERED_MISSION_RE.test(entry.name)) continue;
    const dir = path.join(outputRoot, entry.name);
    const file = path.join(dir, 'mission.json');
    if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      results.push({ id: entry.name, dir, file });
    }
  }
  return results;
}

function writeTextAtomic(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, JSON.stringify(value, null, 2) + '\n');
}

function writeBriefingFiles(outputRoot, missionId, sequence, entry) {
  const seq = String(sequence).padStart(6, '0');
  const dir = briefingsDir(outputRoot, missionId);
  writeJsonAtomic(path.join(dir, `${seq}.json`), {
    sequence,
    mission_id: missionId,
    ...entry,
  });

  const evidenceText = (entry.evidence || []).length
    ? entry.evidence.map((id) => `#${id}`).join(', ')
    : '无';
  const latencyNote = entry.latency_ms != null ? `（耗时 ${entry.latency_ms} ms）` : '';
  const md = [
    `# 态势研判 #${sequence}（任务 ${missionId}）`,
    '',
    `- 生成时间：${entry.at || ''}`,
    `- 模型：${entry.model || '未记录'}${latencyNote}`,
    `- 引用事件：${evidenceText}`,
    '',
    '## 当前态势',
    '',
    entry.summary || '',
    '',
    '## 下一步关注',
    '',
    entry.next_focus || '无',
    '',
  ].join('\n');
  writeTextAtomic(path.join(dir, `${seq}.md`), md);
}

function resolveReconImage(outputRoot, missionId, frame, kind) {
  if (typeof frame !== 'string' || !SAFE_SEGMENT_RE.test(frame)) return null;
  if (kind !== 'raw' && kind !== 'visualized') return null;
  const suffix = kind === 'raw' ? '_raw.png' : '_visualized.jpg';
  const fileName = `${frame}${suffix}`;

  if (missionId != null) {
    if (typeof missionId !== 'string' || !SAFE_SEGMENT_RE.test(missionId)) return null;
    return path.join(outputRoot, missionId, 'recon', fileName);
  }

  const legacyPrefixMatch = /^(\d{6,})_([a-zA-Z0-9_-]+)$/.exec(frame);
  if (legacyPrefixMatch) {
    const candidate = path.join(
      outputRoot,
      legacyPrefixMatch[1],
      'recon',
      `${legacyPrefixMatch[2]}${suffix}`,
    );
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return candidate;
    }
  }
  return path.join(outputRoot, 'recon', fileName);
}

module.exports = {
  NUMBERED_MISSION_RE,
  SAFE_SEGMENT_RE,
  allocateMissionDir,
  listMissionDirs,
  missionDir,
  missionFile,
  reconDir,
  briefingsDir,
  writeJsonAtomic,
  writeTextAtomic,
  writeBriefingFiles,
  resolveReconImage,
};
