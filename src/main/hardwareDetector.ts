/**
 * Scans the local machine and caches cloud sidecar passports.
 */
import { execFileSync } from 'child_process';
import { arch, cpus, platform, totalmem } from 'os';

import type { ComputeProfileId } from '../shared/compute-providers.config';
import {
  appleVramBudgetGb,
  classifyHardware,
  formatHardwareLabel,
  passportFromProfile,
  roundGb,
  type HardwarePassport,
  type HardwarePlatform,
} from '../shared/hardware-detect';

function run(cmd: string, args: string[], timeout = 4000): string | null {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = out.trim();
    return text || null;
  } catch {
    return null;
  }
}

function appleChipName(): string {
  const brand = run('sysctl', ['-n', 'machdep.cpu.brand_string']) || cpus()[0]?.model || 'Apple Silicon';
  const match = brand.match(/M\d+(?:\s+(?:Pro|Max|Ultra))?/i);
  return match ? match[0].replace(/\s+/g, ' ') : brand.replace(/^Apple\s+/i, '');
}

function nvidiaPassport(): { gpuName: string; vramGb: number; cudaVersion?: string } | null {
  const line = run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
  if (!line) return null;
  const first = line.split('\n')[0] || '';
  const parts = first.split(',').map((part) => part.trim());
  const gpuName = parts[0];
  const mem = Number(parts[1]);
  if (!gpuName || !Number.isFinite(mem)) return null;
  const smi = run('nvidia-smi', []);
  const cuda = smi?.match(/CUDA Version:\s*([0-9.]+)/i)?.[1];
  return {
    gpuName,
    vramGb: roundGb(mem / 1024),
    cudaVersion: cuda,
  };
}

export class HardwareDetectorService {
  private local: HardwarePassport | null = null;
  private cloud = new Map<ComputeProfileId, HardwarePassport>();

  scanLocal(): HardwarePassport {
    const ramGb = roundGb(totalmem() / (1024 ** 3));
    const osName = platform();
    const machine = arch();
    const nvidia = nvidiaPassport();

    let platformKind: HardwarePlatform = 'cpu';
    let gpuName = cpus()[0]?.model || 'CPU';
    let vramGb = ramGb;
    let cudaVersion: string | undefined;

    if (osName === 'darwin' && machine === 'arm64') {
      platformKind = 'apple_silicon';
      gpuName = appleChipName();
      vramGb = appleVramBudgetGb(ramGb);
    } else if (nvidia) {
      platformKind = 'nvidia_cuda';
      gpuName = nvidia.gpuName;
      vramGb = nvidia.vramGb;
      cudaVersion = nvidia.cudaVersion;
    }

    const passport: HardwarePassport = {
      platform: platformKind,
      hardwareClass: classifyHardware({ platform: platformKind, vramGb }),
      gpuName,
      vramGb,
      ramGb,
      cudaVersion,
      os: osName,
      arch: machine,
      source: 'local',
      profileId: 'local',
      label: '',
    };
    passport.label = formatHardwareLabel(passport);
    this.local = passport;
    return passport;
  }

  getLocal(): HardwarePassport {
    return this.local || this.scanLocal();
  }

  rememberCloud(profileId: ComputeProfileId, detected: {
    gpuName?: string;
    gpu_name?: string;
    vramGb?: number;
    vram_gb?: number;
    cudaVersion?: string;
    cuda_version?: string;
    ramGb?: number;
    ram_gb?: number;
    platform?: HardwarePlatform;
  }): HardwarePassport | null {
    const gpuName = detected.gpuName || detected.gpu_name;
    const vramGb = detected.vramGb ?? detected.vram_gb;
    if (!gpuName || !vramGb) return null;
    const platformKind = detected.platform || 'nvidia_cuda';
    const passport: HardwarePassport = {
      platform: platformKind,
      hardwareClass: classifyHardware({ platform: platformKind, vramGb }),
      gpuName,
      vramGb: roundGb(vramGb),
      ramGb: roundGb(detected.ramGb ?? detected.ram_gb ?? vramGb),
      cudaVersion: detected.cudaVersion || detected.cuda_version,
      os: '',
      arch: '',
      source: 'cloud',
      profileId,
      label: '',
    };
    passport.label = formatHardwareLabel(passport);
    this.cloud.set(profileId, passport);
    return passport;
  }

  passportFor(profile: {
    id: ComputeProfileId;
    local: boolean;
    shortName: string;
    vramLimitGb: number;
  }): HardwarePassport {
    if (profile.local) return this.getLocal();
    return this.cloud.get(profile.id) || passportFromProfile({
      profileId: profile.id,
      local: false,
      shortName: profile.shortName,
      vramLimitGb: profile.vramLimitGb,
    });
  }
}
