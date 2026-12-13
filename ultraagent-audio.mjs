import { spawn } from "node:child_process";

export const realtimeAudioFormat = { type: "audio/pcm", rate: 24_000 };
// Lower the pitch at playback and offset the slower playback in the Realtime session.
export const realtimePlaybackRate = 21_000;
export const realtimeAudioSpeed = realtimeAudioFormat.rate / realtimePlaybackRate;

export function pcmWaveHeader(bytes, sampleRate, channels = 1) {
  const bytesPerFrame = channels * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // Linear PCM.
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * bytesPerFrame, 28);
  header.writeUInt16LE(bytesPerFrame, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

export function pcmWave(chunks, sampleRate, channels = 1) {
  const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
  return Buffer.concat([pcmWaveHeader(bytes, sampleRate, channels), ...chunks], 44 + bytes);
}

const playWindows = `
  $ErrorActionPreference = 'Stop'
  $wave = [System.IO.MemoryStream]::new()
  [Console]::OpenStandardInput().CopyTo($wave)
  $wave.Position = 0
  $player = [System.Media.SoundPlayer]::new($wave)
  try { $player.Load(); $player.PlaySync() }
  finally { $player.Dispose(); $wave.Dispose() }
`;

export function playRealtimeAudio(chunks, signal) {
  const windows = process.platform === "win32";
  const command = windows ? "powershell.exe" : "ffplay";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(playWindows, "utf16le").toString("base64")]
    : ["-hide_banner", "-loglevel", "error", "-nodisp", "-autoexit", "-i", "pipe:0"];
  return new Promise((resolve, reject) => {
    const player = spawn(command, args, { signal, windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    player.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
    player.stdin.on("error", error => {
      if (error.code !== "EPIPE") reject(error);
    });
    player.once("error", reject);
    player.once("close", code => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
    player.stdin.end(pcmWave(chunks, realtimePlaybackRate));
  });
}
