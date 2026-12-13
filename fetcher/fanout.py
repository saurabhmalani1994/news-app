"""S05: concurrent feed fanout. Standard library only (R30).

Reads sources.json, fetches every configured feed concurrently with a thread pool
(I/O bound, so threads are enough), a per-feed timeout and one retry. Every feed
ends in exactly one state, a closed set separate from the item-level drop reasons
S02 already owns: ok, empty, http_error, timeout, parse_error. A feed that fails
does not stop the run; the pool publishes with whatever fed successfully (R9, R11).

Within a feed that did parse, item extraction and R9 leniency reuse the same rules
as the S01 single-feed fetcher (fetcher.fetch), just applied per source instead of
to one hardcoded feed. Articles are capped per source so the published pool holds
near the pool.json size budget (DESIGN-v1.1 R12, raised to about 600KB by F5 as the
source count grew); anything past the cap is counted over_cap, the reason key
S01/S02 already reserved for it.

S07: clustering (fetcher.cluster) runs over every item that survives the item-level
checks, before the cap, so a story's coverage is measured across all fetched items
rather than the first few per feed. The cap is applied after clustering: each source
keeps its first per_source_cap items in feed order, plus up to cluster_extra_cap more
that belong to a multi-source cluster, so a big story is not cut off at item six.
Worst case is (cap + extra) x sources articles, 8 x 92 = 736, which at the measured
~620 bytes per article would run close to 600KB; F5 measured an actual run (many
sources publish fewer than the cap) at about 484KB, still comfortably under budget,
so the cap stayed at 5/3 rather than being tightened. Published clusters list only
published articles; a cluster left with fewer than two is not published.

S06: every configured source also gets a health entry (fetcher.health), carrying
consecutive-empty and consecutive-error run counters forward from the previously
published pool. See fetcher/health.py for where that state lives and why.

F6: that carry-forward state (S06 health, S32 event holds) is read from a small
state.json actions/cache restores locally, before the network read fetcher.health
still falls back to when the cache is absent or corrupt. See fetcher/state.py.

B7: before clustering, main() fetches sentence vectors for the candidates from Workers
AI (fetcher/embed.py) with the pipeline token, after its own Workers plan check and
under a daily neuron budget kept in state.json; a cache (.cache/embeddings.json)
means only new items are embedded. They feed one term of the story score. With no
token, an unconfirmed plan, the budget spent or any API failure, the run clusters
exactly as B2 and says so in its embed log line.

B1: --dump-candidates PATH (or DUMP_CANDIDATES_PATH) also writes every candidate the
clusterer saw, before the per-source cap, to its own file for gold-set labeling
(fetcher/bundle_eval.py, tests/fixtures/bundles/README.md). It never enters pool.json,
and a path inside the deployed directory is refused. Off unless asked.

W2 (R50): before the feeds, main() reads the users' watch queries from Workers KV and
searches Google News for each (fetcher/watch.py). build_pool_fanout adds the results
to the candidates, so they cluster like everything else; an item already in the pool
only adds its tag to that article's `watch`. Watch items, and pool articles a watch
tag saves from the per-source cap, are exempt from that cap but share one byte budget
(fetcher.watch.BUDGET_BYTES), reported in counts.watch. A watch failure of any kind
publishes the pool without watch items; it never fails the run.

B11: the same KV values carry the owner's work watch rules (fetcher/workwatch.py). Their
searches run on a tier cadence; a result publishes only when its own headline and dek
pass its rule, and any other candidate that passes gets the rule's tag. Work items use
their own byte budget (workwatch.BUDGET_BYTES), reported in counts.watch.work.

B8: after health, every version of a story with 2+ outlets gets `bv`, the best version's
fact terms (fetcher/best_version.py, DESIGN-bundles section 4a). Lean and roster are
never inputs.

B4: every article also carries the ISO countries its own title and dek name
(fetcher.geo.tag_countries), and after the cap each published cluster gets its
story_countries and each version its locality tier (fetcher/locality.py). A source may
name title patterns in sources.json `drop_titles` (Democracy Now's daily "Headlines for
<date>" roundup spans many stories, so it never joins one); a matching item is dropped
as title_rule. Every source, whatever its roster, publishes under the same caps.

Usage: python -m fetcher.fanout --out dist/pool.json --sources sources.json
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import socket
import sys
import time
import urllib.error
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from contract.validate import validate
from fetcher import embed
from fetcher.bodies import collect_bodies, extract_body_html, write_bodies
from fetcher.cluster import cluster_items, method_for
from fetcher.events import build_events, parse_previous_events
from fetcher.images import extract_image, filter_placeholder_logos, tally_found
from fetcher.taxonomy import validate_sources_taxonomy
from fetcher.geo import tag_countries, tag_geo
from fetcher import best_version, locality
from fetcher.topics import hard_news_topics, load_topics, tag_article
from fetcher.health import compute_source_health, streak_log_lines, fetch_previous_pool, parse_previous_health
from fetcher import keep_rule
from fetcher.jev_switch import jev_paused
from fetcher.state import (DEFAULT_STATE_PATH, embed_budget_from, first_seen_from, load_state, select_dropped_from,
                           select_history_from, stamp_first_seen, write_state)
from fetcher.truth_archive import TRUTH_ARCHIVE_URL, link_clusters, load_archive
from fetcher import watch as wsearch
from fetcher import workwatch as wwork
from fetcher.fetch import (
    DEK_MAX,
    TITLE_MAX,
    FeedError,
    _assert_ledger_invariant,
    _clean,
    _item_date_raw,
    _item_dek_raw,
    _item_link_raw,
    _item_title_raw,
    _plain,
    _published_at,
    _text,
    _utc,
    dumps,
    fetch_feed,
    iter_feed_items,
    parse_xml,
)

FEED_STATES = ("ok", "empty", "http_error", "timeout", "parse_error")
DEFAULT_TIMEOUT = 12
DEFAULT_RETRIES = 1
PER_SOURCE_CAP = 5
CLUSTER_EXTRA_CAP = 3
MAX_WORKERS = 32
DUMP_DEK_CHARS = 600  # B1: enough dek for a labeler and any clusterer; never a body
# B4: a published dek is cut to this many characters, on a word boundary, after tagging,
# clustering and bodies have read the whole one. Feeds that put the article itself in
# <description> (Axios, The New Republic, Dawn...) sent 2,000-char deks the page never
# shows: its longest, the hero's, is 4 lines, and the device ranks on 200 characters
# (app/frontpage.py RANK_DEK_CHARS). The cut keeps 108 sources under the pool budget.
PUBLISHED_DEK_CHARS = 600

# F3: a source may name an explicit fetch route in sources.json when its direct
# feed_url is blocked from GitHub Actions' network but reachable another way. "via"
# is one of ROUTES (absent means "direct", the plain feed_url fetch every source used
# before F3); "via_url" is the URL actually fetched for that route. feed_url itself is
# never changed, so dropping "via"/"via_url" reverts a source to direct with no other
# edit (R: visible and reversible routing, not a silent swap).
ROUTES = ("direct", "relay", "google_news")
GOOGLE_NEWS_HOST = "news.google.com"
_HREF_RE = re.compile(r'href="([^"]+)"')

# F4: the relay Worker's own host, named once here rather than in every relay source's
# via_url. A relay source in sources.json sets "via_url" to just the path
# ("/feed/<id>"); _fetch_url_for joins it onto this base. RELAY_BASE_URL is
# overridable with the RELAY_BASE_URL env var (same pattern publish.yml already uses
# for PREVIOUS_POOL_URL) so a relay redeploy to a new URL is a one-line change, never
# a sources.json edit.
RELAY_BASE_URL = os.environ.get(
    "RELAY_BASE_URL", "https://almanac-relay.saurabhmalani1994.workers.dev"
)


def _route_for(source):
    return source.get("via") or "direct"


def _fetch_url_for(source):
    via_url = source.get("via_url")
    if via_url and source.get("via") == "relay" and not via_url.startswith(("http://", "https://")):
        return RELAY_BASE_URL.rstrip("/") + via_url
    return via_url or source["feed_url"]


def _google_news_real_url(item):
    """Return the outlet's own article URL if the feed item's own description
    carries one outside Google's redirect host, else None. Google News RSS items
    normally only link back through news.google.com (confirmed live for all four
    F3 outlets), so this is usually None and the caller keeps Google's redirect
    link rather than inventing a URL the feed never actually gave it."""
    desc = _text(item, "description")
    for href in _HREF_RE.findall(desc):
        if GOOGLE_NEWS_HOST not in href:
            return href
    return None


def _pool_source(source):
    """A source's record in the pool: id, name and feed_url, plus (U3) its home country
    when sources.json gives one in the contract's shape (pool.schema.json, B3)."""
    record = {"id": source["id"], "name": source["name"], "feed_url": source["feed_url"]}
    country = source.get("country")
    if isinstance(country, str) and re.fullmatch(r"[A-Z]{2}", country):
        record["country"] = country
    # B4: provenance, the paywall fact and an exile newsroom's country, in B3's shape.
    if source.get("roster") in ("core", "perspective"):
        record["roster"] = source["roster"]
    if isinstance(source.get("paywall"), bool):
        record["paywall"] = source["paywall"]
    exile = source.get("exile_of")
    if isinstance(exile, str) and re.fullmatch(r"[A-Z]{2}", exile):
        record["exile_of"] = exile
    return record


