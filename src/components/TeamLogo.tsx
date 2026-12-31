import { useEffect, useState, type CSSProperties } from "react";
import { teamLogoColorOf } from "../lib/teamLogoColors";

// 队徽：有图显示图；无图或图片加载失败显示队名首字 + 固定色块。
// url 变化时重置 broken，避免换队/换 logo 后仍停在 fallback。
// 默认装饰性（相邻已有队名文本时不重复播报）；仅在只有队徽没有队名处传 alt 提供可读名称。
export function TeamLogo({
  name,
  url,
  size = 24,
  alt,
}: {
  name: string;
  url?: string | null;
  size?: number;
  alt?: string;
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
        alt={alt ?? ""}
        style={box}
        onError={() => setBroken(true)}
      />
    );
  }
  const fallbackStyle: CSSProperties = {
    ...box,
    background: teamLogoColorOf(name),
    fontSize: Math.max(10, Math.round(size * 0.46)),
  };
  if (alt) {
    return (
      <span
        className="team-logo team-logo-fallback"
        style={fallbackStyle}
        role="img"
        aria-label={alt}
      >
        {name.slice(0, 1)}
      </span>
    );
  }
  return (
    <span
      className="team-logo team-logo-fallback"
      style={fallbackStyle}
      aria-hidden="true"
    >
      {name.slice(0, 1)}
    </span>
  );
}
