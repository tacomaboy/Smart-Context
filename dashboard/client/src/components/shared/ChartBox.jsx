import { ResponsiveContainer } from "recharts";

// Wraps Recharts ResponsiveContainer so it always measures a definite height:
// natural `height` px in auto-sized cards, or stretching to fill the card when
// the user drags the card taller.
export function ChartBox({ height = 220, children }) {
  return (
    <div className="panel-chart" style={{ "--chart-height": `${height}px` }}>
      <div className="panel-chart-inner">
        <ResponsiveContainer width="100%" height="100%">
          {children}
        </ResponsiveContainer>
      </div>
    </div>
  );
}