class SourcesError(Exception):
    """sources.json is missing a required field, has a duplicate id, or breaks the
    closed lean/ownership/syndication shape (S08)."""


def load_sources(path):
    doc = json.loads(Path(path).read_text(encoding="utf-8"))
    sources = doc["sources"]
    seen = set()
    for s in sources:
        for field in ("id", "name", "feed_url", "bucket"):
            if not s.get(field):
                raise SourcesError(f"source missing {field!r}: {s}")
        if s["id"] in seen:
            raise SourcesError(f"duplicate source id {s['id']!r}")
        seen.add(s["id"])
    taxonomy_errors = validate_sources_taxonomy(sources)
    if taxonomy_errors:
        raise SourcesError("; ".join(taxonomy_errors))
    return sources


class TransportState(str):
    """A transport state word ("http_error", "timeout") that also carries the last HTTP
    status code seen, when there was one. Compares equal to the plain string, so every
    caller that treats the state as a str is unchanged."""
    http_code = None


def _transport_state(word, code=None):
    state = TransportState(word)
    state.http_code = code
    return state


def _fetch_with_retry(url, fetch_fn, timeout, retries):
    """Return (data, None) on success, or (None, state) after exhausting retries."""
    last_state = _transport_state("http_error")
    for _ in range(retries + 1):
        try:
            return fetch_fn(url, timeout=timeout), None
        except FeedError as exc:
            last_state = _transport_state("http_error", exc.http_code)
        except urllib.error.HTTPError as exc:
            last_state = _transport_state("http_error", exc.code)
        except (socket.timeout, TimeoutError):
            last_state = _transport_state("timeout")
        except urllib.error.URLError as exc:
            last_state = _transport_state("timeout" if isinstance(exc.reason, (socket.timeout, TimeoutError)) else "http_error")
        except OSError:
            last_state = _transport_state("http_error")
    return None, last_state


def fetch_all(sources, fetch_fn=None, timeout=DEFAULT_TIMEOUT, retries=DEFAULT_RETRIES,
              max_workers=MAX_WORKERS):
    """Fetch every source concurrently. Returns {source_id: (data_or_None, transport_state_or_None)}.

    fetch_fn defaults to the real fetch_feed, looked up at call time (not baked in as a
    default argument) so tests can monkeypatch this module's fetch_feed name and have it
    take effect even through main()'s indirect call.

    F3: each source's own route decides which URL is actually fetched (_fetch_url_for:
    via_url when the source names one, else its plain feed_url), so a relay or Google
    News route is completely transparent from here down; the rest of the pipeline never
    needs to know a source's items came from anywhere but feed_url.
    """
    if fetch_fn is None:
        fetch_fn = fetch_feed

    def _job(source):
        return source["id"], _fetch_with_retry(_fetch_url_for(source), fetch_fn, timeout, retries)

    results = {}
    workers = max(1, min(max_workers, len(sources)))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for sid, outcome in ex.map(_job, sources):
            results[sid] = outcome
    return results


def _extract_article(item, source_id, seen_urls, leniency, drops, source_bucket=None, topics_doc=None,
                      image_rejected=None, is_google_news=False, kind="rss", title_rules=()):
    """Build one article dict from an item/entry element, or return None (the drop
    reason is already counted). Mirrors fetcher.fetch.build_pool's per-item rules
    exactly.

    F7: kind is "rss", "atom" or "rdf" (fetcher.fetch.iter_feed_items), and every
    field read below goes through that module's format-aware getters, so an Atom
    entry or an RDF item is extracted with the same rules RSS 2.0 always used, just
    reading the field that format actually carries.

    S08: when topics_doc is given, every returned article also carries a deterministic
    "topics" tag list, computed from source_bucket plus the article's own title and dek.

    S38: when image_rejected (a Counter) is given, the article also gets a best-effort
    image from the feed's own fields (fetcher.images.extract_image), plus a scratch
    "_image_method" field that build_pool_fanout consumes and strips before publish;
    universal rejections land in image_rejected as they happen.

    F3: when is_google_news is set, the source's configured route is Google News
    per-outlet RSS (via_url), whose <link> is normally a news.google.com redirect
    rather than the real article URL. _google_news_real_url is tried first; only when
    the item's own content actually carries a direct outlet link does this swap it in,
    otherwise Google's redirect link is published unchanged (still a valid, working
    link for the reader).
    """
    raw_title = _clean(_item_title_raw(item, kind))
    title = _plain(raw_title)
    if title != raw_title:
        leniency["title_markup"] += 1
    if not title:
        drops["no_title"] += 1
        return None
    if any(rule.search(title) for rule in title_rules):
        drops["title_rule"] += 1  # B4: a source's own drop_titles pattern
        return None
    url = _item_link_raw(item, kind).strip()
    if is_google_news:
        url = _google_news_real_url(item) or url
    if not url.startswith(("http://", "https://")):
        if kind == "rss":
            guid = item.find("guid")
            guid_url = _text(item, "guid").strip()
            permalink = guid is None or guid.get("isPermaLink", "true") != "false"
            if permalink and guid_url.startswith(("http://", "https://")):
                url = guid_url
                leniency["link_from_guid"] += 1
            else:
                drops["bad_url"] += 1
                return None
        else:
            drops["bad_url"] += 1
            return None
    if any(c.isspace() for c in url) or len(url) > 2048:
        drops["bad_url"] += 1
        return None
    if url in seen_urls:
        drops["duplicate_url"] += 1
        return None
    published = _published_at(_item_date_raw(item, kind), leniency)
    if published is None:
        drops["no_date"] += 1
        return None
    article = {
        "id": hashlib.sha256(url.encode("utf-8")).hexdigest()[:16],
        "source_id": source_id,
        "url": url,
        "title": title[:TITLE_MAX],
        "published_at": published,
    }
    dek = _plain(_item_dek_raw(item, kind))[:DEK_MAX]
    if dek:
        article["dek"] = dek
    if topics_doc is not None:
        # G1: geography from the article's own text; singapore and asia topics follow it.
        article["geo"] = tag_geo(source_bucket, title, dek)
        article["topics"] = tag_article(source_bucket, title, dek, topics_doc, geo=article["geo"])
        countries = tag_countries(title, dek)  # B4: section 4's story geography
        if countries:
            article["countries"] = countries
    if image_rejected is not None:
        image, method = extract_image(item, image_rejected)
        if image is not None:
            article["image"] = image
            article["_image_method"] = method
    return article


