-- 补缺/追更中确认失效或转存后没有视频文件的资源：按剧去重排除，避免重复命中同一失效链接
CREATE TABLE IF NOT EXISTS follow_resource_failure (
  media_item_id INTEGER NOT NULL,
  resource_id INTEGER NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (media_item_id, resource_id)
);
