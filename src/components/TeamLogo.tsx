import { useEffect, useState, type CSSProperties } from "react";
import { teamLogoColorOf } from "../lib/teamLogoColors";

// 队徽：有图显示图；无图或图片加载失败显示队名首字 + 固定色块。
// url 变化时重置 broken，避免换队/换 logo 后仍停在 fallback。
export function TeamLogo({
  name,
  url,
  size = 24,
}: {
  name: string;
  url?: string | null;
  size?: number;
}) {
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [url]);

  const box: CSSProperties = { width: size, height: size };
  if (url && !broken) {
    return (
      <img
        className="team-logo"
        src={url}
        alt={name}
        style={box}
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span
      className="team-logo team-logo-fallback"
      style={{ ...box, background: teamLogoColorOf(name), fontSize: Math.max(10, Math.round(size * 0.46)) }}
      role="img"
      aria-label={name}
      title={name}
    >
      {name.slice(0, 1)}
    </span>
  );
}