def build_pool_fanout(sources, fetch_results, now, per_source_cap=PER_SOURCE_CAP,
                      cluster_extra_cap=CLUSTER_EXTRA_CAP, timings=None, topics_doc=None,
                      previous_health=None, previous_pool_status="absent", bodies_out=None,
                      previous_events=None, candidates_out=None, watch=None,
                      watch_budget=wsearch.BUDGET_BYTES, embedder=None, work_budget=wwork.BUDGET_BYTES,
                      truth_archive_posts=None, truth_archive_status="disabled", select_out=None,
                      select_prev=None):
    """Turn fetch results for every source into one pool dict. Pure: no network, no clock.

    timings, if a dict is passed, receives the clustering wall time in seconds.
    topics_doc defaults to the repo's topics.json (S08); every article gets a
    deterministic "topics" tag list from its source's bucket and its own text.

    S06: previous_health is the source_health block read back from the previously
    published pool (fetcher.health.fetch_previous_health), or None/{} when there was
    none to read; previous_pool_status records why, straight into the ledger.

    S22: bodies_out, if a dict is passed, receives {"bodies": {article_id: body_dict}}
    for the run's full_text_ok articles, so main() can write bodies/<id>.json without
    this function doing any filesystem I/O itself. Every published article that got a
    body also gets has_body=True set on its own dict here.

    S32: previous_events is fetcher.events.parse_previous_events' state from the
    previous pool, or None for a clean start; it carries the Live slot's hold across
    runs (fetcher/events.py has the state machine).

    B1: candidates_out, if a dict is passed, receives {"dump": candidate_dump(...)}, the
    whole pre-cap candidate list, so main() can write it to its own file. The returned
    pool never carries it.

    W2: watch is fetcher.watch.collect's result (KV status, query count, one search
    result per query), or None for a run without watch searches (no counts.watch).
    Watch items join the candidates before clustering; one the pool already has only
    tags that article. When any query ran, the pool gains fetcher.watch.SOURCE (with a
    feed state and health entry) for items from outlets sources.json does not list.
    Watch-only items never enter the candidate dump (its artifact is public).

    B7: embedder, if given, is called once with the final candidate list and returns
    {id: vector} for the clusterer's embedding term (fetcher.embed.run, wrapped by
    main(), is the only network in it). None, or an empty answer, clusters exactly as
    B2. timings also receives embed_seconds.

    J24: select_out, if a dict is passed, receives {"doc", "dropped"} from the keep-rule
    trial (fetcher/keep_rule.py), run on the same candidates beside the cap loop in
    shadow; select_prev is {"ids": the previous pool's article ids, "dropped": the
    previous run's dropped fresh singletons}. The trial never changes the pool, and an
    error in it only sets doc.state to "error".

    B9: truth_archive_posts is fetcher.truth_archive.load_archive's post list (never
    None from a real run; main() passes [] on a down or broken archive), read as a
    lookup only, its posts never entering the pool. truth_archive_status is that
    call's own status word, carried straight into counts.primary_source so a down
    archive is visible in the ledger without ever failing the run. Matching (section
    3) runs on the final published clusters and articles, using each full-text body
    already collected below when the source has one.
    """
    if topics_doc is None:
        topics_doc = load_topics()
    leniency = Counter()
    drops = Counter()
    feed_states = Counter()
    image_rejected = Counter()
    per_source = {}
    run_states = {}
    body_candidates = {}
    fetched_total = 0

    for source in sources:
        sid = source["id"]
        data, transport_state = fetch_results[sid]
        if data is None:
            feed_states[transport_state] += 1
            run_states[sid] = (transport_state, 0, None, getattr(transport_state, "http_code", None))
            continue
        try:
            root = parse_xml(data, leniency)
        except FeedError:
            feed_states["parse_error"] += 1
            run_states[sid] = ("parse_error", 0, None, getattr(data, "http_status", None))
            continue
        items, kind = iter_feed_items(root)
        if not items:
            feed_states["empty"] += 1
            run_states[sid] = ("empty", 0, None, getattr(data, "http_status", None))
            continue
        feed_states["ok"] += 1
        fetched_total += len(items)
        kept = per_source.setdefault(sid, [])
        title_rules = [re.compile(p) for p in source.get("drop_titles", ())]
        for item in items:
            # The duplicate url check waits for the publish step below, so a url capped
            # out of one feed can still publish from a later feed, as before S07.
            article = _extract_article(item, sid, frozenset(), leniency, drops,
                                        source_bucket=source.get("bucket"), topics_doc=topics_doc,
                                        image_rejected=image_rejected,
                                        is_google_news=_route_for(source) == "google_news",
                                        kind=kind, title_rules=title_rules)
            if article is not None:
                kept.append(article)
                # S22: only ever look at the feed's own item, and only for a source
                # already claiming full_text_ok, so a body can never come from
                # anywhere but the feed content of a source meant to have one.
                if source.get("full_text_ok"):
                    body_candidates[article["id"]] = extract_body_html(item, kind=kind)
        item_time = max((a["published_at"] for a in kept), default=None)
        run_states[sid] = ("ok", len(items), item_time)

    candidates, seen_ids = [], set()
    for source in sources:
        for article in per_source.get(source["id"], []):
            if article["id"] not in seen_ids:  # one url is one article to the clusterer
                seen_ids.add(article["id"])
                candidates.append(article)

    # W2: watch items join here, so the clusterer sees them like any other candidate.
    pool_sources = list(sources)
    watch_only_ids = set()
    wcounts = None
    merged = 0
    work_tags = frozenset()
    work = kc = None
    if watch is not None:
        items, wcounts, wstate, wnewest = wsearch.watch_items(
            watch["results"], sources, now, topics_doc, leniency, image_rejected, _extract_article)
        fetched_total += wcounts["candidates"]
        new_items, merged = wsearch.merge_into(candidates, items)
        if merged:
            drops["duplicate_url"] += merged  # the pool already has it: tagged, not added
        for item in new_items:
            watch_only_ids.add(item["id"])
            candidates.append(item)
        search_states = [(wstate, wcounts["fetched"], wnewest)] if watch["queries"] else []
        # B11: the work watch's searches, then its rules over every candidate. A result
        # is kept only when its own headline and dek pass its rule (workwatch.rule_matches,
        # the phone's own test); a feed candidate that passes gets the rule's tag too.
        work = watch.get("work") or wwork.empty_work()
        work_tags = frozenset(r["tag"] for r in work["rules"])
        kc = {"fetched": 0, "candidates": 0, "no_match": 0, "merged": 0, "tagged": 0, "errors": {}, "drops": {}}
        if work["rules"]:
            by_tag = {r["tag"]: r for r in work["rules"]}
            kitems, kcounts, kstate, knewest = wsearch.watch_items(
                work["results"], sources, now, topics_doc, leniency, image_rejected, _extract_article)
            kept_items = []
            for item in kitems:
                tags = [t for t in item["watch"]
                        if t in by_tag and wwork.rule_matches(by_tag[t], [item["title"], item.get("dek", "")])]
                if tags:
                    item["watch"] = sorted(tags)
                    kept_items.append(item)
            kc.update(fetched=kcounts["fetched"], candidates=len(kept_items),
                      no_match=len(kitems) - len(kept_items), errors=kcounts["errors"], drops=kcounts["drops"])
            fetched_total += len(kept_items)
            new_items, kc["merged"] = wsearch.merge_into(candidates, kept_items)
            if kc["merged"]:
                drops["duplicate_url"] += kc["merged"]
            for item in new_items:
                watch_only_ids.add(item["id"])
                candidates.append(item)
            for article in candidates:
                if article["id"] in watch_only_ids:
                    continue
                texts = [article["title"], article.get("dek", "")]
                tags = [r["tag"] for r in work["rules"] if r["tag"] not in article.get("watch", ())
                        and wwork.rule_matches(r, texts)]
                if tags:
                    wsearch.add_tags(article, tags, (wsearch.ITEMS_PER_QUERY, 0))
                    kc["tagged"] += 1
            if work["queries"]:
                search_states.append((kstate, kcounts["fetched"], knewest))
        if search_states:
            pool_sources.append(wsearch.SOURCE)
            state = wsearch._feed_state([st for st, _f, _n in search_states])
            feed_states[state] += 1
            newest = max((n for _s, _f, n in search_states if n is not None), default=None)
            run_states[wsearch.SOURCE["id"]] = (state, sum(f for _s, f, _n in search_states), newest)
    t0 = time.perf_counter()
    vectors = embedder(candidates) if embedder is not None else None
    if timings is not None:
        timings["embed_seconds"] = time.perf_counter() - t0
    t0 = time.perf_counter()
    all_clusters = cluster_items(candidates, vectors=vectors)
    if timings is not None:
        timings["cluster_seconds"] = time.perf_counter() - t0
        timings["cluster_input"] = len(candidates)

    by_id = {a["id"]: a for a in candidates}
    multi_source = set()
    for cl in all_clusters:
        if len({by_id[i]["source_id"] for i in cl["article_ids"]}) > 1:
            multi_source.update(cl["article_ids"])

    def cap_pass(keep_ids=None):
        """(articles, urls, exempt, drops) of one pass over every source's items: the cap
        rule, or (J27) exactly the ids in keep_ids when the keep rule is live. Either way
        a watch-tagged item not kept is exempt (W2 budgets it below) and every other one
        not kept is over_cap, so fetched == published + drops still holds."""
        arts, urls, ex, d = [], set(), [], Counter()
        for source in sources:
            kept = extra = 0
            for article in per_source.get(source["id"], []):
                if article["url"] in urls:
                    d["duplicate_url"] += 1
                    continue
                if keep_ids is not None:
                    keep = article["id"] in keep_ids
                elif kept < per_source_cap:
                    kept += 1
                    keep = True
                elif article["id"] in multi_source and extra < cluster_extra_cap:
                    extra += 1
                    keep = True
                else:
                    keep = False
                if not keep:
                    if article.get("watch"):
                        ex.append(article)  # W2: watch-tagged articles past the cap, budgeted below
                    else:
                        d["over_cap"] += 1
                    continue
                urls.add(article["url"])
                arts.append(article)
        return arts, urls, ex, d

    articles, published_urls, exempt, cap_drops = cap_pass()

    # J24: the keep-rule trial, on the same candidates (watch-only items left out, as the
    # cap loop leaves them out), against the cap's own picks. Shadow only.
    if select_out is not None:
        try:
            prev = select_prev or {}
            ctx = keep_rule.build_context(
                sources, [c for c in candidates if c["id"] not in watch_only_ids], all_clusters,
                body_candidates, previous_health, prev.get("ids", ()), now, topics_doc.get("hard_news", ()),
                jev_cache=prev.get("jev_cache"))
            doc, dropped = keep_rule.run_shadow(list(ctx["by_id"].values()),
                                                [a["id"] for a in articles if a["id"] not in watch_only_ids],
                                                ctx, prev.get("dropped"))
            doc["generated_at"] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
            # J27: the keep rule is live (select_prev["live"], decided in main from a
            # week of this trial): the same pass, keeping exactly its ids. The old rule
            # becomes the trial's other side.
            if prev.get("live") and doc.get("state") == "ok":
                articles, published_urls, exempt, cap_drops = cap_pass(set(doc.pop("_score_ids")))
                doc["mode"] = "live"
            doc.pop("_score_ids", None)
            triage = doc.pop("_triage", [])  # J28: what Jev reads after this run
            select_out.update(doc=doc, dropped=dropped, ctx=ctx, triage=triage)  # J26: ctx for the reserve
        except Exception as exc:  # noqa: BLE001 - the trial never stops a publish
            select_out.update(doc={"schema_version": keep_rule.SCHEMA_VERSION, "mode": "shadow", "state": "error",
                                   "error": type(exc).__name__}, dropped=None)
    drops.update(cap_drops)

    # W2: the watch byte budget. Tags on articles that publish anyway count first; then
    # watch-only items and tagged articles past the cap, round robin across queries
    # (every query's newest item, then every query's second...), while bytes remain.
    # B11: the work watch has its own budget (workwatch.BUDGET_BYTES), so the phrase
    # watches' is untouched: an article with any phrase tag is the phrase budget's, one
    # with work tags only is the work budget's, and each side pays for its own tags.
    def phrase_tags(a):
        return [t for t in a.get("watch", ()) if t not in work_tags]

    watch_bytes = work_bytes = 0
    for a in articles:
        if a.get("watch"):
            phrase = phrase_tags(a)
            phrase_part = wsearch.tag_bytes({"watch": phrase}) if phrase else 0
            watch_bytes += phrase_part
            work_bytes += wsearch.tag_bytes(a) - phrase_part
    watch_published = over_budget = work_published = work_over = 0
    exempt.extend(c for c in candidates if c["id"] in watch_only_ids)
    for article in sorted(exempt, key=lambda a: (a["_watch_order"], a["id"])):
        if article["url"] in published_urls:
            drops["duplicate_url"] += 1
            continue
        size = wsearch.record_bytes(article)
        if phrase_tags(article):
            if watch_bytes + size > watch_budget:
                drops["over_cap"] += 1
                over_budget += 1
                continue
            watch_bytes += size
            watch_published += 1
        else:
            if work_bytes + size > work_budget:
                drops["over_cap"] += 1
                work_over += 1
                continue
            work_bytes += size
            work_published += 1
        published_urls.add(article["url"])
        articles.append(article)
    for article in candidates:
        article.pop("_watch_order", None)

    # S38: the repeated-placeholder check needs every published article for a source
    # at once, so it runs here, after capping, as a second pass; tally_found then
    # strips the "_image_method" scratch field from every article, kept or not.
    filter_placeholder_logos(articles, image_rejected)
    image_found = tally_found(articles)

    # S22: bodies are computed from the final published article list (post-cap,
    # post-dedup), so only articles that actually made the pool ever get a file
    # (R12: old bodies need not be kept, only current pool articles need files).
    bodies, body_counts = collect_bodies(
        sources, [a for a in articles if a["id"] not in watch_only_ids], body_candidates)
    for article in articles:
        if article["id"] in bodies:
            article["has_body"] = True
    if bodies_out is not None:
        bodies_out["bodies"] = bodies
    for article in articles:
        dek = article.get("dek", "")
        if len(dek) > PUBLISHED_DEK_CHARS:
            cut = dek[:PUBLISHED_DEK_CHARS + 1]
            article["dek"] = cut.rsplit(" ", 1)[0].rstrip() if " " in cut else dek[:PUBLISHED_DEK_CHARS]

    source_lean = {s["id"]: s["lean"] for s in sources if s.get("lean")}
    source_syndication = {s["id"]: s.get("syndication_group") or s["id"] for s in sources}
    clusters = _published_clusters(all_clusters, {a["id"] for a in articles}, by_id,
                                    source_lean, source_syndication, set(vectors or ()))
    locality.annotate(articles, clusters, pool_sources)  # B4: story_countries and tiers

    # B9: the archive is read as a lookup only; its posts never enter the pool, only
    # this link. published_by_id restricts matching to the articles this run actually
    # publishes, same as everything else clusters carries.
    published_by_id = {a["id"]: a for a in articles}
    truth_links = link_clusters(clusters, published_by_id, bodies, truth_archive_posts)
    for cl in clusters:
        url = truth_links.get(cl["id"])
        if url:
            cl["primary_source"] = {"url": url}

    generated_at = _utc(now)
    if candidates_out is not None:
        # B11: feed candidates a work rule matched are left out too, so the public dump
        # never lists which stories the owner's private rules picked.
        work_hits = {a["id"] for a in candidates if work_tags.intersection(a.get("watch", ()))}
        candidates_out["dump"] = candidate_dump(candidates, all_clusters,
                                                {a["id"] for a in articles}, generated_at,
                                                hidden=watch_only_ids | work_hits)
    source_health = compute_source_health(pool_sources, run_states, previous_health, generated_at)
    # B8: the best version's fact terms, on every version of a story with 2+ outlets.
    # Section 4a's facts only: a source's lean and provenance are never inputs.
    best_version.annotate(articles, clusters, pool_sources, bodies=bodies, source_health=source_health,
                          previous_health=previous_health)
    events = build_events(articles, clusters, pool_sources, now, hard_news_topics(topics_doc),
                          previous_events)

    # F3: how many sources are configured on each fetch route, regardless of whether
    # this run's fetch happened to succeed (feed_states already covers success/failure
    # per source); this is purely "which route is wired", visible in every run.
    route_counts = Counter(_route_for(s) for s in sources)
    counts = {
        "fetched": fetched_total,
        "published": len(articles),
        "drops": dict(sorted(drops.items())),
        "leniency": dict(sorted(leniency.items())),
        "feed_states": {k: feed_states.get(k, 0) for k in FEED_STATES},
        "previous_pool_status": previous_pool_status,
        "images": {
            "found": dict(sorted(image_found.items())),
            "rejected": dict(sorted(image_rejected.items())),
        },
        "bodies": body_counts,
        "routes": {r: route_counts.get(r, 0) for r in ROUTES},
        "primary_source": {
            "status": truth_archive_status,
            "posts": len(truth_archive_posts or ()),
            "linked": len(truth_links),
        },
    }
    if watch is not None:
        counts["watch"] = {
            "kv": watch["kv"],
            "queries": watch["queries"],
            "query_drops": {k: watch["query_drops"][k] for k in wsearch.QUERY_DROP_KEYS
                            if watch["query_drops"].get(k)},
            "fetched": wcounts["fetched"],
            "candidates": wcounts["candidates"],
            "drops": wcounts["drops"],
            "merged": merged,
            "published": watch_published,
            "over_budget": over_budget,
            "bytes": watch_bytes,
            "budget_bytes": watch_budget,
            "errors": wcounts["errors"],
        }
        if work_tags:
            counts["watch"]["work"] = {
                "rules": len(work_tags),
                "rule_drops": {k: work["rule_drops"][k] for k in wwork.RULE_DROP_KEYS
                               if work["rule_drops"].get(k)},
                "queries": work["queries"],
                "deferred": work["deferred"],
                "fetched": kc["fetched"],
                "candidates": kc["candidates"],
                "no_match": kc["no_match"],
                "drops": kc["drops"],
                "merged": kc["merged"],
                "tagged": kc["tagged"],
                "published": work_published,
                "over_budget": work_over,
                "bytes": work_bytes,
                "budget_bytes": work_budget,
                "errors": kc["errors"],
            }
    _assert_ledger_invariant(counts)
    return {
        "schema_version": 1,
        "generated_at": generated_at,
        "sources": [_pool_source(s) for s in pool_sources],
        "articles": articles,
        "clusters": clusters,
        "counts": counts,
        "source_health": source_health,
        "events": events,
    }


