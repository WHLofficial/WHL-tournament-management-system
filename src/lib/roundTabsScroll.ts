/**
 * 把轮次条里当前高亮的轮次卡滚到滚动容器中央。
 * 仅调整容器自身的横向 scrollLeft，不触碰页面纵向滚动；无溢出或无 active 时保持原样。
 */
export function centerActiveRoundChip(container: HTMLElement | null): void {
  if (!container) return;
  const active = container.querySelector<HTMLElement>(".rt-chip.rt-active");
  if (!active) return;
  const maxScroll = container.scrollWidth - container.clientWidth;
  if (maxScroll <= 0) return;
  const containerRect = container.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  const activeCenter =
    activeRect.left - containerRect.left + container.scrollLeft + activeRect.width / 2;
  const next = activeCenter - container.clientWidth / 2;
  container.scrollLeft = Math.min(maxScroll, Math.max(0, next));
}
