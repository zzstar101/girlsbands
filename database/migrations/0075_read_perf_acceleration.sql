-- 读路径加速：
-- 1. analysis_deadlines：将 analyses.output->'fact'->'deadlines' 展平成带 B-Tree 索引的派生表，由
--    analyses 上的触发器在同一事务内维护。截止雷达、首页、企划月历、.ics 与列表日期不再扫描全部
--    publications JOIN analyses 并反复解包 JSONB。
-- 2. 补充公开读取高频路径缺失的索引（publications.analysis_id、ticket_rounds.first_article_id、
--    story_digests 变更部分索引、seated 列表覆盖排序索引等）。
-- 3. 语句级 NOTIFY public_read_changed：公开数据表提交改动时广播一次，供 api / web 进程毫秒级
--    失效内存缓存，下架与更正不留陈旧副本；轮询时钟、访问量、任务日志等内部写不触发广播。

CREATE TABLE analysis_deadlines (
  analysis_id  bigint NOT NULL REFERENCES analyses (id) ON DELETE CASCADE,
  ordinal      integer NOT NULL,
  kind         text,
  at           text NOT NULL,
  note         text,
  quote        text,
  fact_object  text,
  organizer    text,
  PRIMARY KEY (analysis_id, ordinal)
);

CREATE INDEX analysis_deadlines_at_idx ON analysis_deadlines (at, analysis_id);

CREATE OR REPLACE FUNCTION sync_analysis_deadlines() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.output->'fact' IS NOT DISTINCT FROM NEW.output->'fact'
     AND OLD.output->>'organizer' IS NOT DISTINCT FROM NEW.output->>'organizer' THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    DELETE FROM analysis_deadlines WHERE analysis_id = NEW.id;
  END IF;

  IF NEW.output IS NOT NULL AND jsonb_typeof(NEW.output->'fact'->'deadlines') = 'array' THEN
    INSERT INTO analysis_deadlines (analysis_id, ordinal, kind, at, note, quote, fact_object, organizer)
    SELECT NEW.id,
           d.ord::int,
           d.value->>'kind',
           d.value->>'at',
           d.value->>'note',
           d.value->>'quote',
           NEW.output->'fact'->>'object',
           CASE WHEN NEW.output->>'organizer' IN ('official', 'fan') THEN NEW.output->>'organizer' END
    FROM jsonb_array_elements(NEW.output->'fact'->'deadlines') WITH ORDINALITY AS d(value, ord)
    WHERE jsonb_typeof(d.value) = 'object'
      AND d.value->>'at' IS NOT NULL
      AND d.value->>'at' <> '';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER analyses_sync_deadlines_trg
  AFTER INSERT OR UPDATE OF output ON analyses
  FOR EACH ROW
  EXECUTE FUNCTION sync_analysis_deadlines();

-- 回填存量分析里的日期。
INSERT INTO analysis_deadlines (analysis_id, ordinal, kind, at, note, quote, fact_object, organizer)
SELECT an.id,
       d.ord::int,
       d.value->>'kind',
       d.value->>'at',
       d.value->>'note',
       d.value->>'quote',
       an.output->'fact'->>'object',
       CASE WHEN an.output->>'organizer' IN ('official', 'fan') THEN an.output->>'organizer' END
FROM analyses an
CROSS JOIN LATERAL jsonb_array_elements(an.output->'fact'->'deadlines') WITH ORDINALITY AS d(value, ord)
WHERE jsonb_typeof(an.output->'fact'->'deadlines') = 'array'
  AND jsonb_typeof(d.value) = 'object'
  AND d.value->>'at' IS NOT NULL
  AND d.value->>'at' <> '';

-- 公开读取高频索引。
CREATE INDEX publications_analysis_idx
  ON publications (analysis_id)
  WHERE analysis_id IS NOT NULL;

CREATE INDEX publications_seated_timeline_idx
  ON publications (timeline_at DESC, article_id DESC)
  WHERE visibility = 'public' AND selected AND seat;

CREATE INDEX publications_seated_published_idx
  ON publications ((coalesce(published_at, discovered_at)) DESC, article_id DESC)
  WHERE visibility = 'public' AND selected AND seat;

CREATE INDEX publications_seated_sort_idx
  ON publications (sort_at DESC, article_id DESC)
  WHERE visibility = 'public' AND selected AND seat;

CREATE INDEX ticket_rounds_first_article_idx
  ON ticket_rounds (first_article_id)
  WHERE first_article_id IS NOT NULL;

CREATE INDEX story_digests_change_kinds_idx
  ON story_digests (story_id, version DESC)
  WHERE change_kinds && ARRAY['cancelled', 'postponed', 'time'];

CREATE INDEX selected_state_in_set_idx
  ON selected_state (article_id)
  WHERE in_set;

CREATE INDEX releases_first_article_idx
  ON releases (first_article_id)
  WHERE first_article_id IS NOT NULL;

-- 公开数据表变更广播：只在事务提交时触发，且按语句执行（批量写入只触发一次）。
CREATE OR REPLACE FUNCTION notify_public_read_changed() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('public_read_changed', TG_TABLE_NAME);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'publications',
    'analyses',
    'editorial_overrides',
    'translations',
    'quote_translations',
    'x_profiles',
    'facts',
    'fact_articles',
    'stories',
    'story_aliases',
    'story_links',
    'story_digests',
    'story_signals',
    'story_heat_hourly',
    'hot_rankings',
    'live_events',
    'ticket_rounds',
    'ticket_round_events',
    'setlist_entries',
    'releases',
    'release_editions',
    'release_bonuses',
    'release_serials',
    'reports',
    'member_mentions',
    'selected_ledger',
    'selected_state',
    'pool_search',
    'settings'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION notify_public_read_changed()',
      tbl || '_public_read_notify_trg',
      tbl
    );
  END LOOP;
END;
$$;

-- sources 与 articles 仅在面向公开展示的列变更时广播，避开抓取轮询时钟与内部任务状态刷屏。
CREATE TRIGGER sources_public_read_notify_insdel_trg
  AFTER INSERT OR DELETE ON sources
  FOR EACH STATEMENT
  EXECUTE FUNCTION notify_public_read_changed();

CREATE TRIGGER sources_public_read_notify_upd_trg
  AFTER UPDATE OF name, kind, config, tags, first_party, owner_entity_id, tier, participation_mode, site_fulltext, syndicate_fulltext, enabled, icon_url, rights_tier ON sources
  FOR EACH STATEMENT
  EXECUTE FUNCTION notify_public_read_changed();

CREATE TRIGGER articles_public_read_notify_insdel_trg
  AFTER INSERT OR DELETE ON articles
  FOR EACH STATEMENT
  EXECUTE FUNCTION notify_public_read_changed();

CREATE TRIGGER articles_public_read_notify_upd_trg
  AFTER UPDATE OF url, title, author, language, published_at, timeline_at, body_text, body_html, body_status, media, x_post, revision ON articles
  FOR EACH STATEMENT
  EXECUTE FUNCTION notify_public_read_changed();