def candidate_dump(candidates, all_clusters, published_ids, generated_at, hidden=frozenset()):
    """B1: every candidate the clusterer saw, before the per-source cap, with the fields a
    gold-set labeler needs. s07_cluster names the candidate's whole-run S07 group, by its
    earliest member (so it can differ from the published cluster id, which is seeded by
    the earliest published member); null means S07 left it alone. W2: hidden names
    watch-only candidates, left out because the dump is a public artifact and a list of
    search results would say what someone searched for."""
    by_id = {a["id"]: a for a in candidates}
    group = {}
    for cl in all_clusters:
        seed = min(cl["article_ids"], key=lambda i: (by_id[i]["published_at"], i))
        for i in cl["article_ids"]:
            group[i] = f"c_{seed}"
    shown = [a for a in candidates if a["id"] not in hidden]
    return {
        "generated_at": generated_at,
        "counts": {
            "candidates": len(shown),
            "clustered": sum(1 for a in shown if a["id"] in group),
            "groups": len({group[a["id"]] for a in shown if a["id"] in group}),
            "published": sum(1 for a in shown if a["id"] in published_ids),
        },
        "candidates": [{
            "id": a["id"], "source_id": a["source_id"], "url": a["url"], "title": a["title"],
            "dek": a.get("dek", "")[:DUMP_DEK_CHARS], "published_at": a["published_at"],
            "s07_cluster": group.get(a["id"]), "published": a["id"] in published_ids,
        } for a in shown],
    }


