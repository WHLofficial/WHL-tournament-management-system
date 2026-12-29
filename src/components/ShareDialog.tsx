import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  downloadCanvas,
  shareFontsReady,
  shareFontsTimeoutVersion,
  warmShareFonts,
} from "../lib/share";

// 分享预览弹窗：绘制分享卡 + 保存/转发 + 复制链接
// 微信内置浏览器不支持 <a download>，预览必须用 <img>（长按可保存/转发/识别二维码）；
// 每次绘制使用独立的离屏 canvas 生成快照，只有最新成功快照会更新预览、转发探测与保存导出的来源
export function ShareDialog({
  open,
  onClose,
  title,
  url,
  draw,
  controls,
  redrawKey,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  url: string;
  draw: (canvas: HTMLCanvasElement) => Promise<void> | void;
  controls?: ReactNode;
  redrawKey?: string;
}) {
  // 绘制请求序号：redrawKey 变化/关窗时让在途请求失效，防止旧结果覆盖最新结果
  const drawSeq = useRef(0);
  const snapshotRef = useRef<HTMLCanvasElement | null>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFallback, setCopyFallback] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [canShareFiles, setCanShareFiles] = useState(false);
  // 字体超时回退后字体才到达时递增，触发一次重绘换成正式字体
  const [fontRedrawTick, setFontRedrawTick] = useState(0);
  // 微信内置浏览器（Android X5 / iOS WKWebView）没有下载与地址栏，靠长按图片保存
  const isWeChat = /MicroMessenger/i.test(navigator.userAgent);

  // 挂载即预热分享字体（不等弹窗打开）：空闲时执行，避免与首屏资源抢带宽
  useEffect(() => {
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const run = () => {
      void warmShareFonts();
    };
    if (typeof w.requestIdleCallback === "function") {
      const id = w.requestIdleCallback(run, { timeout: 1500 });
      return () => w.cancelIdleCallback?.(id);
    }
    const timer = setTimeout(run, 300);
    return () => clearTimeout(timer);
  }, []);

  // 每次打开重置弹窗状态；绘制拆到独立 effect 以便 redrawKey 触发重绘
  useEffect(() => {
    if (!open) return;
    // 每次打开都作废旧快照：新一轮绘制成功前 save/转发探测保持空操作，避免导出上一次打开的内容
    snapshotRef.current = null;
    setImgSrc(null);
    setCopied(false);
    setCopyFallback(false);
    setErr(null);
  }, [open]);

  // 绘制分享卡：依赖 open/redrawKey；每个请求独占一张离屏 canvas，
  // 旧请求无论何时完成都只影响自己的画布；重绘期间保留上一张成功快照与旧预览
  useEffect(() => {
    if (!open) return;
    const seq = ++drawSeq.current;
    const timeoutMark = shareFontsTimeoutVersion();
    const canvas = document.createElement("canvas");
    Promise.resolve(drawRef.current(canvas))
      .then(() => {
        if (drawSeq.current !== seq) return;
        const src = canvas.toDataURL("image/png");
        snapshotRef.current = canvas;
        setImgSrc(src);
        setErr(null);
        // 本次绘制曾因字体超时回退：字体随后到达且加载成功时自动重绘
        if (shareFontsTimeoutVersion() > timeoutMark) {
          void warmShareFonts().then((ok) => {
            if (!ok || !shareFontsReady()) return;
            if (drawSeq.current !== seq) return;
            setFontRedrawTick((n) => n + 1);
          });
        }
      })
      .catch(() => {
        if (drawSeq.current !== seq) return;
        setErr("生成分享图失败");
      });
    return () => {
      // redrawKey 变化或关窗：使在途请求失效
      drawSeq.current++;
    };
  }, [open, redrawKey, fontRedrawTick]);

  // 系统分享面板（带图片文件）的可用性探测：只针对已发布的最新快照
  useEffect(() => {
    if (!open || !imgSrc) return;
    const snap = snapshotRef.current;
    if (!snap) return;
    let dead = false;
    void (async () => {
      try {
        const blob = await new Promise<Blob | null>((res) => snap.toBlob(res, "image/png"));
        if (dead) return;
        const file = blob ? new File([blob], `${title}.png`, { type: "image/png" }) : null;
        setCanShareFiles(!!file && !!navigator.canShare?.({ files: [file] }));
      } catch {
        /* 探测失败按不可用处理 */
      }
    })();
    return () => {
      dead = true;
    };
  }, [open, imgSrc, title]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 微信里没有地址栏可手动复制，展示链接本体供长按/选中复制
      setCopyFallback(true);
    }
  };

  const save = async () => {
    // 始终导出最新一张成功发布的快照；重绘进行中导出的仍是旧预览而不是半成品
    const c = snapshotRef.current;
    if (!c) return;
    try {
      const blob = await new Promise<Blob | null>((res) => c.toBlob(res, "image/png"));
      if (blob) {
        const file = new File([blob], `${title}.png`, { type: "image/png" });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file], title });
          return;
        }
      }
    } catch (e) {
      // 用户在系统分享面板点了取消，不算失败
      if (e instanceof DOMException && e.name === "AbortError") return;
    }
    downloadCanvas(c, `${title}.png`);
  };

  return (
    <div className="share-dialog-mask" onClick={onClose}>
      <div
        className={`share-dialog${controls ? " share-dialog--controls" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="share-dialog-head">
          <h3>{title}</h3>
          <button type="button" className="share-close" onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        {!imgSrc && !err && (
          <div className="share-loading" role="status">
            正在生成分享图…
          </div>
        )}
        {imgSrc && <img className="share-canvas" src={imgSrc} alt={title} />}
        {err && (
          <p className="error-msg" role="alert">
            {err}
          </p>
        )}
        {isWeChat && <p className="hint share-wx-hint">长按上方图片即可保存或转发给朋友</p>}
        {copyFallback && (
          <input
            className="input"
            readOnly
            value={url}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="分享链接"
          />
        )}
        {controls}
        <div className="share-actions">
          {(canShareFiles || !isWeChat) && (
            <button type="button" className="btn" onClick={save} disabled={!imgSrc}>
              {canShareFiles ? "转发 / 保存" : "保存图片"}
            </button>
          )}
          <button type="button" className="btn btn-primary" onClick={copy}>
            {copied ? "已复制" : "复制链接"}
          </button>
        </div>
      </div>
    </div>
  );
}
