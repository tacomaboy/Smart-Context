import { useEffect, useMemo, useState } from "react";
import { AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { ChartBox } from "../../shared/ChartBox";

const ACTIVE_WINDOW_MS = 10_000;
const DISPLAY_WINDOW = 120;

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function GpuUsagePanel() {
  const samples = useLiveSeries("/dashboard-api/gpu-usage", "gpu-usage", 600);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 2000);
    return () => clearInterval(timer);
  }, []);

  const latest = samples[samples.length - 1];
  const isActive = latest ? now - latest.ts < ACTIVE_WINDOW_MS : false;

  const chartData = useMemo(
    () =>
      samples.slice(-DISPLAY_WINDOW).map((s) => ({
        time: formatTime(s.ts),
        gpu: s.gpuUtilPercent,
      })),
    [samples],
  );

  return (
    <>
      <p className="muted">
        Sampled via <code>nvidia-smi</code> only while Ollama has a model loaded -- not a general system monitor.
      </p>
      {!latest && <p className="muted">No samples yet. Run something through Ollama to see it here.</p>}
      {latest && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat-value">{isActive ? `${latest.gpuUtilPercent}%` : "--"}</div>
              <div className="stat-label">GPU utilization</div>
            </div>
            <div className="stat">
              <div className="stat-value">{(latest.memUsedMb / 1024).toFixed(1)} GB</div>
              <div className="stat-label">VRAM used</div>
            </div>
            <div className="stat">
              <div className="stat-value">{Math.round(latest.tempC)}&deg;C</div>
              <div className="stat-label">Temperature</div>
            </div>
            <div className="stat">
              <div className="stat-value">{Math.round(latest.powerW)} W</div>
              <div className="stat-label">Power draw</div>
            </div>
          </div>
          {!isActive && <p className="muted">Ollama is idle -- last sampled at {formatTime(latest.ts)}.</p>}
        </>
      )}
      {chartData.length > 1 && (
        <ChartBox height={200}>
          <AreaChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="time" interval="preserveStartEnd" minTickGap={40} />
            <YAxis domain={[0, 100]} width={48} unit="%" />
            <Tooltip />
            <Area
              type="monotone"
              dataKey="gpu"
              name="GPU %"
              stroke="var(--accent)"
              fill="var(--accent)"
              fillOpacity={0.25}
              isAnimationActive={false}
            />
          </AreaChart>
        </ChartBox>
      )}
    </>
  );
}
