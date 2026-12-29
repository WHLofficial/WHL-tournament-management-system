import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { FeedItemDTO } from "../../shared/news";

// 首页快讯跑马灯：双副本无缝滚动，可暂停/继续；reduced-motion 下停走并隐藏第二副本（CSS 负责）
export function NewsTicker({
  items,
  hrefOf,
  timeOf,
}: {
  items: FeedItemDTO[];
  hrefOf: (item: FeedItemDTO) => string;
  timeOf: (at: string) => string;
}): ReactNode {
  const [paused, setPaused] = useState(false);
  if (items.length === 0) return null;
  return (
    <div className={`whl-ticker${paused ? " paused" : ""}`} aria-label="快讯">
      <span className="whl-ticker-tag">快讯</span>
      <div className="whl-ticker-viewport">
        <div className="whl-ticker-inner">
          {[0, 1].map((dup) =>
            items.map((i) => (
              <Link
                key={`${dup}-${i.id}`}
                className="whl-ticker-item"
                to={hrefOf(i)}
                aria-hidden={dup === 1 || undefined}
                tabIndex={dup === 1 ? -1 : undefined}
              >
                <span className="t">{timeOf(i.at ?? "")}</span>
                {i.title}
              </Link>
            )),
          )}
        </div>
      </div>
      <button
        type="button"
        className="whl-ticker-toggle"
        aria-label={paused ? "继续快讯滚动" : "暂停快讯滚动"}
        onClick={() => setPaused((v) => !v)}
      >
        {paused ? "继续" : "暂停"}
      </button>
    </div>
  );
}
