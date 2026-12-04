import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const seconds = milliseconds => (milliseconds / 1000).toFixed(3);

function videoCommand(executable, args, options) {
  const result = run(executable, args, { windowsHide: true, maxBuffer: 64 * 1024, ...options });
  try { if (result.child.pid) setPriority(result.child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
  return result;
}

async function removeClip(path) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try { await rm(path, { force: true }); return; }
    catch (error) {
      if (!['EBUSY', 'EACCES', 'EPERM'].includes(error.code) || attempt === 3) throw error;
      await wait(80);
    }
  }
}

export function createReplayTrimmer({ executable, directory }) {
  const prepareDirectory = async () => {
    await mkdir(directory, { recursive: true });
    const files = await readdir(directory, { withFileTypes: true });
    const staleBefore = Date.now() - 60 * 60_000;
    for (const file of files) {
      if (!file.isFile() || !/^duo-cup-replay-[0-9a-f-]{36}\.mp4$/i.test(file.name)) continue;
      const path = join(directory, file.name);
      await stat(path).then(info => info.mtimeMs < staleBefore && removeClip(path)).catch(() => {});
    }
  };
  let directoryReady;
  const trim = async (inputPath, { start, duration }, { signal } = {}) => {
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0) {
      throw new RangeError('Некорректные границы клипа повтора');
    }
    directoryReady ??= prepareDirectory().catch(error => { directoryReady = undefined; throw error; });
    await directoryReady;
    const path = join(directory, `duo-cup-replay-${randomUUID()}.mp4`);
    const cleanup = () => removeClip(path);
    try {
      await videoCommand(executable, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-n', '-threads', '2', '-filter_threads', '1',
        '-ss', seconds(start), '-i', inputPath, '-t', seconds(duration), '-map', '0:v:0',
        '-an', '-sn', '-dn', '-vf', "scale=w='min(iw,1280)':h='min(ih,720)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,setpts=PTS-STARTPTS",
        '-c:v', 'mpeg4', '-q:v', '3', '-g', '30', '-threads', '2', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path],
      { timeout: 3500, signal });
      return { path, cleanup };
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  };
  const probe = join(dirname(executable), 'ffprobe.exe');
  if (isAbsolute(executable) && existsSync(probe)) {
    trim.probeDuration = async (inputPath, { signal } = {}) => {
      const { stdout } = await videoCommand(probe, ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', inputPath], { timeout: 1000, signal });
      const duration = Number(stdout.trim()) * 1000;
      return Number.isFinite(duration) && duration > 0 ? duration : null;
    };
  }
  return trim;
}
