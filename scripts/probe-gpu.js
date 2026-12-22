import { probeGpu } from '../backend/gpu.js';

const device = await probeGpu(process.argv[2] || '');
if (!device) process.exitCode = 1;
else console.log(device.id+': '+device.name+' ('+device.free_mb+' МБ свободной видеопамяти)');
