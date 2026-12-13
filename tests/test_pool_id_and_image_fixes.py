"""P1-2: publish failures from a duplicate event id and an image url with a space."""
import hashlib
import xml.etree.ElementTree as ET
from collections import Counter

from contract.validate import _check_events
from fetcher.events import _assign_ids
from fetcher.images import extract_image


def _digest(cids):
    return hashlib.sha256("|".join(sorted(cids)).encode()).hexdigest()[:6]


def _event(entity, cids, arts):
    return {"_entity": entity, "_cluster_ids": cids, "_articles": set(arts),
            "cluster_ids": cids}


def _three_events_one_entity():
    """The same entity groups clusters more than once (the window splits them)."""
    return [_event("zed", ["c1", "c2"], ["a1", "a2"]),
            _event("zed", ["c3", "c4"], ["a3", "a4"]),
            _event("zed", ["c5", "c6"], ["a5", "a6"])]


def test_same_entity_events_get_unique_ids():
    prev_id = "e_zed-" + _digest(["c3", "c4"])
    previous = {"events": [{"id": prev_id, "cluster_ids": ["pc"]}],
                "clusters": {"pc": {"a3", "a4"}}}
    events = _three_events_one_entity()
    _assign_ids(events, previous)
    ids = [e["id"] for e in events]
    assert len(set(ids)) == 3, ids
    # The event that actually overlaps the previous one keeps its id.
    assert events[1]["id"] == prev_id


def test_same_entity_events_unique_without_previous():
    events = _three_events_one_entity()
    _assign_ids(events, None)
    assert len({e["id"] for e in events}) == 3


def test_ids_stable_when_rerun_with_own_output():
    events = _three_events_one_entity()
    _assign_ids(events, None)
    first = {e["_entity"] + "|".join(e["_cluster_ids"]): e["id"] for e in events}
    previous = {"events": [{"id": e["id"], "cluster_ids": [e["_cluster_ids"][0]]} for e in events],
                "clusters": {e["_cluster_ids"][0]: e["_articles"] for e in events}}
    again = _three_events_one_entity()
    _assign_ids(again, previous)
    assert {e["_entity"] + "|".join(e["_cluster_ids"]): e["id"] for e in again} == first
    assert _check_events([dict(e, live=False, eligible=True) for e in again],
                         {c for e in again for c in e["cluster_ids"]}) == []


def _item(inner):
    return ET.fromstring(
        '<item xmlns:media="http://search.yahoo.com/mrss/">' + inner + "</item>")


def test_image_url_with_space_is_encoded_not_published_raw():
    item = _item('<media:content medium="image" url="https://img.example.com/a b.jpg"/>')
    image, _ = extract_image(item, Counter())
    assert image["url"] == "https://img.example.com/a%20b.jpg"


def test_http_image_is_dropped_and_counted():
    rejected = Counter()
    item = _item('<media:content medium="image" url="http://img.example.com/a.jpg"/>')
    assert extract_image(item, rejected) == (None, None)
    assert rejected["not_https"] == 1


def test_bare_scheme_image_is_dropped():
    item = _item('<media:content medium="image" url="https://"/>')
    assert extract_image(item, Counter()) == (None, None)