def _inside(path, directory):
    p, d = Path(path).resolve(), Path(directory).resolve()
    return p == d or d in p.parents


def _published_clusters(all_clusters, published, by_id, source_lean=None, source_syndication=None,
                        vector_ids=frozenset()):
    """Restrict clusters to published articles. The id is the earliest published member's,
    so it holds steady as later coverage joins.

    S08: independent_sources counts distinct syndication groups among the cluster's
    sources, not distinct source_ids, so two outlets carrying the same wire copy count
    as one independent source (fixes the S07 deferral). lean_buckets is the deduplicated
    set of lean buckets those sources cover.

    B7: method gains "+embedding" when 2+ of the published units hold an article with a
    vector (vector_ids), as fetcher.cluster names it for the whole-run cluster.
    """
    source_lean = source_lean or {}
    source_syndication = source_syndication or {}
    out = []
    for cl in all_clusters:
        ids = [i for i in cl["article_ids"] if i in published]
        if len(ids) < 2:
            continue
        dups = [[i for i in g if i in published] for g in cl["near_duplicates"]]
        dups = [g for g in dups if len(g) > 1]
        in_dups = {i for g in dups for i in g}
        units = len(dups) + sum(1 for i in ids if i not in in_dups)
        embedded = (sum(1 for g in dups if any(i in vector_ids for i in g))
                    + sum(1 for i in ids if i not in in_dups and i in vector_ids)) > 1
        seed = min(ids, key=lambda i: (by_id[i]["published_at"], i))
        cluster_source_ids = {by_id[i]["source_id"] for i in ids}
        syn_groups = {source_syndication.get(sid, sid) for sid in cluster_source_ids}
        leans = sorted({source_lean[sid] for sid in cluster_source_ids if sid in source_lean})
        out.append({
            "id": f"c_{seed}",
            "method": method_for(units, bool(dups), embedded),
            "article_ids": ids,
            "near_duplicates": dups,
            "independent_sources": len(syn_groups),
            "lean_buckets": leans,
        })
    return out


