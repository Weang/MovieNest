-- 缺失媒体视图中手动隐藏的剧集：只影响列表展示，不改变缺失集真实统计
CREATE TABLE IF NOT EXISTS missing_hidden (
  media_item_id INTEGER PRIMARY KEY,
  hidden_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
