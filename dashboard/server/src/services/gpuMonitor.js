import { exec } from "node:child_process";
import { promisify } from "node:util";
import { append } from "../store/jsonlStore.js";
import { broadcast } from "../wsHub.js";

const execAsync = promisify(exec);

const NVIDIA_SMI_QUERY =
  "utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw";

let warnedOnce = false;

async function readGpuStats() {
  const { stdout } = await execAsync(
    `nvidia-smi --query-gpu=${NVIDIA_SMI_QUERY} --format=csv,noheader,nounits`
  );
  // One line per physical GPU, e.g. "11, 2, 26720, 32607, 45, 125.16" -- take the first.
  const [line] = stdout.trim().split("\n");
  const [gpuUtilPercent, memUtilPercent, memUsedMb, memTotalMb, tempC, powerW] = line
    .split(",")
    .map((s) => parseFloat(s.trim()));
  return { gpuUtilPercent, memUtilPercent, memUsedMb, memTotalMb, tempC, powerW };
}

// Only samples nvidia-smi while Ollama actually has a model loaded -- this is
// meant to show "how hard is the GPU working while I'm using Ollama", not a
// general always-on system GPU monitor.
export async function sampleGpuIfActive(ollamaModelsActive) {
  if (!ollamaModelsActive) return;
  try {
    const stats = await readGpuStats();
    const record = { ts: Date.now(), ...stats };
    append("gpu-usage", record);
    broadcast("gpu-usage", record);
  } catch (err) {
    if (!warnedOnce) {
      console.warn("[gpu-monitor] nvidia-smi query failed (won't log again):", err.message || err);
      warnedOnce = true;
    }
  }
}