def live_event_rows(pool):
    """[id, label, hype, hold_state, live_since] per live event, for the public run log.
    W2: an event holding any watch-tagged article may be named after someone's query,
    so its label is withheld from the log (the pool, behind Access, still has it)."""
    watched = {a["id"] for a in pool["articles"] if a.get("watch")}
    members = {c["id"]: c["article_ids"] for c in pool["clusters"]}
    rows = []
    for e in pool["events"]:
        if not e["live"]:
            continue
        hit = any(aid in watched for cid in e["cluster_ids"] for aid in members.get(cid, ()))
        rows.append([e["id"], "(withheld: watch)" if hit else e["label"], e["hype"],
                     e["hold_state"], e.get("live_since")])
    return rows


def watch_log_line(wc, watch_input, seconds):
    """W2: the run's one watch line. Counts, statuses and an env var name only: the
    log is public, so no query, tag or item text is ever in it."""
    kv = watch_input["kv"]
    if kv != "ok":
        head = f"watch: {watch_input['queries']} queries (kv unavailable: {wsearch.status_words(kv)})"
    else:
        head = f"watch: {watch_input['queries']} queries (kv ok via {watch_input['token']})"
    if wc is None:
        return f"{head} dropped from this pool after a failed build seconds={seconds:.2f}"
    line = (
        f"{head} query_drops={json.dumps(wc['query_drops'])} fetched={wc['fetched']} "
        f"kept={wc['candidates']} item_drops={json.dumps(wc['drops'])} merged={wc['merged']} "
        f"published={wc['published']} over_budget={wc['over_budget']} "
        f"errors={json.dumps(wc['errors'])} bytes={wc['bytes']}/{wc['budget_bytes']} "
        f"seconds={seconds:.2f}"
    )
    # B11: the work watch's counts, numbers only (never a rule's label, term or tag).
    kc = wc.get("work")
    if kc:
        line += (
            f" work: rules={kc['rules']} rule_drops={json.dumps(kc['rule_drops'])} "
            f"queries={kc['queries']} deferred={kc['deferred']} fetched={kc['fetched']} "
            f"kept={kc['candidates']} no_match={kc['no_match']} merged={kc['merged']} "
            f"tagged={kc['tagged']} published={kc['published']} over_budget={kc['over_budget']} "
            f"errors={json.dumps(kc['errors'])} bytes={kc['bytes']}/{kc['budget_bytes']}"
        )
    return line


