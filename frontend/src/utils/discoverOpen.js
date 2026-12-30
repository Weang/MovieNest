/** feed 条目的稳定 key，用于跨页去重 */
export function feedItemKey(item) {
  return `${item?.source || 'tmdb'}-${item?.tmdbId || item?.title || ''}`;
}

/**
 * 在新标签页打开链接。
 * 统一走原生 <a target="_blank"> 导航，不再依赖 window.open：
 * - Safari 会把被判定为弹窗的 window.open 按浏览会话记住，刷新页面不会解除，
 *   只有重启浏览器才清空，表现为「点了没反应，刷新也不行，重启 Safari 才好」；
 *   原生 <a> 属于浏览器链接导航，不进入该状态。
 * - 必须在 click 回调里同步触发，Safari 才认作用户手势；
 *   链接节点不能立刻移除，否则 Safari 会取消这次新标签页导航。
 */
export function openUrlInNewTab(url) {
  if (!url) return false;
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.style.position = 'fixed';
  anchor.style.left = '-9999px';
  anchor.style.top = '0';
  document.body.appendChild(anchor);
  anchor.click();
  setTimeout(() => anchor.remove(), 1000);
  return true;
}

/**
 * 在新标签页打开站内路由；只开新标签页，不改变当前页。
 * to 支持字符串路径或 route location 对象（如 { name, params }）。
 */
export function openInNewTab(router, to) {
  const { href } = router.resolve(to);
  openUrlInNewTab(href);
}

/**
 * 打开「在线影视」条目（新标签页）：直接进入 TMDB 影视详情页。
 */
export function openDiscoverItem(item, router) {
  if (!item) return;
  if (!item.tmdbId) return;
  const kind = item.type === 'series' ? 'series' : 'movie';
  openInNewTab(router, `/media/tmdb/${kind}/${item.tmdbId}`);
}
