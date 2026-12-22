import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, constants } from 'node:fs/promises';

const exec = promisify(execFile);

// Only real compute devices from llama.cpp's device list, never a software Vulkan implementation.
export function parseGpuDevices(output) {
  const section = String(output).split(/Available devices:\s*\r?\n/i)[1] || '';
  const devices = [];
  for (const line of section.split(/\r?\n/)) {
    const match = /^\s*((?:Vulkan|CUDA|ROCm|HIP|SYCL)[0-9]+):\s+(.+?)\s+\((\d+)\s+MiB,\s*(\d+)\s+MiB free\)\s*$/i.exec(line);
    if (!match || /llvmpipe|lavapipe|swiftshader|software|basic render|\bCPU\b/i.test(match[2])) continue;
    devices.push({id:match[1],name:match[2].slice(0,160),total_mb:Number(match[3]),free_mb:Number(match[4])});
  }
  return devices.sort((a,b)=>b.free_mb-a.free_mb);
}

export async function probeGpu(binary) {
  try {
    await access(binary,constants.X_OK);
    const {stdout,stderr} = await exec(binary,['--list-devices'],{timeout:8000,killSignal:'SIGKILL',maxBuffer:256*1024});
    // Some releases emit the list on stderr.
    return parseGpuDevices(stdout+'\n'+stderr)[0] || parseGpuDevices(stderr)[0] || null;
  } catch { return null; }
}

export function gpuArgs(device,layers) {
  return device ? ['--device',device.id,'--n-gpu-layers',String(layers)] : ['--device','none','--n-gpu-layers','0'];
}

export function gpuStatus(gpu,active,fallback,mode) {
  if (mode === 'cpu') return 'CPU (вручную)';
  if (active === 'gpu' && gpu) return 'Режим GPU • '+gpu.name;
  if (active === 'cpu') return fallback ? 'CPU • резервный режим' : 'CPU';
  if (gpu) return fallback ? 'CPU • GPU временно недоступен' : 'GPU доступен • '+gpu.name;
  return 'CPU • GPU не обнаружен';
}
