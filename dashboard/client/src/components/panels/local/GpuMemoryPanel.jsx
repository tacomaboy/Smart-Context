import { useEffect, useMemo, useState } from "react";
import { AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { usePersistedState } from "../../../hooks/usePersistedState";
import { ChartBox } from "../../shared/ChartBox";

const ACTIVE_WINDOW_MS = 10_000;
const DISPLAY_WINDOW = 120;
const UNITS = ["gb", "percent"];

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function GpuMemoryPanel() {
  const samples = useLiveSeries("/dashboard-api/gpu-usage", "gpu-usage", 600);
  const [unit, setUnit] = usePersistedState("gpu-memory.unit", "gb", UNITS);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 2000);
    return () => clearInterval(timer);
  }, []);

  const latest = samples[samples.length - 1];
  const isActive = latest ? now - latest.ts < ACTIVE_WINDOW_MS : false;

  const { chartData, peakGb, maxTotalGb } = useMemo(() => {
    const windowSamples = samples.slice(-DISPLAY_WINDOW);
    let peak = 0;
    let maxTotal = 0;
    const rows = windowSamples
      .filter((s) => Number.isFinite(s.memUsedMb))
      .map((s) => {
        const usedGbRaw = s.memUsedMb / 1024;
        const totalGbRaw = Number.isFinite(s.memTotalMb) && s.memTotalMb > 0 ? s.memTotalMb / 1024 : 0;
        if (usedGbRaw > peak) peak = usedGbRaw;
        if (totalGbRaw > maxTotal) maxTotal = totalGbRaw;
        const usedPct = totalGbRaw > 0 ? Math.round((s.memUsedMb / s.memTotalMb) * 100) : 0;
        return {
          time: formatTime(s.ts),
          usedGb: Number(usedGbRaw.toFixed(2)),
          totalGb: Number(totalGbRaw.toFixed(1)),
          usedPct,
        };
      });
    return { chartData: rows, peakGb: peak, maxTotalGb: maxTotal };
  }, [samples]);

  const vramPct =
    latest && Number.isFinite(latest.memUsedMb) && Number.isFinite(latest.memTotalMb) && latest.memTotalMb > 0
      ? Math.round((latest.memUsedMb / latest.memTotalMb) * 100)
      : 0;

  return (
    <>
      <div className="panel-toolbar">
        <p className="muted panel-desc">
          Sampled via <code>nvidia-smi</code> while Ollama has a model loaded.
        </p>
        <div className="range-toggle">
          <button className={unit === "gb" ? "active" : ""} onClick={() => setUnit("gb")}>
            GB
          </button>
          <button className={unit === "percent" ? "active" : ""} onClick={() => setUnit("percent")}>
            %
          </button>
        </div>
      </div>

      {!latest && <p className="muted">No samples yet. Run something through Ollama to see VRAM usage here.</p>}

      {latest && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="stat-value">{(latest.memUsedMb / 1024).toFixed(2)} GB</div>
              <div className="stat-label">VRAM used</div>
              <div className="stat-sub muted">of {(latest.memTotalMb / 1024).toFixed(1)} GB</div>
            </div>
            <div className="stat">
              <div className="stat-value">{vramPct}%</div>
              <div className="stat-label">VRAM %</div>
            </div>
            <div className="stat">
              <div className="stat-value">{Math.max(0, (latest.memTotalMb - latest.memUsedMb) / 1024).toFixed(1)} GB</div>
              <div className="stat-label">Free VRAM</div>
            </div>
            <div className="stat">
              <div className="stat-value">{peakGb.toFixed(1)} GB</div>
              <div className="stat-label">Peak (window)</div>
            </div>
            <div className="stat">
              <div className="stat-value">
                {isActive && Number.isFinite(latest.memUtilPercent) ? `${latest.memUtilPercent}%` : "--"}
              </div>
              <div className="stat-label">Mem controller</div>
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
            {unit === "gb" ? (
              <YAxis domain={[0, maxTotalGb > 0 ? Math.ceil(maxTotalGb) : "auto"]} width={56} unit=" GB" />
            ) : (
              <YAxis domain={[0, 100]} width={48} unit="%" />
            )}
            <Tooltip
              formatter={(_val, _name, item) => {
                const p = item?.payload;
                if (!p) return "";
                return p.totalGb > 0
                  ? `${p.usedGb.toFixed(2)} / ${p.totalGb.toFixed(1)} GB (${p.usedPct}%)`
                  : `${p.usedGb.toFixed(2)} GB (${p.usedPct}%)`;
              }}
            />
            <Area
              type="monotone"
              dataKey={unit === "gb" ? "usedGb" : "usedPct"}
              name="VRAM"
              stroke="var(--accent-2)"
              fill="var(--accent-2)"
              fillOpacity={0.25}
              isAnimationActive={false}
            />
          </AreaChart>
        </ChartBox>
      )}
    </>
  );
}
