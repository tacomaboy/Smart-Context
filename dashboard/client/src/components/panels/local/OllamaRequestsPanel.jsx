import { LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid } from "recharts";
import { useLiveSeries } from "../../../hooks/useLiveSeries";
import { formatModelLabel } from "../../../lib/modelTiers";
import { ChartBox } from "../../shared/ChartBox";

function OllamaReqTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const row = payload[0]?.payload;
  if (!row) return null;
  return (
    <div className="sc-tooltip">
      <div className="sc-tooltip-title">{row.model}</div>
      <div className="sc-tooltip-row">
        <span>Time:</span>
        <span>{row.time}</span>
      </div>
      <div className="sc-tooltip-row">
        <span>Throughput:</span>
        <span>{row.tokensPerSecond} tok/s</span>
      </div>
    </div>
  );
}

export function OllamaRequestsPanel() {
  const requests = useLiveSeries("/dashboard-api/ollama-requests", "ollama-request", 500);

  const chartData = requests.map((r) => ({
    time: new Date(r.ts).toLocaleTimeString(),
    model: formatModelLabel(r.model, "unknown"),
    tokensPerSecond: r.tokensPerSecond ? Math.round(r.tokensPerSecond * 10) / 10 : 0,
  }));

  const recent = requests.slice(-10).reverse();

  return (
    <>
      <p className="muted">
        Only requests routed through this dashboard are captured. Point your Ollama client&apos;s base URL (e.g.{" "}
        <code>OLLAMA_HOST</code>) at this server&apos;s port instead of Ollama directly to track them.
      </p>
      {requests.length === 0 && <p className="muted">No requests recorded yet.</p>}
      {chartData.length > 1 && (
        <ChartBox height={160}>
          <LineChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
            <XAxis dataKey="time" hide />
            <YAxis width={40} />
            <Tooltip content={<OllamaReqTooltip />} />
            <Line type="monotone" dataKey="tokensPerSecond" stroke="var(--accent)" dot={false} isAnimationActive={false} />
          </LineChart>
        </ChartBox>
      )}
      {recent.length > 0 && (
        <table className="data-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Model</th>
              <th>Tok/s</th>
              <th>Eval tokens</th>
              <th>Prompt tokens</th>
            </tr>
          </thead>
          <tbody>
            {recent.map((r, i) => (
              <tr key={i}>
                <td>{new Date(r.ts).toLocaleTimeString()}</td>
                <td>{formatModelLabel(r.model, "unknown")}</td>
                <td>{r.tokensPerSecond ? r.tokensPerSecond.toFixed(1) : "-"}</td>
                <td>{r.evalCount ?? "-"}</td>
                <td>{r.promptEvalCount ?? "-"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