def _read_json(path):
    """A JSON file's document, or None when it is missing or unreadable."""
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default="dist/pool.json")
    ap.add_argument("--sources", default="sources.json")
    ap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    ap.add_argument("--retries", type=int, default=DEFAULT_RETRIES)
    ap.add_argument("--per-source-cap", type=int, default=PER_SOURCE_CAP)
    # S06: never hard-code the live site here. The workflow sets PREVIOUS_POOL_URL
    # (see .github/workflows/publish.yml); a local run with it unset simply starts
    # every source's health counters at zero, recorded as previous_pool_status=absent.
    ap.add_argument("--previous-pool-url", default=os.environ.get("PREVIOUS_POOL_URL", ""))
    # F6: state.json actions/cache restores locally is tried before that network
    # read at all (fetcher/state.py). STATE_PATH mirrors the PREVIOUS_POOL_URL
    # pattern so a local run can point elsewhere without a code change.
    ap.add_argument("--state-path", default=os.environ.get("STATE_PATH", DEFAULT_STATE_PATH))
    # B1: off unless a path is given. publish.yml sets DUMP_CANDIDATES_PATH only on a
    # workflow_dispatch run with its dump_candidates input true.
    ap.add_argument("--dump-candidates", default=os.environ.get("DUMP_CANDIDATES_PATH", ""))
    # B9: TRUTH_ARCHIVE_URL mirrors RELAY_BASE_URL's pattern, a one-line override with
    # no code change if the archive moves.
    ap.add_argument("--truth-archive-url", default=os.environ.get("TRUTH_ARCHIVE_URL", TRUTH_ARCHIVE_URL))
    # J28: Jev's answers cache (restored before this step) and where the next Jev reading list goes.
    ap.add_argument("--jev-cache", default=os.environ.get("JEV_CACHE_PATH", ".cache/jev.json"))
    ap.add_argument("--jev-triage", default=os.environ.get("JEV_TRIAGE_PATH", ".cache/triage.json"))
    args = ap.parse_args(argv)

    dump_path = Path(args.dump_candidates) if args.dump_candidates else None
    if dump_path is not None and _inside(dump_path, Path(args.out).parent):
        # Everything beside pool.json deploys; the candidate list must never ship.
        print(f"REFUSED: candidate dump {dump_path} is inside the deployed directory "
              f"{Path(args.out).parent}", file=sys.stderr)
        return 1

    try:
        sources = load_sources(args.sources)
    except (OSError, ValueError, SourcesError) as exc:
        print(f"BAD SOURCES FILE: {exc}", file=sys.stderr)
        return 1

    t0 = time.monotonic()
    # W2: the watch searches first (KV read, then Google News). Never raises; a KV or
    # search failure is a status in the ledger and the log line below.
    watch_input = wsearch.collect(fetch_fn=fetch_feed, timeout=args.timeout, retries=args.retries)
    watch_seconds = time.monotonic() - t0
    fetch_results = fetch_all(sources, timeout=args.timeout, retries=args.retries)

    # B9: a lookup only, read once here; never fails the run (fetcher.truth_archive
    # catches every transport and parse failure itself and returns no posts).
    truth_posts, truth_status = load_archive(fetch_feed, args.truth_archive_url, timeout=args.timeout)

    # F6: state.json restored by actions/cache is tried first; only when it is
    # absent or corrupt does this run fall back to the live pool.json read S06 has
    # always used, and only when that also comes up empty (or is not a valid pool,
    # e.g. an Access login page) does every counter start fresh. See fetcher/state.py.
    state_bytes, state_local_status = load_state(args.state_path)
    if state_bytes is not None:
        previous_bytes, previous_pool_status = state_bytes, "cache"
    else:
        previous_bytes, previous_pool_status = fetch_previous_pool(args.previous_pool_url)
    previous_health = {}
    if previous_bytes is not None:
        previous_health, parsed_status = parse_previous_health(previous_bytes)
        if previous_pool_status != "cache":
            previous_pool_status = parsed_status
    previous_events, previous_events_status = parse_previous_events(previous_bytes)
    timings = {}
    bodies_out = {}
    candidates_out = {} if dump_path is not None else None
    now = datetime.now(timezone.utc)

    # B7: the embedding term's vectors (fetcher/embed.py). Its own plan check, cache and
    # daily neuron budget; any failure leaves the run lexical, never fails it. _build
    # can run twice (the watch fallback below), so the budget carries between calls.
    embed_run = {"budget": embed_budget_from(state_bytes), "stats": None}

    def _embedder(candidates):
        try:
            vectors, embed_run["budget"], embed_run["stats"] = embed.run(
                candidates, now, previous_budget=embed_run["budget"])
        except Exception as exc:  # noqa: BLE001
            print(f"embed: failed ({type(exc).__name__}); clustering lexically", file=sys.stderr)
            vectors = {}
        return vectors

    first_seen = first_seen_from(previous_bytes)  # J22: when each article was first pulled
    select_out = {}  # J24: the keep-rule trial's report
    # J27: whether the keep rule chooses this pool: SELECT_MODE, then a week of trial.
    select_history = keep_rule.trim_history(select_history_from(state_bytes), now.timestamp())
    select_live, select_why = keep_rule.decide(os.environ.get("SELECT_MODE", "auto").strip().lower(),
                                               select_history, now.timestamp())
    select_prev = {"ids": set(first_seen), "dropped": select_dropped_from(state_bytes), "live": select_live,
                   # J28: Jev's earlier answers, read only; J40: none while Jev is paused
                   "jev_cache": None if jev_paused() else _read_json(args.jev_cache)}

    def _build(watch):
        return stamp_first_seen(build_pool_fanout(
            sources, fetch_results, now, per_source_cap=args.per_source_cap,
            timings=timings, previous_health=previous_health, previous_pool_status=previous_pool_status,
            bodies_out=bodies_out, previous_events=previous_events, candidates_out=candidates_out,
            watch=watch, embedder=_embedder,
            truth_archive_posts=truth_posts, truth_archive_status=truth_status,
            select_out=select_out, select_prev=select_prev,
        ), first_seen)

    # W2: a pool that watch items broke (an exception, or a pool that fails the
    # contract) is rebuilt without them, so a watch bug can never stop a publish. Only
    # the exception's type or the first error's path is logged, never item text.
    try:
        pool = _build(watch_input)
        errors = validate(pool)
    except Exception as exc:  # noqa: BLE001
        pool, errors = None, [type(exc).__name__]
    if errors:
        print(f"watch: pool with watch items failed ({len(errors)} error(s), first at "
              f"{errors[0].split(':')[0]}); publishing without them", file=sys.stderr)
        pool = _build(None)
        errors = validate(pool)
    if errors:
        print(f"INVALID POOL, not written: {errors[:10]}", file=sys.stderr)
        return 1
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    body = dumps(pool).encode("utf-8")
    out.write_bytes(body)
    write_bodies(bodies_out.get("bodies", {}), out.parent / "bodies")
    # F6: only ever written from a pool that already passed validate() above, so a
    # bad run can never hand the next run bad state either.
    entry = keep_rule.history_entry(select_out.get("doc"))
    if entry:
        select_history.append(entry)
    if select_out.get("doc"):
        # J27: the gate as this run saw it, for Health, and why this pool used the rule it did.
        select_out["doc"]["gate"] = {**keep_rule.gate(select_history, now.timestamp()), "decided": select_why}
    write_state(pool, args.state_path, embed_run["budget"], select_out.get("dropped"), select_history)
    # J24: the trial's report beside the pool (behind Access with the site); the log
    # gets counts only.
    if select_out.get("doc"):
        (out.parent / "select.json").write_text(dumps(select_out["doc"]), encoding="utf-8")
        print(keep_rule.log_line(select_out["doc"]))
    # J28: the articles Jev reads after this run (fetcher/jev_shadow.py --triage), kept
    # out of dist/ so they never deploy.
    if select_out.get("triage") is not None:
        path = Path(args.jev_triage)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(dumps({"generated_at": pool["generated_at"], "items": select_out["triage"]}), encoding="utf-8")
        jd = select_out["doc"].get("jev", {})
        print(f"jev keep: read={jd.get('read', 0)} split_off={jd.get('split_off', 0)} counting={jd.get('counting', False)} "
              f"moved={jd.get('moved', 0)} next={len(select_out['triage'])}")
    # J26: the reserve, the best articles this pool did not keep, one file per topic.
    if select_out.get("ctx"):
        try:
            shards = keep_rule.reserve_shards(select_out["ctx"], {a["id"] for a in pool["articles"]},
                                              {a["url"] for a in pool["articles"]})
            index = keep_rule.write_reserve(shards, out.parent, pool["generated_at"])
            print(f"reserve: shards={len(index['shards'])} articles={len({r['id'] for v in shards.values() for r in v})}")
        except Exception as exc:  # noqa: BLE001 - the reserve never stops a publish
            print(f"reserve: failed ({type(exc).__name__})")
    if dump_path is not None:
        dump = dumps(candidates_out["dump"]).encode("utf-8")
        dump_path.parent.mkdir(parents=True, exist_ok=True)
        dump_path.write_bytes(dump)
        dc = candidates_out["dump"]["counts"]
        print(f"candidate_dump={dump_path} candidates={dc['candidates']} "
              f"clustered={dc['clustered']} groups={dc['groups']} bytes={len(dump)}")
    c = pool["counts"]
    lean_counts = Counter(s["lean"] for s in sources if s.get("lean"))
    syn_groups = {s.get("syndication_group") or s["id"] for s in sources}
    topic_counts = Counter(t for a in pool["articles"] for t in a.get("topics", ()))
    r16_clusters = sum(1 for cl in pool["clusters"] if len(cl["lean_buckets"]) >= 2)
    print(
        f"sources={len(sources)} feed_states={json.dumps(c['feed_states'])} "
        f"fetched={c['fetched']} published={c['published']} "
        f"leniency={sum(c['leniency'].values())} drops={json.dumps(c['drops'])} "
        f"clusters={len(pool['clusters'])} "
        f"near_dup_groups={sum(len(k['near_duplicates']) for k in pool['clusters'])} "
        f"cluster_input={timings['cluster_input']} cluster_seconds={timings['cluster_seconds']:.2f} "
        f"bytes={len(body)} seconds={time.monotonic() - t0:.2f}"
    )
    if embed_run["stats"] is not None:
        methods = Counter(cl["method"] for cl in pool["clusters"])
        print(f"{embed.log_line(embed_run['stats'], embed_run['budget'])} "
              f"embed_seconds={timings['embed_seconds']:.2f} "
              f"cluster_methods={json.dumps(dict(sorted(methods.items())))}")
    print(
        f"lean_buckets={json.dumps(dict(sorted(lean_counts.items())))} "
        f"syndication_groups={len(syn_groups)} "
        f"topics={json.dumps(dict(sorted(topic_counts.items())))} "
        f"r16_lean_span_clusters={r16_clusters}/{len(pool['clusters'])}"
    )
    unhealthy = sorted(sid for sid, h in pool["source_health"].items() if h["unhealthy"])
    # F6: sources with a nonzero streak, visible before they ever cross the
    # unhealthy threshold, so a run-to-run counter carried through the cache is
    # visible in this log even when nothing has actually gone unhealthy yet.
    watch = {
        sid: [h["consecutive_error"], h["consecutive_empty"]]
        for sid, h in sorted(pool["source_health"].items())
        if h["consecutive_error"] or h["consecutive_empty"]
    }
    print(
        f"state_local={state_local_status} previous_pool_status={c['previous_pool_status']} "
        f"unhealthy_sources={len(unhealthy)}/{len(sources)} {json.dumps(unhealthy)} "
        f"streaks[error,empty]={json.dumps(watch)}"
    )
    for line in streak_log_lines(pool["source_health"]):
        print(line)
    routed = sorted(s["id"] for s in sources if _route_for(s) != "direct")
    print(f"routes={json.dumps(c['routes'])} routed_sources={json.dumps(routed)}")
    ps = c["primary_source"]
    print(f"truth_archive status={ps['status']} posts={ps['posts']} clusters_linked={ps['linked']}/{len(pool['clusters'])}")
    print(watch_log_line(c.get("watch"), watch_input, watch_seconds))
    with_image = sum(1 for a in pool["articles"] if "image" in a)
    hero_worthy = sum(1 for a in pool["articles"] if a.get("image", {}).get("width", 0) >= 600)
    bucket_by_source = {s["id"]: s.get("bucket") for s in sources}
    # W2: the Google News source has no bucket; it is listed under its own id.
    bucket_totals = Counter(bucket_by_source.get(a["source_id"]) or a["source_id"]
                            for a in pool["articles"])
    bucket_with_image = Counter(
        bucket_by_source.get(a["source_id"]) or a["source_id"]
        for a in pool["articles"] if "image" in a
    )
    share_by_bucket = {
        b: f"{bucket_with_image.get(b, 0)}/{n}" for b, n in sorted(bucket_totals.items())
    }
    articles_by_source = {}
    for a in pool["articles"]:
        articles_by_source.setdefault(a["source_id"], []).append(a)
    sources_no_images = sorted(
        sid for sid, arts in articles_by_source.items()
        if arts and not any("image" in a for a in arts)
    )
    print(
        f"images_found={json.dumps(c['images']['found'])} "
        f"images_rejected={json.dumps(c['images']['rejected'])} "
        f"with_image={with_image}/{c['published']} hero_worthy_600px={hero_worthy} "
        f"share_by_bucket={json.dumps(share_by_bucket)} "
        f"sources_no_images={len(sources_no_images)}/{len(sources)} {json.dumps(sources_no_images)}"
    )
    full_text_sources = sorted(s["id"] for s in sources if s.get("full_text_ok"))
    with_body = sum(1 for a in pool["articles"] if a.get("has_body"))
    print(
        f"full_text_ok_sources={len(full_text_sources)}/{len(sources)} {json.dumps(full_text_sources)} "
        f"bodies_written={c['bodies']['written']} bodies_skipped_teaser={c['bodies']['skipped_teaser']} "
        f"bodies_skipped_cap={c['bodies']['skipped_cap']} bodies_bytes={c['bodies']['bytes']} "
        f"has_body_articles={with_body}/{c['published']}"
    )
    tiers = Counter(a["locality"] for a in pool["articles"] if a.get("locality"))
    rosters = Counter(s.get("roster", "none") for s in sources)
    print(
        f"rosters={json.dumps(dict(sorted(rosters.items())))} "
        f"locality={json.dumps({t: tiers.get(t, 0) for t in locality.TIERS})} "
        f"unlabeled={c['published'] - sum(tiers.values())} "
        f"with_countries={sum(1 for a in pool['articles'] if a.get('countries'))}/{c['published']} "
        f"story_countries_clusters={sum(1 for cl in pool['clusters'] if cl.get('story_countries'))}"
        f"/{len(pool['clusters'])} pool_bytes={len(body)}"
    )
    scored = [a for a in pool["articles"] if "bv" in a]
    scored_ids = {a["id"] for a in scored}
    bv_bytes = sum(len(dumps({"bv": a["bv"]})) - 1 for a in scored)  # ,"bv":[...] in the pool
    print(f"best_version: scored={len(scored)}/{c['published']} "
          f"stories={sum(1 for cl in pool['clusters'] if any(i in scored_ids for i in cl['article_ids']))} "
          f"bv_bytes={bv_bytes} pool_bytes={len(body)}")
    ev = pool["events"]
    live = [e for e in ev if e["live"]]
    print(
        f"previous_events_status={previous_events_status} events={len(ev)} "
        f"eligible={sum(e['eligible'] for e in ev)} live={len(live)} "
        f"live_events={json.dumps(live_event_rows(pool), ensure_ascii=False)} "
        f"held={sum(e['hold_state'] == 'holding' for e in ev)} "
        f"released={sum(e['hold_state'] == 'released' for e in ev)}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
