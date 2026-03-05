import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { spawn } from "child_process";


let lastPlayedAt = 0;
const DEBOUNCE_MS = 3000;

// ---------------------------------------------------------------------------
// WAV generation — synthesises a descending "FAAAAH" wail as 16-bit mono PCM
// ---------------------------------------------------------------------------
function buildFaahWav(): Buffer {
  const sampleRate = 22050;
  const duration = 1.8;
  const numSamples = Math.floor(sampleRate * duration);
  const dataBytes = numSamples * 2; // 16-bit = 2 bytes per sample
  const buf = Buffer.alloc(44 + dataBytes);

  // RIFF header
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  // fmt chunk
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  // data chunk
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  // Audio samples
  let phase = 0;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const progress = t / duration;

    // Frequency sweeps from 380 Hz down to 85 Hz (the "falling wail")
    const freq = 380 * Math.pow(85 / 380, progress);

    // Vibrato kicks in after 0.15s
    const vibrato = t > 0.15 ? Math.sin(2 * Math.PI * 5.5 * t) * 12 : 0;

    // Advance phase
    phase += (2 * Math.PI * (freq + vibrato)) / sampleRate;

    // Sawtooth via harmonics (gives a "harsh/human" vowel character)
    const s =
      Math.sin(phase) +
      0.5 * Math.sin(2 * phase) +
      0.33 * Math.sin(3 * phase) +
      0.25 * Math.sin(4 * phase);
    const normalised = s / 2.08; // bring back to roughly [-1, 1]

    // Amplitude envelope: quick attack, sustain, then fade out
    const attack = Math.min(t / 0.04, 1);
    const release = t > duration - 0.35 ? Math.max(0, (duration - t) / 0.35) : 1;
    const envelope = attack * release;

    const sample = Math.max(-32768, Math.min(32767, Math.round(normalised * envelope * 28000)));
    buf.writeInt16LE(sample, 44 + i * 2);
  }

  return buf;
}

// Returns path to the WAV file to play, generating it once into /tmp if needed.
function getSoundPath(extensionPath: string): string {
  // Prefer user-provided MP3
  const mp3 = path.join(extensionPath, "media", "faah.mp3");
  if (fs.existsSync(mp3)) {
    return mp3;
  }

  // Fall back to synthesised WAV cached in /tmp
  const wav = path.join(os.tmpdir(), "faah-sound.wav");
  if (!fs.existsSync(wav)) {
    fs.writeFileSync(wav, buildFaahWav());
  }
  return wav;
}

// ---------------------------------------------------------------------------
// Cross-platform audio playback via system utilities
// ---------------------------------------------------------------------------
function playSoundFile(filePath: string, volume: number): void {
  const platform = process.platform;

  if (platform === "darwin") {
    // afplay -v accepts 0..255 (values > 1 amplify; we clamp to 1)
    spawn("afplay", ["-v", String(volume), filePath], { detached: true, stdio: "ignore" }).unref();
    return;
  }

  if (platform === "linux") {
    if (filePath.endsWith(".mp3")) {
      spawn("mpg123", ["-q", filePath], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("aplay", ["-q", filePath], { detached: true, stdio: "ignore" }).unref();
    }
    return;
  }

  if (platform === "win32") {
    // PowerShell SoundPlayer (WAV only; MP3 falls back to Start-Process)
    if (filePath.endsWith(".wav")) {
      spawn(
        "powershell",
        ["-NoProfile", "-Command", `(New-Object Media.SoundPlayer '${filePath}').PlaySync()`],
        { detached: true, stdio: "ignore" }
      ).unref();
    } else {
      spawn("powershell", ["-NoProfile", "-Command", `Start-Process '${filePath}'`], {
        detached: true,
        stdio: "ignore",
      }).unref();
    }
  }
}

// ---------------------------------------------------------------------------
// Core playback logic
// ---------------------------------------------------------------------------
function shouldPlay(): boolean {
  const config = vscode.workspace.getConfiguration("faah");
  if (!config.get<boolean>("enabled", true)) {
    return false;
  }
  const now = Date.now();
  if (now - lastPlayedAt < DEBOUNCE_MS) {
    return false;
  }
  lastPlayedAt = now;
  return true;
}

function playFaaah(extensionPath: string): void {
  if (!shouldPlay()) {
    return;
  }
  const volume = vscode.workspace.getConfiguration("faah").get<number>("volume", 0.8)!;
  const soundPath = getSoundPath(extensionPath);
  playSoundFile(soundPath, volume);
}


// ---------------------------------------------------------------------------
// Extension entry points
// ---------------------------------------------------------------------------
export function activate(context: vscode.ExtensionContext): void {
  const extPath = context.extensionPath;

  getSoundPath(extPath);

  vscode.window.showInformationMessage("FAAAAH activated ✓");

  // 1. Any VS Code task that fails
  context.subscriptions.push(
    vscode.tasks.onDidEndTaskProcess((e) => {
      if (e.exitCode !== undefined && e.exitCode !== 0) {
        playFaaah(extPath);
      }
    })
  );

  // 2a. Shell integration API (VS Code 1.93+)
  context.subscriptions.push(
    vscode.window.onDidEndTerminalShellExecution((e) => {
      if (e.exitCode !== undefined && e.exitCode !== 0) {
        playFaaah(extPath);
      }
    })
  );

  // 2b. Fallback: parse shell integration escape sequences from raw terminal data.
  //     VS Code shell integration emits \x1b]133;D;EXIT_CODE\x07 at command end.
  //     This works even on older VS Code/Cursor forks where 2a doesn't fire.
  const winAny = vscode.window as any;
  if (typeof winAny.onDidWriteTerminalData === "function") {
    context.subscriptions.push(
      winAny.onDidWriteTerminalData((e: { data: string }) => {
        const match = e.data.match(/\x1b\]133;D;(\d+)\x07/);
        if (match && parseInt(match[1], 10) !== 0) {
          playFaaah(extPath);
        }
      })
    );
  }

  // 3. Manual trigger
  context.subscriptions.push(
    vscode.commands.registerCommand("faah.play", () => {
      lastPlayedAt = 0;
      playFaaah(extPath);
    })
  );
}

export function deactivate(): void {
  // nothing to clean up
}
